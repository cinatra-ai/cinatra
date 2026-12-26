import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import {
  baseReviewTaskId,
  isDeclaredReviewTaskId,
  MAX_REVIEW_TARGETS,
  normalizeReviewTargets,
  reviewTargetKey,
  type ArtifactReviewTarget,
} from "@/lib/artifacts/artifact-review-target";
import type { PublishRowDeclaration } from "./publish-decision-card";

/**
 * cinatra#4312 — a review gate's created time (cinatra#4893: or its decision time) in microseconds since the epoch, as
 * decimal text, signed for a time before 1970 (`created_at` has no lower bound).
 * The store keeps `created_at` in microseconds; a JavaScript date keeps
 * milliseconds, so two gates in one millisecond read as equal there. The stores
 * that feed `laterDeclaredPause` select this beside `created_at`.
 */
export function createdAtMicrosSql(column: AnyColumn): SQL<string> {
  return sql<string>`(floor(extract(epoch from ${column}))::bigint * 1000000 + floor(extract(microseconds from ${column}))::bigint % 1000000)::text`;
}

/**
 * cinatra#4762 — the one rule that tells a gate a person decided from one the system settled. A person's decision
 * resolves its gate with the decision core's sha256 fingerprint (64 lowercase hex characters); an optional review an
 * earlier version's expiry resolved carries 'approve' with a synthetic `expiry:<gateId>` fingerprint and no person
 * (cinatra#6437 removed that expiry; such rows remain, and they are no person's approval). The decision-fact
 * read (readGatePinnedTargets) and the publish gate's approved-review read (approvedReviewPrecedes) both ask this, so
 * they never disagree on what counts as a person's approval.
 */
export function isHumanDecisionFingerprint(fingerprint: unknown): fingerprint is string {
  return typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint);
}

/**
 * cinatra#4762 — the decider of record a person leaves on a gate (`artifact_review_gates.resolved_by`): the user id the
 * decision core resolved from the verified session. Every terminal decision carries a sha256 fingerprint, also one a
 * non-human carrier submits; a carrier with no user id (an A2A or system principal) records null, and a system
 * principal's id is `system:`-prefixed (the host's system actors). Neither is a person. The publish gate's
 * approved-review read (approvedReviewPrecedes) asks this beside isHumanDecisionFingerprint.
 */
export function isPersonDecider(resolvedBy: unknown): resolvedBy is string {
  return typeof resolvedBy === "string" && resolvedBy.trim().length > 0 && !resolvedBy.startsWith("system:");
}

/** A review a person approved: settled 'approve' with a decision fingerprint AND a person as its decider of record.
 *  Every terminal decision carries a fingerprint, also one a non-human carrier submits (it records no decider); the
 *  optional review's expiry settles 'approve' with a synthetic fingerprint and no decider. Neither is a person's.
 *  The publish gate's approved-review read and the artifact page's continued reading (cinatra#3092) both ask this. */
export const personApproved = (g: {
  status: string; disposition: string | null; fingerprint?: string | null; resolvedBy?: string | null;
}): boolean =>
  g.status === "resolved" && g.disposition === "approve" && isHumanDecisionFingerprint(g.fingerprint)
    && isPersonDecider(g.resolvedBy);

type GateTime = { reviewTaskId: string; createdAt?: Date | null; createdAtMicros?: string | null };

const MICROS = /^\d{1,20}$/;

/**
 * A gate's created time as 20-digit microsecond text, or null when it cannot be
 * read. A time before 1970 (signed microsecond text, or a negative date) reads as
 * null, because its text would not sort.
 */
function timeKey(g: Omit<GateTime, "reviewTaskId">): string | null {
  if (g.createdAtMicros !== undefined && g.createdAtMicros !== null) {
    return typeof g.createdAtMicros === "string" && MICROS.test(g.createdAtMicros) ? g.createdAtMicros.padStart(20, "0") : null;
  }
  const ms = g.createdAt instanceof Date ? g.createdAt.getTime() : Number.NaN;
  return Number.isFinite(ms) && ms >= 0 ? `${Math.trunc(ms)}000`.padStart(20, "0") : null;
}

