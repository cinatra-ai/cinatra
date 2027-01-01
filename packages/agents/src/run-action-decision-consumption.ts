// ---------------------------------------------------------------------------
// The single-use consumption of a person's decision for a run's outward action
// (cinatra#3745).
//
// A run's step that sends or publishes on a person's behalf is held in front of
// that step by a publish decision (cinatra#4150): one row per (run, step, gate
// task) in agent_run_publish_decisions. The person's affirmative answer is the
// row's `released` status, stamped with the person who decided it. This module
// checks that decision against the run's action and uses it up exactly once:
//
//   - the run still runs under the proof's attempt, context and bound source;
//   - the step of the proof declares the action's tool in the run's bound graph
//     (a step that declares nothing binds no decision to an action: refused);
//   - the decision that covers the step is the one of the step's top-level
//     publishing ancestor in the run's bound graph (a publish decision is
//     recorded only for a top-level node that declares `publishes: true`; a
//     top-level step is its own ancestor). The ancestor is read from the bound
//     graph, never from the caller; no, or more than one, ancestor, or one that
//     does not publish, is refused; so is a step that declares
//     `metadata.cinatra.optional` or sits in a node that does (cinatra#6415);
//   - the decision of the call's own visit of that node, in the run's current
//     attempt, reads `released`, names the person who decided it and belongs to
//     the run's organization. A step entered twice in one attempt has one
//     decision per visit and signs the same proof on both, so the call names its
//     visit's decision (`publishDecisionId`, signed by the runtime beside the
//     proof) and only that decision is used. A call that names none is served
//     only when the node has exactly one decision in the attempt (a runtime that
//     signs no decision yet); with more than one it is refused;
//   - when the tool declares a subject (`outward.subject`: the input fields that carry the item it acts on and its
//     revision), the call's item and revision are among the items the released decision surfaced: the
//     `{artifactId, representationRevisionId}` lists under the decision's own artifacts rows, read by the review
//     target reader (`normalizeReviewTargets`, one malformed entry refuses the row). A tool without a subject (one
//     that takes free text) is bound to the decision only;
//   - no consumption of that decision exists; the insert of the consumption row
//     (its primary key is the decision's key) is the fence, so of two concurrent
//     consumptions exactly one commits;
//   - a call whose arguments the host filled from the decision (`perItem`, a tool that declares `outward.bind`,
//     cinatra#4860) uses up the pair (decision, item) instead: one call per item the card drew, each once. Its key is
//     the decision's key with the item's ids, in the same table (no other column); a decision used whole refuses every
//     per-item call, and a decision with one item used refuses a call that is not per item.
//
// Everything runs in ONE org-write-guarded transaction; the rows read are locked
// in the order run, binding, decision. The run row's FOR UPDATE lock, taken by
// the first statement, is also the fence against a NEW decision of the run: the
// park (insertParkedDecision) takes a KEY SHARE lock on the same run row inside
// its insert, which conflicts with FOR UPDATE and is held until the park
// commits. Under READ COMMITTED each later statement here reads a fresh
// snapshot, so a park that committed before the lock was granted is seen by the
// decision read, and a park still waiting commits only after this transaction.
// The decisions read cannot change until the consumption commits. Every refusal is a RunStepToolPolicyRefusal
// with a fixed code; a store failure is refused with a fixed code too and never
// passes its own text on.
//
// After a person retried a failed run, a call that names an item the same publishing
// node already used at the same version (`publishRevisionAt`) is refused, unless the
// application recorded that it refused the earlier call before the handler ran (cinatra#7272).
// ---------------------------------------------------------------------------
import { and, desc, eq, getTableColumns, inArray, isNull, lt, sql } from "drizzle-orm";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { OUTWARD_BELONGS_TO_ARGUMENT } from "@cinatra-ai/mcp-server/capability-plan";

import {
  RunStepToolPolicyRefusal,
  assertRunStepToolAllowed,
  parseRunStepToolPolicy,
  withRunActionPolicyTransaction,
  type RunActionPolicyTx,
} from "./agent-run-serde";
import {
  agentRunOutwardActionPolicies,
  agentRunPublishDecisions,
  agentRuns,
  artifactReviewActionConsumptions,
} from "./schema";
import { ATTEMPT_GENERATION, CURRENT_ATTEMPT, decisionRevisionsCurrent, decodeReleasedItems, decodeStoredPublishDecision, lockDecisionArtifacts, publishDecisionItemsShown, publishRowItemsRecorded, publishRowItemsShown, type PublishDecisionRow } from "./publish-decision-store";
import { cardItemsAdmittedByEarlierReviews } from "./declared-review-pause";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ArtifactReviewGateSeam } from "./artifact-review-gate-seam";
import { isHostPassthroughUrl } from "./artifact-binding";
import { findOptionalDeclarationOnPath, findPublishingAncestor, forEachRunStep, readStepDataEdges } from "./validate-oas-runtime-invariants";
import { agentBuilderPool, db } from "./db";
import { GATE_DRAFTS_TO_FILE, type PausedDrafts } from "./gate-keys-not-from-run-inputs";
import { PUBLISH_LIST_ROW_ITEMS_MAX, drawnPublishText, isDrawnPublishRecord, publishDecisionCardRows, publishRevisionAt, publishRowKind,
  type PublishListRowDeclaration, type PublishRowDeclaration } from "./publish-decision-card";
import { normalizeReviewTargets } from "@/lib/artifacts/artifact-review-target";

/** The tool that would act and the loaded extension version that owns it (the loaded identity's fields). */
export type RunActionToolIdentity = {
  readonly toolName: string;
  readonly packageName: string;
  readonly version: string;
  readonly installId: string;
  readonly digest: string;
};

/** The item and revision a call acts on, read from its arguments by the tool's declared subject fields. */
export type RunActionSubject = {
  readonly artifactId: string;
  readonly representationRevisionId: string;
};

export type ConsumeRunActionDecisionInput = {
  readonly orgId: string;
  readonly runId: string;
  readonly authority: OrgWriteAuthority;
  readonly proof: VerifiedExecutedRunSource;
  readonly action: RunActionToolIdentity;
  /** The call's item and revision when the tool declares a subject; absent or null when it declares none. */
  readonly subject?: RunActionSubject | null;
  /**
   * The decision of the call's own visit of the step (cinatra#3745): the id the
   * runtime signed beside the proof (`s3`), as the caller verified it. A step
   * entered twice in one attempt signs the same proof on both visits, and each
   * visit has its own decision; with this id the call can only use its own.
   * Absent for a call whose runtime signed no decision (see the rule below).
   */
  readonly publishDecisionId?: string;
  /**
   * cinatra#4860: the call's arguments were filled by the host from this decision (the tool declares `outward.bind`).
   * Set only by the host, for a call it filled. Such a call uses up the pair (decision, item), not the decision: one
   * call per drawn item. It requires the named decision and a subject.
   */
  readonly perItem?: boolean;
  /**
   * cinatra#5649: the host fills the text the call sends from the item's pinned revision (the tool declares
   * `outward.bind.revisionText`). Set only by the host, for a per-item call it filled so. In a run with no
   * review of its own, only such a call may act on an item the run did not make (one a person approved in an earlier
   * run). An item approved in the run's own review needs no such text (cinatra#4893, assertRowDrawn).
   */
  readonly contentFromRevision?: boolean;
  /**
   * cinatra#3745: the call is a flow step's own, without a model, of a tool declared `passthroughStep: "publishing"`,
   * with the arguments `readReviewedStepArguments` built from this decision. Set only by the host. The step lists the
   * tool by its own call in the bound flow (`data.tool`), and must be the publishing step itself.
   */
  readonly passthroughStep?: boolean;
};

export type RunActionDecisionConsumption = {
  /** The consumption row's key: the decision's kind and id. */
  readonly consumptionKey: string;
  readonly recordOutcome: () => Promise<void>;
  readonly decisionId: string;
  readonly decidedBy: string;
  /** The step that calls the tool (it declares the tool). */
  readonly stepId: string;
  /** The top-level publishing node whose decision covers the step (the step itself when it is that node). */
  readonly decisionNodeId: string;
  readonly action: RunActionToolIdentity;
};

/** The consumption key of a publish decision. The kind prefix keeps it apart from any other decision kind that the
 *  same table may key later. */
export const PUBLISH_DECISION_CONSUMPTION_PREFIX = "publish_decision:";

/** cinatra#4860: the separator of a per-item consumption key. A per-item key is the decision's key, this separator and
 *  the item's two ids as a JSON pair, so the ids cannot run into each other; every per-item key of a decision starts
 *  with the decision's key and this separator. A decision id is a store-made id and never holds the separator. */
