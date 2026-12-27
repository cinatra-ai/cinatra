// core__0170 — the context items chosen when a run is started (cinatra#7756).
// Operator-upgrade twin of the fresh-install bootstrap DDL (src/lib/drizzle-store.ts).
//
// WHAT. ONE new nullable column, agent_runs.context_picks: JSON text, one list
// of items per context slot, each item in the form of the run's context answers
// (artifact id, representation revision id, semantic assertion id). It is what
// the context card shows ticked; it is not an answer. NO EXISTING ROW CHANGES.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS. DOWN drops the column.
//
// LOCKS. The column takes no default, so no row is rewritten. `up` still waits
// for the table lock at most AGENT_RUN_CONTEXT_PICKS_LOCK_TIMEOUT_MS.

export const agentRunContextPicksDdlSql = `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS context_picks text`;
export const agentRunContextPicksDownSql = `ALTER TABLE agent_runs DROP COLUMN IF EXISTS context_picks`;

export const AGENT_RUN_CONTEXT_PICKS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${AGENT_RUN_CONTEXT_PICKS_LOCK_TIMEOUT_MS}`);
  pgm.sql(agentRunContextPicksDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(agentRunContextPicksDownSql);
}