/**
 * cinatra#4312 — has the run gone on to another pause after the declared review
 * that `reviewTaskId` belongs to? `gates` are the run's review gates, as the
 * caller read them.
 *
 * A gate of another declared review (a `wayflow-` task id with another base task
 * id) that is NOT OLDER than the newest gate of this review is read as a later
 * pause: a later created time, and an equal one too. An equal time cannot tell
 * the order of two pauses, so it is read as later. Times are compared in
 * microseconds when the caller gives `createdAtMicros` (both stores do,
 * `createdAtMicrosSql`), else as JavaScript dates, in milliseconds.
 *
 * The check fails closed: when the run has another declared review, a time it
 * cannot read (missing, null or an invalid date, a date before 1970, or
 * microseconds that are no decimal text, on either side) and a missing gate of
 * this review are read as a later pause too, so the decision is closed without a
 * send rather than sent into a pause that may be later. The stored `created_at`
 * is NOT NULL but has no lower bound, so the store can give a time before 1970,
 * as signed text; that time, like any time the check cannot read, makes it fail
 * closed. A run with no other declared review has no later pause: false.
 *
 * Read at two places: by the close that inserts a carrier
 * (`carryDeclaredReviewDecision`, under the run row lock), and by the resume
 * worker before it sends a declared review's decision. The second read sees a
 * later review whose gates were committed after the close read the run's gates;
 * neither sees a later review whose gates are committed after its own read.
 */
export function laterDeclaredPause(gates: readonly GateTime[], reviewTaskId: string): boolean {
  const base = baseReviewTaskId(reviewTaskId);
  const others = gates.filter((g) => isDeclaredReviewTaskId(g.reviewTaskId) && baseReviewTaskId(g.reviewTaskId) !== base);
  if (others.length === 0) return false;
  const own = gates.filter((g) => baseReviewTaskId(g.reviewTaskId) === base).map(timeKey);
  if (own.length === 0 || own.some((t) => t === null)) return true;
  const newest = (own as string[]).reduce((a, b) => (b > a ? b : a));
  return others.some((g) => {
    const t = timeKey(g);
    return t === null || t >= newest;
  });
}

// ---------------------------------------------------------------------------
// cinatra#5649 (owner decision of 2026-12-10): "a review of the same messages in an earlier run counts."
//
// The ONE reading of the items of a publish card that the run did not make, beside the person
// rule it rests on (personApproved). It is asked, never cached, at each point that guards a card: the fence when the
// card opens, at Allow and at the call (publish-decision-actions.ts reviewFenceHolds), and the items checks of the
// card, the release and the outward call (publish-decision-store.ts publishRowItemsShown, through
// `cardItemsAdmittedByEarlierReviews`). Kept in this module, which every one of those readers already reaches, so no
// route's graph grows.
//
// cinatra#4893: a run WITH a review of its own is never admitted on an earlier run's review. An item it did not make is
// admitted only when a person approved exactly that version in a review of the run's current attempt
// (approvedInThisAttempt). Its fence stays as it was.
//
// The run's reviews and the reviews of the items are read through the boot-bound gate seam
// (`globalThis.__cinatraArtifactReviewGateSeam`, artifact-review-gate-seam.ts), never imported here, so no route's
// graph grows by the review store either. An unbound seam is a read error.
// ---------------------------------------------------------------------------

/** One review of a run, as the gate seam's listReviews answers it. */
export type ReviewOfRun = {
  id: string; status: string; disposition: string | null; createdAt?: Date; runGeneration: number | null;
  fingerprint?: string | null; resolvedBy?: string | null; successorGateId?: string | null;
  reproducedGeneration?: number | null;
  /** cinatra#4893: the review's organization, when it was raised and decided in microseconds, and the revisions it
   *  showed. */
  orgId?: string; createdAtMicros?: string | null; resolvedAtMicros?: string | null; targets?: readonly ArtifactReviewTarget[];
};

