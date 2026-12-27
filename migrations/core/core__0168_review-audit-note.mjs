// core__0168 — the reviewer's note on the audit entry of a review decision
// (cinatra#7513). Operator-upgrade twin of the fresh-install bootstrap DDL (the
// gate-store extension lines in src/lib/artifacts/artifact-review-gate-schema.ts),
// shipped in the SAME change (the core__0135 precedent).
//
// WHAT. ONE additive nullable column, `artifact_review_audit.note` (text): the
// words the reviewer wrote in the Note field, written in the same insert as the
// decision's audit row. It holds the note of a Continue, of a Comment and of a
// change request (a Regenerate or a typed one). null = the reviewer wrote none,
// or the row is older than the column.
//
// No backfill, no default, no constraint change: every existing row reads NULL.
//
// LOCK WAIT. As core__0135: `up` runs outside a transaction and sets lock_timeout
// on its session first and resets it last, so an ALTER that waits behind a long
// reader fails (55P03) instead of queueing the application's statements behind
// it, and the next run replays it. The add itself is catalog-only.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the column and the notes it holds. The other audit columns stay.
//
// SEQ 0168: 0151 is the highest sequence on main (2026-12-27) and the numbers up
// to 0167 are taken by open changes. Unqualified names ride the runner's
// search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const reviewAuditNoteDdlSql = `ALTER TABLE artifact_review_audit ADD COLUMN IF NOT EXISTS note text`;

/** The statement of `down`: it removes only what `up` added. */
export const reviewAuditNoteDownSql = `ALTER TABLE artifact_review_audit DROP COLUMN IF EXISTS note`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const REVIEW_AUDIT_NOTE_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${REVIEW_AUDIT_NOTE_LOCK_TIMEOUT_MS}`);
  pgm.sql(reviewAuditNoteDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(reviewAuditNoteDownSql);
}
