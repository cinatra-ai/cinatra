import "server-only";

// ---------------------------------------------------------------------------
// THE PUBLISH-DECISION ISLAND'S SUBJECT (cinatra#4150 W4 C1b): the agents-domain half of the island loader.
//
// "Which artifact revisions does this artifacts row of this publish card show this reader?" Answered from the run, its
// NEWEST decision (the one the card shows) and the template's declared rows, through the same access door the card's
// own read takes (publish-decision-card-core.ts). The targets come from the decision's surfaced values, which are frozen
// at park, so the reader sees the exact revisions the decision is about; they are NEVER taken from a caller.
//
// The subject read proves the row and, since cinatra#5203, its targets too: it asks `publishRowItemsShown` (the decision
// store), the same answer the release action asks before an Allow. The island loader (src/lib/lifecycle/
// publish-decision-island.ts) then checks the reader's organization, proves the targets again with
// `readRevisionsMadeByRun`, and prepares the proven set through the one review core, which applies the reader's own read
// access to each artifact.
//
// EVERY REFUSAL IS `null`, with no reason, and a read that throws is a refusal: the island draws one empty document for
// "you may not read this" and "there is nothing here".
// ---------------------------------------------------------------------------

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import type { ArtifactReviewTarget } from "@/lib/artifacts/artifact-review-target";

import type { ActorRoleHints } from "./auth-policy";
import { CARD_NOT_ANSWERED, cardItemsAdmittedByEarlierReviews } from "./declared-review-pause";
import { publishRowKind, REVIEWED_ITEMS_INPUT } from "./publish-decision-card";
import { publishCardRowsOf, publishRowItemsShown, readLatestDecisionForRun, readRevisionsMadeByRun } from "./publish-decision-store";
import { readAgentRunById, readAgentTemplateById } from "./store";

/** The proven row: the run's organization, whether the decision is settled, and the frozen targets (1 to 50). */
export type PublishDecisionIslandSubject = {
  runId: string;
  orgId: string;
  decided: boolean;
  targets: ArtifactReviewTarget[];
  /** The row relies on review approval because the run did not make every item. */
  itemsFrom?: "earlier-reviews";
};

const ID_MAX = 128;
const boundedId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= ID_MAX;

type Who = { actor: PrimitiveActorContext; roleHints?: ActorRoleHints };

/**
 * The card a reader may see on a run: the run access door ("read"), then the run's NEWEST decision, still a card (not
 * run_ended) of this run and its organization, and the rows that card declares. `null` for every refusal.
 */
async function openCardOfRun(runId: string, who: Who) {
  if (!boundedId(runId)) return null;
  // 1. The run access door, the card's own: a reader who may not read the run reaches nothing below.
  const run = await readAgentRunById(runId, who.actor, who.roleHints);
  if (!run || run.id !== runId || !boundedId(run.orgId)) return null;
  // 2. The decision the card shows: the run's NEWEST. An older decision, another run's, one the run left another way
  //    (run_ended) and one recorded for another organization draw nothing.
  const decision = await readLatestDecisionForRun(run.id);
  if (!decision || decision.runId !== run.id) return null;
  if (decision.status === "run_ended") return null;
  // A parked decision is a card only while its run is HELD (pending_approval, or running when a hold wrote its row
  // but not its move), the card's own rule: a run stopped, queued or back in pending_input is parked at no gate.
  if (decision.status === "parked" && run.status !== "pending_approval" && run.status !== "running") return null;
  if (decision.orgId !== null && decision.orgId !== run.orgId) return null;
  // 3. The declared rows. The rows the decision kept at its park are the card's rows; only a decision older than that
  //    record (declaredRows null) reads the template's current rows, as the card does.
  const template = await readAgentTemplateById(run.templateId);
  if (!template) return null;
  return { run: { id: run.id, orgId: run.orgId }, decision, declared: publishCardRowsOf(decision, template.publishRows) };
}