/** The gate seam's review reads. `executor`: a transaction to read in (withRunRowLock's, or the call's). */
type ReviewSeamReads = {
  listReviews: (runId: string, executor?: unknown) => Promise<ReviewOfRun[]>;
  hasPendingProducedReview: (input: { orgId: string; runId: string; generation: number }, executor?: unknown) => Promise<boolean>;
};
/** The executor argument of a seam read: none when the read runs on the pool. */
export const via = (executor?: unknown): [] | [unknown] => (executor === undefined ? [] : [executor]);
export function reviewSeam(): ReviewSeamReads {
  const seam = (globalThis as { __cinatraArtifactReviewGateSeam?: Partial<ReviewSeamReads> }).__cinatraArtifactReviewGateSeam;
  if (typeof seam?.listReviews !== "function" || typeof seam.hasPendingProducedReview !== "function") {
    throw new Error("the review store is not bound");
  }
  return { listReviews: seam.listReviews, hasPendingProducedReview: seam.hasPendingProducedReview };
}

/**
 * The run's own reviews of the attempt `generation`, as approvedReviewPrecedes (publish-decision-actions.ts) reads
 * them: `own` when the attempt has a review of its own (one of this attempt, or one with no generation that is still
 * open or settled with anything but an approval, which holds every attempt), and `approved` as approvedReviewPrecedes
 * answers. Only a run with no review of its own in the attempt may pass on the items of its card.
 */
export async function reviewsOfAttempt(runId: string, generation: number, executor?: unknown): Promise<{ own: boolean; approved: boolean }> {
  const all = (await reviewSeam().listReviews(runId, ...via(executor))).map((g) =>
    Number.isSafeInteger(g.reproducedGeneration) && g.runGeneration != null && (g.reproducedGeneration as number) > g.runGeneration
      ? { ...g, runGeneration: g.reproducedGeneration as number } : g);
  if (all.some((g) => g.runGeneration == null && g.status !== "resolved")) return { own: true, approved: false };
  const reviews = all.filter((g) => (g.runGeneration ?? 0) === generation || (g.runGeneration == null && g.disposition !== "approve"));
  return { own: reviews.length > 0, approved: approvedSet(reviews) };
}

/** approvedReviewPrecedes over the reviews of the attempt. */
function approvedSet(reviews: ReviewOfRun[]): boolean {
  if (!reviews.some(personApproved)) return false;
  const byId = new Map(reviews.map((g) => [g.id, g] as const));
  const cleared = (g: ReviewOfRun): boolean => {
    // Follow the successors; a successor seen again (a malformed lineage) clears nothing.
    const seen = new Set<string>([g.id]);
    for (let at = g; ;) {
      const next = typeof at.successorGateId === "string" ? byId.get(at.successorGateId) : undefined;
      if (!next || seen.has(next.id)) return false;
      if (personApproved(next)) return true;
      if (next.status !== "resolved" || next.disposition !== "changes_requested") return false;
      seen.add(next.id);
      at = next;
    }
  };
  return reviews.every((g) => g.status === "resolved" && (g.disposition === "approve" ||
    (g.disposition === "changes_requested" && cleared(g))));
}

/** The publish card a reading is asked about, and who answers it. */
export type CardItems = {
  /** The rows the card declares and the values it was surfaced. A read that fails, or null, refuses. */
  card: () => Promise<{ declared: readonly PublishRowDeclaration[]; surfacedValues: Record<string, unknown> } | null>;
  /** The person who releases the card (the decider at Allow, the recorded decider at the call), or CARD_NOT_ANSWERED
   *  where no one has answered yet (the park, and the card drawn for a reader, whose own read access the review core
   *  applies). Anything but a person's id refuses. */
  releaser: string | null | typeof CARD_NOT_ANSWERED;
};
/** The releaser of a card that is only being opened or drawn: the releaser's read access is checked at Allow and at
 *  the call. */
export const CARD_NOT_ANSWERED: unique symbol = Symbol("card-not-answered");

/** An artifacts row of the card, read by its OWN `kind` only, as the card's row reader (publishRowKind) reads it. */
const isArtifactsRow = (row: PublishRowDeclaration): boolean =>
  Object.prototype.hasOwnProperty.call(row, "kind") && (row as { kind?: unknown }).kind === "artifacts";

