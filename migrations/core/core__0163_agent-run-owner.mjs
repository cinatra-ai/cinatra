// cinatra#7661 — nullable run owner and optional limit, recorded at creation.
export const agentRunOwnerDdlSql = `
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_level text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_id text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS limit_level text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS limit_id text;
`;

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(agentRunOwnerDdlSql);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS limit_id;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS limit_level;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS owner_id;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS owner_level;
  `);
}
