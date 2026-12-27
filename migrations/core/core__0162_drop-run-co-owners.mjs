// core__0162 — drop the run co-owner table (cinatra#6973).
// The shared table determines access, so no rows are carried over.
// The runner sets search_path to the app schema. Down restores only the structure.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`DROP TABLE IF EXISTS run_co_owners;`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
  CREATE TABLE IF NOT EXISTS run_co_owners (
    run_id     text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    user_id    text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
    granted_by text NOT NULL REFERENCES public."user"(id),
    granted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS run_co_owners_user_id_idx
    ON run_co_owners (user_id);
`);
}
