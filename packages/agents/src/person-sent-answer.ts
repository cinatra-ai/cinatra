import "server-only";

// ---------------------------------------------------------------------------
// A model step's answer, filed after the person's send (cinatra#6472).
//
// The author agent shows its draft on a paused step of its flow. The person answers there with the one field `decision`;
// on `send` the flow goes on to the step that files the draft. That step is no publishing step and no publish card
// stands in front of it, so the host proves the person's send itself, from its own records and the flow the run is
// bound to, never from the request:
//   - WHAT IS FILED is the answer the model bridge recorded for the step the bound flow takes it from, in this attempt.
//   - THE PERSON SENT IT: the pause the run last waited at, in this attempt, was the flow's step for that decision, and
//     every answer recorded for the pause is `send`.
//   - THEY WERE ASKED ABOUT THIS ANSWER: the question shows texts of that recorded answer and nothing else, by the bound
//     flow's own data edges, as read-only facts core draws, and the decision is the one field the person fills in
//     (`readQuestionAboutAnswer`). The steps that make the texts run before the question on every way. The pause the host
//     stored draws that question too, with the values it stored (`drawsTheQuestion`).
//   - THE FLOW ASKS FIRST: without that step no way through the flow leads from its start, or from the model step, to the
//     filing step. So the send is younger than the answer. A flow that holds another flow is not read.
//   - ONCE: a send is used up by one filing, in the statement that saves the proposal (`usedSendSql`). A new attempt asks
//     the person again and gets its own.
// What cannot be read is refused. A refusal before the proposal is saved, this one or a later one, uses nothing up.
// ---------------------------------------------------------------------------
import { and, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { verifyGateNodeClaim } from "@/lib/agent-run-token";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";
import { readDurableHitlGateForContinue } from "./agent-run-hitl-prompts";
import { RunStepToolPolicyRefusal, readCurrentRunStepToolPolicy, withRunActionPolicyTransaction } from "./agent-run-serde";
import { db } from "./db";
import { runInputsForGate } from "./gate-keys-not-from-run-inputs";
import { readSchemaFieldGateForm } from "./hitl-gate-submit";
import { HOST_TRANSPORT_KEYS } from "./orchestrator-gate-predicate";
import { answerDigest, assertPassthroughStepTool, lockCurrentRunSource, PERSON_SEND, usedSendSql } from "./run-action-decision-consumption";
import { agentRunHitlPrompts, agentRuns, artifactReviewActionConsumptions } from "./schema";
import { forEachRunStep, readStepDataEdges } from "./validate-oas-runtime-invariants";

/** The field a person answers on the paused step, and the one value that files. */
const DECISION_FIELD = "decision" satisfies keyof typeof PERSON_SEND;
const SEND = PERSON_SEND.decision;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const refuse = (code: string): never => { throw new RunStepToolPolicyRefusal(code); };

/** The model steps whose answers the sent arguments are. The answers are read as they stood when the run paused at
 * `taskId`: a later answer of the same step was not shown to the person. The step's written input is one object whose
 * values are each exactly `{{ name }}`, and the sent object has the same keys. */
async function readAnsweringSteps(input: { source: string; proof: VerifiedExecutedRunSource; toolName: string;
  sent: unknown; taskId: string }): Promise<Set<string>> {
  const { source, proof, toolName, sent, taskId } = input;
  const { flow, data } = assertPassthroughStepTool(source, proof.stepId, toolName);
  const written = data.input;
  if (!isRecord(written) || Object.keys(written).length === 0) return refuse("passthrough_step_argument_unreadable");
  if (!isRecord(sent) || !isDeepStrictEqual(Object.keys(sent).sort(), Object.keys(written).sort())) {
    return refuse("passthrough_step_answer_not_recorded");
  }
  const { readModelStepAnswer } = await import("@cinatra-ai/a2a");
  const edges = readStepDataEdges(flow).filter((e) => e.destination.id === proof.stepId);
  const steps = new Set<string>();
  for (const [key, text] of Object.entries(written)) {
    const name = typeof text === "string" ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(text)?.[1] : undefined;
    if (name === undefined) return refuse("passthrough_step_argument_unreadable");
    const from = edges.filter((e) => e.input === name);
    const step = from.length === 1 ? from[0]!.source.id : undefined;
    if (typeof step !== "string") return refuse("passthrough_step_answer_not_recorded");
    const answers = await readModelStepAnswer(proof.contextId, proof.executionAttemptId, step, taskId);
    if (answers?.get(from[0]!.output) !== answerDigest(sent[key])) return refuse("passthrough_step_answer_not_recorded");
    steps.add(step);
  }
  return steps;
}

/** The ways of a flow that holds no other flow: its start, and the steps that follow each of its own steps. */
type Ways = { start: string; next: Map<string, string[]> };

/** The ways between the steps of the flow itself, by the ids of the steps its own `nodes` list names. Null for a flow
 * that holds another flow anywhere, for an id that two components have, and for a list or an edge that cannot be read. */
function readWays(flow: Json): Ways | null {
  const refs = flow.$referenced_components;
  if (!isRecord(refs) || !Array.isArray(flow.nodes) || !Array.isArray(flow.control_flow_connections)) return null;
  const stepOf = (ref: unknown): string | null => {
    const key = isRecord(ref) ? ref.$component_ref : undefined;
    const node = typeof key === "string" && Object.prototype.hasOwnProperty.call(refs, key) ? refs[key] : undefined;
    return isRecord(node) && typeof node.id === "string" && node.id !== "" ? node.id : null;
  };
  let flows = 0;
  const seen = new Map<string, number>();
  forEachRunStep(flow, ({ node, id }) => {
    if (node.component_type === "Flow") flows += 1;
    else if (id !== null) seen.set(id, (seen.get(id) ?? 0) + 1);
  });
  const next = new Map<string, string[]>();
  for (const ref of flow.nodes) {
    const id = stepOf(ref);
    if (id === null || next.has(id) || seen.get(id) !== 1) return null;
    next.set(id, []);
  }
  for (const edge of flow.control_flow_connections) {
    const [from, to] = isRecord(edge) ? [stepOf(edge.from_node), stepOf(edge.to_node)] : [null, null];
    if (from === null || to === null || !next.has(from) || !next.has(to)) return null;
    next.get(from)!.push(to);
  }
  const start = stepOf(flow.start_node);
  return flows === 1 && start !== null && next.has(start) ? { start, next } : null;
}

/** True when every way to the step `to`, from the start of the flow and from each answering step, leads through `via`. */
function everyWayLeadsThrough({ start, next }: Ways, via: string, to: string, answering: ReadonlySet<string>): boolean {
  if (![via, to, ...answering].every((id) => next.has(id))) return false;
  const passed = new Set<string>([via]);
  const open = [start, ...answering];
  while (open.length > 0) {
    const step = open.pop()!;
    if (passed.has(step)) continue;
    if (step === to) return false;
    passed.add(step);
    open.push(...next.get(step)!);
  }
  return true;
}

/** True when the paused step `gate` stands in front of the filing step on every way through the flow from its start and
 * from each answering step. All of them are steps of the flow itself, which holds no other flow; any other shape, and an
 * edge that cannot be read, is false. */
export function flowAsksBeforeFiling(source: string, gate: string, answering: ReadonlySet<string>, filing: string): boolean {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return false; }
  const ways = isRecord(flow) ? readWays(flow) : null;
  if (ways === null || !everyWayLeadsThrough(ways, gate, filing, answering)) return false;
  let asks = false;
  forEachRunStep(flow, ({ node, id }) => { if (id === gate) asks = node.component_type === "InputMessageNode"; });
  return asks;
}

