import "server-only";
// The calls an AI step of a run left waiting for a person (cinatra#6468, cinatra#6469). Which calls count is said here
// once: for the stop that names them (publish-decision-actions.ts) and for the question of the flow runtime, whether
// a step left any (src/app/api/agents/waiting-calls).
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { sql } from "drizzle-orm";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import { db } from "./db";

const table = (name: string) => sql`${sql.identifier(orgWriteLeaseSchemaName())}.${sql.identifier(name)}`;

/** The waiting calls `c` of the step `stepId` in the present attempt of the run `r`. */
const waitingCallsOfStep = (stepId: string) => sql`
  FROM ${table("connector_instance_pending_call")} c
 WHERE c.run_id = r.id AND c.org_id = r.org_id AND c.run_step_id = ${stepId} AND c.status = 'pending'
   AND c.run_generation = r.reset_generation AND c.run_attempt_id = r.execution_attempt_id`;

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
export async function waitingCallIdsInTx(tx: Pick<typeof db, "execute">, step: { runId: string; orgId: string; stepId: string }): Promise<string[]> {
  const answer = await tx.execute(sql`
    SELECT c.id FROM ${table("agent_runs")} r CROSS JOIN LATERAL (SELECT c.id, c.created_at ${waitingCallsOfStep(step.stepId)}) c
     WHERE r.id = ${step.runId} AND r.org_id = ${step.orgId}
     ORDER BY c.created_at, c.id`);
  return (rowsOf(answer) as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Whether the AI step `stepId` left calls that wait, asked by the run of the conversation `contextId` under the attempt
 * `executionAttemptId`. The run and its calls are read in one statement. Null when no such run is running: it is
 * queued, waits, was stopped or has ended, or it was started again under another attempt.
 */
export async function stepLeftWaitingCalls(step: { contextId: string; executionAttemptId: string; stepId: string }): Promise<boolean | null> {
  const answer = await db.execute(sql`
    SELECT EXISTS (SELECT 1 ${waitingCallsOfStep(step.stepId)}) AS waiting FROM ${table("agent_runs")} r
     WHERE r.a2a_context_id = ${step.contextId} AND r.execution_attempt_id = ${step.executionAttemptId} AND r.status = 'running'`);
  const [run] = rowsOf(answer) as Array<{ waiting: boolean }>;
  return run ? run.waiting : null;
}
