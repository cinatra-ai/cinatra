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
//     does not publish, is refused;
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
// It opens no outward call by itself: nothing in production calls it yet, and
// `enforceMcpBoundary` still refuses every outward call on a run frame. The
// guarded invocation that calls it before the effect is a later part.
// ---------------------------------------------------------------------------
import { and, desc, eq, inArray } from "drizzle-orm";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";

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
  agentTemplates,
  artifactReviewActionConsumptions,
} from "./schema";
import { CURRENT_ATTEMPT, decodeStoredPublishDecision, publishRowItemsShown, readRevisionsMadeByRun,
  type PublishDecisionRow } from "./publish-decision-store";
import { cardItemsAdmittedByEarlierReviews, personApprovedBefore, reviewsOfAttempt } from "./declared-review-pause";
import { findPublishingAncestor } from "./validate-oas-runtime-invariants";
import { db } from "./db";
import { PUBLISH_LIST_ROW_ITEMS_MAX, drawnPublishText, isDrawnPublishRecord, isPublishRowDeclaration, publishDecisionCardRows,
  publishRowKind, type PublishListRowDeclaration, type PublishRowDeclaration } from "./publish-decision-card";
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
   * `outward.bind.revisionText`). Set only by the host, for a per-item call it filled so. Only such a call may act on
   * an item the run did not make (an item a person approved in an earlier run, for a run with no review of its own).
   */
  readonly contentFromRevision?: boolean;
};

