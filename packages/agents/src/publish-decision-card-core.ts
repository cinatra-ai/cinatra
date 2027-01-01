import "server-only";

// ---------------------------------------------------------------------------
// The publish card's ONE authorized read (cinatra#4150 part 7a-1a).
//
// "Which publish card does this run show this reader?" Answered for one verified actor through the run access door,
// from the run's NEWEST decision (the one every resume road reads): parked = pending, released = approved (or pending
// again, Allow only, while its run still waits at that gate because the resume did not complete), declined, expired.
// A decision the run left another way (run_ended) is no card, and neither is a parked decision of a run that is not
// held at its gate (pending_approval, or running when a hold wrote its row but not its move): an ended run the
// sweep has not closed yet, or a failed attempt's row read through a retry's next attempt. "May decide" is the SAME check Publish and Do not
// publish run (enforcePublishDecisionAccess), asked without deciding, so a restricted card and a refused answer cannot
// disagree. The site widget's card (publishDecisionCardStateForWidgetRun) asks the same run rights of the widget's reader
// (widgetReaderMayDecidePublish), whom those two refuse, so its owner is not drawn
// restricted; its answer is the widget's own decide road below.
// Every refusal and every unreadable record collapses to "none": a caller holding a run id learns nothing about which
// runs exist, and a card that cannot be read draws nothing rather than half a card.
// ---------------------------------------------------------------------------

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import { normalizeReviewTargets } from "@/lib/artifacts/artifact-review-target";
import { decodePublishDecisionIslandRef, encodePublishDecisionIslandRef, publishItemVersionsKey } from "@/lib/lifecycle/lifecycle-card-ref";

import type { ActorRoleHints } from "./auth-policy";
import {
  PUBLISH_DECISION_CARD_NONE,
  publishDecisionCardRows,
  PUBLISH_ROWS_MAX,
  publishRowKind,
  publishTargetsAt,
  type PublishDecisionCardAnswer,
  type PublishDecisionCardArtifactsRow,
  type PublishDecisionCardRow,
  type PublishDecisionCardState,
  type PublishDecisionDecideOutcome,
  type PublishItemVersions,
} from "./publish-decision-card";
import {
  PUBLISH_DECISION_ITEMS_NOT_SHOWN,
  PUBLISH_REVIEW_NOT_APPROVED,
  approvePublishDecision,
  approvePublishDecisionAsWidgetReader,
  declinePublishDecision,
  declinePublishDecisionAsWidgetReader,
  enforcePublishDecisionAccess,
  releasedPublishAwaitsResume,
  widgetReaderMayDecidePublish,
  type PublishApproveAnswer,
  type PublishDecisionAnswer,
} from "./publish-decision-actions";
import { readAllowedRunEnd, readLatestDecisionForRun } from "./publish-decision-store";
import { readShownItemVersionsFor } from "./publish-item-versions";
import { readAgentRunById, readAgentTemplateById, type AgentRunRecord } from "./store";

export { PUBLISH_DECISION_CARD_NONE, PUBLISH_DECISION_MAX_NOTE_LENGTH, PUBLISH_ROWS_MAX } from "./publish-decision-card";
export type {
  PublishDecisionCardAnswer,
  PublishDecisionCardRow,
  PublishDecisionCardState,
  PublishDecisionDecideOutcome,
} from "./publish-decision-card";

/** The verified actor a server entry hands in. Never supplied by a caller. */
export type PublishDecisionCardActor = {
  actor: PrimitiveActorContext;
  roleHints: ActorRoleHints;
  orgId?: string;
};

/** The card for a run already read through the access door. */
export async function publishDecisionCardStateForRun(
  run: AgentRunRecord,
  who: PublishDecisionCardActor,
): Promise<PublishDecisionCardState> {
  return cardStateForRun(run, who, () =>
    enforcePublishDecisionAccess({ runId: run.id, actorContext: who.actor, roleHints: who.roleHints }).then(
      () => true,
      () => false,
    ),
  );
}

/**
 * The card for a run the SITE WIDGET's broker route already read and bound to its session. The widget door's actor is
 * a human of source "a2a", which Publish and Do not publish refuse; "may decide" here asks the same run rights for that
 * reader (widgetReaderMayDecidePublish), so a run owner who holds them is not drawn restricted. It decides nothing.
 */
export async function publishDecisionCardStateForWidgetRun(
  run: AgentRunRecord,
  who: PublishDecisionCardActor,
): Promise<PublishDecisionCardState> {
  return cardStateForRun(run, who, () =>
    widgetReaderMayDecidePublish({ runId: run.id, actorContext: who.actor, roleHints: who.roleHints }),
  );
}

