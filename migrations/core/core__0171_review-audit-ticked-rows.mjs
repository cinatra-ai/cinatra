// core__0171 — the rows a person left ticked in the review of a list, on the audit
// entry of the decision (cinatra#7947). Operator-upgrade twin of the fresh-install
// bootstrap DDL (the gate-store extension lines in
// src/lib/artifacts/artifact-review-gate-schema.ts), shipped in the SAME change
// (the core__0135 precedent).
//
// WHAT. ONE additive nullable column, `artifact_review_audit.ticked_rows` (jsonb):
// an array of row keys, written in the same insert as the decision's audit row. The
// row already names the item and its version, so the ticks belong to exactly that
// version. null = the item's view sent no ticks, or the row is older than the column.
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
// DOWN drops the column and the ticks it holds. The other audit columns stay.
//
// SEQ 0171: 0151 is the highest sequence on main (2026-12-27) and the numbers up
// to 0170 are taken by open changes. One of them, 0168 (cinatra#7513), adds another
// column to this table; the two do not depend on each other. Unqualified names ride
// the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const reviewAuditTickedRowsDdlSql = `ALTER TABLE artifact_review_audit ADD COLUMN IF NOT EXISTS ticked_rows jsonb`;

/** The statement of `down`: it removes only what `up` added. */
export const reviewAuditTickedRowsDownSql = `ALTER TABLE artifact_review_audit DROP COLUMN IF EXISTS ticked_rows`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const REVIEW_AUDIT_TICKED_ROWS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${REVIEW_AUDIT_TICKED_ROWS_LOCK_TIMEOUT_MS}`);
  pgm.sql(reviewAuditTickedRowsDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(reviewAuditTickedRowsDownSql);
}
