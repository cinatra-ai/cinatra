// Held calls of an agent run (cinatra#6468): what a run's end does with them.
//
// The calls wait in the host's pending-call record
// (src/lib/connector-instance-pending-call-store.ts, the one writer of a new
// row). A run that ended makes no call any more, so its waiting calls close in
// the transaction that ends it: a call that is being recorded holds a share lock
// on the run row, so the end waits for it and then closes it too.

import { sql, type SQL } from "drizzle-orm";

/** Close every waiting call of the run; the stored arguments go with it. */
export function endRunHoldsStatement(input: { schema: string; runId: string }): SQL {
  return sql`UPDATE ${sql.identifier(input.schema)}.connector_instance_pending_call SET status = 'cancelled', args = NULL, updated_at = now() WHERE run_id = ${input.runId} AND status = 'pending'`;
}

/** Delete every held call whose run is gone. Runs right after the runs were deleted, in the same transaction: the delete
 *  takes each run's row first, as the recording of a call and the end of a run do, so it waits for a call that is being
 *  recorded, and this statement then sees that call too. Before the delete it would miss it, and the call's arguments
 *  would outlive its run. A run that exists keeps its calls: a call is recorded only while its run's row is locked. */
export function deleteHoldsOfDeletedRunsStatement(input: { schema: string }): SQL {
  const schema = sql.identifier(input.schema);
  return sql`DELETE FROM ${schema}.connector_instance_pending_call AS held WHERE held.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${schema}.agent_runs AS run WHERE run.id = held.run_id)`;
}
