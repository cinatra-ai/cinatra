// core__0142 — the record that a run's first leg of execution has ended, on
// `agent_runs` (cinatra#5961).
// Operator-upgrade twin of the fresh-install bootstrap DDL (the
// `execution_leg` and `execution_leg_ended_at` lines in
// src/lib/drizzle-store.ts), shipped in the SAME change (the core__0138
// precedent).
//
// WHAT. TWO additive nullable columns:
//   - `execution_leg` (integer): the status compare-and-set raises it by 1 on
//     every edge into `running` (a dispatch or a resume claim starts one leg of
//     the run's execution). null reads as 0.
//   - `execution_leg_ended_at` (timestamptz): written on ONE road only, the
//     worker's first dispatch of a run, once the runtime answered that leg's task
//     in a final state and the handling of that answer ended (its produced
//     work written, its status move decided; work the handler starts without
//     awaiting it, such as the skill autosave, may still run: see the column
//     comment in packages/agents/src/schema.ts), only while `execution_leg` is
//     still that leg's number; cleared by
//     every edge into `running`. Every other road (every resume, its replays,
//     the external dispatch, the recovery of an unrecorded hold) never writes
//     it, so after any resume it stays NULL. It does not mean the run is
//     terminal, and it is never written for a worker that died or a send that
//     failed or timed out.
// Nothing reads either column yet; no behaviour changes.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. Each column add is catalog-only (nullable, no default: no rewrite and
// no scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0138: `up` runs outside a transaction and sets
// lock_timeout = EXECUTION_LEG_LOCK_TIMEOUT_MS on its session first and resets
// it last, so an ALTER that waits behind a long reader fails (55P03) instead of
// queueing the application's statements behind it. The migration then stops
// with no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the two columns and what they hold. Safe only once no deployed
// code reads or writes them.
//
// SEQ 0142: 0138 is the highest sequence on main (2026-12-15) and 0141 is
// claimed by the open change of cinatra#5983; the gate needs only a sequence
// above the highest shipped one, so the gap is allowed. Unqualified names ride
// the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const executionLegDdlSql = [
  `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS execution_leg integer`,
  `ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS execution_leg_ended_at timestamptz`,
];

/** The statements of `down`: they remove only what `up` added. */
export const executionLegDownSql = [
  `ALTER TABLE agent_runs DROP COLUMN IF EXISTS execution_leg_ended_at`,
  `ALTER TABLE agent_runs DROP COLUMN IF EXISTS execution_leg`,
];

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const EXECUTION_LEG_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds each ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${EXECUTION_LEG_LOCK_TIMEOUT_MS}`);
  for (const statement of executionLegDdlSql) pgm.sql(statement);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of executionLegDownSql) pgm.sql(statement);
}
