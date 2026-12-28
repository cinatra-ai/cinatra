import "server-only";
// cinatra#6469: the calls an AI step left waiting for a person (cinatra#6468). After each AI step the flow runtime asks
// whether that step left any, and stops at a waiting step of its own when it did. This module holds the ids of those two
// steps and the one reading both ends share: the answer to the question, and the calls the pause is about.
import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { sql } from "drizzle-orm";
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { attemptLeftWaitingCall } from "@/lib/connector-instance-pending-call-store";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import type { db } from "./db";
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

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
export async function waitingCallIdsInTx(
  tx: Pick<typeof db, "execute">,
  step: { runId: string; orgId: string; stepId: string },
): Promise<string[]> {
  const schema = sql.identifier(orgWriteLeaseSchemaName());
  const answer = await tx.execute(sql`
    SELECT c.id FROM ${schema}.connector_instance_pending_call c
      JOIN ${schema}.agent_runs r ON r.id = c.run_id AND r.org_id = c.org_id
     WHERE c.run_id = ${step.runId} AND c.org_id = ${step.orgId} AND c.run_step_id = ${step.stepId} AND c.status = 'pending'
       AND c.run_generation = r.reset_generation AND c.run_attempt_id = r.execution_attempt_id
     ORDER BY c.created_at, c.id`);
  return (rowsOf(answer) as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Did the AI step before the asking step leave calls that wait? `proof` is the asking step's verified signed identity;
 * the AI step is read from its id, never from the request. That step must stand in the source the run is bound to. The
 * answer is read in one statement with the run itself, which must still run under the proof's attempt.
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
  const left = await attemptLeftWaitingCall({ orgId, runId, attemptId: proof.executionAttemptId, stepId });
  if (left === null) throw new HeldCallsRefusal("run_not_running");
  return left;
}
