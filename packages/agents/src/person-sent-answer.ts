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
//   - THE FLOW ASKS FIRST: without that step no way through the flow leads from its start, or from the model step, to the
//     filing step. So the send is younger than the answer.
//   - ONCE: a send is used up by one filing. A new attempt asks the person again and gets its own.
// What cannot be read is refused, and a refusal uses nothing up.
// ---------------------------------------------------------------------------
import { and, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { verifyGateNodeClaim } from "@/lib/agent-run-token";

import { RunStepToolPolicyRefusal, readCurrentRunStepToolPolicy, withRunActionPolicyTransaction } from "./agent-run-serde";
import { db } from "./db";
import { answerDigest, assertPassthroughStepTool, lockCurrentRunSource } from "./run-action-decision-consumption";
import { agentRunHitlPrompts, agentRuns, artifactReviewActionConsumptions } from "./schema";
import { forEachRunStep, readStepDataEdges } from "./validate-oas-runtime-invariants";

/** The field a person answers on the paused step, and the one value that files. */
const DECISION_FIELD = "decision";
const SEND = "send";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const refuse = (code: string): never => { throw new RunStepToolPolicyRefusal(code); };

/** The model steps whose recorded answers the sent arguments are. The step's written input is one object whose values
 * are each exactly `{{ name }}`, and the sent object has the same keys. */
async function readAnsweringSteps(input: { source: string; proof: VerifiedExecutedRunSource; toolName: string;
  sent: unknown }): Promise<Set<string>> {
  const { source, proof, toolName, sent } = input;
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
    const answers = await readModelStepAnswer(proof.contextId, proof.executionAttemptId, step);
    if (answers?.get(from[0]!.output) !== answerDigest(sent[key])) return refuse("passthrough_step_answer_not_recorded");
    steps.add(step);
  }
  return steps;
}

/** True when the paused step `gate` stands in front of the filing step on every way through the flow from its start and
 * from each answering step. All of them are steps of the flow itself, and each id names one step; any other shape,
 * and an edge that cannot be read, is false. */
export function flowAsksBeforeFiling(source: string, gate: string, answering: ReadonlySet<string>, filing: string): boolean {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return false; }
  if (!isRecord(flow) || !isRecord(flow.$referenced_components) || !Array.isArray(flow.control_flow_connections)) return false;
  const refs = flow.$referenced_components;
  const stepOf = (ref: unknown): string | null => {
    const key = isRecord(ref) ? ref.$component_ref : undefined;
    const node = typeof key === "string" && Object.prototype.hasOwnProperty.call(refs, key) ? refs[key] : undefined;
    return isRecord(node) && typeof node.id === "string" && node.id !== "" ? node.id : null;
  };
  const own = new Set(Object.keys(refs).map((key) => stepOf({ $component_ref: key })));
  const kinds = new Map<string, unknown[]>();
  forEachRunStep(flow, ({ node, id }) => { if (id !== null) kinds.set(id, [...(kinds.get(id) ?? []), node.component_type]); });
  if ([gate, filing, ...answering].some((id) => !own.has(id) || kinds.get(id)?.length !== 1)) return false;
  if (kinds.get(gate)![0] !== "InputMessageNode") return false;

  const next = new Map<string, string[]>();
  for (const edge of flow.control_flow_connections) {
    const from = isRecord(edge) ? stepOf(edge.from_node) : null;
    const to = isRecord(edge) ? stepOf(edge.to_node) : null;
    if (from === null || to === null) return false;
    next.set(from, [...(next.get(from) ?? []), to]);
  }
  const start = stepOf(flow.start_node);
  if (start === null) return false;
  const reached = new Set<string>([gate]);
  const open = [start, ...answering];
  while (open.length > 0) {
    const step = open.pop()!;
    if (step === filing) return false;
    if (reached.has(step)) continue;
    reached.add(step);
    open.push(...(next.get(step) ?? []));
  }
  return true;
}

/**
 * Prove that the arguments of a filing step are the recorded answer a person sent on, and use that send up, in one
 * transaction under the run's lock. Refuses with `passthrough_step_tool_not_listed`,
 * `passthrough_step_argument_unreadable`, `passthrough_step_answer_not_recorded`, `passthrough_step_answer_not_sent`,
 * `passthrough_step_answer_already_filed`, `action_run_source_stale`, and `action_person_decision_unavailable` when a
 * record cannot be read.
 */
export async function consumePersonSentAnswer(input: { orgId: string; runId: string; authority: OrgWriteAuthority;
  proof: VerifiedExecutedRunSource; toolName: string; sent: unknown }): Promise<void> {
  const { orgId, runId, authority, toolName, sent } = input;
  const proof = parseVerifiedExecutedRunSource(input.proof);
  if (!proof) return refuse("action_decision_input_invalid");
  try {
    const { source } = await readCurrentRunStepToolPolicy(runId, orgId, proof);
    const answering = await readAnsweringSteps({ source, proof, toolName, sent });

    // The task of the pause the run last waited at. It stays on the run until the flow answers the person's send.
    const [paused] = await db.select({ taskId: agentRuns.a2aTaskId }).from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
    const taskId = paused?.taskId;
    if (!taskId) return refuse("passthrough_step_answer_not_sent");
    const { resolveWayflowGateNodeClaim } = await import("@cinatra-ai/a2a");
    const gate = verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, contextId: proof.contextId, taskId,
      claim: await resolveWayflowGateNodeClaim(runId, taskId) });
    if (gate === null || !flowAsksBeforeFiling(source, gate, answering, proof.stepId)) {
      return refuse("passthrough_step_answer_not_sent");
    }

    await withRunActionPolicyTransaction({ orgId, runId, authority, capability: "content.write" }, async (tx) => {
      const { run } = await lockCurrentRunSource(tx, { orgId, runId, proof });
      // The run waited for a person in this attempt, and it is still the pause read above.
      if (run.a2aTaskId !== taskId || run.humanWaitAttemptId !== proof.executionAttemptId) {
        refuse("passthrough_step_answer_not_sent");
      }
      const answers = await tx.select({ values: agentRunHitlPrompts.submittedValues }).from(agentRunHitlPrompts)
        .where(and(eq(agentRunHitlPrompts.runId, runId), eq(agentRunHitlPrompts.stepKey, taskId)));
      if (answers.length === 0 || !answers.every(({ values }) => isRecord(values) && values[DECISION_FIELD] === SEND)) {
        refuse("passthrough_step_answer_not_sent");
      }
      const used = await tx.insert(artifactReviewActionConsumptions).values({ gateId: `person_send:${runId}/${taskId}`,
        runId, orgId, stepId: proof.stepId, toolIdentity: { toolName, decisionNodeId: gate, personSend: true },
        executedSourceSha256: proof.executedSourceSha256 }).onConflictDoNothing()
        .returning({ gateId: artifactReviewActionConsumptions.gateId });
      if (used.length !== 1) refuse("passthrough_step_answer_already_filed");
    });
  } catch (err) {
    if (err instanceof RunStepToolPolicyRefusal) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}
