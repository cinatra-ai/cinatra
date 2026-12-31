// Who reads a running answer (cinatra#7964): one column on `assistant_turns`.
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (`assistantThreadSchemaQueries` in src/lib/assistant-thread-schema.ts),
// shipped in the SAME change.
//
// WHAT (nullable, no default):
//   read_by  the other requests that read the running answer, each with the time
//            until when that counts. As long as one counts, an answer whose page
//            went away keeps its place in the conversation.
//
// NO OLD ROW CHANGES, and nothing is read: the column add changes only the catalog.
//
// LOCK WAIT. As in `server-owned-answers`: `up` runs outside a transaction with a
// lock_timeout of ANSWER_READERS_LOCK_TIMEOUT_MS. Behind a long transaction it fails
// (55P03) instead of queueing the application's statements behind it, and the next run
// replays it.
//
// The application adds the same column itself when it starts, and `up` then finds
// everything done.
//
// DOWN drops the column. It holds only names of requests and times of a few seconds.
//
// Unqualified names ride the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf: safe to run before or after it. */
export const answerReadersUpSql = ["ALTER TABLE assistant_turns ADD COLUMN IF NOT EXISTS read_by jsonb"];

/** The statements of `down`: they remove only what `up` added. */
export const answerReadersDownSql = ["ALTER TABLE assistant_turns DROP COLUMN IF EXISTS read_by"];

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const ANSWER_READERS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${ANSWER_READERS_LOCK_TIMEOUT_MS}`);
  for (const statement of answerReadersUpSql) pgm.sql(statement);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of answerReadersDownSql) pgm.sql(statement);
}
