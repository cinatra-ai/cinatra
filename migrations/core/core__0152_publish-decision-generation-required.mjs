// core__0152: every publish decision has a generation (agent_run_publish_decisions.run_generation).
// Twin of the bootstrap's column in src/lib/artifacts/publication-operation-schema.ts, which creates it NOT NULL.
// No older version runs beside this one, and rows without a generation are not supported: they are marked -1, the
// value of an ended or unknown attempt. Safe to run twice.

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function up(pgm) {
  pgm.sql("UPDATE agent_run_publish_decisions SET run_generation = -1 WHERE run_generation IS NULL");
  pgm.sql("ALTER TABLE agent_run_publish_decisions ALTER COLUMN run_generation SET NOT NULL");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql("ALTER TABLE agent_run_publish_decisions ALTER COLUMN run_generation DROP NOT NULL");
}