export const PUBLISH_DECISION_ITEM_SEPARATOR = "/item/";

/** The consumption key of one drawn item of a publish decision (cinatra#4860). */
export function publishDecisionItemConsumptionKey(decisionId: string, subject: RunActionSubject): string {
  return `${PUBLISH_DECISION_CONSUMPTION_PREFIX}${decisionId}${PUBLISH_DECISION_ITEM_SEPARATOR}` +
    itemPair(subject);
}

function itemPair(subject: RunActionSubject): string {
  return JSON.stringify([subject.artifactId, subject.representationRevisionId]);
}

const IDENTITY_FIELDS = ["toolName", "packageName", "version", "installId", "digest"] as const;
const MAX_FIELD = 512;
const fieldValid = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD && !/[\u0000-\u001f\u007f]/.test(v);
const refuse = (code: string): never => { throw new RunStepToolPolicyRefusal(code); };

/** One frozen plain copy of the action identity, each field read once from an own data property. */
function readActionIdentity(value: unknown): RunActionToolIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("action_decision_input_invalid");
  const out: Record<string, string> = {};
  for (const key of IDENTITY_FIELDS) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !("value" in d) || !fieldValid(d.value)) return refuse("action_decision_input_invalid");
    out[key] = d.value;
  }
  return Object.freeze(out) as unknown as RunActionToolIdentity;
}

/** One frozen plain copy of the call's subject, or null when the tool declares none; refused when malformed. */
function readSubject(value: unknown): RunActionSubject | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return refuse("action_subject_invalid");
  const out: Record<string, string> = {};
  for (const key of ["artifactId", "representationRevisionId"] as const) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !("value" in d) || d.value === undefined || d.value === null) return refuse("action_subject_missing");
    if (!fieldValid(d.value)) return refuse("action_subject_invalid");
    out[key] = d.value;
  }
  return Object.freeze(out) as unknown as RunActionSubject;
}

/** The inputs of the decision's own artifacts rows (the rows it kept at its park) whose valid target list holds the
 *  subject; none when the decision surfaced no such item. A decision that kept no rows (an older row) surfaced no item
 *  this can prove, so nothing is among them. */
function rowsReleasingSubject(decision: PublishDecisionRow, subject: RunActionSubject): string[] {
  const rows = decision.declaredRows;
  const inputs: string[] = [];
  if (!Array.isArray(rows)) return inputs;
  const surfaced = decision.surfacedValues;
  for (const row of rows) {
    if (publishRowKind(row) !== "artifacts") continue;
    if (!Object.prototype.hasOwnProperty.call(surfaced, row.input)) continue;
    const targets = normalizeReviewTargets(surfaced[row.input]);
    if (!targets.ok) continue;
    if (targets.targets.some((t) => t.artifactId === subject.artifactId &&
        t.representationRevisionId === subject.representationRevisionId)) inputs.push(row.input);
  }
  return inputs;
}

/** The top-level publishing node of the bound graph whose decision covers the step; refused when there is none, more
 *  than one, or it declares no publication, and when the step declares `metadata.cinatra.optional` or sits inside a node
 *  that does (cinatra#6415: a step that acts outward is never one a run may carry on past when it fails; the compile
 *  refuses such a flow, and this is the call's own refusal of a bound graph that still holds one). */
export function readDecisionNode(source: string, stepId: string): string {
  let document: unknown;
  try { document = JSON.parse(source); } catch { return refuse("action_decision_node_unresolved"); }
  const ancestor = findPublishingAncestor(document, stepId);
  if (ancestor.kind === "ambiguous") return refuse("action_decision_node_ambiguous");
  if (ancestor.kind === "not_publishing") return refuse("action_decision_node_not_publishing");
  if (ancestor.kind !== "resolved" || !fieldValid(ancestor.nodeId)) return refuse("action_decision_node_unresolved");
  if (findOptionalDeclarationOnPath(document, stepId).kind === "declared") return refuse("action_decision_node_not_publishing");
  return ancestor.nodeId;
}

/** The item and the revision its call sends (`publishRevisionAt`), as key text. Both sides of the comparison below use it:
 *  a corrected item is the same item only when the corrected revision is the one that was sent. */
const sentItemPair = (item: RunActionSubject, released: PublishDecisionRow["releasedItems"]): string =>
  itemPair({ artifactId: item.artifactId, representationRevisionId: publishRevisionAt(item.representationRevisionId, released) });

/** The item and revision a recorded use named; null when the call named none. */
function usedItem(identity: unknown): RunActionSubject | null {
  const subject = isRecord(identity) ? ownValue(identity, "subject") : null;
  if (!isRecord(subject)) return null;
  const { artifactId, representationRevisionId } = subject;
  return typeof artifactId === "string" && typeof representationRevisionId === "string"
    ? { artifactId, representationRevisionId } : null;
}

/**
 * The items this publishing node used before a person retried the failed run, each at the revision that was sent
 * (`sentItemPair`, cinatra#7272). Only a use that named its item and revision counts, and not one the application refused
 * before the handler ran. A use records the revision its decision recorded; what the card had corrected it to stands in
 * that decision's release. The retry stamps every release that had no generation, so one without it belongs to the
 * current attempt.
 */
async function itemsUsedBeforeRetry(reader: ItemsUsedReader, input: { orgId: string; runId: string; nodeId: string;
  runGeneration: number }): Promise<Set<string>> {
  const items = new Set<string>();
  if (input.runGeneration < 1) return items; // The run was never retried.
  const c = artifactReviewActionConsumptions;
  const d = agentRunPublishDecisions;
  const releases = (await reader.select({ id: d.id, releasedItems: d.releasedItems }).from(d)
    .where(and(eq(d.runId, input.runId), eq(d.nodeId, input.nodeId), lt(d.runGeneration, input.runGeneration))))
    .map((release) => ({ key: PUBLISH_DECISION_CONSUMPTION_PREFIX + release.id, released: decodeReleasedItems(release.releasedItems) }));
  const uses = await reader.select({ gateId: c.gateId, outcome: c.outcome, toolIdentity: c.toolIdentity })
    .from(c).where(and(eq(c.runId, input.runId), eq(c.orgId, input.orgId)));
  for (const { gateId, outcome, toolIdentity } of uses) {
    const item = outcome === "refused_before_run" ? null : usedItem(toolIdentity);
    const release = item && releases.find(({ key }) => gateId === key || gateId.startsWith(key + PUBLISH_DECISION_ITEM_SEPARATOR));
    if (item && release) items.add(sentItemPair(item, release.released));
  }
  return items;
}

/**
 * The call's own decision, read and checked inside the caller's guarded transaction: the run still runs under the
 * proof's attempt, context and bound source; the proof's step declares the tool; the decision node is the step's
 * top-level publishing ancestor; the decision is the one the call names (`bound`), else the node's only one, in the run's
 * current attempt; it reads released, names the person who decided it and belongs to the run's organization. The rows
 * read are locked in the order run, binding, decision. Throws the refusals `consumeRunActionDecision` documents for these
 * checks, and refuses with `action_run_source_stale` once the run's attempt is past its deadline. With
 * `passthroughStep` (cinatra#3745) the step declares the tool by its own call instead of a tool list, and must be the
 * publishing node itself (`passthrough_step_not_publishing`). One function for the consumption and for the two reads
 * below (cinatra#4860, cinatra#3745), so they never differ.
 */