/**
 * The headers of one items row's items, as this reader may read them; null when nothing may be named. An item that was
 * deleted is not named, as its preview shows none of its content, so the names do not depend on whether the card is
 * answered. The headers name exactly the revisions the row's ref stands for (`versions`), or nothing.
 */
async function reviewedItemHeaders(input: string, versions: string, runId: string, decisionId: string, who: PublishDecisionCardActor) {
  const orgId = who.orgId ?? who.roleHints.actorOrganizationId;
  if (!orgId) return null;
  try {
    // Keep artifact reads off the static graph of the decision routes.
    const { readProvenPublishDecisionSubject } = await import("./publish-decision-island-subject");
    const actorCtx = { ...who, orgId };
    const subject = await readProvenPublishDecisionSubject({ runId, decisionId, input, versions, actorCtx });
    if (!subject) return null;
    const { readPinnedTargetHeaders } = await import("@/lib/lifecycle/lifecycle-target-headers");
    const { headers } = await readPinnedTargetHeaders(subject.targets, actorCtx, false);
    return headers?.length ? [...headers] : null;
  } catch {
    return null;
  }
}

async function cardStateForRun(
  run: AgentRunRecord,
  who: PublishDecisionCardActor,
  readMayDecide: () => Promise<boolean>,
): Promise<PublishDecisionCardState> {
  const decision = await readLatestDecisionForRun(run.id).catch(() => null);
  if (!decision || decision.status === "run_ended") return PUBLISH_DECISION_CARD_NONE;
  const template = await readAgentTemplateById(run.templateId).catch(() => null);
  if (!template) return PUBLISH_DECISION_CARD_NONE;
  const declared = decision.declaredRows ?? [];
  // An artifacts row (cinatra#4150 W4 C1b) carries the island ref for THIS row of THIS decision, never a target id: the
  // island reads the targets from the decision and proves each one was made by the run. A surfaced value that is not a
  // target list draws the row's "could not be shown" line rather than dropping it, so no one decides on a row that
  // vanished; so does a ref that cannot be minted. The address for a credential host is minted by its broker read.
  // cinatra#7468: the ref names the revisions the row stands for, read once here for this reader, after the access check
  // of each item: the headers and the frame draw exactly those, and the answer names them back. A read that fails moves
  // nothing.
  const versions: PublishItemVersions = declared.some((row) => publishRowKind(row) === "artifacts")
    ? await readShownItemVersionsFor(run.orgId, decision, who).catch(() => ({})) : {};
  const drawn = new Map<PublishDecisionCardRow, { input: string; versions: string }>();
  const rows = publishDecisionCardRows(declared, decision.surfacedValues, ({ input, label }, surfaced) => {
    const targets = normalizeReviewTargets(surfaced);
    const key = targets.ok ? publishItemVersionsKey(publishTargetsAt(targets.targets, versions)) : null;
    const ref = key === null ? null : encodePublishDecisionIslandRef({ runId: run.id, decisionId: decision.id, input, versions: key });
    const row: PublishDecisionCardArtifactsRow = { kind: "artifacts", label, ref, islandSrc: null, headers: null };
    if (key !== null) drawn.set(row, { input, versions: key });
    return row;
  });
  // Each items row names its items above their previews, as the review card does, before and after the answer.
  for (const [row, { input, versions: key }] of drawn) {
    if (row.kind === "artifacts" && row.ref !== null) row.headers = await reviewedItemHeaders(input, key, run.id, decision.id, who);
  }
  const common = {
    runId: run.id,
    agentName: template.name,
    rows,
  };
  // A settled card names its decider. A row with none recorded, or a name read that fails, draws nothing: never an
  // anonymous card, and never a decline reason the read could not attribute.
  const settled = async (draw: (deciderName: string | null) => PublishDecisionCardState) => {
    const decidedBy = decision.decidedBy;
    if (!decidedBy) return PUBLISH_DECISION_CARD_NONE;
    // Loaded at the read, never at module load: the settled-outcome helper imports the review gate store, and this
    // module is reached from the agents barrel (through the stepper panel's card), which the review gate store's own
    // import graph reaches back into. A static edge closes that loop at module load, so a test that mocks the store
    // with an async factory waits on itself forever (the whole unit suite stalled on it).
    const name = await import("@/lib/lifecycle/lifecycle-settled-outcome")
      .then(({ readDeciderName }) => readDeciderName(decidedBy))
      .catch(() => false as const);
    return name === false ? PUBLISH_DECISION_CARD_NONE : draw(name ?? null);
  };
  switch (decision.status) {
    case "parked": {
      // Only a HELD run is parked at this gate: pending_approval, or running when a hold wrote its row but not its move
      // (the statuses the publish-decision sweep treats as held). An ended run, and a retried run back in pending_input or queued, is parked
      // at no gate: its row closes as run_ended (at the retry's reset, or the sweep), and until then the read already
      // answers what that close will: no card. Nothing is written by this read.
      if (run.status !== "pending_approval" && run.status !== "running") return PUBLISH_DECISION_CARD_NONE;
      const mayDecide = await readMayDecide().catch(() => false);
      return { state: "pending", ...common, decisionId: decision.id, mayDecide };
    }
    case "released": {
      // How the run stands comes from one reading of its status, the attempt of this decision and its publishing calls,
      // never from the run read before: that run may have failed, or a retry may have begun, since. A decision whose
      // attempt is over, or a reading that faults, draws no card.
      const end = await readAllowedRunEnd(run.id, decision.id).catch(() => null);
      if (end === null) return PUBLISH_DECISION_CARD_NONE;
      if (end === "ended_unchanged") return settled((deciderName) => ({ state: "approved", ...common, deciderName, runEnded: true }));
      // Allowed, but the run did not go on: the resume failed (or stopped) between the release and its fence, and the
      // run still waits at this decision's pause (the run is still pending_approval at the pause generation the release
      // recorded; for a decision released by older code, the run row and the latest-task key both name its gate). That
      // is no settled Approved: the card keeps Allow, which resumes the run under a pause claim bound to that gate task
      // without a second decision (approvePublishDecision takes a released decision). A reading that cannot tell this
      // pause from a later one (an older release with no latest-task key, or a read that faults) draws no card: never
      // Approved, never Allow.
      const awaits = await releasedPublishAwaitsResume(run, decision).catch(() => null);
      if (awaits === null) return PUBLISH_DECISION_CARD_NONE;
      if (awaits) {
        const mayDecide = await readMayDecide().catch(() => false);
        return { state: "pending", ...common, decisionId: decision.id, mayDecide, resumeOnly: true };
      }
      return settled((deciderName) => ({ state: "approved", ...common, deciderName }));
    }
    case "declined":
      return settled((deciderName) => ({ state: "declined", ...common, deciderName, reason: decision.decisionNote }));
    case "expired":
      return { state: "expired", ...common };
    default:
      return PUBLISH_DECISION_CARD_NONE;
  }
}

