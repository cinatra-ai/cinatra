/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it, and a
 *  no-op on any database the bootstrap has already created wide. */
export const runStatedScheduleDdlSql = `
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS stated_schedule jsonb;
`;

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(runStatedScheduleDdlSql);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS stated_schedule;
  `);
}
