/** The time a person stated for a run, until they confirm a schedule (cinatra#7454).
 *  Idempotent, like its twin in src/lib/drizzle-store.ts. */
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