async function readCallDecision(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  proof: VerifiedExecutedRunSource; toolName: string; bound: string | undefined; passthroughStep?: boolean }):
  Promise<{ decision: PublishDecisionRow; decisionNodeId: string; runGeneration: number; source: string }> {
  const { orgId, runId, proof: p, toolName, bound } = input;
  // cinatra#6224: the run's authority was made while its attempt was live, and it does not expire with the attempt. So
  // the locked read takes the run only while the attempt's deadline is still ahead, by the database's own clock (the
  // clock that wrote the deadline): a call made after it finds no run and uses nothing up.
  const [run] = await tx.select().from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId), sql`${agentRuns.executionDeadlineAt} > now()`))
    .for("update");
  if (!run || run.id !== runId || run.orgId !== orgId || run.status !== "running" || !run.executionAttemptId ||
      run.executionAttemptId !== p.executionAttemptId || run.a2aContextId !== p.contextId) {
    refuse("action_run_source_stale");
  }
  const [binding] = await tx.select().from(agentRunOutwardActionPolicies)
    .where(and(eq(agentRunOutwardActionPolicies.runId, runId), eq(agentRunOutwardActionPolicies.orgId, orgId)))
    .for("update");
  if (!binding || binding.runId !== runId || binding.orgId !== orgId ||
      binding.executionAttemptId !== run.executionAttemptId) refuse("action_run_source_stale");
  const policy = parseRunStepToolPolicy(binding.policy);
  if (policy.contextId !== p.contextId || policy.sourceSha256 !== p.sourceSha256 ||
      policy.executedSourceSha256 !== p.executedSourceSha256 ||
      policy.declarationSourceSha256 !== p.declarationSourceSha256) refuse("action_run_source_stale");
  const reading = assertRunStepToolAllowed({ policy, contextId: p.contextId,
    executedSourceSha256: p.executedSourceSha256, stepId: p.stepId, toolName });
  if (input.passthroughStep === true) assertPassthroughStepTool(policy.source, p.stepId, toolName);
  else if (reading.kind !== "declared") refuse("action_decision_step_undeclared");
  const decisionNodeId = readDecisionNode(policy.source, p.stepId);
  if (input.passthroughStep === true && decisionNodeId !== p.stepId) refuse("passthrough_step_not_publishing");

  // Every decision of exactly that node in the run's current attempt, newest first as the database orders them: the
  // store's own current-attempt predicate (a row with no generation, written by an older node, is current until a
  // reset stamps it) and the store's order (created_at, then id, both descending), at the database's full timestamp
  // precision. All of them are locked.
  const rows = (await tx.select().from(agentRunPublishDecisions)
    .where(and(eq(agentRunPublishDecisions.runId, runId), eq(agentRunPublishDecisions.nodeId, decisionNodeId),
      isNull(agentRunPublishDecisions.heldCallsLeg), CURRENT_ATTEMPT))
    .orderBy(desc(agentRunPublishDecisions.createdAt), desc(agentRunPublishDecisions.id))
    .for("update")).filter((r) => r.runId === runId && r.nodeId === decisionNodeId);
  // The decision of the call's own visit: the one it names, else the node's only one. A named decision that is not
  // one of these rows (another run, step or attempt, or none at all) is a mismatch. With no name and more than one
  // decision the call's visit cannot be told, whatever their statuses are, so it is refused before any status is
  // read: the status answers below are given only for a decision that is not ambiguous.
  let stored: (typeof rows)[number];
  if (bound !== undefined) {
    const named = rows.find((r) => r.id === bound);
    if (!named) return refuse("action_decision_binding_mismatch");
    stored = named;
  } else {
    if (rows.length === 0) return refuse("action_person_decision_missing");
    if (rows.length > 1) return refuse("action_decision_binding_missing");
    stored = rows[0]!;
  }
  // The locked row is read through the store's own decoder: a row the store cannot read (an unknown status,
  // unreadable surfaced values or declared rows) is refused with a fixed code and none of its stored text.
  let decision: PublishDecisionRow;
  try {
    decision = decodeStoredPublishDecision(stored);
  } catch {
    return refuse("action_person_decision_invalid");
  }
  if (decision.status === "parked") refuse("action_person_decision_open");
  if (decision.status !== "released") refuse("action_person_decision_not_affirmative");
  if (decision.orgId !== orgId || !fieldValid(decision.decidedBy) || !(decision.decidedAt instanceof Date) ||
      !Number.isFinite(decision.decidedAt.getTime()) || !fieldValid(decision.id)) {
    refuse("action_person_decision_invalid");
  }
  return { decision, decisionNodeId, runGeneration: run!.resetGeneration ?? 0, source: policy.source };
}

/**
 * Check the person's recorded, affirmative decision for exactly this run, step and action, and record its single
 * consumption, in one transaction. Returns the consumption; throws a RunStepToolPolicyRefusal otherwise:
 *
 *   - `action_decision_input_invalid`: a missing or malformed run, organization, proof or action;
 *   - `action_run_source_stale`: the run is not running under the proof's attempt, context and bound source;
 *   - `step_tool_not_declared` / `action_decision_step_undeclared`: the step does not declare the action's tool, or
 *     declares no tools at all (so no decision of it can name an action);
 *   - `action_decision_node_unresolved` / `action_decision_node_ambiguous` / `action_decision_node_not_publishing`: no
 *     top-level node of the bound graph holds the step, more than one does, or the one that does declares no publication
 *     (the last code also answers a step that declares `metadata.cinatra.optional`, or sits in a node that does);
 *   - `action_person_decision_missing`: the call names no decision, and that node has none in the run's current attempt;
 *   - `action_decision_binding_mismatch`: the call names a decision (`publishDecisionId`) that is not one of this run
 *     and node in the run's current attempt (also when the node has none);
 *   - `action_decision_binding_missing`: the call names no decision, and the node has more than one decision in the
 *     run's current attempt, whatever their statuses, so which visit it belongs to cannot be told (a call that names
 *     none is served only when the node has exactly one: a runtime that signs no decision yet);
 *   The answers below are given only for the call's own decision: the named one, or the node's only one.
 *   - `action_person_decision_open`: that decision still waits for a person;
 *   - `action_person_decision_not_affirmative`: it was declined, expired or ended with the run;
 *   - `action_person_decision_invalid`: the store cannot read the row, or it reads released but names no person, or
 *     another organization;
 *   - `action_subject_missing` / `action_subject_invalid`: the tool declares a subject and the call's item or revision
 *     is absent or not a string;
 *   - `action_subject_not_released`: the call's item and revision are not among the items the released decision
 *     surfaced;
 *   - `action_bound_item_not_drawn`: the card does not show that item any more (`publishRowItemsShown`, cinatra#4893);
 *   - `action_already_used_in_run`: before a retry of the failed run, this node used the item at the revision this call
 *     would send (the corrected one, where the card released a correction);
 *   - `action_person_decision_already_consumed`: it was used before (by this or any other action); for a call that
 *     is not per item, also when any of its items was used by a per-item call; for a per-item call, when the whole
 *     decision was used by a call that is not per item;
 *   - per-item calls only (cinatra#4860, `perItem`): `action_bound_decision_missing` (the call names no decision),
 *     `action_subject_missing` (no subject), the drawn-item refusals of `readBoundRunActionValues`
 *     (`action_subject_not_released`, `action_bound_item_duplicate`, `action_bound_item_not_drawn`), and
 *     `action_bound_item_already_consumed`: this item of this decision was used before;
 *   - `action_person_decision_unavailable`: a store failure.
 *
 * Two consumptions of one run never interleave: both lock the run row FOR UPDATE first (`readCallDecision`), so the
 * second reads the first's committed consumption rows (READ COMMITTED). The primary key of the consumption row is a
 * second fence for the same key. A consumption stays used under its own decision for every outcome.
 * After a retry, a recorded refusal before the handler ran permits another call for the same item under a new decision.
 */
