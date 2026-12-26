// core__0149 — the tolerated failures of the steps a run's agents declared
// optional (cinatra#6415).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (src/lib/agent-run-created-at-schema.ts), shipped in the SAME
// change (the core__0138 precedent).
//
// WHAT. ONE new table, `agent_run_optional_step_failures`: one row per
// tolerated failure of a step its agent declared optional
// (`metadata.cinatra.optional`), written by the flow runtime through
// src/app/api/agents/optional-step-failure before the run goes on with the
// step's next step: the run, its organization and execution attempt, the step
// as its agent's flow names it, the failing call's node, the kind of failure, a
// short code and one plain sentence. A row goes with its run (ON DELETE
// CASCADE). One row per run, attempt and failing call: a replay of the same
// signed record inside its lifetime adds none (agent_run_optional_step_failures_once_idx).
//
// OLDER CODE ON THIS DATABASE. Adding a table only: older code neither reads
// nor writes it, and an older flow runtime refuses to load a flow that
// declares an optional step.
//
// NO EXISTING TABLE'S ROWS OR COLUMNS CHANGE. The schema-migration gate
// classifies this NON-destructive.
//
// LOCKS. The foreign key takes a SHARE ROW EXCLUSIVE lock on `agent_runs` for
// the create only (the new table is empty: nothing is scanned). As core__0144,
// `up` runs outside a transaction under a bounded lock wait, so a create that
// waits behind a long writer fails (55P03) and the next run replays it.
//
// IDEMPOTENT. CREATE ... IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing.
//
// DOWN drops the table: the recorded failures of runs go with it.
//
// SEQ 0149: 0146 is the highest sequence on main (2026-12-22) and 0148 is taken by a change that merges first. Unqualified
// names ride the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const optionalStepFailuresDdlSql = [
  `CREATE TABLE IF NOT EXISTS agent_run_optional_step_failures (
  id                    text PRIMARY KEY,
  run_id                text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  org_id                text NOT NULL,
  execution_attempt_id  text NOT NULL,
  step_id               text NOT NULL,
  node_id               text NOT NULL,
  kind                  text NOT NULL,
  error_code            text NOT NULL,
  sentence              text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS agent_run_optional_step_failures_run_idx ON agent_run_optional_step_failures (run_id)`,
  `CREATE INDEX IF NOT EXISTS agent_run_optional_step_failures_org_idx ON agent_run_optional_step_failures (org_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS agent_run_optional_step_failures_once_idx ON agent_run_optional_step_failures (run_id, execution_attempt_id, node_id)`,
];

/** The statement of `down`: it removes only what `up` added. */
export const optionalStepFailuresDownSql = [`DROP TABLE IF EXISTS agent_run_optional_step_failures`];

/** The longest wait for the lock `up` takes (LOCKS above), in ms. */
export const OPTIONAL_STEP_FAILURES_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${OPTIONAL_STEP_FAILURES_LOCK_TIMEOUT_MS}`);
  for (const statement of optionalStepFailuresDdlSql) pgm.sql(statement);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of optionalStepFailuresDownSql) pgm.sql(statement);
}
