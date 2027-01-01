import "server-only";
// The calls an AI step of a run left waiting for a person (cinatra#6468, cinatra#6469). Which calls count is said here
// once: for the stop that names them (publish-decision-actions.ts) and for the question of the flow runtime, whether
// a step left any (src/app/api/agents/waiting-calls).
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { sql, type SQL } from "drizzle-orm";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import { db } from "./db";

const table = (name: string) => sql`${sql.identifier(orgWriteLeaseSchemaName())}.${sql.identifier(name)}`;

/** The calls `c` the step `stepId` left in the attempt `attempt` of the run `r`. */
const callsOfStep = (stepId: string, attempt: SQL) => sql`
  FROM ${table("connector_instance_pending_call")} c
 WHERE c.run_id = r.id AND c.org_id = r.org_id AND c.run_step_id = ${stepId} AND c.run_attempt_id = ${attempt}`;

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
export async function waitingCallIdsInTx(tx: Pick<typeof db, "execute">, step: { runId: string; orgId: string; stepId: string }): Promise<string[]> {
  const answer = await tx.execute(sql`
    SELECT c.id FROM ${table("agent_runs")} r CROSS JOIN LATERAL (SELECT c.id, c.created_at ${callsOfStep(step.stepId, sql`r.execution_attempt_id`)}
       AND c.status = 'pending' AND c.run_generation = r.reset_generation) c
     WHERE r.id = ${step.runId} AND r.org_id = ${step.orgId}
     ORDER BY c.created_at, c.id`);
  return (rowsOf(answer) as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Whether the AI step `stepId` left calls that no person decided, asked by the conversation `contextId` under the attempt
 * `executionAttemptId`. The run and its calls are read in one statement. The answer is for the attempt that asks: a
 * step goes on with its work while a person stops the run or resumes it under another attempt, and its flow still has
 * to reach its next pause, where the resumed run takes it up. Null when the conversation has no run, or its run waits
 * for a person or has ended.
 */
export async function stepLeftWaitingCalls(step: { contextId: string; executionAttemptId: string; stepId: string }): Promise<boolean | null> {
  // A stop closes the calls that wait (run-transition.ts settleLeaseInTx). They were left all the same, and nobody decided.
  const undecided = sql`(c.status = 'pending' OR (c.status = 'cancelled' AND c.decided_by IS NULL))`;
  const read = async (statuses: SQL): Promise<boolean | null> => {
    const answer = await db.execute(sql`
      SELECT bool_or(EXISTS (SELECT 1 ${callsOfStep(step.stepId, sql`${step.executionAttemptId}`)} AND ${undecided})) AS waiting FROM ${table("agent_runs")} r
       WHERE r.a2a_context_id = ${step.contextId} AND r.status IN (${statuses})`);
    return (rowsOf(answer) as Array<{ waiting: boolean | null }>)[0]?.waiting ?? null;
  };
  // The running runs are few and read through the index on `status`; the stopped ones are read only when none matches.
  return (await read(sql`'running'`)) ?? read(sql`'running', 'queued', 'stopped'`);
}
