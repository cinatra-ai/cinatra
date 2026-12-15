// core__0143 — the notice a repair owes when its run ended with nothing, on
// `lifecycle_repair` (cinatra#5961).
// Operator-upgrade twin of the fresh-install bootstrap DDL (the `ended_notice`
// line in src/lib/artifacts/artifact-review-gate-schema.ts), shipped in the SAME
// change (the core__0142 precedent).
//
// WHAT. ONE additive nullable column, `ended_notice` (text): 'owed' is written in
// the same commit that escalates a repair because its run ended with nothing
// claimable; 'sent' in the same statement as the notification row that tells the
// reviewed run's initiator; 'none' when the reviewed run names no one to tell.
// null = no such notice: every other repair, and every row older than this
// column.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. The column add is catalog-only (nullable, no default: no rewrite and no
// scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0142: `up` runs outside a transaction and sets
// lock_timeout = ENDED_NOTICE_LOCK_TIMEOUT_MS on its session first and resets it
// last, so an ALTER that waits behind a long reader fails (55P03) instead of
// queueing the application's statements behind it. The migration then stops with
// no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the column and what it holds. Safe only once no deployed code reads
// or writes it.
//
// SEQ 0143: it follows core__0142 of its base change (cinatra#5961, the
// first-leg record); 0141 is claimed by the open change of cinatra#5983. The
// gate needs only a sequence above the highest shipped one. Unqualified names
// ride the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const lifecycleRepairEndedNoticeDdlSql = `ALTER TABLE lifecycle_repair ADD COLUMN IF NOT EXISTS ended_notice text`;

/** The one statement of `down`: it removes only what `up` added. */
export const lifecycleRepairEndedNoticeDownSql = `ALTER TABLE lifecycle_repair DROP COLUMN IF EXISTS ended_notice`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const ENDED_NOTICE_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds the ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${ENDED_NOTICE_LOCK_TIMEOUT_MS}`);
  pgm.sql(lifecycleRepairEndedNoticeDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(lifecycleRepairEndedNoticeDownSql);
}