export async function consumeRunActionDecision(input: ConsumeRunActionDecisionInput): Promise<RunActionDecisionConsumption> {
  const orgId = input?.orgId;
  const runId = input?.runId;
  if (!fieldValid(orgId) || !fieldValid(runId) || !input.authority) refuse("action_decision_input_invalid");
  const authority = input.authority;
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (!proof) refuse("action_decision_input_invalid");
  const action = readActionIdentity(input.action);
  const subject = readSubject(input.subject);
  const bound = input.publishDecisionId;
  if (bound !== undefined && !fieldValid(bound)) refuse("action_decision_input_invalid");
  const perItem = input.perItem === true;
  if (perItem && bound === undefined) refuse("action_bound_decision_missing");
  if (perItem && !subject) refuse("action_subject_missing");
  const passthroughStep = input.passthroughStep === true;
  if (passthroughStep && (perItem || bound === undefined)) refuse("action_decision_input_invalid");
  const p = proof as VerifiedExecutedRunSource;
  try {
    return await withRunActionPolicyTransaction({ orgId, runId, authority, capability: "content.write" }, async (tx) => {
      const { decision, decisionNodeId, runGeneration } = await readCallDecision(tx, { orgId, runId, proof: p,
        toolName: action.toolName, bound, passthroughStep });
      await lockDecisionArtifacts(tx, decision);
      // The call acts on the item and revision the person released, compared under the decision row's lock, in the
      // transaction that marks the decision used: a refusal here consumes nothing. A per-item call's item must be one
      // the card drew (the fill's own check, asked again here, in the transaction that uses the item up).
      const fromRevision = perItem && input.contentFromRevision === true;
      if (perItem) {
        await assertBoundItemDrawn(tx, { orgId, runId, decision, subject: subject as RunActionSubject, runGeneration, fromRevision });
      }
      const releasing = perItem || !subject ? [] : rowsReleasingSubject(decision, subject);
      if (!perItem && subject && releasing.length === 0) refuse("action_subject_not_released");
      if (!fromRevision) assertNotReleasedOnEarlierReviews(decision);
      if (!subject) {
        if (!(await decisionRevisionsCurrent(orgId, decision, tx))) refuse("action_bound_item_not_drawn");
      } else {
        // A named whole-decision call must still be able to show its item in every row releasing it.
        for (const rowInput of releasing) {
          await assertRowDrawn(tx, { orgId, runId, decision, subject, rowInput, runGeneration, fromRevision });
        }
      }
      // The decision's own key, and for a per-item call the item's key. Every consumption row of this decision is a row
      // of this run, so the run's rows are read and compared by key: the whole decision used, or one of its items.
      const decisionKey = `${PUBLISH_DECISION_CONSUMPTION_PREFIX}${decision.id}`;
      const consumptionKey = perItem ? publishDecisionItemConsumptionKey(decision.id, subject as RunActionSubject) : decisionKey;
      const c = artifactReviewActionConsumptions;
      const used = (await tx.select({ gateId: c.gateId }).from(c).where(eq(c.runId, runId))).map((u) => u.gateId);
      if (used.includes(decisionKey)) refuse("action_person_decision_already_consumed");
      if (perItem) {
        if (used.includes(consumptionKey)) refuse("action_bound_item_already_consumed");
      } else if (used.some((key) => typeof key === "string" && key.startsWith(decisionKey + PUBLISH_DECISION_ITEM_SEPARATOR))) {
        refuse("action_person_decision_already_consumed");
      }
      if (subject && (await itemsUsedBeforeRetry(tx, { orgId, runId, nodeId: decision.nodeId, runGeneration }))
        .has(sentItemPair(subject, decision.releasedItems))) {
        refuse("action_already_used_in_run");
      }
      const inserted = await tx.insert(artifactReviewActionConsumptions).values({
        gateId: consumptionKey, runId, orgId, stepId: p.stepId,
        // A plain copy: the frozen identity is stored as its fields, never as the object. The step column holds the
        // tool step; the node whose decision is used up is recorded beside the identity.
        toolIdentity: { ...action, decisionNodeId, ...(subject ? { subject: { ...subject } } : {}),
          ...(perItem ? { perItem: true } : {}), ...(passthroughStep ? { passthroughStep: true } : {}) }, executedSourceSha256: p.executedSourceSha256,
      }).onConflictDoNothing().returning({ gateId: artifactReviewActionConsumptions.gateId });
      if (inserted.length !== 1 || inserted[0]!.gateId !== consumptionKey) {
        refuse(perItem ? "action_bound_item_already_consumed" : "action_person_decision_already_consumed");
      }
      // Capture only the trusted write coordinates. The handler runs outside
      // both transactions and cannot choose which consumption to settle.
      const recordOutcome = async () => {
        await withRunActionPolicyTransaction({ orgId, runId, authority, capability: "content.write" }, async (writer) => {
          const updated = await writer.update(artifactReviewActionConsumptions).set({ outcome: "refused_before_run" }).where(and(
            eq(c.gateId, consumptionKey), eq(c.runId, runId), eq(c.orgId, orgId), isNull(c.outcome),
          )).returning({ gateId: c.gateId });
          if (updated.length !== 1) throw new Error("publish_outcome_not_recorded");
        });
      };
      return Object.freeze({ consumptionKey, recordOutcome, decisionId: decision.id, decidedBy: decision.decidedBy as string,
        stepId: p.stepId, decisionNodeId, action });
    });
  } catch (err) {
    if (err instanceof RunStepToolPolicyRefusal) throw err;
    // Fail closed with a fixed code: an org-write refusal or a store error never passes its text on.
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}

// ---------------------------------------------------------------------------
// The values a bound outward call takes from the released decision (cinatra#4860).
//
// A tool that declares `outward.bind` takes from the model only its item and revision; the host fills its other
// arguments from what the person released. Each fromRow value is a value the publish card DRAWS to the person: a text
// row's value, or one column of a list row taken at the item's position in the artifacts row that holds the item, from
// a record whose declared `key` field holds that item's artifact id (else refused, `action_bound_record_not_item`). A
// member of an entry the card does not draw (an artifacts row's entry, a list column the row does not declare) is never
// a source. The text is the card's own drawn form (`drawnPublishText`); every other value is refused, never converted.
// ---------------------------------------------------------------------------

/** One bound source as the tool declared it: a declared row's input, and for a list row the column's field and the
 *  `key`, the record field that holds the item's artifact id. */
export type RunActionBoundRowSource = { readonly input: string; readonly field?: string; readonly key?: string };

export type ReadBoundRunActionValuesInput = {
  readonly orgId: string;
  readonly runId: string;
  readonly authority: OrgWriteAuthority;
  readonly proof: VerifiedExecutedRunSource;
  /** The bound tool's name: the proof's step must declare it. */
  readonly toolName: string;
  /** The decision the call's frame names (required: a bound call never falls back to the node's only decision). */
  readonly publishDecisionId: string | undefined;
  /** The call's item and revision. */
  readonly subject: RunActionSubject;
  /** The tool argument each drawn value goes to, and its source. */
  readonly fromRow: Readonly<Record<string, RunActionBoundRowSource>>;
  readonly belongsTo?: { readonly input: string };
};

/** cinatra#5649: how the host fills the call. `contentFromRevision`: the text the call sends is read from the item's
 *  pinned revision (`bind.revisionText`); see ConsumeRunActionDecisionInput.contentFromRevision.
 *  `onContentRevision` (cinatra#7468): told which revision of the item that text is read from: the one the card showed
 *  when the Allow was given (a person's correction), else the recorded one. */
export type ReadBoundRunActionValuesOptions = {
  readonly contentFromRevision?: boolean;
  readonly onContentRevision?: (representationRevisionId: string) => void;
};

const ownValue = (o: object, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined;

/** One frozen plain copy of the declared sources, each an `{input}`, `{input, field}` or `{input, field, key}` of valid
 *  names (a key only beside a field). A list source without a key is refused where its row is read. */
function readBoundSources(value: unknown): Array<[string, RunActionBoundRowSource]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("action_decision_input_invalid");
  const out: Array<[string, RunActionBoundRowSource]> = [];
  const optional = (d: PropertyDescriptor | undefined): boolean =>
    !d || ("value" in d && (d.value === undefined || fieldValid(d.value)));
  for (const name of Object.keys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, name);
    const source = d && "value" in d ? d.value : undefined;
    if (!fieldValid(name) || !source || typeof source !== "object") return refuse("action_decision_input_invalid");
    const input = Object.getOwnPropertyDescriptor(source, "input");
    const field = Object.getOwnPropertyDescriptor(source, "field");
    const key = Object.getOwnPropertyDescriptor(source, "key");
    if (!input || !("value" in input) || !fieldValid(input.value)) return refuse("action_decision_input_invalid");
    if (!optional(field) || !optional(key)) return refuse("action_decision_input_invalid");
    if (key?.value !== undefined && field?.value === undefined) return refuse("action_decision_input_invalid");
    out.push([name, Object.freeze(field?.value === undefined ? { input: input.value }
      : key?.value === undefined ? { input: input.value, field: field.value }
        : { input: input.value, field: field.value, key: key.value })]);
  }
  return out;
}

/** Where the item stands in the decision's artifacts rows: its position in the one row that holds it, that row's
 *  length, and that row's input (the row the card's items answer, `publishRowItemsShown`, is asked about). Refused when
 *  no row holds it, when it is an entry twice (in one row or in two), and when the row that holds it has two entries
 *  with the same ids, since a list row's position would then be ambiguous. */
function locateBoundItem(rows: readonly PublishRowDeclaration[], surfaced: Record<string, unknown>,
  subject: RunActionSubject): { index: number; length: number; input: string } {
  let found: { index: number; length: number; input: string } | null = null;
  let matches = 0;
  let duplicated = false;
  for (const row of rows) {
    if (publishRowKind(row) !== "artifacts" || !Object.prototype.hasOwnProperty.call(surfaced, row.input)) continue;
    const raw = surfaced[row.input];
    const targets = normalizeReviewTargets(raw);
    if (!targets.ok || !Array.isArray(raw)) continue;
    raw.forEach((entry, index) => {
      const target = entry as { artifactId: string; representationRevisionId: string };
      if (target.artifactId !== subject.artifactId || target.representationRevisionId !== subject.representationRevisionId) return;
      matches += 1;
      if (targets.targets.length !== raw.length) duplicated = true;
      found = { index, length: raw.length, input: row.input };
    });
  }
  if (matches === 0 || found === null) return refuse("action_subject_not_released");
  if (matches > 1 || duplicated) return refuse("action_bound_item_duplicate");
  return found;
}