/** Prove the stored items for this reader and the named decision. */
export async function readPublishDecisionIslandSubject(input: {
  runId: string;
  decisionId: string;
  input: string;
  who: Who;
}): Promise<PublishDecisionIslandSubject | null> {
  try {
    if (!boundedId(input.runId) || !boundedId(input.decisionId) || !boundedId(input.input)) return null;
    const card = await openCardOfRun(input.runId, input.who);
    if (!card || card.decision.id !== input.decisionId) return null;
    const { run, decision, declared } = card;
    // 4.-5. Ask the same question as Allow. The review core checks the reader's access here.
    // Allow and the call check the releaser's access.
    const shown = await publishRowItemsShown({ run, decision, declared, input: input.input,
      elsewhere: (targets) => cardItemsAdmittedByEarlierReviews({ targets, runId: run.id, orgId: run.orgId, generation: decision.runGeneration,
        requiredReview: decision.releaseBasis ?? undefined,
        items: { releaser: CARD_NOT_ANSWERED, card: async () => ({ declared, surfacedValues: decision.surfacedValues }) } }) });
    if (!shown.shown) return null;
    return { runId: run.id, orgId: run.orgId, decided: decision.status !== "parked", targets: shown.targets,
      ...(shown.from === "earlier-reviews" ? { itemsFrom: "earlier-reviews" as const } : {}) };
  } catch {
    return null;
  }
}

/**
 * The subject proven for this reader as one set, before a title or a preview of it is disclosed. `null` for every
 * refusal:
 *   1. the row, through the card's own access door;
 *   2. the reader's organization is the run's;
 *   3. the run made every target, or the subject read just admitted them by review.
 */
export async function readProvenPublishDecisionSubject(
  args: { runId: string; decisionId: string; input: string; actorCtx: Who & { orgId: string } },
  ports: {
    readSubject: typeof readPublishDecisionIslandSubject;
    revisionsMadeByRun: (input: { orgId: string; runId: string; targets: readonly ArtifactReviewTarget[] }) => Promise<boolean>;
  } = { readSubject: readPublishDecisionIslandSubject, revisionsMadeByRun: readRevisionsMadeByRun },
): Promise<PublishDecisionIslandSubject | null> {
  try {
    const subject = await ports.readSubject({
      runId: args.runId,
      decisionId: args.decisionId,
      input: args.input,
      who: { actor: args.actorCtx.actor, roleHints: args.actorCtx.roleHints },
    });
    if (!subject || subject.runId !== args.runId || subject.targets.length === 0) return null;
    if (subject.orgId !== args.actorCtx.orgId) return null;
    if (subject.itemsFrom === "earlier-reviews") return subject;
    const { orgId, runId, targets } = subject;
    return (await ports.revisionsMadeByRun({ orgId, runId, targets })) === true ? subject : null;
  } catch {
    return null;
  }
}

/**
 * The artifacts rows of the card a reader may see on a run (cinatra#4738 round 2): the newest decision's id and the
 * input each of its artifacts rows reads, behind the same door and decision checks as the subject read. The sealed
 * byte and capture roads of a publish row carry only the row's subject key, so their serving path reads these to find
 * which row a key names, and then proves that row with `readPublishDecisionIslandSubject`. `null` for every refusal.
 */
export async function readPublishDecisionIslandRows(input: {
  runId: string;
  who: Who;
}): Promise<{ decisionId: string; inputs: string[] } | null> {
  try {
    const card = await openCardOfRun(input.runId, input.who);
    if (!card) return null;
    const inputs = card.declared.filter((r) => publishRowKind(r) === "artifacts").map((r) => r.input);
    if (Object.prototype.hasOwnProperty.call(card.decision.surfacedValues, REVIEWED_ITEMS_INPUT)) inputs.unshift(REVIEWED_ITEMS_INPUT);
    return { decisionId: card.decision.id, inputs };
  } catch {
    return null;
  }
}

// cinatra#5203: the revision read and the one "are the items shown?" answer live in the decision store, which the island
// and the release action (publish-decision-actions.ts) both import, so the card and the server ask the same function.
export {
  publishCardRowsOf,
  publishDecisionItemsShown,
  publishRowItemsShown,
  readRevisionsMadeByRun,
  type PublishRowItemsInput,
  type PublishRowItemsShown,
  type PublishRowNotShownReason,
} from "./publish-decision-store";
