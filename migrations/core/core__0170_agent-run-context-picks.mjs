// core__0170 — the context items chosen when a run is started (cinatra#7756).
// Operator-upgrade twin of the fresh-install bootstrap DDL (src/lib/drizzle-store.ts).
//
// WHAT. ONE new nullable column, agent_runs.context_picks: JSON text, one list
// of items per context slot, each item in the form of the run's context answers
// (artifact id, representation revision id, semantic assertion id). It is what
// the context card shows ticked; it is not an answer. NO EXISTING ROW CHANGES.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS. DOWN drops the column.

export const agentRunContextPicksDdlSql = `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS context_picks text`;
export const agentRunContextPicksDownSql = `ALTER TABLE agent_runs DROP COLUMN IF EXISTS context_picks`;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function up(pgm) {
  pgm.sql(agentRunContextPicksDdlSql);
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(agentRunContextPicksDownSql);
}
