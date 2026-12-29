import "server-only";
// cinatra#6469: the calls an AI step left waiting for a person (cinatra#6468). The flow runtime will stop the run at a
// waiting step of its own after such a step; it does not do so yet. This module holds that step's name and the reading of the calls the stop is about.
import { sql } from "drizzle-orm";
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import type { db } from "./db";

/** The name of the waiting step after the AI step `<step>` begins with this prefix. */
export const HELD_CALLS_GATE_NODE_PREFIX = "cinatra_held_calls_gate__";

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
