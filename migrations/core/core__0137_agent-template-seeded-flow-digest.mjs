// core__0137 — the digest of the flow a row was seeded or installed with, on
// `agent_templates` (cinatra#4903). Operator-upgrade twin of the fresh-install
// bootstrap DDL (the seeded_flow_digest line in src/lib/drizzle-store.ts),
// shipped in the SAME change (the core__0130 precedent).
//
// WHAT. ONE additive nullable column, `seeded_flow_digest` (text, sha256 hex):
// the canonical digest of the flow columns (source_nl, compiled_plan,
// input_schema, output_schema, approval_policy, type, task_spec, lg_graph_code,
// lg_graph_id) as the bundled seed or the package install wrote them, in the
// same write. An edit on the installation (agent_update, a recompile) changes
// those columns and leaves this one, so a stored flow that no longer matches it
// was edited there. null = unknown: a row written before this column existed,
// or by another writer. NOTHING READS IT TO DECIDE YET: the boot refresh that
// reads it lands later.
//
// NO BACKFILL AND NO STORED VALUE CHANGES. No default, no constraint: every
// existing row reads NULL. The schema-migration gate classifies this
// NON-destructive.
//
// LOCKS. The column add is catalog-only (nullable, no default: no rewrite and
// no scan), so its ACCESS EXCLUSIVE lock is held for milliseconds once granted.
//
// LOCK WAIT. As core__0130: `up` runs outside a transaction and sets
// lock_timeout = SEEDED_FLOW_DIGEST_LOCK_TIMEOUT_MS on its session first and
// resets it last, so an ALTER that waits behind a long reader fails (55P03)
// instead of queueing the application's statements behind it. The migration
// then stops with no ledger row, and the next run replays it.
//
// IDEMPOTENT. ADD COLUMN IF NOT EXISTS: a replay, or a run after the bootstrap
// line, changes nothing.
//
// DOWN drops the column and every stored digest with it. Safe only once no
// deployed code reads the column.
//
// SEQ 0137: 0136 is the highest sequence on main (2026-11-30). A rename-only
// renumber at merge is normal. Unqualified names ride the runner's search_path
// (the app schema).

/** Idempotent DDL mirroring the bootstrap line — safe to run after it. */
export const agentTemplateSeededFlowDigestDdlSql = `ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS seeded_flow_digest text`;

/** The one statement of `down`: it removes only what `up` added. */
export const agentTemplateSeededFlowDigestDownSql = `ALTER TABLE agent_templates DROP COLUMN IF EXISTS seeded_flow_digest`;

/** The longest wait for the lock `up` takes (LOCK WAIT above), in ms. */
export const SEEDED_FLOW_DIGEST_LOCK_TIMEOUT_MS = 5_000;

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql" | "noTransaction">} pgm */
export function up(pgm) {
  // One autocommit statement each; the lock_timeout is the session's, so it
  // binds the ALTER between the SET and the RESET.
  pgm.noTransaction();
  pgm.sql(`SET lock_timeout = ${SEEDED_FLOW_DIGEST_LOCK_TIMEOUT_MS}`);
  pgm.sql(agentTemplateSeededFlowDigestDdlSql);
  pgm.sql("RESET lock_timeout");
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  pgm.sql(agentTemplateSeededFlowDigestDownSql);
}
