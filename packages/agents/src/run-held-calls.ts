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

/** Delete every held call of the template's runs. Runs before the runs themselves are deleted: a held call carries the
 *  arguments of a call and must not outlive its run. */
export function deleteTemplateRunHoldsStatement(input: { schema: string; templateId: string }): SQL {
  const schema = sql.identifier(input.schema);
  return sql`DELETE FROM ${schema}.connector_instance_pending_call WHERE run_id IN (SELECT id FROM ${schema}.agent_runs WHERE template_id = ${input.templateId})`;
}
