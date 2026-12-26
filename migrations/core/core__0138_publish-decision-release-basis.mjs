// core__0138 — the rule a publish decision was released on, on
// `agent_run_publish_decisions` (cinatra#5649).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (`publishDecisionSchemaQueries` in src/lib/artifacts/publication-operation-schema.ts),
// shipped in the SAME change (the core__0134 precedent).
//
// WHAT. ONE additive nullable column, `release_basis` (text): the rule of the
// review fence the Allow passed on, written in the same UPDATE that releases
// the decision and never changed afterwards. 'own_review': the run's own
// approved review of the attempt. 'earlier_reviews': a run with no review of
// its own, on the items of its card that a person approved in an earlier run;
// such a decision serves only the per-item calls whose text the host reads
// from the item's pinned revision. null = a decision not released, or released
// by code older than this column; it behaves as a release on the run's own
// review, as before.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. The column add is catalog-only (nullable, no default: no rewrite and
// no scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0134: `up` runs outside a transaction and sets
// lock_timeout = RELEASE_BASIS_LOCK_TIMEOUT_MS on its session first and resets
// it last, so an ALTER that waits behind a long reader fails (55P03) instead of
// queueing the application's statements behind it. The migration then stops
// with no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the column and what it holds; released decisions then read as
// released on the run's own review. Safe only once no deployed code reads the
// column.
//
// SEQ 0138: 0137 is the highest sequence on main (2026-12-10). A rename-only
// renumber at merge is normal. Unqualified names ride the runner's search_path
// (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const publishDecisionReleaseBasisDdlSql = `ALTER TABLE agent_run_publish_decisions ADD COLUMN IF NOT EXISTS release_basis text`;

/** The one statement of `down`: it removes only what `up` added. */
export const publishDecisionReleaseBasisDownSql = `ALTER TABLE agent_run_publish_decisions DROP COLUMN IF EXISTS release_basis`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const RELEASE_BASIS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds the ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${RELEASE_BASIS_LOCK_TIMEOUT_MS}`);
  pgm.sql(publishDecisionReleaseBasisDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(publishDecisionReleaseBasisDownSql);
}
