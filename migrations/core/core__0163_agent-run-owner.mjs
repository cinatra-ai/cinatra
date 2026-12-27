// cinatra#7661 — nullable run owner and optional limit, recorded at creation,
// and the place an agent was installed for on its install record.
export const agentRunOwnerDdlSql = `
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_level text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_id text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS limit_level text;
  ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS limit_id text;
  CREATE OR REPLACE FUNCTION fn_agent_run_owner_fixed() RETURNS trigger LANGUAGE plpgsql AS $body$
  BEGIN
    RAISE EXCEPTION 'the owner and the limit of a run are fixed when it is created';
  END;
  $body$;
  DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON agent_runs;
  CREATE TRIGGER trg_agent_run_owner_fixed
    BEFORE UPDATE OF owner_level, owner_id, limit_level, limit_id ON agent_runs
    FOR EACH ROW WHEN (
      OLD.owner_level IS DISTINCT FROM NEW.owner_level OR
      OLD.owner_id IS DISTINCT FROM NEW.owner_id OR
      OLD.limit_level IS DISTINCT FROM NEW.limit_level OR
      OLD.limit_id IS DISTINCT FROM NEW.limit_id
    ) EXECUTE FUNCTION fn_agent_run_owner_fixed();
`;

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(agentRunOwnerDdlSql);
  pgm.sql("ALTER TABLE installed_extension ADD COLUMN IF NOT EXISTS installed_for jsonb;");
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql("ALTER TABLE installed_extension DROP COLUMN IF EXISTS installed_for;");
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON agent_runs;
    DROP FUNCTION IF EXISTS fn_agent_run_owner_fixed();
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS limit_id;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS limit_level;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS owner_id;
    ALTER TABLE agent_runs DROP COLUMN IF EXISTS owner_level;
  `);
}
