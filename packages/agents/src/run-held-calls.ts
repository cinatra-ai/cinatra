import "server-only";
// cinatra#6469: the calls an AI step left waiting for a person (cinatra#6468). After each AI step the flow runtime asks
// whether that step left any, and stops at a waiting step of its own when it did. This module holds the ids of those two
// steps and the one reading both ends share: the answer to the question, and the calls the pause is about.
import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { listWaitingRunCallsOfStep } from "@/lib/connector-instance-pending-call-store";
import { readCurrentRunStepToolPolicy, RunStepToolPolicyRefusal } from "./agent-run-serde";

/** The flow runtime names the two steps it places after the AI step `<step>` with these prefixes. */
export const HELD_CALLS_CHECK_NODE_PREFIX = "cinatra_held_calls_check__";
export const HELD_CALLS_GATE_NODE_PREFIX = "cinatra_held_calls_gate__";

/** The question came from no such step, or its run no longer runs under the asking step's attempt and source. */
export class HeldCallsRefusal extends Error {
  constructor(readonly code: "step_not_a_check" | "run_not_running") {
    super(code);
    this.name = "HeldCallsRefusal";
  }
}

/** The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made. */
export async function waitingCallsAfterStep(runId: string, orgId: string, stepId: string): Promise<string[]> {
  return (await listWaitingRunCallsOfStep({ orgId, runId, stepId })).map((call) => call.id);
}

/**
 * Did the AI step before the asking step leave calls that wait? `proof` is the asking step's verified signed identity;
 * the AI step is read from its id, never from the request. That step must stand in the source the run is bound to, and
 * the run must still run under the proof's attempt.
 */
export async function stepLeftWaitingCalls(input: { runId: string; orgId: string; proof: VerifiedExecutedRunSource }): Promise<boolean> {
  const { runId, orgId, proof } = input;
  if (!proof.stepId.startsWith(HELD_CALLS_CHECK_NODE_PREFIX)) throw new HeldCallsRefusal("step_not_a_check");
  const stepId = proof.stepId.slice(HELD_CALLS_CHECK_NODE_PREFIX.length);
  try {
    await readCurrentRunStepToolPolicy(runId, orgId, { ...proof, stepId });
  } catch (err) {
    // Only the reader's own refusal says that the run does not run under this proof; any other fault is not an answer.
    if (!(err instanceof RunStepToolPolicyRefusal)) throw err;
    throw new HeldCallsRefusal("run_not_running");
  }
  return (await waitingCallsAfterStep(runId, orgId, stepId)).length > 0;
}