/** What the paused step and its form may say. Every other key can draw the step on another screen or answer it in
 * advance, so a step that uses one is not read. The fields of the form are core's own reader's to judge. */
const STEP_KEYS: ReadonlySet<string> = new Set(["component_type", "id", "name", "description", "metadata", "inputs", "outputs"]);
const STEP_DECLARATION_KEYS: ReadonlySet<string> = new Set(["description", "riskClass", "requiresApproval", "a2uiSurfaceId",
  "autoSkipWhenInputsPresent", "surfaceGateInputs", "inputMessageSchema"]);
const FORM_KEYS: ReadonlySet<string> = new Set(["type", "title", "description", "properties", "required"]);
const hasOnly = (value: Json, keys: ReadonlySet<string>): boolean => Object.keys(value).every((key) => keys.has(key));

/** The form core draws for this pause, when it is the question about the texts `shown`: each a read-only fact, and one
 * decision that has the answer `send` and that nothing answered in advance; null otherwise. The reader is the one the
 * screens use. A name the host sets itself would show the person the host's own value. The form is given as one text of
 * everything it says except the values of the facts, so that two forms can be compared. */
function readQuestionForm(pause: { schema: Json; values: Json; reviewTaskId: string }, shown: readonly string[]): string | null {
  const form = readSchemaFieldGateForm(pause);
  if (!form || form.fields.length !== new Set(shown).size + 1 || shown.some((name) => HOST_TRANSPORT_KEYS.includes(name))) return null;
  const asks = form.fields.every((field) => field.name === DECISION_FIELD
    ? field.kind === "decision" && field.options.some(({ value }) => value === SEND)
    : field.kind === "fact" && shown.includes(field.name));
  // The database keeps the fields of a stored form in an order of its own.
  const fields = form.fields.map((field) => ({ ...field, seed: null })).sort((a, b) => (a.name < b.name ? -1 : 1));
  return asks ? JSON.stringify([form.heading, form.description, fields]) : null;
}

