// core__0167 — the item revisions a publish decision was allowed with, on
// `agent_run_publish_decisions` (cinatra#7468).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (`publishDecisionSchemaQueries` in src/lib/artifacts/publication-operation-schema.ts),
// shipped in the SAME change (the core__0134 precedent).
//
// WHAT. ONE additive nullable column, `released_items` (text): the recorded
// items the card showed at another revision when it was allowed, a JSON object
// of recorded revision id to shown revision id, written in the same UPDATE that
// releases the decision and never changed afterwards. null = every item was
// allowed at its recorded revision, or the decision is not released.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. The column add is catalog-only (nullable, no default: no rewrite and
// no scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0134: `up` runs outside a transaction and sets
// lock_timeout = RELEASED_ITEMS_LOCK_TIMEOUT_MS on its session first and resets
// it last, so an ALTER that waits behind a long reader fails (55P03) instead of
// queueing the application's statements behind it. The migration then stops
// with no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the column and what it holds; a released decision then reads as
// allowed at its recorded revisions, which are no longer current for an item a
// person corrected, so nothing of it is sent. Safe only once no deployed code
// reads the column.
//
// SEQ 0167: 0166 is the highest sequence claimed by an open change. A
// rename-only renumber at merge is normal. Unqualified names ride the runner's
// search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const publishDecisionReleasedItemsDdlSql = `ALTER TABLE agent_run_publish_decisions ADD COLUMN IF NOT EXISTS released_items text`;

/** The one statement of `down`: it removes only what `up` added. */
export const publishDecisionReleasedItemsDownSql = `ALTER TABLE agent_run_publish_decisions DROP COLUMN IF EXISTS released_items`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const RELEASED_ITEMS_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds the ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${RELEASED_ITEMS_LOCK_TIMEOUT_MS}`);
  pgm.sql(publishDecisionReleasedItemsDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(publishDecisionReleasedItemsDownSql);
}
