import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import {
  baseReviewTaskId,
  isDeclaredReviewTaskId,
  MAX_REVIEW_TARGETS,
  normalizeReviewTargets,
  reviewTargetKey,
  type ArtifactReviewTarget,
} from "@/lib/artifacts/artifact-review-target";
import { REVIEWED_ITEMS_INPUT, type PublishRowDeclaration } from "./publish-decision-card";

/**
 * cinatra#4312 — a review gate's created time in microseconds since the epoch, as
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
function timeKey(g: GateTime): string | null {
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
// The park, card, Allow and call check approvals through cardItemsAdmittedByEarlierReviews.
// An earlier run's approval counts only when the attempt has no reviews of its own (cinatra#5649, cinatra#4893).
//
// The run's reviews and the reviews of the items are read through the boot-bound gate seam
// (`globalThis.__cinatraArtifactReviewGateSeam`, artifact-review-gate-seam.ts), never imported here, so no route's
// graph grows by the review store either. An unbound seam is a read error.
// ---------------------------------------------------------------------------

/** One review of a run, as the gate seam's listReviews answers it. */
export type ReviewOfRun = GateTime & {
  id: string; status: string; disposition: string | null; runGeneration: number | null;
  fingerprint?: string | null; resolvedBy?: string | null; successorGateId?: string | null;
  reproducedGeneration?: number | null;
  orgId?: string; targets?: readonly ArtifactReviewTarget[];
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
  return attemptStatus(await reviewSeam().listReviews(runId, ...via(executor)), generation);
}

function attemptReviews(rows: ReviewOfRun[], generation: number) {
  const all = rows.map((g) =>
    Number.isSafeInteger(g.reproducedGeneration) && g.runGeneration != null && (g.reproducedGeneration as number) > g.runGeneration
      ? { ...g, runGeneration: g.reproducedGeneration as number } : g);
  return all.filter((g) => (g.runGeneration ?? 0) === generation ||
    (g.runGeneration == null && (g.status !== "resolved" || g.disposition !== "approve")));
}

function attemptStatus(rows: ReviewOfRun[], generation: number) {
  const reviews = attemptReviews(rows, generation);
  return { own: reviews.length > 0, approved: approvedSet(reviews) };
}

/** approvedReviewPrecedes over the reviews of the attempt. */
function approvedSet(reviews: ReviewOfRun[]): boolean {
  if (!reviews.some(personApproved)) return false;
  const byId = new Map(reviews.map((g) => [g.id, g] as const));
  return reviews.every((g) => g.status === "resolved" && (g.disposition === "approve" ||
    (g.disposition === "changes_requested" && approvedSuccessor(g, byId) !== null)));
}

function approvedSuccessor(g: ReviewOfRun, byId: Map<string, ReviewOfRun>): ReviewOfRun | null {
  const seen = new Set<string>();
  let at: ReviewOfRun | undefined = g;
  while (at && !seen.has(at.id)) {
    if (personApproved(at)) return at;
    if (at.status !== "resolved" || at.disposition !== "changes_requested" || !at.successorGateId) return null;
    seen.add(at.id);
    at = byId.get(at.successorGateId);
  }
  return null;
}

/** The place of a leg in the order the step named its artifacts: 1, then `#2`, `#3`, ... */
export function legNumber(reviewTaskId: string): number {
  const base = baseReviewTaskId(reviewTaskId);
  return base === reviewTaskId ? 1 : Number(reviewTaskId.slice(base.length + 1));
}