/** True when the document names the step `gate` in its own place only: it is listed under its id, that id is the value of
 * one `id` key, and only the flow's list and ways refer to it. The compiler signs a pause with the step under this same
 * rule; without it the host places the pause by position, where another step's form can be drawn. */
function isNamedOnce(flow: Json, gate: string): boolean {
  const count = (key: string): number => {
    let found = 0;
    JSON.stringify(flow, (at, value: unknown) => { if (at === key && value === gate) found += 1; return value; });
    return found;
  };
  const list = (key: string, ...ends: string[]) => (Array.isArray(flow[key]) ? (flow[key] as unknown[]) : [])
    .flatMap((entry) => (ends.length === 0 ? [entry] : ends.map((end) => (isRecord(entry) ? entry[end] : undefined))));
  const places = [...list("nodes"), ...list("control_flow_connections", "from_node", "to_node"),
    ...list("data_flow_connections", "source_node", "destination_node")];
  const refs = flow.$referenced_components;
  const listed = isRecord(refs) && Object.prototype.hasOwnProperty.call(refs, gate) ? refs[gate] : undefined;
  return isRecord(listed) && listed.id === gate && count("id") === 1 &&
    count("$component_ref") === places.filter((ref) => isRecord(ref) && ref.$component_ref === gate).length;
}

/** The steps that only make text from the text they are given. The host does not compare their words with the answer. */
const TEXT_STEPS: ReadonlySet<unknown> = new Set(["PluginTemplateNode", "PluginExtractNode"]);

/** The texts the paused step `gate` shows the person, and its form (`readQuestionForm`), when it asks about the answer of `answering` and about nothing
 * else; null otherwise. The step shows its inputs. Every input comes, directly or through steps that only rewrite text,
 * from an answering step, and every answering step is shown. Each step on the way of a text stands on every way to the step
 * that reads it, so the text shown is made from the newest answer. Core draws each text as a read-only fact, and the
 * decision is the one other field. An edge that cannot be read gives null. */
