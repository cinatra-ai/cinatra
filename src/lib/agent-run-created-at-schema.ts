// Bootstrap DDL for `agent_runs.created_at` (cinatra#2911) — a pure string
// builder with ZERO imports, so `drizzle-store.ts` can compose it synchronously
// (same leaf shape as `review-island-grant-schema.ts`).
//
// WHAT THE COLUMN IS. `created_at` records when a run was REQUESTED. The insert
// default is its ONLY legitimate writer (`packages/agents/src/schema.ts`,
// `.notNull().defaultNow()`; the insert in `packages/agents/src/store.ts` never
// names the column). Run listings order by it — the descending index
// `agent_runs_source_lookup_idx` is `(source_type, source_id, created_at DESC)`
// — and the requested-to-started interval is derived from it.
//
// THE DEFECT THIS SHAPE FIXES. These statements used to sit inline in
// `buildCreateStoreSchemaQueries` as
//
//     ALTER TABLE … ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()
//     UPDATE … SET created_at = COALESCE(started_at, completed_at, created_at)
//
// — an UNGUARDED whole-table rewrite with no WHERE clause. The surrounding DDL
// is idempotent (IF NOT EXISTS); that UPDATE was idempotent only against FIXED
// inputs, and `started_at` / `completed_at` are populated LATER in a run's life.
// The bootstrap list was REPLAYED once per fresh server process — the
// `globalThis` flag and the pid-keyed done-marker in `postgres-schema-init.ts`
// suppress it only WITHIN one process, not across restarts — so each replay
// recomputed `created_at` from data that did not exist when the row was
// inserted. A run that reached `running` had its creation time collapsed onto
// `started_at`; a run that FAILED before it ever started had it collapsed onto
// `completed_at`, so the run reported its own end time as its creation time and
// the child rows it owns (its continuation park) appeared to predate it. The
// loss was silent and irreversible: the original value is not recoverable.
//
// THE SHAPE. `created_at` is IMMUTABLE after insert. The column is added
// NULLABLE and WITHOUT a default, which is exactly what makes "never had a
// creation timestamp" distinguishable from "already carries one": a row that
// predates the column lands on NULL, and a row that already has a value is left
// alone because the backfill narrows on `created_at IS NULL`. The default and
// the NOT NULL are applied AFTERWARDS, so the column's final shape is unchanged
// (timestamptz NOT NULL DEFAULT now()) and the insert path keeps relying on the
// database default. Adding the column WITH a default would defeat the guard:
// PostgreSQL fills every existing row with that default, so nothing would be
// NULL and no row would be distinguishable from a row that never had a value.
//
// ON REPLAY all three statements are no-ops: the column exists (ADD COLUMN IF
// NOT EXISTS), no row is NULL (the backfill matches nothing), and the default
// and the constraint are already in place (SET NOT NULL skips its validation
// scan when `attnotnull` is already set). A present `created_at` can no longer
// be recomputed from any other column.
//
// FRESH INSTALL. `agent_runs` is created a few statements earlier by a
// CREATE TABLE that does not carry `created_at`, so on a fresh schema this runs
// against an EMPTY table: the nullable window spans no rows and no concurrent
// insert can observe it.
//
// OPERATOR UPGRADE. Migration twin
// `migrations/core/core__0096_agent-run-created-at-immutable.mjs`. The versioned
// chain carried NOTHING for this column — an operator database only ever
// received it from the bootstrap, which runs ahead of the chain — so the twin
// ships these same three idempotent statements against the runner's search_path.

// A statement of the schema setup, and the mark of the statements that every new process sends
// (cinatra#9008). They stand in this leaf and in no file of their own: the setup is reachable
// from every route, and the number of modules of a route may only shrink.

export type SchemaStatement = {
  text: string;
  values?: unknown[];
  /** Repairs or copies rows and changes no schema: sent also when the schema is up to date. */
  everyNewProcess?: true;
};

