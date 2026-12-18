// core__0144 — the paused conversation of a run that waits at a question
// (cinatra#5989).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (src/lib/agent-run-created-at-schema.ts), shipped in the SAME
// change (the core__0138 precedent).
//
// WHAT. ONE new table, `agent_run_waiting_conversations`: one row per run that
// waits, holding the flow runtime's serialized conversation ENCRYPTED, with the
// run's organization, its conversation id, the task that asked, and the sha256
// of the flow the runtime executed. A row goes when the next answer takes it,
// when the run ends or is stopped, with the run itself (ON DELETE CASCADE),
// and at its longest age (the daily retention job).
//
// OLDER CODE ON THIS DATABASE. Adding a table only: older code neither reads
// nor writes it. A row a newer version left behind is never used for an ended
// run; it goes with its run, or at its longest age once the newer code is back.
//
// NO EXISTING TABLE'S ROWS OR COLUMNS CHANGE. The schema-migration gate
// classifies this NON-destructive.
//
// LOCKS. The foreign key takes a SHARE ROW EXCLUSIVE lock on `agent_runs` for
// the create only (the new table is empty: nothing is scanned). As core__0142,
// `up` runs outside a transaction under a bounded lock wait, so a create that
// waits behind a long writer fails (55P03) and the next run replays it.
//
// IDEMPOTENT. CREATE ... IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the table. A waiting run then goes on only while its flow runtime
// is not restarted, as before this migration.
//
// SEQ 0144: 0143 is the highest sequence on main
// (2026-12-17). Unqualified names ride the runner's search_path (the app
// schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const waitingConversationsDdlSql = [
  `CREATE TABLE IF NOT EXISTS agent_run_waiting_conversations (
  run_id       text PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  org_id       text NOT NULL,
  context_id   text NOT NULL,
  task_id      text NOT NULL,
  flow_sha256  text NOT NULL,
  ciphertext   text NOT NULL,
  iv           text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS agent_run_waiting_conversations_created_idx ON agent_run_waiting_conversations (created_at)`,
];

/** The statement of `down`: it removes only what `up` added. */
export const waitingConversationsDownSql = [`DROP TABLE IF EXISTS agent_run_waiting_conversations`];

/** The longest wait for the lock `up` takes (LOCKS above), in ms. */
export const WAITING_CONVERSATIONS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${WAITING_CONVERSATIONS_LOCK_TIMEOUT_MS}`);
  for (const statement of waitingConversationsDdlSql) pgm.sql(statement);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of waitingConversationsDownSql) pgm.sql(statement);
}