export function readQuestionAboutAnswer(source: string, gate: string, answering: ReadonlySet<string>): { shown: string[]; form: string } | null {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return null; }
  if (!isRecord(flow) || !Array.isArray(flow.data_flow_connections)) return null;
  const edges = readStepDataEdges(flow);
  const ways = readWays(flow);
  if (ways === null || edges.length < flow.data_flow_connections.length) return null;
  const steps = new Map<string, Json[]>();
  forEachRunStep(flow, ({ node, id }) => { if (id !== null) steps.set(id, [...(steps.get(id) ?? []), node as Json]); });
  const inputsOf = (id: string): string[] | null => {
    const nodes = steps.get(id);
    const inputs = nodes?.length === 1 ? nodes[0]!.inputs : undefined;
    if (!Array.isArray(inputs) || inputs.length === 0) return null;
    const titles = inputs.map((entry) => (isRecord(entry) ? entry.title : undefined));
    return titles.every((title): title is string => typeof title === "string" && title !== "") ? titles : null;
  };

  const shown = inputsOf(gate);
  const node = steps.get(gate)?.[0];
  const metadata = node && hasOnly(node, STEP_KEYS) ? node.metadata : undefined;
  const declared = isRecord(metadata) && isRecord(metadata.cinatra) && hasOnly(metadata.cinatra, STEP_DECLARATION_KEYS) ? metadata.cinatra : null;
  const schema = isRecord(declared?.inputMessageSchema) && hasOnly(declared.inputMessageSchema, FORM_KEYS) ? declared.inputMessageSchema : null;
  if (shown === null || declared?.surfaceGateInputs !== true || schema === null || shown.includes(DECISION_FIELD)) return null;
  if (!(node!.inputs as Json[]).every(({ type }) => type === "string")) return null;
  const form = readQuestionForm({ schema, values: {}, reviewTaskId: "question" }, shown);
  if (form === null || !isNamedOnce(flow, gate)) return null;

  const origins = new Set<string>();
  const onWay = new Set<string>();
  /** The text steps whose inputs all come from an answer: each is read once, however many texts it makes. */
  const read = new Set<string>();
  const comesFromAnswer = (step: string, input: string): boolean => {
    const into = edges.filter((e) => e.destination.id === step && e.input === input);
    return into.length > 0 && into.every(({ source: from }) => {
      const id = from.id;
      if (typeof id !== "string" || !everyWayLeadsThrough(ways, id, step, answering)) return false;
      if (answering.has(id)) { origins.add(id); return true; }
      if (read.has(id)) return true;
      const inputs = TEXT_STEPS.has(from.component_type) && !onWay.has(id) ? inputsOf(id) : null;
      if (inputs === null) return false;
      onWay.add(id);
      const all = inputs.every((name) => comesFromAnswer(id, name));
      onWay.delete(id);
      if (all) read.add(id);
      return all;
    });
  };
  return shown.every((input) => comesFromAnswer(gate, input)) && origins.size === answering.size ? { shown, form } : null;
}

/** The use of one send, to be saved with the proposal it files (`createAgentCreationRequest`): it holds only while the
 * run still runs the attempt the person was asked in, and only once. */
export type PersonSend = ReturnType<typeof usedSendSql>;

/**
 * Prove that the arguments of a filing step are the recorded answer a person was asked about and sent on, under the
 * run's lock, and that the send is not used yet. Uses nothing up: the answer is the send, which the save of the proposal
 * uses up. Refuses with `passthrough_step_tool_not_listed`,
 * `passthrough_step_argument_unreadable`, `passthrough_step_answer_not_recorded`, `passthrough_step_answer_not_sent`,
 * `passthrough_step_answer_already_filed`, `action_run_source_stale`, and `action_person_decision_unavailable` when a
 * record cannot be read.
 */