/** Keep the last step in gate order. A repair takes the original gate's place. */
export function reviewedPublishItems(rows: ReviewOfRun[], generation: number): ArtifactReviewTarget[] | null {
  const reviews = attemptReviews(rows, generation);
  if (!approvedSet(reviews)) return null;
  const byId = new Map(reviews.map((g) => [g.id, g]));
  const successors = new Set(reviews.filter((g) => g.disposition === "changes_requested").map((g) => g.successorGateId));
  type Step = { time: string | null; items: Map<string, ArtifactReviewTarget> };
  const steps = new Map<string, Step>();

  const roots = reviews.filter((gate) => !successors.has(gate.id));
  if (roots.some((gate) => typeof gate.reviewTaskId !== "string" || !gate.reviewTaskId)) return null;
  roots.sort((a, b) => legNumber(a.reviewTaskId) - legNumber(b.reviewTaskId));
  for (const gate of roots) {
    const end = approvedSuccessor(gate, byId);
    if (!end) continue;
    const read = normalizeReviewTargets(end.targets);
    if (!read.ok) return null;
    const base = baseReviewTaskId(gate.reviewTaskId);
    if (!base) return null;
    const time = timeKey(gate);
    const step = steps.get(base) ?? { time, items: new Map<string, ArtifactReviewTarget>() };
    if (time === null || step.time === null) step.time = null;
    else if (time > step.time) step.time = time;
    for (const target of read.targets) step.items.set(reviewTargetKey(target), target);
    steps.set(base, step);
  }

  let last: Step | undefined;
  let tied = false;
  for (const step of steps.values()) {
    if (steps.size > 1 && !step.time) return null;
    if (!last || (step.time && last.time && step.time > last.time)) {
      last = step;
      tied = false;
    } else if (step.time === last.time) tied = true;
  }
  if (!last || tied || last.items.size > MAX_REVIEW_TARGETS) return null;
  return [...last.items.values()];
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

/** The fence checks the whole card, including every declared artifacts input. */
function targetsOnCard(declared: readonly PublishRowDeclaration[], surfaced: Record<string, unknown>): ArtifactReviewTarget[] | null {
  if (!surfaced || typeof surfaced !== "object") return null;
  const inputs = declared.filter(isArtifactsRow).map((row) => row.input);
  if (Object.prototype.hasOwnProperty.call(surfaced, REVIEWED_ITEMS_INPUT)) inputs.unshift(REVIEWED_ITEMS_INPUT);
  const targets = new Map<string, ArtifactReviewTarget>();
  for (const input of inputs) {
    if (!Object.prototype.hasOwnProperty.call(surfaced, input)) return null;
    const read = normalizeReviewTargets(surfaced[input]);
    if (!read.ok) return null;
    for (const t of read.targets) targets.set(reviewTargetKey(t), { artifactId: t.artifactId, representationRevisionId: t.representationRevisionId });
  }
  return targets.size > 0 && targets.size <= MAX_REVIEW_TARGETS ? [...targets.values()] : null;
}

/** The store reads of the items, reached through the same seam. An unbound read is a read error. */
type ItemReviewReads = {
  listReviewsOfRevisions: (input: { orgId: string; targets: ArtifactReviewTarget[] }, executor?: unknown) => Promise<Array<ArtifactReviewTarget & {
    reviews: Array<{ runId: string; status: string; disposition: string | null; fingerprint?: string | null; resolvedBy?: string | null }>;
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

function approvedTargets(reviews: ReviewOfRun[], orgId: string): ArtifactReviewTarget[] {
  return reviews.filter((g) => g.orgId === orgId && personApproved(g)).flatMap((g) => g.targets ?? []);
}

type CardQuestion = { runId: string; orgId: string; executor?: unknown; items: CardItems };

/** May the person who releases the card read every item it draws, whoever made it? Asked before any review is judged.
 *  A card nobody answers yet needs no reading here. A declared row without a value draws no item. */
async function releaserMayReadCard({ runId, orgId, items }: CardQuestion): Promise<boolean> {
  if (items.releaser === CARD_NOT_ANSWERED) return true;
  if (!isPersonDecider(items.releaser)) return false;
  try {
    const card = await items.card();
    if (!card) return false;
    const drawn = targetsOnCard(card.declared.filter((row) => Object.hasOwn(card.surfacedValues, row.input)), card.surfacedValues);
    if (!drawn) return false;
    return await itemReviewSeam().releaserMayReadArtifacts({
      orgId, runId, userId: items.releaser, artifactIds: [...new Set(drawn.map((t) => t.artifactId))],
    }) === true;
  } catch {
    return false;
  }
}

export async function itemsReviewedElsewhere(input: CardQuestion): Promise<ArtifactReviewTarget[] | null> {
  return (await releaserMayReadCard(input)) ? reviewedTargets(input) : null;
}

/** Every exact revision needs a person's approval and no open or adverse review in the organization.
 *  Only another run can supply an earlier approval. Own reviews must cover every item. */
async function reviewedTargets(input: CardQuestion & {
  ownReviews?: ReviewOfRun[];
  /** Judge only these items of the card. The others must have been approved in `attempt`, a carried approval included. */
  part?: { targets: ArtifactReviewTarget[]; attempt: ReviewOfRun[] };
}): Promise<ArtifactReviewTarget[] | null> {
  const { runId, orgId, executor, items, ownReviews } = input;
  let card: Awaited<ReturnType<CardItems["card"]>>;
  try {
    card = await items.card();
  } catch {
    return null;
  }
  const onCard = card ? targetsOnCard(card.declared, card.surfacedValues) : null;
  if (!onCard) return null;
  const { part } = input;
  const targets = part?.targets ?? onCard;
  if (part) {
    const cardKeys = new Set(onCard.map(reviewTargetKey));
    if (!targets.length || !targets.every((target) => cardKeys.has(reviewTargetKey(target)))) return null;
    const settled = new Set(targets.map(reviewTargetKey));
    for (const target of approvedTargets(part.attempt, orgId)) settled.add(reviewTargetKey(target));
    if (!onCard.every((target) => settled.has(reviewTargetKey(target)))) return null;
  }
  if (ownReviews && !approvedInThisAttempt(ownReviews, orgId, targets)) return null;
  const seam = itemReviewSeam();
  const read = await seam.listReviewsOfRevisions({ orgId, targets }, ...via(executor));
  const reviewed = targets.every((t) => {
    const found = read.find((r) => r.artifactId === t.artifactId && r.representationRevisionId === t.representationRevisionId);
    if (!found || !Array.isArray(found.reviews)) return false;
    return found.reviews.some((g) => g.runId && (ownReviews ? g.runId === runId : g.runId !== runId) && personApproved(g)) &&
      found.reviews.every((g) => g.status === "resolved" && g.disposition === "approve");
  });
  return reviewed ? onCard : null;
}

/** Only reviews raised by this attempt count. Once it shows two versions of an artifact, start a new run. */
function approvedInThisAttempt(reviews: ReviewOfRun[], orgId: string, targets: ArtifactReviewTarget[]): boolean {
  if (reviews.some((g) => !normalizeReviewTargets(g.targets).ok)) return false;
  return targets.every((target) => {
    let approved = false;
    for (const review of reviews) {
      for (const shown of review.targets!) {
        if (shown.artifactId !== target.artifactId) continue;
        if (shown.representationRevisionId !== target.representationRevisionId) return false;
        if (review.orgId === orgId && personApproved(review)) approved = true;
      }
    }
    return approved;
  });
}

/** Items admitted by review, checked at the park, card, Allow and call. A caller may restrict
 *  admission to one review basis. An invalid attempt or a failed read admits nothing. */
export async function cardItemsAdmittedByEarlierReviews(input: {
  runId: string; orgId: string; generation: number | null; executor?: unknown; items: CardItems;
  /** Outside revisions, empty for a run-made row. Omit to check the whole card. */
  targets?: ArtifactReviewTarget[];
  requiredReview?: "own_review" | "earlier_reviews";
}): Promise<ArtifactReviewTarget[] | null> {
  const { runId, orgId, generation, executor, items, requiredReview } = input;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return null;
  try {
    if (!(await releaserMayReadCard(input))) return null;
    if (await reviewSeam().hasPendingProducedReview({ orgId, runId, generation }, ...via(executor))) return null;
    const reviews = await reviewSeam().listReviews(runId, ...via(executor));
    const { own, approved } = attemptStatus(reviews, generation);
    if (requiredReview && requiredReview !== (own ? "own_review" : "earlier_reviews")) return null;
    if (own && !approved) return null;
    // With no outside items, a carried approval counts for each exact revision.
    if (own && input.targets?.length === 0) {
      return approvedTargets(attemptReviews(reviews, generation), orgId);
    }
    // Reproduction can settle the fence, but cannot supply this attempt's approval.
    const ownReviews = own ? reviews.filter((g) => g.runGeneration === generation) : undefined;
    // Earlier approvals must cover the whole card. Only beside this attempt's own reviews is a part of it judged.
    const part = own && input.targets ? { targets: input.targets, attempt: attemptReviews(reviews, generation) } : undefined;
    return await reviewedTargets({ runId, orgId, executor, items, ownReviews, part });
  } catch {
    return null;
  }
}