/** Marks a statement of the setup that repairs or copies rows. A process that finds the
 *  schema up to date sends these and nothing else of the list. */
export function everyNewProcess(statement: SchemaStatement): SchemaStatement {
  return { ...statement, everyNewProcess: true };
}

/** The record of the last whole setup of a schema: one row with the hash of `setupRecordValue`. */
export const setupRecordTable = (schemaName: string) => `"${schemaName.replaceAll('"', '""')}"."schema_setup"`;

const setupRecordName = (schemaName: string) => `to_regclass('${setupRecordTable(schemaName).replaceAll("'", "''")}')`;

/** What the record holds: the hash of the list (`$1`), of the number of the record's own table and
 *  of the cluster. A dump that is loaded makes the table anew, here or in another cluster, so a
 *  record that comes with it does not count, and what the load lost is made by the next start. */
export const setupRecordValue = (schemaName: string) =>
  `encode(sha256(convert_to($1::text || ' ' || ${setupRecordName(schemaName)}::oid || ' ' || (SELECT system_identifier FROM pg_control_system()), 'UTF8')), 'hex')`;

/** Fails unless the relation of that name is the record: a plain table with this one column. Sent
 *  before anything reads or changes it, so what somebody else has under the name stays as it is.
 *  The database raises the text as an error, because it is no boolean. The migration runner has a
 *  copy (packages/migrations/src/core-migrations.mjs). */
export const setupRecordCheck = (schemaName: string): { text: string } => ({
  text: `SELECT CASE WHEN c.relkind = 'r' AND ARRAY['statements_hash ' || 'pg_catalog.text'::regtype::oid] = ARRAY(
      SELECT a.attname || ' ' || a.atttypid FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)
    THEN true ELSE (c.relname || ' is not the record of the schema setup')::boolean END AS is_record
    FROM pg_class c WHERE c.oid = ${setupRecordName(schemaName)}`,
});

/** Part of the list itself, before every other table: whoever runs the list, in whatever
 *  program, takes the record away before the first change. Only the setup writes it, at the end. */
export function setupRecordSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."schema_setup" (statements_hash text PRIMARY KEY)` },
    setupRecordCheck(schemaName),
    { text: `DELETE FROM ONLY "${s}"."schema_setup" WHERE statements_hash ~ '^[0-9a-f]{64}$'` },
  ];
}

export function agentRunCreatedAtSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS created_at timestamptz` },
    everyNewProcess(
    { text: `UPDATE "${s}"."agent_runs" SET created_at = COALESCE(started_at, completed_at, now()) WHERE created_at IS NULL` },
    ),
    { text: `ALTER TABLE "${s}"."agent_runs" ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL` },
  ];
}

// Independent starter provenance is another immutable run-creation fact.
// Keeping its bootstrap twin on the existing pure run-schema edge preserves
// the locked sign-in graph; neither this column nor created_at is rewritten.
// Pure bootstrap leaf and operator-upgrade twin: distinct from parent_run_id.
// Additive, nullable, no backfill, no cascade or rewrite of existing records.
export function agentRunStartedBySchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS started_by_run_id text` },
    { text: `CREATE INDEX IF NOT EXISTS agent_runs_started_by_run_id_idx ON "${s}"."agent_runs" (started_by_run_id, org_id, created_at) WHERE started_by_run_id IS NOT NULL` },
  ];
}

// The PAUSE CLAIM columns (cinatra#4245): a generation-stamped lease on a paused
// run's own row. Migration twin core__0126, which carries the same statements
// and explains them. No decision reads them yet, and there is no backfill. Each
// statement runs on its own (the bootstrap runs no transaction), so the table
// scan happens only in VALIDATE CONSTRAINT under SHARE UPDATE EXCLUSIVE; each
// CHECK is added NOT VALID while pg_constraint lacks its name and validated
// while it is still NOT VALID, so a replay re-scans nothing.
export function agentRunPauseClaimSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""'); // identifier-position quote
  // The regclass text is a quoted identifier inside a literal: quote the
  // identifier first, then escape the literal (a schema like team"blue).
  const rel = `"${s}"."agent_runs"`.replaceAll("'", "''");
  const guardedCheck = (name: string, body: string) => `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = '${name}'
      AND conrelid = '${rel}'::regclass
  ) THEN
    ALTER TABLE "${s}"."agent_runs"
      ADD CONSTRAINT ${name}
      CHECK (${body}) NOT VALID;
  END IF;