/** The targets on the card's artifacts rows: null when it declares none, a declared row has no own value, a value is
 *  not a valid target list, or there are more than one read takes. Duplicates are folded. */
function targetsOnCard(declared: readonly PublishRowDeclaration[], surfaced: Record<string, unknown>): ArtifactReviewTarget[] | null {
  const rows = declared.filter(isArtifactsRow);
  if (rows.length === 0 || !surfaced || typeof surfaced !== "object") return null;
  const targets = new Map<string, ArtifactReviewTarget>();
  for (const row of rows) {
    if (!Object.prototype.hasOwnProperty.call(surfaced, row.input)) return null;
    const read = normalizeReviewTargets(surfaced[row.input]);
    if (!read.ok) return null;
    for (const t of read.targets) targets.set(reviewTargetKey(t), { artifactId: t.artifactId, representationRevisionId: t.representationRevisionId });
  }
  return targets.size > 0 && targets.size <= MAX_REVIEW_TARGETS ? [...targets.values()] : null;
}

/** The store reads of the items, reached through the same seam. An unbound read is a read error. */
type ItemReviewReads = {
  listReviewsOfRevisions: (input: { orgId: string; targets: ArtifactReviewTarget[] }, executor?: unknown) => Promise<Array<ArtifactReviewTarget & {
    reviews: Array<{ runId?: string; status: string; disposition: string | null; fingerprint?: string | null; resolvedBy?: string | null }>;
  }>>;
  releaserMayReadArtifacts: (input: { orgId: string; runId: string; userId: string; artifactIds: string[] }) => Promise<boolean>;
};
function itemReviewSeam(): ItemReviewReads {
  const seam = (globalThis as { __cinatraArtifactReviewGateSeam?: Partial<ItemReviewReads> }).__cinatraArtifactReviewGateSeam;
  if (typeof seam?.listReviewsOfRevisions !== "function" || typeof seam.releaserMayReadArtifacts !== "function") {
    throw new Error("the review store is not bound");
  }
  return { listReviewsOfRevisions: seam.listReviewsOfRevisions, releaserMayReadArtifacts: seam.releaserMayReadArtifacts };
}

/**
 * The items of the card when every one of them was reviewed in an earlier run, else null. Answered only when the card
 * declares an artifacts row, every row's value is a valid target list, and EVERY target (an artifact at an exact
 * revision) has, in the run's organization, a review of ANOTHER run that a person approved (personApproved) and no
 * review, of any run, that is open or settled otherwise; and, once someone answers the card, that person may read
 * every one of the artifacts. An edit makes a new revision, which no review names, so it refuses. A card that cannot be read refuses; a store read error
 * propagates, as the run's own review read does. An approval of this run itself is no earlier run's: after a restart it
 * belongs to an ended attempt (cinatra#4893). `ownCounts` takes it too, for a caller that also reads the run's own
 * reviews of the attempt: see cardItemsAdmittedByEarlierReviews.
 */
export async function itemsReviewedElsewhere(input: {
  runId: string; orgId: string; executor?: unknown; items: CardItems; ownCounts?: boolean;
}): Promise<ArtifactReviewTarget[] | null> {
  const { runId, orgId, executor, items, ownCounts } = input;
  let card: Awaited<ReturnType<CardItems["card"]>>;
  try {
    card = await items.card();
  } catch {
    return null;
  }
  const targets = card ? targetsOnCard(card.declared, card.surfacedValues) : null;
  if (!targets) return null;
  const seam = itemReviewSeam();
  const read = await seam.listReviewsOfRevisions({ orgId, targets }, ...via(executor));
  const reviewed = targets.every((t) => {
    const found = read.find((r) => r.artifactId === t.artifactId && r.representationRevisionId === t.representationRevisionId);
    if (!found || !Array.isArray(found.reviews)) return false;
    return found.reviews.some((g) => personApproved(g) && (ownCounts === true || (typeof g.runId === "string" && g.runId !== runId))) &&
      found.reviews.every((g) => g.status === "resolved" && g.disposition === "approve");
  });
  if (!reviewed) return null;
  if (items.releaser === CARD_NOT_ANSWERED) return targets;
  if (!isPersonDecider(items.releaser)) return null;
  const readable = await seam.releaserMayReadArtifacts({
    orgId, runId, userId: items.releaser, artifactIds: [...new Set(targets.map((t) => t.artifactId))],
  });
  return readable === true ? targets : null;
}

