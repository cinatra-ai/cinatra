// The server owns the answer of a conversation (cinatra#7964): the columns and
// indexes for it on `assistant_turns` and `assistant_threads`.
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (`assistantThreadSchemaQueries` in src/lib/assistant-thread-schema.ts),
// shipped in the SAME change.
//
// WHAT, on `assistant_turns` (all nullable, no default):
//   message_id, prompt_message_id  the message that shows this answer, and the
//                                  message that it answers;
//   answer_slot                    the place that a running answer takes in its
//                                  conversation; empty = it takes none;
//   lease_expires_at               until when the server that runs the answer has
//                                  promised to renew;
//   stop_requested_at              somebody pressed "Stop";
//   end_reason                     done, stopped, error, lost (its server is
//                                  gone) or left (its page is gone). `status`
//                                  keeps its three values.
// On `assistant_threads`: write_version, last_writer_id and last_writer_seq: which
// save of the conversation was the last. Every row starts at version 1; 0 is kept
// for a save that makes the conversation (src/lib/thread-write-version.ts).
//
// TWO UNIQUE INDEXES, both partial. The first allows one RUNNING answer per place
// and conversation, the second one answer per message. An answer that was lost
// keeps its message, and does not stand in the way of a new one. One whose page is gone
// does: the page can ask again, and two answers to one message do everything twice.
//
// ONE PLAIN INDEX for the read of a conversation, which asks for each answer whether
// its message has another one. The unique index cannot serve it: it leaves out the
// answers that were lost.
//
// OLD ROWS CANNOT MAKE THEM FAIL. An ended server can have left several answers
// of one conversation on `running`. Each index covers only rows with a value in a
// column that this migration creates, and no old row has one. So all three indexes
// start empty, and no old row changes.
//
// WHY `destructive` IN THE FRAGMENT. migrations/README.md counts a unique index
// and a CHECK on an existing table as such. Nothing is removed or rewritten:
// `write_version` has a constant default, which Postgres stores in the catalog.
//
// LOCKS. As core__0126: `up` runs outside a transaction, one statement at a time.
// The columns and the CHECK change only the catalog: the CHECK goes in NOT VALID
// and is then validated, and reads and writes go on during that. Each unique index
// is built from no rows; writes to the table wait for the time of one scan, reads do
// not. The plain index is built CONCURRENTLY as in core__0128, so nothing waits. A
// build of this kind that fails leaves an INVALID index of its name, which `IF NOT
// EXISTS` would keep, so such a one is dropped first.
//
// LOCK WAIT. `up` sets lock_timeout on its session first and resets it last. The
// limit is per statement. A statement that waits longer behind a long reader fails
// (55P03) and does not hold up the application behind it. The migration then stops
// with no ledger row, and the next run does it again: every statement does nothing
// when its result is already there. THE START OF THE APPLICATION HAS NO SUCH LIMIT:
// it runs the bootstrap DDL first, under its own budget of 120 s, and `up` then
// finds everything done. The limit holds for `cinatra db migrate`.
//
// DOWN drops only what `up` added: versions, leases and end reasons. No message
// and no text of an answer is in these columns.
//
// Unqualified names ride the runner's search_path (the app schema).

/** The longest wait for a lock that `up` takes (LOCK WAIT above), in ms. */
export const SERVER_OWNED_ANSWERS_LOCK_TIMEOUT_MS = 5_000;

const MESSAGE_INDEX = "assistant_turns_message_idx";

/** Idempotent DDL mirroring the bootstrap leaf: safe to run before or after it. */
export const serverOwnedAnswersUpSql = [
  `ALTER TABLE assistant_turns
    ADD COLUMN IF NOT EXISTS message_id text,
    ADD COLUMN IF NOT EXISTS prompt_message_id text,
    ADD COLUMN IF NOT EXISTS answer_slot text,
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz,
    ADD COLUMN IF NOT EXISTS end_reason text`,
  `ALTER TABLE assistant_threads
    ADD COLUMN IF NOT EXISTS write_version bigint NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_writer_id text,
    ADD COLUMN IF NOT EXISTS last_writer_seq bigint`,
  `DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'assistant_turns_end_reason_check'
          AND conrelid = to_regclass('assistant_turns')
      ) THEN
        ALTER TABLE assistant_turns ADD CONSTRAINT assistant_turns_end_reason_check
          CHECK (end_reason IS NULL OR end_reason IN ('done', 'stopped', 'error', 'lost', 'left')) NOT VALID;
      END IF;
    END $$`,
  `ALTER TABLE assistant_turns VALIDATE CONSTRAINT assistant_turns_end_reason_check`,
  `CREATE UNIQUE INDEX IF NOT EXISTS assistant_turns_one_running_answer_uniq
    ON assistant_turns (thread_id, answer_slot)
    WHERE status = 'running' AND answer_slot IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS assistant_turns_answer_message_uniq
    ON assistant_turns (thread_id, message_id)
    WHERE run_id IS NOT NULL AND message_id IS NOT NULL AND end_reason IS DISTINCT FROM 'lost'`,
  `DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_index
         WHERE indexrelid = to_regclass(format('%I.%I', current_schema(), '${MESSAGE_INDEX}')) AND NOT indisvalid
      ) THEN
        EXECUTE format('DROP INDEX %I.%I', current_schema(), '${MESSAGE_INDEX}');
      END IF;
    END $$`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${MESSAGE_INDEX}
    ON assistant_turns (thread_id, message_id) WHERE message_id IS NOT NULL`,
];

/** The statements of `down`: they remove only what `up` added. */
export const serverOwnedAnswersDownSql = [
  `DROP INDEX IF EXISTS ${MESSAGE_INDEX}`,
  "DROP INDEX IF EXISTS assistant_turns_answer_message_uniq",
  "DROP INDEX IF EXISTS assistant_turns_one_running_answer_uniq",
  `ALTER TABLE assistant_turns
    DROP CONSTRAINT IF EXISTS assistant_turns_end_reason_check,
    DROP COLUMN IF EXISTS end_reason,
    DROP COLUMN IF EXISTS stop_requested_at,
    DROP COLUMN IF EXISTS lease_expires_at,
    DROP COLUMN IF EXISTS answer_slot,
    DROP COLUMN IF EXISTS prompt_message_id,
    DROP COLUMN IF EXISTS message_id`,
  `ALTER TABLE assistant_threads
    DROP COLUMN IF EXISTS last_writer_seq,
    DROP COLUMN IF EXISTS last_writer_id,
    DROP COLUMN IF EXISTS write_version`,
];

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${SERVER_OWNED_ANSWERS_LOCK_TIMEOUT_MS}`);
  for (const statement of serverOwnedAnswersUpSql) pgm.sql(statement);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of serverOwnedAnswersDownSql) pgm.sql(statement);
}