/** The drawn text of one surfaced value, or the refusal: absent or empty (the card draws nothing) or not drawable. */
function drawnValue(raw: unknown): string {
  if (raw === undefined || raw === null) return refuse("action_bound_source_missing");
  const text = drawnPublishText(raw);
  if (text === null) return refuse("action_bound_value_not_text");
  if (text.trim().length === 0) return refuse("action_bound_source_missing");
  return text;
}

/**
 * The bound values of a released decision, by tool argument (pure; exported for the read below). Throws:
 *   - `action_subject_not_released` / `action_bound_item_duplicate`: see `locateBoundItem`;
 *   - `action_bound_source_missing`: no declared row over the source's input, the surfaced value is absent, or the drawn
 *     value is empty;
 *   - `action_bound_source_ambiguous`: two declared rows over the source's input;
 *   - `action_bound_source_not_drawn`: the row is an artifacts row, a text row named with a field, a list row named
 *     without one, or a list row that does not declare the field as a column;
 *   - `action_bound_list_mismatch`: the list row's value is not a list of records of the artifacts row's length, or the
 *     item's position is past the records the card draws;
 *   - `action_bound_record_not_item`: the list source names no `key`, or the record at the item's position has no own
 *     value at `key` equal to the item's artifact id (missing, not a string, blank or another item's id);
 *   - `action_bound_value_not_text`: the card cannot draw the value as text, or a present reference is not a string.
 */
export function boundRunActionRowValues(decision: Pick<PublishDecisionRow, "declaredRows" | "surfacedValues">,
  subject: RunActionSubject, fromRow: Readonly<Record<string, RunActionBoundRowSource>>,
  belongsTo?: ReadBoundRunActionValuesInput["belongsTo"]): Readonly<Record<string, string>> {
  const rows = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const surfaced = decision.surfacedValues;
  const item = locateBoundItem(rows, surfaced, subject);
  const sources = readBoundSources(fromRow);
  const values: Record<string, string> = Object.create(null);
  // The card omits this reference. The run stored it with the decision when it stopped, before the person decided.
  if (belongsTo !== undefined) {
    if (!belongsTo || typeof belongsTo !== "object" || Object.hasOwn(fromRow, OUTWARD_BELONGS_TO_ARGUMENT)) {
      return refuse("action_decision_input_invalid");
    }
    const proto = Object.getPrototypeOf(belongsTo);
    const input = Object.getOwnPropertyDescriptor(belongsTo, "input");
    if ((proto !== null && proto !== Object.prototype) || Reflect.ownKeys(belongsTo).length !== 1 ||
        !input?.enumerable || !("value" in input) || !fieldValid(input.value)) {
      return refuse("action_decision_input_invalid");
    }
    const raw = ownValue(surfaced, input.value);
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== "string") return refuse("action_bound_value_not_text");
      if (raw.trim()) values[OUTWARD_BELONGS_TO_ARGUMENT] = raw;
    }
  }
  for (const [argumentName, source] of sources) {
    const over = rows.filter((row) => row.input === source.input);
    if (over.length === 0) refuse("action_bound_source_missing");
    if (over.length > 1) refuse("action_bound_source_ambiguous");
    const row = over[0]!;
    const kind = publishRowKind(row);
    if (kind === "text" && source.field === undefined) {
      values[argumentName] = drawnValue(ownValue(surfaced, row.input));
      continue;
    }
    if (kind !== "list" || source.field === undefined ||
        !(row as PublishListRowDeclaration).columns.some((column) => column.field === source.field)) {
      return refuse("action_bound_source_not_drawn");
    }
    const list = ownValue(surfaced, row.input);
    if (list === undefined || list === null) return refuse("action_bound_source_missing");
    // Every entry a record, so the item's position is the record the card draws at that position.
    if (!Array.isArray(list) || !list.every(isDrawnPublishRecord) || list.length !== item.length ||
        item.index >= PUBLISH_LIST_ROW_ITEMS_MAX) {
      return refuse("action_bound_list_mismatch");
    }
    // The record at the item's position must name the item itself: same position AND its key value is the item's
    // artifact id (the one locateBoundItem found in the artifacts row). No search for the key, so a list built in
    // another order than the items is refused, never paired again; a source without a key is never paired by position.
    const record = list[item.index] as object;
    if (source.key === undefined || ownValue(record, source.key) !== subject.artifactId) {
      return refuse("action_bound_record_not_item");
    }
    values[argumentName] = drawnValue(ownValue(record, source.field));
  }
  return Object.freeze(values);
}

/**
 * Read the bound values of a call of a bound outward tool: the decision the call's frame names, checked by the
 * consumption's own checks (`readCallDecision`) inside one guarded transaction, then `boundRunActionRowValues`. It
 * consumes nothing: the call's consumption afterwards is unchanged. Throws `action_bound_decision_missing` when the
 * frame names no decision, `action_bound_item_not_drawn` when `publishRowItemsShown` answers that the card does
 * not show the items of the item's row (for any of its reasons), `action_decision_input_invalid` / `action_subject_missing` / `action_subject_invalid` for a
 * malformed input, every refusal of `readCallDecision` and `boundRunActionRowValues`, and
 * `action_person_decision_unavailable` for a store failure.
 */
export async function readBoundRunActionValues(input: ReadBoundRunActionValuesInput,
  options?: ReadBoundRunActionValuesOptions): Promise<Readonly<Record<string, string>>> {
  const orgId = input?.orgId;
  const runId = input?.runId;
  if (!fieldValid(orgId) || !fieldValid(runId) || !input.authority || !fieldValid(input.toolName)) {
    refuse("action_decision_input_invalid");
  }
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (!proof) refuse("action_decision_input_invalid");
  const bound = input.publishDecisionId;
  if (bound === undefined || bound === null) refuse("action_bound_decision_missing");
  if (!fieldValid(bound)) refuse("action_decision_input_invalid");
  const subject = readSubject(input.subject);
  if (!subject) return refuse("action_subject_missing");
  const fromRow = Object.fromEntries(readBoundSources(input.fromRow));
  try {
    return await withRunActionPolicyTransaction({ orgId, runId, authority: input.authority, capability: "content.write" }, async (tx) => {
      const { decision, runGeneration } = await readCallDecision(tx, { orgId, runId, proof: proof as VerifiedExecutedRunSource,
        toolName: input.toolName, bound: bound as string });
      const fromRevision = options?.contentFromRevision === true;
      await assertBoundItemDrawn(tx, { orgId, runId, decision, subject, runGeneration, fromRevision });
      if (!fromRevision) assertNotReleasedOnEarlierReviews(decision);
      else {
        // cinatra#7468: the call keeps naming the recorded revision; the text it sends is of the released one.
        options?.onContentRevision?.(publishRevisionAt(subject.representationRevisionId, decision.releasedItems));
      }
      const source = Object.getOwnPropertyDescriptor(input, OUTWARD_BELONGS_TO_ARGUMENT);
      if (source && (!source.enumerable || !("value" in source) || source.value === undefined)) {
        return refuse("action_decision_input_invalid");
      }
      return boundRunActionRowValues(decision, subject, fromRow, source?.value);
    });
  } catch (err) {
    if (err instanceof RunStepToolPolicyRefusal) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}

// The call a flow step makes of a connector's tool without a model, read from the run's bound flow (cinatra#3745).
//
// A connector declares which of its tools such a step may call (`passthroughStep`, "read" or "publishing"). The flow
// says which step calls which tool: the step's own `data.tool`, written as a fixed text. Everything here is read from
// the flow the run was dispatched with (its bound source), never from the request.
//
// For a publishing call this module also answers what may be sent. The card in front of the step froze the values that
// the flow hands to the step (the decision's surfaced values). The step's `data.input` says how the flow turns those
// values into the tool's arguments. So the host builds the arguments again from these two and compares them with the
// ones that came in: a step can send only what its own written flow makes of the frozen values. Two forms of a text
// are read, after its `{# comments #}`: fixed text with `{{ name }}` for a text or a whole number, and JSON text with
// `{{ name | tojson }}`. Every other form (a condition, a filter, an expression) is refused, never guessed at.
//
// The host serves fixed flow text and values drawn as text rows. For any other value it compares the frozen
// value with a shown item's approved revision, either its full text or the matching input in cinatraCall.
// The host does not draw cinatraCall. The artifact type's view must show the person what changes and where.
type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** The `data` of the bound flow's step `stepId` when every node of that id calls the host's passthrough route with
 *  exactly this tool, written as fixed text; refused otherwise (`passthrough_step_tool_not_listed`). */
export function assertPassthroughStepTool(source: string, stepId: string, toolName: string): { flow: Json; data: Json } {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return refuse("passthrough_step_tool_not_listed"); }
  const calls: unknown[] = [];
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== stepId) return;
    calls.push(node.component_type === "ApiNode" && isHostPassthroughUrl(node.url) ? node.data : null);
  });
  if (!isRecord(flow) || calls.length === 0 || !calls.every((data) => isRecord(data) && data.tool === toolName)) {
    return refuse("passthrough_step_tool_not_listed");
  }
  return { flow, data: calls[0] as Json };
}

