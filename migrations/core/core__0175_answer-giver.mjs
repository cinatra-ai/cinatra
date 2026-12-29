// core__0175 — who gave the stored answer to a paused step (cinatra#6472).
// Twin of the bootstrap line in src/lib/drizzle-store.ts, shipped in the same change.
//
// One nullable column without a default: every existing row reads NULL, which counts as no person. The add changes only
// the catalog. `up` runs outside a transaction with a lock timeout, so an ALTER that waits behind a long reader fails and
// runs again later. DOWN drops the column and what it holds.

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql("SET lock_timeout = 5000");
  pgm.sql("ALTER TABLE agent_run_hitl_prompts ADD COLUMN IF NOT EXISTS answered_by text");
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql("ALTER TABLE agent_run_hitl_prompts DROP COLUMN IF EXISTS answered_by");
}
