/** The context items a person chose when a run was started (cinatra#7756), as JSON text per context slot.
 *  The context card shows them ticked; they are not an answer.
 *  Idempotent, like its twin in src/lib/drizzle-store.ts. */
export const agentRunContextPicksDdlSql = `
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS context_picks text;
`;

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(agentRunContextPicksDdlSql);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS context_picks;
  `);
}