/** The JSON of an approved item, or undefined when `JSON.parse` would hide a part of it: a repeated member name keeps
 *  only its last value. A number counts only when the item writes it exactly as it would be sent; every other form
 *  becomes a symbol, which equals no frozen value. */
function parseAsWritten(text: string): unknown {
  let members = -1; // The document itself is visited as one more member.
  const document: unknown = JSON.parse(text, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    if (!Array.isArray(this)) members += 1;
    return typeof value !== "number" || context?.source === JSON.stringify(value) ? value : Symbol("other number form");
  });
  const names = Array.from(text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g)).filter((string) => string[1] !== undefined);
  return names.length === members ? document : undefined;
}

function revisionHolds(text: string, name: string, value: unknown): boolean {
  if (isDeepStrictEqual(text, value)) return true;
  let document: unknown;
  try { document = parseAsWritten(text); } catch { return false; }
  const call = isRecord(document) && ownValue(document, "cinatraCall");
  return isRecord(call) && isDeepStrictEqual(ownValue(call, name), value);
}

// A comment, `{{ name }}` or `{{ name | tojson }}`, or the opening of any other template form.
const TEMPLATE = /\{#[\s\S]*?#\}|\{\{\s*([A-Za-z_]\w*)\s*(\|\s*tojson\s*)?\}\}|\{[{%#]/g;

/** A whole number JavaScript cannot hold exactly would be sent as another one. */
function assertExactNumbers(value: unknown): void {
  if (typeof value === "number" && !Number.isSafeInteger(value) && (Number.isInteger(value) || !Number.isFinite(value))) {
    refuse("passthrough_step_argument_unreadable");
  }
  if (value !== null && typeof value === "object") for (const child of Object.values(value)) assertExactNumbers(child);
}

/** The one argument value the flow's written form makes of the frozen values; refused when the sent one differs. */
function reviewedValue(written: unknown, sent: unknown, take: (name: string) => unknown): unknown {
  if (Array.isArray(written)) {
    if (!Array.isArray(sent) || sent.length !== written.length) return refuse("passthrough_step_argument_not_released");
    return written.map((entry, i) => reviewedValue(entry, sent[i], take));
  }
  if (isRecord(written)) {
    if (!isRecord(sent) || !isDeepStrictEqual(Object.keys(sent).sort(), Object.keys(written).sort())) {
      return refuse("passthrough_step_argument_not_released");
    }
    return Object.fromEntries(Object.keys(written).map((key) => [key, reviewedValue(written[key], sent[key], take)]));
  }
  if (typeof written !== "string") {
    return isDeepStrictEqual(written, sent) ? written : refuse("passthrough_step_argument_not_released");
  }
  let json = false;
  let plain = false;
  const text = written.replace(TEMPLATE, (match: string, name: string | undefined, tojson: string | undefined) => {
    if (name === undefined) return match.startsWith("{#") && match.length > 2 ? "" : refuse("passthrough_step_argument_unreadable");
    const value = take(name);
    assertExactNumbers(value);
    if (tojson !== undefined) { json = true; return JSON.stringify(value); }
    plain = true;
    return typeof value === "string" || Number.isInteger(value) ? String(value) : refuse("passthrough_step_argument_unreadable");
  });
  if (!json) return sent === text ? text : refuse("passthrough_step_argument_not_released");
  if (plain || typeof sent !== "string") return refuse("passthrough_step_argument_unreadable");
  let released: unknown;
  try { released = JSON.parse(text); } catch { return refuse("passthrough_step_argument_unreadable"); }
  let came: unknown;
  try { came = JSON.parse(sent); } catch { return refuse("passthrough_step_argument_not_released"); }
  // Compared as values: the flow service writes the same JSON with other spaces and escapes. The host's text is sent.
  return isDeepStrictEqual(came, released) ? JSON.stringify(released) : refuse("passthrough_step_argument_not_released");
}

/**
 * The arguments of a publishing call, built by the host from the bound flow's written step and the released decision's
 * frozen values. `contents` holds complete revision texts from shown items.
 * Refuses with `passthrough_step_argument_unreadable` (a form this cannot read), `passthrough_step_argument_not_released`
 * (an argument differs, is missing, is extra, or the card froze no value for it) or `passthrough_step_argument_not_shown`.
 */
export function reviewedStepArguments(input: { source: string; stepId: string; toolName: string; sent: unknown;
  declared: readonly PublishRowDeclaration[]; surfaced: Record<string, unknown>; contents: readonly string[] }): Json {
  const { stepId, declared, surfaced, contents } = input;
  const { data } = assertPassthroughStepTool(input.source, stepId, input.toolName);
  if (!isRecord(data.input)) return refuse("passthrough_step_argument_unreadable");
  return reviewedValue(data.input, input.sent, (name) => {
    const value = ownValue(surfaced, name);
    if (value === undefined) return refuse("passthrough_step_argument_not_released");
    const drawn = declared.some((row) => row.input === name && publishRowKind(row) === "text") &&
      (drawnPublishText(value) ?? "").trim() !== "";
    if (!drawn && !contents.some((text) => revisionHolds(text, name, value))) refuse("passthrough_step_argument_not_shown");
    return value;
  }) as Json;
}

/**
 * The arguments of a flow step's own publishing call (cinatra#3745), built by the host from the released decision the
 * call's frame names: the decision is checked by the consumption's own checks (`readCallDecision`) in one guarded
 * transaction, then `reviewedStepArguments` builds each argument from the bound flow and the decision's frozen values and
 * refuses a sent one that differs. It consumes nothing: the call's consumption follows, over the same decision, whose
 * frozen values never change. Throws those refusals, `action_bound_decision_missing` when no decision is named,
 * `action_decision_input_invalid`, and `action_person_decision_unavailable` for a store failure.
 */
export async function readReviewedStepArguments(input: { orgId: string; runId: string; authority: OrgWriteAuthority;
  proof: VerifiedExecutedRunSource; toolName: string; publishDecisionId: string | undefined; sent: unknown }):
  Promise<Record<string, unknown>> {
  const { orgId, runId, authority, toolName, publishDecisionId: bound, sent } = input;
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (bound === undefined) return refuse("action_bound_decision_missing");
  if (!fieldValid(orgId) || !fieldValid(runId) || !authority || !fieldValid(toolName) || !proof || !fieldValid(bound)) {
    return refuse("action_decision_input_invalid");
  }
  try {
    return await withRunActionPolicyTransaction({ orgId, runId, authority, capability: "content.write" }, async (tx) => {
      const { decision, source } = await readCallDecision(tx, { orgId, runId, proof, toolName, bound, passthroughStep: true });
      assertNotReleasedOnEarlierReviews(decision);
      const declared = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
      const surfaced = decision.surfacedValues;
      const args = { source, stepId: proof.stepId, toolName, sent, declared, surfaced };
      // Let the template reader decide whether any input needs an item, ignoring comments and unused values.
      try {
        return reviewedStepArguments({ ...args, contents: [] });
      } catch (err) {
        if (!(err instanceof RunStepToolPolicyRefusal) || err.code !== "passthrough_step_argument_not_shown") throw err;
      }

      const pins = new Map<string, RunActionSubject>();
      for (const row of declared) {
        if (publishRowKind(row) !== "artifacts" || !Object.hasOwn(surfaced, row.input)) continue;
        const targets = normalizeReviewTargets(surfaced[row.input]);
        if (!targets.ok) return refuse("passthrough_step_argument_not_shown");
        for (const target of targets.targets) pins.set(target.representationRevisionId, target);
      }
      if (!pins.size || !(await publishDecisionItemsShown({ run: { id: runId, orgId }, decision, declared, executor: tx })).shown) {
        return refuse("passthrough_step_argument_not_shown");
      }
      const seam = (globalThis as { __cinatraArtifactReviewGateSeam?: ArtifactReviewGateSeam }).__cinatraArtifactReviewGateSeam;
      const contents: string[] = [];
      for (const { artifactId, representationRevisionId } of pins.values()) {
        const result = await seam?.readRevisionText({ orgId, artifactId, representationRevisionId });
        if (result) contents.push(result.text);
      }
      return reviewedStepArguments({ ...args, contents });
    });
  } catch (err) {
    if (err instanceof RunStepToolPolicyRefusal) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}

// ---------------------------------------------------------------------------
// What a model step answered for the step that files it (cinatra#6472).
//
// The model bridge records, for the step it proved, a digest of each output that the bound flow hands to a step filing a
// drafted agent's proposal. Which outputs those are is read from the flow the run is bound to, never from the request.
// ---------------------------------------------------------------------------

/** The tool whose call files a model step's answer under the run's owner. */
const FILED_ANSWER_TOOL = "agent_creation_request_propose";

/** A digest of an answer's value. JSON is compared as a value: the flow service hands an object on as its JSON text. */
function answerDigest(value: unknown): string {
  let read: unknown = value;
  if (typeof value === "string") {
    try { read = JSON.parse(value); } catch { read = value; }
    if (read === null || typeof read !== "object") read = value;
  }
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key])])) : v;
  return createHash("sha256").update(`${typeof read}\n${JSON.stringify(sorted(read))}`, "utf8").digest("hex");
}

