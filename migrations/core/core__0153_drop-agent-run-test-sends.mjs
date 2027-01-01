// core__0153 — drop the unused test send ledger (cinatra#4860).
//
// WHY. core__0067 (cinatra#1625) created agent_run_test_sends as the ledger of
// the run-scoped test send in core. That send left core in cinatra#4513: a test
// email is a step of the agent's flow now, and no core code and no pinned
// extension reads or writes the table since then. This change removes the
// table and its two indexes from the fresh-install bootstrap DDL
// (src/lib/drizzle-store.ts) and the Drizzle definition
// (packages/agents/src/schema.ts); `CREATE TABLE IF NOT EXISTS` is a no-op on
// an existing database, so this module removes the table there.
//
// ROWS. A database that still holds rows (written before cinatra#4513) loses
// them: no code reads them and no table has a foreign key to this one. Its own
// foreign key, to agent_runs, and its indexes drop with the table.
//
// IDEMPOTENT. `DROP TABLE IF EXISTS` is a no-op on a schema that never had the
// table (a fresh install ledger-fakes this module anyway) or already dropped
// it. Unqualified name: the runner sets search_path to the app schema.
//
// DOWN. Recreates the empty table and its indexes in the core__0067 shape.
// Rows dropped by up() are not restored.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`DROP TABLE IF EXISTS agent_run_test_sends;`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
  CREATE TABLE IF NOT EXISTS agent_run_test_sends (
    id                  text PRIMARY KEY,
    run_id              text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    submission_id       text NOT NULL,
    seq                 integer NOT NULL,
    status              text NOT NULL DEFAULT 'sending',
    recipient_email     text,
    selected_draft_ids  jsonb NOT NULL,
    result_json         jsonb,
    claimed_at          timestamptz NOT NULL DEFAULT now(),
    lease_expires_at    timestamptz NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS agent_run_test_sends_run_id_submission_id_uniq
    ON agent_run_test_sends (run_id, submission_id);
  CREATE INDEX IF NOT EXISTS agent_run_test_sends_run_id_idx
    ON agent_run_test_sends (run_id);
`);
}