/** THE READ, for one verified actor. The access door runs first. */
export async function resolvePublishDecisionCardStateForActor(input: {
  runId: string;
  who: PublishDecisionCardActor;
}): Promise<PublishDecisionCardState> {
  if (!input.runId) return PUBLISH_DECISION_CARD_NONE;
  const run = await readAgentRunById(input.runId, input.who.actor, input.who.roleHints).catch(() => null);
  if (!run) return PUBLISH_DECISION_CARD_NONE;
  return publishDecisionCardStateForRun(run, input.who);
}

/** A run waits at its publish card: for the first answer, or, once allowed, for Allow again (`allowAgain`). */
export type PublishStepWait = { allowAgain: boolean; mayDecide: boolean };

/**
 * Does this run wait at its publish card, and may this reader decide there? For the assistant of a prompt window
 * (cinatra#7458), on a run the caller already read through the access door. The conditions are the card's own
 * (`cardStateForRun`), with one difference: null says that the run does not wait there, and a reading that cannot tell
 * THROWS. The card draws nothing in both cases, but an assistant must not take a failed read for "does not wait".
 * `mayDecide` is the card's own: a check that fails is a no.
 */
export async function readPublishStepWait(run: AgentRunRecord, who: PublishDecisionCardActor): Promise<PublishStepWait | null> {
  const decision = await readLatestDecisionForRun(run.id);
  if (decision?.status === "parked") {
    if (run.status !== "pending_approval" && run.status !== "running") return null;
  } else if (decision?.status === "released") {
    const end = await readAllowedRunEnd(run.id, decision.id);
    if (end === "ended_unchanged") return null;
    const awaits = end === null ? null : await releasedPublishAwaitsResume(run, decision);
    if (awaits === null) throw new Error("Whether the run waits at its publish card cannot be told.");
    if (!awaits) return null;
  } else {
    return null;
  }
  const mayDecide = await enforcePublishDecisionAccess({ runId: run.id, actorContext: who.actor, roleHints: who.roleHints }).then(
    () => true,
    () => false,
  );
  return { allowAgain: decision.status === "released", mayDecide };
}

// ---------------------------------------------------------------------------
// THE CARD'S ANSWER (cinatra#4758): Allow and Do not allow, for one verified actor. No second approval core: Allow is
// approvePublishDecision and Do not allow is declinePublishDecision, the roads that check run.execute then
// run.approveHitl, write the one decision (who and when, and a decline's note) through the decision store's guarded
// write, and release the run to its publishing step or stop it. The site widget's answer takes the same two roads for
// the widget's reader. A late answer is "not_open". If the items could not be shown, Allow resumed nothing or the
// decision is still parked, the card reads again. Other refusals and faults are "failed".
// ---------------------------------------------------------------------------