/**
 * The outputs of the step with the id `stepId` that the flow hands to a filing step. Read is a written data edge
 * between two steps of the same flow, at any depth. An answer that gets there through another step, through a nested
 * flow's inputs or outputs, or in a flow without written data edges leaves no record. The filing then finds none and
 * is refused.
 */
export function filedAnswerOutputs(source: string, stepId: string): string[] {
  if (!stepId) return [];
  return [...new Set(filingEdges(source).filter(({ source: from }) => from.id === stepId).map(({ output }) => output))];
}

/** The written data edges that end at a filing step. */
function filingEdges(source: string): ReturnType<typeof readStepDataEdges> {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return []; }
  return readStepDataEdges(flow).filter(({ destination: to }) => to.component_type === "ApiNode" &&
    isHostPassthroughUrl(to.url) && isRecord(to.data) && to.data.tool === FILED_ANSWER_TOOL);
}

/** Record what the model bridge answers the proven step in the record its invocation opened. `answer` is what the
 * bridge returned, read back from its response text. */
export async function rememberFiledAnswer(input: { source: string; contextId: string; executionAttemptId: string; stepId: string;
  invocation: string; answer: unknown }): Promise<void> {
  const outputs = filedAnswerOutputs(input.source, input.stepId);
  const { rememberModelStepAnswer } = await import("@cinatra-ai/a2a");
  await rememberModelStepAnswer(input.contextId, input.executionAttemptId, input.stepId, input.invocation, Object.fromEntries(outputs.flatMap((name) => {
    const value = isRecord(input.answer) ? ownValue(input.answer, name) : undefined;
    return value === undefined ? [] : [[name, answerDigest(value)]];
  })));
}

// ---------------------------------------------------------------------------
// Filing after a person's answer on a paused step (cinatra#6472).
//
// When the run pauses, the host stores with the pause what the model step answered for the filing step. The filing step
// then files only that draft, after a person gave the answer the step declares, once per pause. What the question
// showed is not read here: that the flow asks about its own draft is the flow's business, and an administrator decides
// on the proposal itself.
// ---------------------------------------------------------------------------

/** The answer a filing step declares to be filed after: `metadata.cinatra.filesAfterAnswer`, one field with its one value. */
function declaredFilingAnswer(step: Json): { field: string; value: string } | null {
  const cinatra = isRecord(step.metadata) ? step.metadata.cinatra : undefined;
  const declared = isRecord(cinatra) && isRecord(cinatra.filesAfterAnswer) ? Object.entries(cinatra.filesAfterAnswer) : [];
  const [field, value] = declared[0] ?? [];
  return declared.length === 1 && field && typeof value === "string" && value ? { field, value } : null;
}

/**
 * The drafts a run that pauses now could file, by filing step. A step that declares no answer, or for which not exactly
 * one recorded model answer stands, is left out.
 */
export async function readDraftsToFile(runId: string, orgId: string): Promise<PausedDrafts | undefined> {
  const b = agentRunOutwardActionPolicies;
  const [bound] = await db.select({ policy: b.policy, attempt: b.executionAttemptId }).from(b)
    .where(and(eq(b.runId, runId), eq(b.orgId, orgId)));
  if (!bound) return undefined;
  const { source, contextId } = parseRunStepToolPolicy(bound.policy);
  const found = new Map<string, Array<PausedDrafts["steps"][string]>>();
  for (const { source: from, output, destination: to } of filingEdges(source)) {
    const answer = declaredFilingAnswer(to);
    if (!answer || typeof from.id !== "string" || typeof to.id !== "string") continue;
    const { readModelStepAnswer } = await import("@cinatra-ai/a2a");
    const digest = (await readModelStepAnswer(contextId, bound.attempt, from.id))?.get(output);
    if (digest) found.set(to.id, [...(found.get(to.id) ?? []), { digest, ...answer }]);
  }
  const steps = Object.fromEntries([...found].flatMap(([id, drafts]) => (drafts.length === 1 ? [[id, drafts[0]!]] : [])));
  return Object.keys(steps).length > 0 ? { attempt: bound.attempt, steps } : undefined;
}

type FilingQuery = (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
type SentDraft = { orgId: string; runId: string; proof: VerifiedExecutedRunSource; draft: unknown };

/** The code of a filing that no person's answer stands behind. */
export const DRAFT_NOT_SENT = "proposal_needs_a_released_decision";

const filingTable = (name: string) => `"${(process.env.SUPABASE_SCHEMA?.trim() || "cinatra").replaceAll('"', '""')}"."${name}"`;
const sentDraftKey = (runId: string, pause: string) => `sent_draft:${runId}/${pause}`;

/**
 * The pause whose answer files this draft, or null: the run's newest stored pause fixed this draft for the calling step,
 * and the last answer to that pause is a person's, holds the answer the step declares, and has filed nothing yet.
 */
async function pauseThatFiles(query: FilingQuery, { orgId, runId, proof, draft }: SentDraft): Promise<string | null> {
  // The lock in a statement of its own. Storing an answer or a pause takes a key lock on the run's row, so the next
  // statement reads what was committed before, and the deadline by the clock of that moment.
  await query(`SELECT 1 FROM ${filingTable("agent_runs")} WHERE id = $1 AND org_id = $2 FOR UPDATE`, [runId, orgId]);
  const { rows } = await query(
    `SELECT g.review_task_id AS pause, g.input_schema -> '${GATE_DRAFTS_TO_FILE}' AS drafts, p.submitted_values AS answer
       FROM ${filingTable("agent_runs")} r
       JOIN LATERAL (SELECT review_task_id, input_schema FROM ${filingTable("agent_run_hitl_gates")}
         WHERE run_id = r.id ORDER BY materialized_at DESC LIMIT 1) g ON true
       JOIN LATERAL (SELECT submitted_values, answered_by FROM ${filingTable("agent_run_hitl_prompts")}
         WHERE run_id = r.id AND 'wayflow-' || step_key = g.review_task_id ORDER BY captured_at DESC, id DESC LIMIT 1) p ON true
      WHERE r.id = $1 AND r.org_id = $2 AND r.status = 'running' AND r.execution_attempt_id = $3 AND r.a2a_context_id = $4
        AND r.execution_deadline_at > clock_timestamp() AND p.answered_by = 'person'
        AND NOT EXISTS (SELECT 1 FROM ${filingTable("artifact_review_action_consumptions")} WHERE gate_id = $5 || g.review_task_id)`,
    [runId, orgId, proof.executionAttemptId, proof.contextId, sentDraftKey(runId, "")]);
  const row = rows[0] as { pause: string; drafts: PausedDrafts | null; answer: unknown } | undefined;
  if (!row || row.drafts?.attempt !== proof.executionAttemptId || !isRecord(row.answer)) return null;
  const fixed = ownValue(row.drafts.steps, proof.stepId) as PausedDrafts["steps"][string] | undefined;
  return fixed && fixed.digest === answerDigest(draft) && ownValue(row.answer, fixed.field) === fixed.value ? row.pause : null;
}

/** Whether a person sent exactly this draft. It uses nothing up. */
export async function draftSentByPerson(input: SentDraft): Promise<boolean> {
  return (await pauseThatFiles((text, values) => agentBuilderPool.query(text, values), input)) !== null;
}

/** The same question inside the transaction that saves the proposal, and the answer used up there. Refuses otherwise. */
export async function spendDraftSentByPerson(query: FilingQuery, input: SentDraft): Promise<void> {
  const pause = (await pauseThatFiles(query, input)) ?? refuse(DRAFT_NOT_SENT);
  await query(`INSERT INTO ${filingTable("artifact_review_action_consumptions")}
      (gate_id, run_id, org_id, step_id, tool_identity, executed_source_sha256) VALUES ($1, $2, $3, $4, $5, $6)`,
    [sentDraftKey(input.runId, pause), input.runId, input.orgId, input.proof.stepId,
      JSON.stringify({ toolName: FILED_ANSWER_TOOL }), input.proof.executedSourceSha256]);
}

/**
 * The item must be one the card DREW. The card, its island and the release action share one answer to "are the items
 * of this row shown?" (`publishRowItemsShown`, cinatra#5203): the declared artifacts row, the decision of the run's
 * organization, the frozen value a valid target list, and every target made by this run or admitted by review.
 * Asked over the row that holds the item, in the caller's transaction; a row not shown, for any of its
 * reasons, refuses every item of the row (`action_bound_item_not_drawn`). The rows are the decision's kept rows only
 * (no template fallback), which is stricter than the card. Also throws the refusals of `locateBoundItem`. One check for
 * the fill and for the per-item consumption (cinatra#4860), so the two never differ.
 */
async function assertBoundItemDrawn(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  decision: PublishDecisionRow; subject: RunActionSubject; runGeneration: number; fromRevision: boolean }): Promise<void> {
  const { decision, subject } = input;
  const rows = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const located = locateBoundItem(rows, decision.surfacedValues, subject);
  await assertRowDrawn(tx, { ...input, rowInput: located.input });
}

