// core__0173 — whom an agent run belongs to, and its second limit (cinatra#7661).
// Operator-upgrade twin of `agentRunOwnerSchemaQueries`
// (src/lib/agent-run-created-at-schema.ts), shipped in the SAME change.
//
// WHAT. Four nullable text columns on `agent_runs`, written when a run is created,
// and a trigger that refuses a later change of any of them. An update that writes
// the same value again passes. No existing row changes.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE and DROP TRIGGER IF
// EXISTS: a replay, or a run after the bootstrap, changes nothing. DOWN drops all.
//
// Unqualified names ride the runner's search_path (the app schema).

export const agentRunOwnerDdlSql = `
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_level text, ADD COLUMN IF NOT EXISTS owner_id text, ADD COLUMN IF NOT EXISTS limit_level text, ADD COLUMN IF NOT EXISTS limit_id text;
CREATE OR REPLACE FUNCTION fn_agent_run_owner_fixed() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'the owner and the limit of a run are fixed when it is created';
END;
$body$;
DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON agent_runs;
CREATE TRIGGER trg_agent_run_owner_fixed BEFORE UPDATE ON agent_runs FOR EACH ROW
WHEN ((OLD.owner_level, OLD.owner_id, OLD.limit_level, OLD.limit_id) IS DISTINCT FROM (NEW.owner_level, NEW.owner_id, NEW.limit_level, NEW.limit_id))
EXECUTE FUNCTION fn_agent_run_owner_fixed();
`;

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(agentRunOwnerDdlSql);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON agent_runs;
DROP FUNCTION IF EXISTS fn_agent_run_owner_fixed();
ALTER TABLE agent_runs DROP COLUMN IF EXISTS limit_id, DROP COLUMN IF EXISTS limit_level, DROP COLUMN IF EXISTS owner_id, DROP COLUMN IF EXISTS owner_level;
`);
}
