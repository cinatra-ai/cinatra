// core__0172 — drop the tables of the removed outgoing webhook job (cinatra#7960).
//
// WHY. core__0010 (cinatra#341) created webhook_outbound_dead_letter for the job
// that sent a chat mention to the web address of an assistant. Nothing queued that
// job any more; the job, its writer of failed deliveries and the store of the
// addresses leave core in the same change. `assistant_profiles` held only such an
// address and its secret. Its store created it on first use without a schema name,
// so it stands in `public`, not in the app schema.
//
// ROWS. A database that still holds rows loses them: no code reads them, no table
// has a foreign key to these two, and they have none of their own.
//
// IDEMPOTENT. `DROP TABLE IF EXISTS` is a no-op where a table never existed. The
// first name is unqualified: the runner sets search_path to the app schema.
//
// DOWN. Recreates both tables empty. Rows dropped by up() are not restored.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`DROP TABLE IF EXISTS webhook_outbound_dead_letter;`);
  pgm.sql(`DROP TABLE IF EXISTS public.assistant_profiles;`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
  CREATE TABLE IF NOT EXISTS webhook_outbound_dead_letter (
    id             bigserial PRIMARY KEY,
    event_kind     text NOT NULL,
    message_id     text NOT NULL,
    target_url     text NOT NULL,
    payload_digest text NOT NULL,
    attempts       integer NOT NULL DEFAULT 1,
    last_status    integer,
    last_error     text,
    failed_at      timestamptz NOT NULL DEFAULT now(),
    created_at     timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS webhook_outbound_dead_letter_key_uniq
    ON webhook_outbound_dead_letter (event_kind, message_id);
  CREATE INDEX IF NOT EXISTS webhook_outbound_dead_letter_failed_at_idx
    ON webhook_outbound_dead_letter (failed_at);
  CREATE TABLE IF NOT EXISTS public.assistant_profiles (
    id text PRIMARY KEY,
    payload jsonb NOT NULL
  );
`);
}