/** `publishRowItemsShown` for one artifacts row of the released decision, in the call's transaction. */
async function assertRowDrawn(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  decision: PublishDecisionRow; subject: RunActionSubject; rowInput: string; runGeneration: number; fromRevision: boolean }): Promise<void> {
  const { orgId, runId, decision, rowInput, runGeneration, fromRevision } = input;
  const rows = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const shown = await publishRowItemsShown({ run: { id: runId, orgId }, decision, declared: rows,
    input: rowInput, executor: tx, item: input.subject,
    // cinatra#7468: an item the release showed at a corrected revision is shown here only to a call whose text the host
    // reads from that revision. Every other call would send the replaced one, so it stays refused.
    ...(fromRevision && decision.releasedItems ? { versions: decision.releasedItems } : {}),
    // Without pinned text, both the release and the current approval must be the run's own.
    // Pinned text also permits earlier reviews, the only basis accepted for legacy releases.
    elsewhere: async () => {
      if (!fromRevision && decision.releaseBasis !== "own_review") return null;
      return cardItemsAdmittedByEarlierReviews({ runId, orgId, executor: tx,
        requiredReview: decision.releaseBasis ?? "earlier_reviews",
        generation: decision.runGeneration === null || decision.runGeneration === runGeneration ? runGeneration : null,
        items: { releaser: decision.decidedBy, card: async () => ({ declared: rows, surfacedValues: decision.surfacedValues }) } });
    } });
  if (!shown.shown) refuse("action_bound_item_not_drawn");
}

/**
 * cinatra#5649: a decision released on items a person approved in an earlier run (its stored release basis,
 * `earlier_reviews`, written once by the release) serves only the per-item calls whose text the host reads from the
 * item's pinned revision. Every other call under it is refused (`action_release_on_earlier_reviews`), whatever
 * reviews the run has or gains after the release, whoever made the items and whatever rows the decision kept. A
 * decision released on the run's own review, or released before the basis was recorded (null), is not touched.
 */
function assertNotReleasedOnEarlierReviews(decision: PublishDecisionRow): void {
  if (decision.releaseBasis === "earlier_reviews") refuse("action_release_on_earlier_reviews");
}

// ---------------------------------------------------------------------------
// WHICH ITEMS OF A RELEASED DECISION WERE USED (cinatra#4860). A read for a flow step after a publishing step: for the
// newest RELEASED decision of that publishing step in the run's current attempt, each item its card drew and whether a
// per-item consumption used it, and whether the whole decision was used. It reads the decision and the consumption
// rows and writes nothing. The host finds the decision from the run and the step id, never from a decision id the
// caller names, and only in the run the caller is bound to.
// ---------------------------------------------------------------------------

/** One drawn item of the decision and whether it was used. `usedAt` only when used under this release. */
export type RunDecisionItemUse = {
  readonly artifactId: string;
  readonly representationRevisionId: string;
  readonly used: boolean;
  readonly usedAt?: string;
};

export type RunDecisionItemsUsed = {
  /** The whole decision was used once (by a call that was not filled per item). */
  readonly decisionUsedWhole: boolean;
  /** The items the card drew in its artifacts rows, in drawn order, each once. */
  readonly items: readonly RunDecisionItemUse[];
};

type ItemsUsedReader = Pick<typeof db, "select">;

/**
 * The items of the newest released decision of `stepId` in the run's current attempt (reads only). Throws a
 * `RunStepToolPolicyRefusal`:
 *   - `run_decision_step_invalid`: the step id is not a name;
 *   - `run_decision_not_released`: the run's current attempt has no released decision of that step in the run's
 *     organization (a step that is not a publishing step has none).
 * An item that the same step used before a person retried the failed run counts as used (cinatra#7272).
 * Read the released card in recorded order, including revisions replaced after use.
 * The card's item cap applies to each row.
 */
export async function readRunDecisionItemsUsed(input: { orgId: string; runId: string; stepId: unknown },
  executor: ItemsUsedReader = db): Promise<RunDecisionItemsUsed> {
  const { orgId, runId, stepId } = input;
  if (!fieldValid(orgId) || !fieldValid(runId)) return refuse("run_decision_not_released");
  if (!fieldValid(stepId)) return refuse("run_decision_step_invalid");
  const d = agentRunPublishDecisions;
  const [stored] = await executor.select({ ...getTableColumns(d), attemptGeneration: ATTEMPT_GENERATION }).from(d)
    .where(and(eq(d.runId, runId), eq(d.nodeId, stepId), isNull(d.heldCallsLeg), eq(d.status, "released"), CURRENT_ATTEMPT))
    .orderBy(desc(d.createdAt), desc(d.id))
    .limit(1);
  if (!stored) return refuse("run_decision_not_released");
  const decision = decodeStoredPublishDecision(stored);
  // A current release may have no generation of its own. It then belongs to the run's current one, as in the call check.
  const generation = decision.runGeneration ?? stored.attemptGeneration;
  if (decision.runId !== runId || decision.status !== "released" ||
      (decision.orgId !== null && decision.orgId !== orgId)) {
    return refuse("run_decision_not_released");
  }
  const declared = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const surfaced = decision.surfacedValues && typeof decision.surfacedValues === "object" ? decision.surfacedValues : {};
  const drawn: string[] = [];
  publishDecisionCardRows(declared, surfaced, (row) => { drawn.push(row.input); return null; });
  const items: Array<{ artifactId: string; representationRevisionId: string; key: string }> = [];
  const seen = new Set<string>();
  for (const rowInput of drawn) {
    const shown = await publishRowItemsRecorded({ run: { id: runId, orgId }, decision, declared, input: rowInput,
      executor: executor as Parameters<typeof publishRowItemsRecorded>[0]["executor"],
      elsewhere: () => cardItemsAdmittedByEarlierReviews({ runId, orgId, generation, executor,
        requiredReview: decision.releaseBasis ?? "earlier_reviews",
        items: { releaser: decision.decidedBy, card: async () => ({ declared, surfacedValues: surfaced }) } }) });
    if (!shown.shown) continue;
    for (const target of shown.targets.slice(0, PUBLISH_LIST_ROW_ITEMS_MAX)) {
      const key = publishDecisionItemConsumptionKey(decision.id, target);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ artifactId: target.artifactId, representationRevisionId: target.representationRevisionId, key });
    }
  }
  const wholeKey = `${PUBLISH_DECISION_CONSUMPTION_PREFIX}${decision.id}`;
  const c = artifactReviewActionConsumptions;
  const used = await executor.select({ gateId: c.gateId, consumedAt: c.consumedAt }).from(c)
    .where(and(eq(c.runId, runId), eq(c.orgId, orgId), inArray(c.gateId, [wholeKey, ...items.map((i) => i.key)])));
  const usedAt = new Map<string, Date>();
  for (const row of used) {
    if (typeof row.gateId === "string" && row.consumedAt instanceof Date) usedAt.set(row.gateId, row.consumedAt);
  }
  // An item used before the retry is refused under this release, so it reads as used, without a time.
  const earlier = await itemsUsedBeforeRetry(executor, { orgId, runId, nodeId: decision.nodeId, runGeneration: generation });
  return Object.freeze({
    decisionUsedWhole: usedAt.has(wholeKey),
    items: Object.freeze(items.map(({ artifactId, representationRevisionId, key }) => {
      const item = { artifactId, representationRevisionId };
      const at = usedAt.get(key);
      if (at) return Object.freeze({ ...item, used: true, usedAt: at.toISOString() });
      return Object.freeze({ ...item, used: earlier.has(sentItemPair(item, decision.releasedItems)) });
    })),
  });
}
