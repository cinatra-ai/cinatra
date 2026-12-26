// core__0154 — drop the unused email send ledger (cinatra#4859).
// Rolling back restores the schema only. Dropped rows are lost.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`DROP TABLE IF EXISTS email_send_events;`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
  CREATE TABLE IF NOT EXISTS email_send_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id text NOT NULL,
    agent_package_name text NOT NULL,
    agent_template_id text NOT NULL,
    campaign_id text,
    channel text NOT NULL DEFAULT 'email',
    recipient_email_normalized text NOT NULL,
    contact_id text,
    run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('attempted','sent','skipped','failed','replied')),
    provider_send_id text,
    idempotency_key text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS email_send_events_cooldown_lookup_idx
    ON email_send_events (org_id, recipient_email_normalized, created_at DESC);
  CREATE INDEX IF NOT EXISTS email_send_events_run_id_idx
    ON email_send_events (run_id, created_at DESC);
`);
}