export type RunActionDecisionConsumption = {
  /** The consumption row's key: the decision's kind and id. */
  readonly consumptionKey: string;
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
    JSON.stringify([subject.artifactId, subject.representationRevisionId]);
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

/** True when the subject is one of the items the released decision surfaced: an entry of a valid target list under
 *  one of the decision's own artifacts rows (the rows it kept at its park). A decision that kept no rows (an older
 *  row) surfaced no item this can prove, so nothing is among them. */
function decisionReleasedSubject(decision: PublishDecisionRow, subject: RunActionSubject): boolean {
  const rows = decision.declaredRows;
  if (!Array.isArray(rows)) return false;
  const surfaced = decision.surfacedValues;
  for (const row of rows) {
    if (publishRowKind(row) !== "artifacts") continue;
    if (!Object.prototype.hasOwnProperty.call(surfaced, row.input)) continue;
    const targets = normalizeReviewTargets(surfaced[row.input]);
    if (!targets.ok) continue;
    if (targets.targets.some((t) => t.artifactId === subject.artifactId &&
        t.representationRevisionId === subject.representationRevisionId)) return true;
  }
  return false;
}

/** The top-level publishing node of the bound graph whose decision covers the step; refused when there is none, more
 *  than one, or it declares no publication. */
function readDecisionNode(source: string, stepId: string): string {
  let document: unknown;
  try { document = JSON.parse(source); } catch { return refuse("action_decision_node_unresolved"); }
  const ancestor = findPublishingAncestor(document, stepId);
  if (ancestor.kind === "ambiguous") return refuse("action_decision_node_ambiguous");
  if (ancestor.kind === "not_publishing") return refuse("action_decision_node_not_publishing");
  if (ancestor.kind !== "resolved" || !fieldValid(ancestor.nodeId)) return refuse("action_decision_node_unresolved");
  return ancestor.nodeId;
}

/**
 * The call's own decision, read and checked inside the caller's guarded transaction: the run still runs under the
 * proof's attempt, context and bound source; the proof's step declares the tool; the decision node is the step's
 * top-level publishing ancestor; the decision is the one the call names (`bound`), else the node's only one, in the run's
 * current attempt; it reads released, names the person who decided it and belongs to the run's organization. The rows
 * read are locked in the order run, binding, decision. Throws the refusals `consumeRunActionDecision` documents for these
 * checks. One function for the consumption and for the bound-value read below (cinatra#4860), so the two never differ.
 */
async function readCallDecision(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  proof: VerifiedExecutedRunSource; toolName: string; bound: string | undefined }):
  Promise<{ decision: PublishDecisionRow; decisionNodeId: string; runGeneration: number; templateId: string | null }> {
  const { orgId, runId, proof: p, toolName, bound } = input;
  const [run] = await tx.select().from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId))).for("update");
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
  if (reading.kind !== "declared") refuse("action_decision_step_undeclared");
  const decisionNodeId = readDecisionNode(policy.source, p.stepId);

  // Every decision of exactly that node in the run's current attempt, newest first as the database orders them: the
  // store's own current-attempt predicate (a row with no generation, written by an older node, is current until a
  // reset stamps it) and the store's order (created_at, then id, both descending), at the database's full timestamp
  // precision. All of them are locked.
  const rows = (await tx.select().from(agentRunPublishDecisions)
    .where(and(eq(agentRunPublishDecisions.runId, runId), eq(agentRunPublishDecisions.nodeId, decisionNodeId),
      CURRENT_ATTEMPT))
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
  return { decision, decisionNodeId, runGeneration: run!.resetGeneration ?? 0,
    templateId: typeof run!.templateId === "string" && run!.templateId.length > 0 ? run!.templateId : null };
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
 *     top-level node of the bound graph holds the step, more than one does, or the one that does declares no publication;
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
 * second fence for the same key. A consumption is never given back: a tool that fails after it leaves it used.
 */
export async function consumeRunActionDecision(input: ConsumeRunActionDecisionInput): Promise<RunActionDecisionConsumption> {
  const orgId = input?.orgId;
  const runId = input?.runId;
  if (!fieldValid(orgId) || !fieldValid(runId) || !input.authority) refuse("action_decision_input_invalid");
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (!proof) refuse("action_decision_input_invalid");
  const action = readActionIdentity(input.action);
  const subject = readSubject(input.subject);
  const bound = input.publishDecisionId;
  if (bound !== undefined && !fieldValid(bound)) refuse("action_decision_input_invalid");
  const perItem = input.perItem === true;
  if (perItem && bound === undefined) refuse("action_bound_decision_missing");
  if (perItem && !subject) refuse("action_subject_missing");
  const p = proof as VerifiedExecutedRunSource;
  try {
    return await withRunActionPolicyTransaction({ orgId, runId, authority: input.authority }, async (tx) => {
      const { decision, decisionNodeId, runGeneration, templateId } = await readCallDecision(tx, { orgId, runId, proof: p,
        toolName: action.toolName, bound });
      // The call acts on the item and revision the person released, compared under the decision row's lock, in the
      // transaction that marks the decision used: a refusal here consumes nothing. A per-item call's item must be one
      // the card drew (the fill's own check, asked again here, in the transaction that uses the item up).
      // cinatra#5649: only a per-item call whose text the host takes from the item's pinned revision may act on an item
      // approved in an earlier run; every other call is served only under the card's own-review rule, asked in full
      // here (assertReleasedOnOwnReview), whatever the run gained after the release.
      const fromRevision = perItem && input.contentFromRevision === true;
      if (perItem) {
        await assertBoundItemDrawn(tx, { orgId, runId, decision, subject: subject as RunActionSubject,
          ...(fromRevision ? { runGeneration } : {}) });
      } else if (subject && !decisionReleasedSubject(decision, subject)) refuse("action_subject_not_released");
      if (!fromRevision) await assertReleasedOnOwnReview(tx, { orgId, runId, decision, runGeneration, templateId });
      // The decision's own key, and for a per-item call the item's key. Every consumption row of this decision is a row
      // of this run, so the run's rows are read and compared by key: the whole decision used, or one of its items.
      const decisionKey = `${PUBLISH_DECISION_CONSUMPTION_PREFIX}${decision.id}`;
      const consumptionKey = perItem ? publishDecisionItemConsumptionKey(decision.id, subject as RunActionSubject) : decisionKey;
      const used = (await tx.select({ gateId: artifactReviewActionConsumptions.gateId })
        .from(artifactReviewActionConsumptions).where(eq(artifactReviewActionConsumptions.runId, runId)))
        .map((u) => u.gateId);
      if (used.includes(decisionKey)) refuse("action_person_decision_already_consumed");
      if (perItem) {
        if (used.includes(consumptionKey)) refuse("action_bound_item_already_consumed");
      } else if (used.some((key) => typeof key === "string" && key.startsWith(decisionKey + PUBLISH_DECISION_ITEM_SEPARATOR))) {
        refuse("action_person_decision_already_consumed");
      }
      const inserted = await tx.insert(artifactReviewActionConsumptions).values({
        gateId: consumptionKey, runId, orgId, stepId: p.stepId,
        // A plain copy: the frozen identity is stored as its fields, never as the object. The step column holds the
        // tool step; the node whose decision is used up is recorded beside the identity.
        toolIdentity: { ...action, decisionNodeId, ...(subject ? { subject: { ...subject } } : {}),
          ...(perItem ? { perItem: true } : {}) }, executedSourceSha256: p.executedSourceSha256,
      }).onConflictDoNothing().returning({ gateId: artifactReviewActionConsumptions.gateId });
      if (inserted.length !== 1 || inserted[0]!.gateId !== consumptionKey) {
        refuse(perItem ? "action_bound_item_already_consumed" : "action_person_decision_already_consumed");
      }
      return Object.freeze({ consumptionKey, decisionId: decision.id, decidedBy: decision.decidedBy as string,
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
// arguments from what the person released. Each bound value is a value the publish card DRAWS to the person: a text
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
  /** The tool argument each bound value goes to, and its source. */
  readonly fromRow: Readonly<Record<string, RunActionBoundRowSource>>;
};

/** cinatra#5649: how the host fills the call. `contentFromRevision`: the text the call sends is read from the item's
 *  pinned revision (`bind.revisionText`); see ConsumeRunActionDecisionInput.contentFromRevision. */
export type ReadBoundRunActionValuesOptions = { readonly contentFromRevision?: boolean };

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
 *   - `action_bound_value_not_text`: the value is not one the card draws as text (an object, a list).
 */
export function boundRunActionRowValues(decision: Pick<PublishDecisionRow, "declaredRows" | "surfacedValues">,
  subject: RunActionSubject, fromRow: Readonly<Record<string, RunActionBoundRowSource>>): Readonly<Record<string, string>> {
  const rows = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const surfaced = decision.surfacedValues;
  const item = locateBoundItem(rows, surfaced, subject);
  const values: Record<string, string> = Object.create(null);
  for (const [argumentName, source] of readBoundSources(fromRow)) {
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
    return await withRunActionPolicyTransaction({ orgId, runId, authority: input.authority }, async (tx) => {
      const { decision, runGeneration, templateId } = await readCallDecision(tx, { orgId, runId, proof: proof as VerifiedExecutedRunSource,
        toolName: input.toolName, bound: bound as string });
      // cinatra#5649: an item the run did not make only for a fill whose text comes from the item's pinned revision.
      const fromRevision = options?.contentFromRevision === true;
      await assertBoundItemDrawn(tx, { orgId, runId, decision, subject, ...(fromRevision ? { runGeneration } : {}) });
      if (!fromRevision) await assertReleasedOnOwnReview(tx, { orgId, runId, decision, runGeneration, templateId });
      return boundRunActionRowValues(decision, subject, fromRow);
    });
  } catch (err) {
    if (err instanceof RunStepToolPolicyRefusal) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}

/**
 * The item must be one the card DREW. The card, its island and the release action share one answer to "are the items
 * of this row shown?" (`publishRowItemsShown`, cinatra#5203): the declared artifacts row, the decision of the run's
 * organization, the frozen value a valid target list, and every target made by this run in its organization for that
 * artifact. Asked over the row that holds the item, in the caller's transaction; a row not shown, for any of its
 * reasons, refuses every item of the row (`action_bound_item_not_drawn`). The rows are the decision's kept rows only
 * (no template fallback), which is stricter than the card. Also throws the refusals of `locateBoundItem`. One check for
 * the fill and for the per-item consumption (cinatra#4860), so the two never differ.
 */
async function assertBoundItemDrawn(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  decision: PublishDecisionRow; subject: RunActionSubject; runGeneration?: number }): Promise<void> {
  const { orgId, runId, decision, subject, runGeneration } = input;
  const rows = Array.isArray(decision.declaredRows) ? decision.declaredRows : [];
  const located = locateBoundItem(rows, decision.surfacedValues, subject);
  const shown = await publishRowItemsShown({ run: { id: runId, orgId }, decision, declared: rows,
    input: located.input, executor: tx,
    // cinatra#5649: given only for a call whose text the host takes from the item's pinned revision. Read afresh, as
    // the person who released the card, over the decision's kept rows, in the attempt the run is in.
    ...(runGeneration === undefined ? {} : {
      elsewhere: () => cardItemsAdmittedByEarlierReviews({ runId, orgId, executor: tx,
        generation: decision.runGeneration === null || decision.runGeneration === runGeneration ? runGeneration : null,
        items: { releaser: decision.decidedBy, card: async () => ({ declared: rows, surfacedValues: decision.surfacedValues }) } }),
    }) });
  if (!shown.shown) refuse("action_bound_item_not_drawn");
}

/**
 * cinatra#5649: every call that is not a per-item call whose text the host takes from the item's pinned revision is
 * served only under the rule a card had before items approved in an earlier run could be released, asked in full here,
 * at the call, in the transaction that would use the decision: the run's current attempt has a review of its own that
 * a person approved BEFORE the decision was released (resolved_at earlier than decided_at), its reviews are approved
 * as a set now, and every item on the card's artifacts rows was made by this run. A decision that kept no rows is read
 * through the template's current rows, as its card was drawn. A card released on items approved elsewhere had no
 * review of the attempt when it was released, so no review the run gains later is its basis: such a decision serves
 * only the calls that send the pinned text, whoever made its items (an earlier attempt of this run included). The
 * pending-output reading of the call-site check is not repeated here. Refusals: `action_release_not_on_own_review`
 * (no approved review of the attempt from before the release, a read that fails, or a template that cannot be read)
 * and `action_items_not_made_by_run` (an item this run did not make, or an artifacts row whose value is not a target
 * list).
 */
async function assertReleasedOnOwnReview(tx: RunActionPolicyTx, input: { orgId: string; runId: string;
  decision: PublishDecisionRow; runGeneration: number; templateId: string | null }): Promise<void> {
  const { orgId, runId, decision, runGeneration, templateId } = input;
  // The release's own basis: a review of the attempt that a person approved BEFORE the release (decided_at), and the
  // attempt's reviews approved as a set now, as the call-site check asks. A card released on items approved elsewhere
  // had no review of the attempt at all when it was released (any review of the attempt makes the card take the
  // run's own rule), so every review of the attempt it has is later than its release and none counts here.
  let basis = false;
  try {
    const own = await reviewsOfAttempt(runId, runGeneration, tx);
    basis = own.approved && personApprovedBefore(own.reviews, decision.decidedAt);
  } catch {
    basis = false;
  }
  if (!basis) refuse("action_release_not_on_own_review");
  const surfaced = decision.surfacedValues;
  const listed = (rows: readonly PublishRowDeclaration[]) => {
    const out: Array<{ artifactId: string; representationRevisionId: string }> = [];
    for (const row of rows) {
      if (publishRowKind(row) !== "artifacts" || !Object.prototype.hasOwnProperty.call(surfaced, row.input)) continue;
      const read = normalizeReviewTargets(surfaced[row.input]);
      if (!read.ok) refuse("action_items_not_made_by_run");
      if (read.ok) out.push(...read.targets);
    }
    return out;
  };
  let targets: Array<{ artifactId: string; representationRevisionId: string }>;
  if (Array.isArray(decision.declaredRows)) {
    targets = listed(decision.declaredRows);
  } else {
    // A decision that kept no rows: its card drew the template's current rows (publishCardRowsOf). A decision that
    // surfaced no target list holds no item at all; otherwise the template's rows are read again, as the card and the
    // release read them, and a template that cannot be read refuses.
    const anyList = Object.keys(surfaced).some((key) => normalizeReviewTargets(surfaced[key]).ok);
    targets = anyList ? listed(await templateRowsOf(tx, templateId, decision.nodeId)) : [];
  }
  if (targets.length > 0 && (await readRevisionsMadeByRun({ orgId, runId, targets, executor: tx })) !== true) {
    refuse("action_items_not_made_by_run");
  }
}

/** The template's current card rows for `nodeId`, read in the call's transaction, as the card reads them for a decision
 *  that kept no rows (publishCardRowsOf over agent_templates.publish_rows: a node with no entry has no rows). A
 *  template that is missing, or whose rows are not the map the compiler writes, refuses. */
async function templateRowsOf(tx: RunActionPolicyTx, templateId: string | null, nodeId: string): Promise<PublishRowDeclaration[]> {
  if (templateId === null) return refuse("action_release_not_on_own_review");
  const [template] = await tx.select({ publishRows: agentTemplates.publishRows }).from(agentTemplates)
    .where(eq(agentTemplates.id, templateId));
  if (!template || typeof template.publishRows !== "string") return refuse("action_release_not_on_own_review");
  let map: unknown;
  try { map = JSON.parse(template.publishRows); } catch { return refuse("action_release_not_on_own_review"); }
  if (!map || typeof map !== "object" || Array.isArray(map)) return refuse("action_release_not_on_own_review");
  if (!Object.prototype.hasOwnProperty.call(map, nodeId)) return [];
  const rows = (map as Record<string, unknown>)[nodeId];
  if (!Array.isArray(rows) || !rows.every(isPublishRowDeclaration)) return refuse("action_release_not_on_own_review");
  return rows;
}

// ---------------------------------------------------------------------------
// WHICH ITEMS OF A RELEASED DECISION WERE USED (cinatra#4860). A read for a flow step after a publishing step: for the
// newest RELEASED decision of that publishing step in the run's current attempt, each item its card drew and whether a
// per-item consumption used it, and whether the whole decision was used. It reads the decision and the consumption
// rows and writes nothing. The host finds the decision from the run and the step id, never from a decision id the
// caller names, and only in the run the caller is bound to.
// ---------------------------------------------------------------------------

/** One drawn item of the decision and whether it was used. `usedAt` only when used. */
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
 * The items are those of every artifacts row the card draws whose items are shown (`publishRowItemsShown`, the card's
 * and the release's one answer), over the decision's kept rows, at most the card's item cap per row.
 */
export async function readRunDecisionItemsUsed(input: { orgId: string; runId: string; stepId: unknown },
  executor: ItemsUsedReader = db): Promise<RunDecisionItemsUsed> {
  const { orgId, runId, stepId } = input;
  if (!fieldValid(orgId) || !fieldValid(runId)) return refuse("run_decision_not_released");
  if (!fieldValid(stepId)) return refuse("run_decision_step_invalid");
  const d = agentRunPublishDecisions;
  const [stored] = await executor.select().from(d)
    .where(and(eq(d.runId, runId), eq(d.nodeId, stepId), eq(d.status, "released"), CURRENT_ATTEMPT))
    .orderBy(desc(d.createdAt), desc(d.id))
    .limit(1);
  if (!stored) return refuse("run_decision_not_released");
  const decision = decodeStoredPublishDecision(stored);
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
    const shown = await publishRowItemsShown({ run: { id: runId, orgId }, decision, declared, input: rowInput,
      executor: executor as Parameters<typeof publishRowItemsShown>[0]["executor"],
      // cinatra#5649: the items a person approved in an earlier run, for a run with no review of its own, read afresh.
      elsewhere: () => cardItemsAdmittedByEarlierReviews({ runId, orgId, generation: decision.runGeneration, executor,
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
  return Object.freeze({
    decisionUsedWhole: usedAt.has(wholeKey),
    items: Object.freeze(items.map(({ artifactId, representationRevisionId, key }) => {
      const at = usedAt.get(key);
      return Object.freeze(at ? { artifactId, representationRevisionId, used: true, usedAt: at.toISOString() }
        : { artifactId, representationRevisionId, used: false });
    })),
  });
}