export async function provePersonSentAnswer(input: { orgId: string; runId: string; authority: OrgWriteAuthority;
  proof: VerifiedExecutedRunSource; toolName: string; sent: unknown }): Promise<PersonSend> {
  const { orgId, runId, authority, toolName, sent } = input;
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (!proof) return refuse("action_decision_input_invalid");
  try {
    const { source } = await readCurrentRunStepToolPolicy(runId, orgId, proof);
    // The task of the pause the run last waited at. It stays on the run until the flow answers the person's send.
    const [paused] = await db.select({ taskId: agentRuns.a2aTaskId, inputs: agentRuns.inputParams }).from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
    const taskId = paused?.taskId;
    if (!taskId) return refuse("passthrough_step_answer_not_sent");
    const { resolveWayflowGateNodeClaim } = await import("@cinatra-ai/a2a");
    const gate = verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, contextId: proof.contextId, taskId,
      claim: await resolveWayflowGateNodeClaim(runId, taskId) });
    if (gate === null) return refuse("passthrough_step_answer_not_sent");
    const answering = await readAnsweringSteps({ source, proof, toolName, sent, taskId });
    if (!flowAsksBeforeFiling(source, gate, answering, proof.stepId)) return refuse("passthrough_step_answer_not_sent");
    const question = readQuestionAboutAnswer(source, gate, answering);
    if (question === null) return refuse("passthrough_step_answer_not_sent");
    const { shown, form } = question;
    // The question as the person saw it: the stored pause, with the run's inputs under its values, as the screens read it.
    // It is the form of the bound flow, answer for answer and title for title, and the pause itself holds each shown text.
    const pause = await readDurableHitlGateForContinue(runId, `wayflow-${taskId}`);
    if (pause === null || pause.xRenderer !== SCHEMA_FIELD_FALLBACK_RENDERER_ID ||
        !shown.every((name) => typeof pause.values[name] === "string" && pause.values[name].trim() !== "") ||
        readQuestionForm({ schema: pause.inputSchema, values: { ...runInputsForGate(isRecord(paused.inputs) ? paused.inputs : {}, pause.inputSchema), ...pause.values },
          reviewTaskId: pause.reviewTaskId }, shown) !== form) {
      return refuse("passthrough_step_answer_not_sent");
    }
    const gateId = `person_send:${runId}/${taskId}`;

    await withRunActionPolicyTransaction({ orgId, runId, authority, capability: "content.write" }, async (tx) => {
      const { run } = await lockCurrentRunSource(tx, { orgId, runId, proof });
      // The run waited for a person in this attempt, and it is still the pause read above.
      if (run.a2aTaskId !== taskId || run.humanWaitAttemptId !== proof.executionAttemptId) {
        refuse("passthrough_step_answer_not_sent");
      }
      const answers = await tx.select({ values: agentRunHitlPrompts.submittedValues }).from(agentRunHitlPrompts)
        .where(and(eq(agentRunHitlPrompts.runId, runId), eq(agentRunHitlPrompts.stepKey, taskId)));
      // The form may send the texts it shows back beside the decision; anything else is no answer to this question.
      if (answers.length === 0 || !answers.every(({ values }) => isRecord(values) && values[DECISION_FIELD] === SEND &&
          Object.keys(values).every((key) => key === DECISION_FIELD || shown.includes(key)))) {
        refuse("passthrough_step_answer_not_sent");
      }
      const used = await tx.select({ gateId: artifactReviewActionConsumptions.gateId }).from(artifactReviewActionConsumptions)
        .where(eq(artifactReviewActionConsumptions.gateId, gateId));
      if (used.length > 0) refuse("passthrough_step_answer_already_filed");
    });
    return usedSendSql({ gateId, runId, orgId, taskId, shown, stepId: proof.stepId, executionAttemptId: proof.executionAttemptId,
      toolIdentity: { toolName, decisionNodeId: gate, personSend: true }, executedSourceSha256: proof.executedSourceSha256 });
  } catch (err) {
    if (!(err instanceof RunStepToolPolicyRefusal)) throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
    // The read of the bound flow has a code of its own for a run that has stopped or moved on. It is the same reason.
    throw err.code === "step_tool_run_source_inactive" ? new RunStepToolPolicyRefusal("action_run_source_stale") : err;
  }
}