/** A card's answer as sent: the run, the decision the card shows, the answer, the note (a decline's only) and, on an
 *  Allow, the refs of the artifacts rows the card showed (cinatra#7468). */
export type PublishDecisionCardDecideInput = {
  runId: string;
  decisionId: string;
  answer: PublishDecisionCardAnswer;
  note?: string | null;
  shown?: string[];
};

const isAnswer = (value: unknown): value is PublishDecisionCardAnswer => value === "approve" || value === "decline";

/** The revisions each shown frame stood for, by declared input. A ref of another run or decision names nothing. */
function shownVersionsOf(shown: readonly string[], runId: string, decisionId: string): Record<string, string> {
  const versions: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const ref of shown) {
    const named = decodePublishDecisionIslandRef(ref);
    if (named && named.runId === runId && named.decisionId === decisionId) {
      versions[named.input] = named.versions;
    }
  }
  return versions;
}

/** The input as the roads take it, or null for a shape the card never sends. */
function decideInputOf(input: PublishDecisionCardDecideInput): { runId: string; decisionId: string; answer: PublishDecisionCardAnswer; note: string | null; shown: string[] } | null {
  const { runId, decisionId, answer, note, shown } = (input ?? {}) as Partial<PublishDecisionCardDecideInput>;
  const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
  if (!isId(runId) || !isId(decisionId) || !isAnswer(answer)) return null;
  if (note !== undefined && note !== null && typeof note !== "string") return null;
  if (shown !== undefined && !(Array.isArray(shown) && shown.length <= PUBLISH_ROWS_MAX &&
      shown.every((ref) => typeof ref === "string" && ref.length <= 512))) return null;
  // Only a decline records a note; an empty or blank note is none. A note over the store's cap is refused by its write.
  return { runId, decisionId, answer, note: answer === "decline" && typeof note === "string" && note.trim().length > 0 ? note : null,
    shown: shown ?? [] };
}

function outcomeOf(answer: PublishDecisionAnswer | PublishApproveAnswer): PublishDecisionDecideOutcome {
  if (!answer.ok) {
    if (answer.code === PUBLISH_DECISION_ITEMS_NOT_SHOWN) return "reread";
    if (answer.code === PUBLISH_REVIEW_NOT_APPROVED) return "failed";
    // A decision that is still parked is not closed: another Allow holds the run's pause, or a sender that died and
    // whose hold has not run out, or the card's decision is not the newest any more. The card reads again.
    return answer.currentStatus === "parked" ? "reread" : "not_open";
  }
  return "resumed" in answer && !answer.resumed ? "reread" : "decided";
}

async function decideWith(
  input: PublishDecisionCardDecideInput,
  who: PublishDecisionCardActor,
  roads: { approve: typeof approvePublishDecision; decline: typeof declinePublishDecision },
): Promise<PublishDecisionDecideOutcome> {
  const parsed = decideInputOf(input);
  if (!parsed) return "failed";
  // The answer lands only on the decision the card showed (the roads' guarded write): never on a newer gate.
  const base = { runId: parsed.runId, decisionId: parsed.decisionId, actorContext: who.actor, roleHints: who.roleHints };
  const shownVersions = shownVersionsOf(parsed.shown, parsed.runId, parsed.decisionId);
  try {
    return outcomeOf(parsed.answer === "approve"
      ? await roads.approve(Object.keys(shownVersions).length > 0 ? { ...base, shownVersions } : base)
      : await roads.decline({ ...base, note: parsed.note }));
  } catch {
    return "failed";
  }
}

/** THE ANSWER, for one verified session actor (the run panel, the chat turn, the review page). */
export async function decidePublishDecisionCardForActor(input: PublishDecisionCardDecideInput, who: PublishDecisionCardActor): Promise<PublishDecisionDecideOutcome> {
  return decideWith(input, who, { approve: approvePublishDecision, decline: declinePublishDecision });
}

/** THE ANSWER, for the SITE WIDGET's reader, called only by the widget's decide route after it consumed the reader's
 *  credential under the decide grant and bound the run to that widget session. */
export async function decidePublishDecisionCardForWidgetReader(input: PublishDecisionCardDecideInput, who: PublishDecisionCardActor): Promise<PublishDecisionDecideOutcome> {
  return decideWith(input, who, { approve: approvePublishDecisionAsWidgetReader, decline: declinePublishDecisionAsWidgetReader });
}
