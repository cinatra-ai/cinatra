// core__0176 — the proposal an agent is installed to be tried out for (cinatra#6310).
// Operator-upgrade twin of the bootstrap DDL in src/lib/drizzle-store.ts, shipped
// in the SAME change.
//
// WHAT. One nullable column on `agent_templates`, the id of the proposal's
// request. No existing row changes: NULL is an ordinary agent.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap,
// changes nothing. DOWN drops the column.
//
// SEQ 0176: the numbers up to 0175 are taken by open changes. Unqualified names
// ride the runner's search_path (the app schema).

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql("ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS test_of_request text;");
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql("ALTER TABLE agent_templates DROP COLUMN IF EXISTS test_of_request;");
}