END $$`;
  const guardedValidate = (name: string) => `DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = '${name}'
      AND conrelid = '${rel}'::regclass
      AND NOT convalidated
  ) THEN
    ALTER TABLE "${s}"."agent_runs" VALIDATE CONSTRAINT ${name};
  END IF;
END $$`;
  return [
    { text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS pause_generation bigint NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS pause_claim_token text, ADD COLUMN IF NOT EXISTS pause_claim_phase text, ADD COLUMN IF NOT EXISTS pause_claim_expires_at timestamptz` },
    { text: guardedCheck("agent_runs_pause_claim_phase_chk", "pause_claim_phase IS NULL OR pause_claim_phase IN ('claimed','sending','changes_requested')") },
    { text: guardedCheck("agent_runs_pause_claim_shape_chk", "(pause_claim_token IS NULL AND pause_claim_phase IS NULL AND pause_claim_expires_at IS NULL) OR (pause_claim_token IS NOT NULL AND pause_claim_phase IS NOT NULL AND pause_claim_phase IN ('claimed','sending','changes_requested') AND (pause_claim_phase = 'changes_requested') = (pause_claim_expires_at IS NULL))") },
    { text: guardedValidate("agent_runs_pause_claim_phase_chk") },
    { text: guardedValidate("agent_runs_pause_claim_shape_chk") },
  ];
}

// cinatra#4220: the run's connector-instance binding. Operator-upgrade twin of
// core__0122. Additive, nullable, no backfill, index or constraint.
export function agentRunConnectorInstanceBindingSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [{ text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS connector_instance_binding text` }];
}

// cinatra#5983: when the sender of a Publish send last showed that it is alive
// (run-pause-claim.ts keepSenderAlive). Additive and nullable, with no
// backfill, default, index or constraint: the bootstrap carries it, and no
// migration artifact is required (migrations/README.md, "Additive").
export function agentRunPauseSendAliveSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [{ text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS pause_send_alive_at timestamptz` }];
}

// cinatra#7240: working seconds saved while a run waits for an answer.
// Nullable with no default, backfill, index or constraint. The bootstrap
// alone adds it (migrations/README.md, "Additive").
export function agentRunExecutionSecondsLeftSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [{ text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS execution_seconds_left double precision` }];
}

// `agent_run_waiting_conversations` (cinatra#5989). Operator-upgrade twin: migrations/core/core__0144.
//
// WHAT ONE ROW IS. The paused conversation of ONE run that waits at a question, as the flow runtime serialized it,
// encrypted (src/lib/instance-secrets.ts). The runtime keeps its conversations in memory only; with this row it goes on
// from the step that asked after a restart. The host keeps a run's step results anyway once the run ends; this is the
// same content earlier, and encrypted.
//
// HOW LONG IT LIVES. Only while the run waits: the next answer takes it (DELETE ... RETURNING), the transaction that
// ends or stops the run deletes it, and it goes with its run (ON DELETE CASCADE: a deleted run, an uninstalled agent).
// The daily retention job removes a row older than the longest age (packages/agents/src/run-transition.ts).
export function agentRunWaitingConversationSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."agent_run_waiting_conversations" (
  run_id       text PRIMARY KEY REFERENCES "${s}"."agent_runs"(id) ON DELETE CASCADE,
  org_id       text NOT NULL,
  context_id   text NOT NULL,
  task_id      text NOT NULL,
  flow_sha256  text NOT NULL,
  ciphertext   text NOT NULL,
  iv           text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
)` },
    { text: `CREATE INDEX IF NOT EXISTS agent_run_waiting_conversations_created_idx ON "${s}"."agent_run_waiting_conversations" (created_at)` },
  ];
}