/**
 * cinatra#4893: did a person approve EVERY target, at exactly its revision, in a review of the attempt `generation` of
 * this run, with nothing newer beside it? Per target, over all reviews of the run that showed the artifact, of any
 * attempt and at any revision:
 *   - each is settled;
 *   - one is a person's approval of exactly this revision, in this organization, raised by this attempt itself. A
 *     review of an earlier attempt never counts, also not when its bytes were written again (reproducedGeneration);
 *   - each that showed another revision was raised before the last such approval was, and each that approved another
 *     revision was decided before the last such approval was. An equal time or one that cannot be read counts as later.
 * A review that does not say what it showed could be about any item, so it refuses all of them.
 */
async function approvedInThisAttempt(input: {
  runId: string; orgId: string; generation: number; executor?: unknown; targets: readonly ArtifactReviewTarget[];
}): Promise<boolean> {
  const { runId, orgId, generation, executor, targets } = input;
  const reviews = await reviewSeam().listReviews(runId, ...via(executor));
  if (!reviews.every((g) => Array.isArray(g.targets) && g.targets.length > 0)) return false;
  return targets.every((t) => {
    const ofItem = reviews.filter((g) => g.targets!.some((p) => p.artifactId === t.artifactId));
    const showsOther = (g: ReviewOfRun) =>
      g.targets!.some((p) => p.artifactId === t.artifactId && p.representationRevisionId !== t.representationRevisionId);
    const approvals = ofItem
      .filter((g) => !showsOther(g) && g.orgId === orgId && g.runGeneration === generation && personApproved(g));
    const last = (time: (g: ReviewOfRun) => string | null) =>
      approvals.map(time).filter((at) => at !== null).sort().at(-1) ?? null;
    const decided = (g: ReviewOfRun) => timeKey({ createdAtMicros: g.resolvedAtMicros });
    const before = (a: string | null, b: string | null) => a !== null && b !== null && a < b;
    const [lastRaised, lastDecided] = [last(timeKey), last(decided)];
    return approvals.length > 0 && ofItem.every((g) => g.status === "resolved" && (!showsOther(g) ||
      (before(timeKey(g), lastRaised) && (g.disposition !== "approve" || before(decided(g), lastDecided)))));
  });
}

/**
 * The items a card may show, release and send although the run did not make them: exactly the targets on the card's
 * artifacts rows, and only when the run's attempt has no output still waiting for the review orchestration and
 * itemsReviewedElsewhere admits them (every review of each is a settled approval, and the releaser may read each).
 * A run with NO review of its own in the attempt needs no more (cinatra#5649). A run WITH one (cinatra#4893) needs its
 * own reviews approved and each item approved in them (approvedInThisAttempt); an earlier run's approval alone
 * admits nothing there. `ownReview: false` closes that second way: for a call under a release that did not rest on the
 * run's own review. Null otherwise. `generation` is the attempt the card belongs to; a null or negative generation
 * (a decision older than the column, or of an ended attempt) admits nothing. Never throws: a read that fails admits
 * nothing.
 */
export async function cardItemsAdmittedByEarlierReviews(input: {
  runId: string; orgId: string; generation: number | null; executor?: unknown; items: CardItems; ownReview?: boolean;
}): Promise<ArtifactReviewTarget[] | null> {
  const { runId, orgId, generation, executor, items, ownReview } = input;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return null;
  try {
    if (await reviewSeam().hasPendingProducedReview({ orgId, runId, generation }, ...via(executor))) return null;
    const { own, approved } = await reviewsOfAttempt(runId, generation, executor);
    if (own && (!approved || ownReview === false)) return null;
    const targets = await itemsReviewedElsewhere({ runId, orgId, executor, items, ownCounts: own });
    if (!own || targets === null) return targets;
    return (await approvedInThisAttempt({ runId, orgId, generation, executor, targets })) ? targets : null;
  } catch {
    return null;
  }
}
