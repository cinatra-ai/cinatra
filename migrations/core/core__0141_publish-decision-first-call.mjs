// core__0141 — when the first publishing call under a publish decision was
// started, on `agent_run_publish_decisions` (cinatra#5983).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (`publishDecisionSchemaQueries` in src/lib/artifacts/publication-operation-schema.ts),
// shipped in the SAME change (the core__0138 precedent).
//
// WHAT. ONE additive nullable column, `first_call_at` (timestamptz): stamped
// once, in the UPDATE with which a publishing call claims its released decision
// (publish-decision-store claimPublishCall), and never changed or cleared
// afterwards (the call's end does not touch it). It means a publishing call was
// STARTED under this decision; it does NOT prove that the action outside
// Cinatra completed. null = no publishing call was ever started under the
// decision, or every call under it was started by code older than this column.
// Nothing reads it yet; no behaviour changes.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. The column add is catalog-only (nullable, no default: no rewrite and
// no scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0138: `up` runs outside a transaction and sets
// lock_timeout = FIRST_CALL_LOCK_TIMEOUT_MS on its session first and resets it
// last, so an ALTER that waits behind a long reader fails (55P03) instead of
// queueing the application's statements behind it. The migration then stops
// with no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the column and what it holds. Safe only once no deployed code
// reads the column.
//
// SEQ 0141: 0138 is the highest sequence on main (2026-12-15); 0139 and 0140
// are claimed by open changes of cinatra#5961. The gate needs only a sequence
// above the highest shipped one, so the gap is allowed; if this lands before
// them, they are renamed, and if they land first, this needs no rename.
// Unqualified names ride the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const publishDecisionFirstCallDdlSql = `ALTER TABLE agent_run_publish_decisions ADD COLUMN IF NOT EXISTS first_call_at timestamptz`;

/** The one statement of `down`: it removes only what `up` added. */
export const publishDecisionFirstCallDownSql = `ALTER TABLE agent_run_publish_decisions DROP COLUMN IF EXISTS first_call_at`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const FIRST_CALL_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds the ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${FIRST_CALL_LOCK_TIMEOUT_MS}`);
  pgm.sql(publishDecisionFirstCallDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(publishDecisionFirstCallDownSql);
}
