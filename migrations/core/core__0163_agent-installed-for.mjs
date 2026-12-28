// core__0163 — the place a person chose when an agent was installed (cinatra#7661).
// Operator-upgrade twin of the bootstrap DDL in src/lib/drizzle-store.ts, shipped
// in the SAME change.
//
// WHAT. One nullable column on `agent_templates`. No existing row changes: an
// agent without a chosen place keeps NULL, and its owner tier says whose it is.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap,
// changes nothing. DOWN drops the column.
//
// SEQ 0163: the numbers up to 0162 are taken by open changes. Unqualified names
// ride the runner's search_path (the app schema).

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql("ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS installed_for jsonb;");
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql("ALTER TABLE agent_templates DROP COLUMN IF EXISTS installed_for;");
}