// `agent_run_optional_step_failures` (cinatra#6415). Operator-upgrade twin: migrations/core/core__0149.
//
// WHAT ONE ROW IS. One tolerated failure of a step its agent declared optional (`metadata.cinatra.optional`), written
// by the flow runtime (src/app/api/agents/optional-step-failure) before the run goes on with the step's next step. A
// failure that cannot be written stops the run, so a run that went on past a failed optional step has its row.
//
// HOW LONG IT LIVES. As long as its run (ON DELETE CASCADE).
export function agentRunOptionalStepFailureSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."agent_run_optional_step_failures" (
  id                    text PRIMARY KEY,
  run_id                text NOT NULL REFERENCES "${s}"."agent_runs"(id) ON DELETE CASCADE,
  org_id                text NOT NULL,
  execution_attempt_id  text NOT NULL,
  step_id               text NOT NULL,
  node_id               text NOT NULL,
  kind                  text NOT NULL,
  error_code            text NOT NULL,
  sentence              text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
)` },
    { text: `CREATE INDEX IF NOT EXISTS agent_run_optional_step_failures_run_idx ON "${s}"."agent_run_optional_step_failures" (run_id)` },
    { text: `CREATE INDEX IF NOT EXISTS agent_run_optional_step_failures_org_idx ON "${s}"."agent_run_optional_step_failures" (org_id)` },
    // One row per run, attempt and failing call: a replay of the same signed record adds none.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS agent_run_optional_step_failures_once_idx ON "${s}"."agent_run_optional_step_failures" (run_id, execution_attempt_id, node_id)` },
  ];
}

// `agent_run_models` (cinatra#6978). A new table: the bootstrap carries it, and no migration artifact is required
// (migrations/README.md, "Additive").
//
// WHAT ONE ROW IS. The models one run keeps (packages/agents/src/run-model-store.ts): `models` maps each provider the run
// uses to the model of its first call there. One row per run and one value per provider, so two calls at once cannot keep
// two.
//
// HOW LONG IT LIVES. As long as its run (ON DELETE CASCADE).
export function agentRunModelSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."agent_run_models" (
  run_id     text PRIMARY KEY REFERENCES "${s}"."agent_runs"(id) ON DELETE CASCADE,
  models     jsonb NOT NULL
)` },
  ];
}

// Whom a run belongs to, and its second limit (cinatra#7661): written with the run
// and fixed from then on. Nullable, no backfill. The trigger refuses a change of any
// of the four; an update that writes the same value again passes.
// Operator-upgrade twin: migrations/core/core__0172.
export function agentRunOwnerSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS owner_level text, ADD COLUMN IF NOT EXISTS owner_id text, ADD COLUMN IF NOT EXISTS limit_level text, ADD COLUMN IF NOT EXISTS limit_id text` },
    { text: `CREATE OR REPLACE FUNCTION "${s}"."fn_agent_run_owner_fixed"() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'the owner and the limit of a run are fixed when it is created';
END;
$body$` },
    { text: `DROP TRIGGER IF EXISTS trg_agent_run_owner_fixed ON "${s}"."agent_runs"` },
    { text: `CREATE TRIGGER trg_agent_run_owner_fixed BEFORE UPDATE ON "${s}"."agent_runs" FOR EACH ROW
WHEN ((OLD.owner_level, OLD.owner_id, OLD.limit_level, OLD.limit_id) IS DISTINCT FROM (NEW.owner_level, NEW.owner_id, NEW.limit_level, NEW.limit_id))
EXECUTE FUNCTION "${s}"."fn_agent_run_owner_fixed"()` },
  ];
}
