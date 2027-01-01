// Bootstrap DDL for the durable artifact-claim registry (cinatra#1425, epic
// #1424 foundation) — the tables that make artifact-type CLAIMS DB state:
//
//   - artifact_type_claims           the claim registry: scope × object type,
//                                    lifecycle reserved → active → retiring →
//                                    retired (+ dormant for default claims
//                                    dominated by a dedicated claim), version-
//                                    bound to the claiming extension version.
//   - artifact_claim_events          append-only claim-event log (reserve /
//                                    activate / retire / winner-change with
//                                    actor + version + scope). Carries NO
//                                    foreign key on purpose: history must
//                                    survive claim retirement AND deletion of
//                                    the installed_extension row (the installed
//                                    row is deleted on uninstall today).
//   - artifact_binding_reconcile_queue  durable work queue written atomically
//                                    with every winner change: one
//                                    'binding-reconcile' and one
//                                    're-projection' row per change, consumed
//                                    by the binding write-path sub-issue.
//
// CONSTRAINT MODEL (the arbitration the DB itself enforces):
//   - artifact_type_claims_one_active_per_scope_type — partial UNIQUE
//     (scope, object_type_id) WHERE status = 'active': at most ONE active
//     claim per scope key.
//   - artifact_type_claims_one_live_dedicated — partial UNIQUE
//     (scope, object_type_id) WHERE claim_kind = 'dedicated' AND
//     status <> 'retired': two DEDICATED claimants on the same type at the
//     same scope are a CONFLICT (constraint-backed install error), while
//     dedicated-vs-default coexistence stays legal (the default goes dormant).
//   - artifact_type_claims_one_live_default — the SAME one-live-claimant rule
//     for DEFAULT claims: at most one live default claimant per scope key.
//     This is what makes dormancy/reactivation total: reactivation can never
//     race two dormant defaults into one active slot (the transition SQL
//     updates at most one row per scope key), and a retiring/active overlap
//     of same-rank claims is structurally impossible.
//
// Kind-over-scope PRECEDENCE (dedicated-org > dedicated-platform >
// default-org > default-platform) is cross-scope and therefore resolved in
// the pure policy leaf (`@cinatra-ai/objects` claims module) + the claim
// store, not by a single-table constraint.
//
// A pure string builder with ZERO imports — a synchronous leaf, safe for
// drizzle-store.ts's synchronous require() composition (same contract as
// skill-lifecycle-schema.ts / co-owner-constraint-schema.ts). On an EXISTING
// deployment these tables arrive via migration core__0034; on a fresh
// bootstrap they ship directly here — the two paths converge (idempotent DDL).
// The enum value sets below are a schema contract mirrored by the
// @cinatra-ai/objects `claims` policy leaf; artifact-claim-schema.test.ts
// asserts they stay in sync.

export function artifactClaimSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    // ---- artifact_type_claims: the durable claim registry ----
    // `install_id` is PLAIN TEXT provenance (never an FK): the claim row must
    // survive the deletion of the installed_extension row on uninstall — the
    // uninstall path retires the claim instead. `generation` increments each
    // time a claim (re)becomes the winner for its scope key; bindings carry it
    // and go stale when it moves (epic #1424 transition safety).
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_type_claims" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      scope text NOT NULL,
      object_type_id text NOT NULL,
      claim_kind text NOT NULL,
      extension_package text NOT NULL,
      extension_version text NOT NULL,
      install_id text,
      status text NOT NULL DEFAULT 'reserved',
      generation integer NOT NULL DEFAULT 1,
      dispositions jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT artifact_type_claims_scope_check CHECK (scope = 'platform' OR scope LIKE 'org:_%'),
      CONSTRAINT artifact_type_claims_kind_check CHECK (claim_kind IN ('dedicated','default')),
      CONSTRAINT artifact_type_claims_status_check CHECK (status IN ('reserved','active','dormant','retiring','retired')),
      CONSTRAINT artifact_type_claims_dormant_default_check CHECK (status <> 'dormant' OR claim_kind = 'default')
    )` },
    // At most one ACTIVE claim per (scope, type) — the issue's
    // "partial-unique on ACTIVE per scope key".
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS artifact_type_claims_one_active_per_scope_type
      ON "${q}"."artifact_type_claims" (scope, object_type_id) WHERE status = 'active'` },
    // Two DEDICATED claimants on the same type at the same scope conflict
    // while either is live (anything but 'retired') — the AC-1 constraint.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS artifact_type_claims_one_live_dedicated
      ON "${q}"."artifact_type_claims" (scope, object_type_id) WHERE claim_kind = 'dedicated' AND status <> 'retired'` },
    // ... and at most one live DEFAULT claimant per scope key (see header).
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS artifact_type_claims_one_live_default
      ON "${q}"."artifact_type_claims" (scope, object_type_id) WHERE claim_kind = 'default' AND status <> 'retired'` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_type_claims_type_status_idx
      ON "${q}"."artifact_type_claims" (object_type_id, status)` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_type_claims_scope_idx
      ON "${q}"."artifact_type_claims" (scope)` },

    // ---- artifact_claim_events: append-only claim-event history ----
    // `claim_id` carries NO foreign key ON PURPOSE (the skill_revisions /
    // extension_lifecycle_audit precedent): events are durable history that
    // survives claim retirement and installed_extension deletion, and an FK
    // cascade would fire the append-only trigger below and abort the parent
    // delete. Every column an auditor needs is DENORMALIZED onto the event.
    // `seq` is the AUTHORITATIVE event order (a monotonic identity): `now()`
    // is transaction-stable and ids are random UUIDs, so timestamp+id reads
    // would interleave same-transaction events arbitrarily. Writers order
    // multi-event statements explicitly (single INSERT ... SELECT ... ORDER
    // BY an ordinal), so seq reflects true transition order.
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_claim_events" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      seq bigint GENERATED ALWAYS AS IDENTITY,
      claim_id text NOT NULL,
      scope text NOT NULL,
      object_type_id text NOT NULL,
      event text NOT NULL,
      actor text NOT NULL,
      extension_package text NOT NULL,
      extension_version text NOT NULL,
      generation integer NOT NULL,
      payload jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT artifact_claim_events_event_check CHECK (event IN ('reserve','activate','retire','winner-change'))
    )` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_claim_events_claim_idx
      ON "${q}"."artifact_claim_events" (claim_id, created_at DESC)` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_claim_events_scope_type_idx
      ON "${q}"."artifact_claim_events" (scope, object_type_id, created_at DESC)` },
    // DB-level immutability: any UPDATE or DELETE of an event row raises.
    // Mirrors fn_skill_revisions_append_only / fn_representation_append_only.
    { text: `CREATE OR REPLACE FUNCTION "${q}"."fn_artifact_claim_events_append_only"() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'artifact_claim_events is append-only: % forbidden — claim history is immutable', TG_OP;
END;
$body$` },
    { text: `DROP TRIGGER IF EXISTS trg_artifact_claim_events_append_only ON "${q}"."artifact_claim_events"` },
    { text: `CREATE TRIGGER trg_artifact_claim_events_append_only BEFORE UPDATE OR DELETE ON "${q}"."artifact_claim_events" FOR EACH ROW EXECUTE FUNCTION "${q}"."fn_artifact_claim_events_append_only"()` },

    // ---- artifact_binding_reconcile_queue: reconcile work queue ----
    // Two axes of durable, idempotently-consumable work:
    //   - CLAIM-side (kind 'binding-reconcile' | 're-projection'): one row per
    //     winner change, written in the SAME transaction as the winner
    //     transition, keyed by (scope, object_type_id, claim_event_id).
    //   - OBJECT-side (kind 'binding-reconcile-write', cinatra#1493): one
    //     per-artifact row written in the SAME transaction as the object write
    //     (upsertObjectAndEnqueue) whenever a create / type-change could affect
    //     the row's binding. It carries the concrete (org_id, object_id) so the
    //     consumer reconciles exactly that artifact — the durable record that
    //     makes the write-path reconcile crash-safe (a type-change AWAY from a
    //     claimed type leaves a stale binding no later TYPE sweep can select, so
    //     the object-side axis cannot be a type sweep). claim_event_id is NULL
    //     for a write-driven row (there is no claim event); the shape CHECK
    //     keeps each kind's required columns honest.
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_binding_reconcile_queue" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      scope text NOT NULL,
      object_type_id text NOT NULL,
      claim_event_id text,
      object_id text,
      org_id text,
      kind text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      processed_at timestamptz,
      CONSTRAINT artifact_binding_reconcile_queue_kind_check CHECK (kind IN ('binding-reconcile','re-projection','binding-reconcile-write')),
      CONSTRAINT artifact_binding_reconcile_queue_status_check CHECK (status IN ('pending','done','failed')),
      CONSTRAINT artifact_binding_reconcile_queue_shape_check CHECK (
        CASE WHEN kind = 'binding-reconcile-write'
             THEN object_id IS NOT NULL AND org_id IS NOT NULL
             ELSE claim_event_id IS NOT NULL END)
    )` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_binding_reconcile_queue_pending_idx
      ON "${q}"."artifact_binding_reconcile_queue" (status, created_at)` },
    // Self-heal (cinatra#1493): an operator DB whose queue table was created by
    // the core__0034 bootstrap converges here on boot — a fresh CREATE above
    // already carries these; migration core__0043 is the node-pg-migrate
    // operator path. Every statement is a no-op on a bootstrap-seeded schema.
    { text: `ALTER TABLE "${q}"."artifact_binding_reconcile_queue" ADD COLUMN IF NOT EXISTS object_id text` },
    { text: `ALTER TABLE "${q}"."artifact_binding_reconcile_queue" ADD COLUMN IF NOT EXISTS org_id text` },
    { text: `ALTER TABLE "${q}"."artifact_binding_reconcile_queue" ALTER COLUMN claim_event_id DROP NOT NULL` },
    { text: `DO $reconcile_queue_kind$ BEGIN
      ALTER TABLE "${q}"."artifact_binding_reconcile_queue" DROP CONSTRAINT IF EXISTS artifact_binding_reconcile_queue_kind_check;
      ALTER TABLE "${q}"."artifact_binding_reconcile_queue" ADD CONSTRAINT artifact_binding_reconcile_queue_kind_check CHECK (kind IN ('binding-reconcile','re-projection','binding-reconcile-write'));
      ALTER TABLE "${q}"."artifact_binding_reconcile_queue" DROP CONSTRAINT IF EXISTS artifact_binding_reconcile_queue_shape_check;
      ALTER TABLE "${q}"."artifact_binding_reconcile_queue" ADD CONSTRAINT artifact_binding_reconcile_queue_shape_check CHECK (
        CASE WHEN kind = 'binding-reconcile-write'
             THEN object_id IS NOT NULL AND org_id IS NOT NULL
             ELSE claim_event_id IS NOT NULL END);
    END $reconcile_queue_kind$` },
    // cinatra#1432: the uninstall-operation lineage tables ride THIS claim-system
    // schema leaf so the drizzle-store bootstrap wires the whole claim system
    // through the single existing spread call — holding the drizzle-store
    // file-size ratchet (the #1426 extract-to-hold-the-ratchet pattern). They
    // are the claim system's uninstall archival + replay lineage; kept a
    // separately-exported function below for direct SQL-shape tests.
    ...artifactUninstallOperationSchemaQueries(schemaName),
    // cinatra#1429: the binding write-path support (quarantine + backfill
    // checkpoint tables) + the asserted_by='system' CHECK widening ride the
    // SAME claim-system spread (same ratchet-holding rationale). Spread LAST so
    // the asserted_by reconcile runs after semantic_assertion exists (created by
    // semanticAssertionSchemaQueries, spread earlier in buildCreateStoreSchemaQueries);
    // existing deployments via migration core__0040.
    ...bindingWritePathSchemaQueries(schemaName),
  ];
}

const SYSTEM_CHECK_LIST = "'user','authoring_skill','agent','matcher','system'";

// ---------------------------------------------------------------------------
// Binding write-path support (cinatra#1429, epic #1424) — the tables the
// binding reconcile + per-claim activation gate need, plus the asserted_by
// CHECK widening. Inlined here (zero-import) to ride the single claim-system
// spread and hold the drizzle-store file-size ratchet.
//
//   - object_binding_quarantine  — per-object exclusion set the activation gate
//     populates when an enrolling type's legacy row fails registered-Zod
//     validation; the reconcile + backfill sweep SKIP quarantined rows. Keyed
//     (org_id, object_id); append-idempotent (ON CONFLICT DO NOTHING).
//   - artifact_binding_backfill_checkpoint — resumable backfill watermark (one
//     row per scope × object_type_id × generation; cursor_object_id is the
//     batch watermark), UNIQUE (scope, object_type_id, generation).
//   - sa_assertedby_chk += 'system' — bindings are asserted_by='system' (the
//     service principal driving reconciliation). Guarded reconcile: only
//     re-validates when the constraint is absent or lacks 'system'; existing
//     rows never carry 'system', so widening never rejects.
//
// On an existing deployment these arrive via migration core__0040; on a fresh
// bootstrap they ship here — the two paths converge (idempotent DDL). Kept a
// separately-exported function for direct SQL-shape tests.
// ---------------------------------------------------------------------------
export function bindingWritePathSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  const l = schemaName.replaceAll("'", "''"); // string literal
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."object_binding_quarantine" (
      org_id text NOT NULL,
      object_id text NOT NULL,
      object_type_id text NOT NULL,
      quarantined_generation integer,
      reason text NOT NULL,
      detail jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT object_binding_quarantine_pk PRIMARY KEY (org_id, object_id)
    )` },
    { text: `CREATE INDEX IF NOT EXISTS object_binding_quarantine_type_idx
      ON "${q}"."object_binding_quarantine" (object_type_id)` },
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_binding_backfill_checkpoint" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      scope text NOT NULL,
      object_type_id text NOT NULL,
      generation integer NOT NULL,
      cursor_object_id text,
      processed_count integer NOT NULL DEFAULT 0,
      inserted_count integer NOT NULL DEFAULT 0,
      quarantined_skipped integer NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'running',
      started_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      CONSTRAINT abbc_status_chk CHECK (status IN ('running','done')),
      CONSTRAINT abbc_scope_chk CHECK (scope = 'platform' OR scope LIKE 'org:_%')
    )` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS abbc_one_per_key
      ON "${q}"."artifact_binding_backfill_checkpoint" (scope, object_type_id, generation)` },
    // asserted_by CHECK widening — guarded so repeated bootstraps do not re-scan.
    { text: `DO $abchk$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE c.conname = 'sa_assertedby_chk'
     AND t.relname = 'semantic_assertion'
     AND n.nspname = '${l}';
  IF def IS NULL THEN
    ALTER TABLE "${q}"."semantic_assertion"
      ADD CONSTRAINT sa_assertedby_chk CHECK (asserted_by IN (${SYSTEM_CHECK_LIST}));
  ELSIF position('system' IN def) = 0 THEN
    ALTER TABLE "${q}"."semantic_assertion" DROP CONSTRAINT sa_assertedby_chk;
    ALTER TABLE "${q}"."semantic_assertion"
      ADD CONSTRAINT sa_assertedby_chk CHECK (asserted_by IN (${SYSTEM_CHECK_LIST}));
  END IF;
END $abchk$` },
  ];
}

// ---------------------------------------------------------------------------
// Artifact-extension UNINSTALL-OPERATION lineage (cinatra#1432, epic #1424).
//
//   - artifact_uninstall_operations            one row per uninstall archival
//     run (scope 'platform' | 'org:<id>' × claiming extension), status
//     running → completed (or failed), jsonb checkpoint so an interrupted
//     archival resumes; replayed_at/replayed_install_id set ONCE by the
//     reinstall replay (an operation replays at most once).
//   - artifact_uninstall_operation_assertions  append-only lineage of EXACTLY
//     the semantic_assertion rows an operation archived, denormalized with
//     everything replay needs (org/artifact/extension/asserted_by/principal +
//     assertion_basis so replay restores only the CLASSIC subset — BINDING
//     lineage regenerates from current claims, never replayed as classic);
//     UNIQUE (operation_id, assertion_id) makes checkpoint-resumed archival
//     idempotent; a BEFORE UPDATE OR DELETE trigger raises (immutable history).
//
// No FKs on purpose (the artifact_claim_events precedent above): operation +
// lineage survive installed_extension deletion and assertion-table evolution.
// On an existing deployment these tables arrive via migration core__0037; on a
// fresh bootstrap they ship here — the two paths converge (idempotent DDL).
// ---------------------------------------------------------------------------
export function artifactUninstallOperationSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    // `scope` matches the claim registry's scope vocabulary
    // ('platform' | 'org:<id>'). `checkpoint` carries the resumable cursor
    // ({"orgId","artifactId"} of the last fully-archived artifact).
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_uninstall_operations" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      scope text NOT NULL,
      extension_package text NOT NULL,
      extension_version text NOT NULL,
      actor text NOT NULL,
      status text NOT NULL DEFAULT 'running',
      archived_count integer NOT NULL DEFAULT 0,
      checkpoint jsonb,
      replayed_at timestamptz,
      replayed_install_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      CONSTRAINT artifact_uninstall_operations_scope_check CHECK (scope = 'platform' OR scope LIKE 'org:_%'),
      CONSTRAINT artifact_uninstall_operations_status_check CHECK (status IN ('running','completed','failed'))
    )` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_uninstall_operations_pkg_scope_idx
      ON "${q}"."artifact_uninstall_operations" (extension_package, scope, created_at DESC)` },

    // Append-only lineage: one row per assertion the operation ARCHIVED,
    // written in the SAME transaction as the archive UPDATE (a data-modifying
    // CTE selects from the archived rows), so it is exactly-the-archived-set by
    // construction. `assertion_basis` lets replay restore only the CLASSIC
    // subset (binding lineage regenerates from current claims). UNIQUE
    // (operation_id, assertion_id) makes checkpoint-resumed archival idempotent.
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_uninstall_operation_assertions" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      operation_id text NOT NULL,
      assertion_id text NOT NULL,
      org_id text NOT NULL,
      artifact_id text NOT NULL,
      extension text NOT NULL,
      asserted_by text NOT NULL,
      asserted_by_principal text,
      assertion_basis text NOT NULL DEFAULT 'classic',
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT artifact_uninstall_operation_assertions_basis_check CHECK (assertion_basis IN ('binding','classic')),
      CONSTRAINT artifact_uninstall_operation_assertions_op_assertion_uq UNIQUE (operation_id, assertion_id)
    )` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_uninstall_operation_assertions_op_idx
      ON "${q}"."artifact_uninstall_operation_assertions" (operation_id, org_id, artifact_id)` },
    // DB-level immutability: lineage rows are history (what replay is owed); any
    // UPDATE or DELETE raises. Mirrors fn_artifact_claim_events_append_only.
    { text: `CREATE OR REPLACE FUNCTION "${q}"."fn_artifact_uninstall_op_assertions_append_only"() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'artifact_uninstall_operation_assertions is append-only: % forbidden — uninstall lineage is immutable', TG_OP;
END;
$body$` },
    { text: `DROP TRIGGER IF EXISTS trg_artifact_uninstall_op_assertions_append_only ON "${q}"."artifact_uninstall_operation_assertions"` },
    { text: `CREATE TRIGGER trg_artifact_uninstall_op_assertions_append_only BEFORE UPDATE OR DELETE ON "${q}"."artifact_uninstall_operation_assertions" FOR EACH ROW EXECUTE FUNCTION "${q}"."fn_artifact_uninstall_op_assertions_append_only"()` },
  ];
}

// ---------------------------------------------------------------------------
// Bootstrap DDL for `run_context_selections` — the append-only context
// selection audit — EXTRACTED from drizzle-store.ts into THIS existing leaf
// (cinatra#1430 vertical slice; the extract-leaf pattern that holds the
// drizzle-store file-size ratchet, hosted here rather than a new module so the
// locked route graphs gain no module — the #1429 bindingWritePathSchemaQueries
// accretion precedent). Byte-identical DDL to the block it replaces — no
// semantic change.
//
// Append-only audit row written by the context-agent at every selection.
// PINS the replay-safe triple (artifact_id, representation_revision_id,
// semantic_assertion_id) so future replays of the parent run resolve to the
// EXACT artifact version + the EXACT extension classification that was
// selected at run-time, even if the artifact gets re-classified or the
// representation gets a newer revision later.
//
// Replay-safety guard: like semantic_assertion this table is append-only —
// never UPDATE or DELETE (the BEFORE trigger enforces it). A correction is a
// NEW row, not a mutation.
export function runContextSelectionsSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."run_context_selections" (
  id                          text PRIMARY KEY,
  org_id                      text NOT NULL,
  parent_run_id               text NOT NULL,
  parent_package_name         text NOT NULL,
  slot_id                     text NOT NULL,
  artifact_id                 text NOT NULL,
  representation_revision_id  text NOT NULL,
  semantic_assertion_id       text NOT NULL,
  extension                   text NOT NULL,
  source_scope                text NOT NULL,
  selected_by                 text NOT NULL,
  selection_mode              text NOT NULL,
  selected_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rcs_source_chk CHECK (source_scope IN ('user','team','organization','workspace','project')),
  CONSTRAINT rcs_selectedby_chk CHECK (selected_by IN ('user','agent','autonomous')),
  CONSTRAINT rcs_selmode_chk CHECK (selection_mode IN ('interactive','autonomous'))
)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS rcs_run_idx ON "${q}"."run_context_selections" (org_id, parent_run_id, selected_at)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS rcs_artifact_idx ON "${q}"."run_context_selections" (org_id, artifact_id)`,
    },
    {
      text: `CREATE OR REPLACE FUNCTION "${q}"."fn_run_context_selections_append_only"() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'run_context_selections is append-only: % forbidden — write a NEW audit row to correct a prior selection', TG_OP;
END;
$body$`,
    },
    {
      text: `DROP TRIGGER IF EXISTS trg_run_context_selections_append_only ON "${q}"."run_context_selections"`,
    },
    {
      text: `CREATE TRIGGER trg_run_context_selections_append_only BEFORE UPDATE OR DELETE ON "${q}"."run_context_selections" FOR EACH ROW EXECUTE FUNCTION "${q}"."fn_run_context_selections_append_only"()`,
    },
    // The whole answer of each finalize, beside the per-ref rows above.
    ...runContextAnswersSchemaQueries(schemaName),
  ];
}

/** The table finalize appends ONE row to per finalize of a slot (cinatra#3080). */
export const RUN_CONTEXT_ANSWERS_TABLE = "run_context_answers";

// ---------------------------------------------------------------------------
// Bootstrap DDL for `run_context_answers` — the WHOLE ANSWER of one finalize of
// one context slot (cinatra#3080), hosted beside `run_context_selections` in
// this leaf so the locked route graphs gain no module.
//
// The audit rows above cannot say what a run's answer to a slot IS: finalize
// gives every ref its own content-addressed id and inserts it ON CONFLICT DO
// NOTHING, so the rows of a slot are the set of refs the run EVER picked there.
// A correction that removes a ref, or clears the slot, leaves no trace in them,
// and an answer of nothing leaves no row at all. This table records what they
// cannot: every finalize of a slot appends ONE row holding the complete ORDERED
// ref set it wrote — an empty set included — in the SAME transaction as the
// audit rows and the retention pins, so a committed answer always has both.
//
// "The latest answer" is the row with the greatest `answer_seq` for (org, run,
// slot). The sequence counts the answers of the whole RUN: it is assigned inside
// that transaction, under a transaction-scoped advisory lock on (org, run), so
// two finalizes of a run, of one slot or of two, are ordered by the order they
// committed in, never by a clock (UNIQUE per (org, run, slot) besides). `answered_at` is recorded for people and is
// never read to order answers.
//
// Append-only like the audit table: never UPDATE or DELETE (the BEFORE trigger
// enforces it). The operator-upgrade twin is migrations/core/core__0113.
export function runContextAnswersSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."run_context_answers" (
  id                   text PRIMARY KEY,
  org_id               text NOT NULL,
  parent_run_id        text NOT NULL,
  parent_package_name  text NOT NULL,
  slot_id              text NOT NULL,
  answer_seq           integer NOT NULL,
  refs                 jsonb NOT NULL,
  selected_by          text NOT NULL,
  selection_mode       text NOT NULL,
  answered_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rca_seq_chk CHECK (answer_seq >= 1),
  CONSTRAINT rca_refs_chk CHECK (jsonb_typeof(refs) = 'array'),
  CONSTRAINT rca_selectedby_chk CHECK (selected_by IN ('user','agent','autonomous')),
  CONSTRAINT rca_selmode_chk CHECK (selection_mode IN ('interactive','autonomous'))
)`,
    },
    {
      text: `CREATE UNIQUE INDEX IF NOT EXISTS rca_run_slot_seq_idx ON "${q}"."run_context_answers" (org_id, parent_run_id, slot_id, answer_seq)`,
    },
    {
      text: `CREATE OR REPLACE FUNCTION "${q}"."fn_run_context_answers_append_only"() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'run_context_answers is append-only: % forbidden — a later finalize appends a NEW answer', TG_OP;
END;
$body$`,
    },
    {
      text: `DROP TRIGGER IF EXISTS trg_run_context_answers_append_only ON "${q}"."run_context_answers"`,
    },
    {
      text: `CREATE TRIGGER trg_run_context_answers_append_only BEFORE UPDATE OR DELETE ON "${q}"."run_context_answers" FOR EACH ROW EXECUTE FUNCTION "${q}"."fn_run_context_answers_append_only"()`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Bootstrap DDL for `object_content_snapshots` — the policy-aware content
// snapshot keying table (cinatra#1430, epic #1424) — hosted in THIS existing
// leaf rather than a new module so the locked route graphs gain no module
// (the #1429 bindingWritePathSchemaQueries accretion precedent).
//
// Policy-aware content snapshots for CLAIMED typed object rows. A typed row
// (`@cinatra-ai/campaigns:*`, `@cinatra-ai/email:*`, …) becomes
// context-pinnable by minting an IMMUTABLE JSON snapshot of its normalized
// data at RESOLUTION time. The snapshot itself is a real `representation`
// revision over a real `blob` `resource` (so the existing retention/GC/serve
// machinery handles it uniformly); THIS table content-addresses the snapshot
// by its full policy key so capture can reuse-vs-mint deterministically:
//   - identical content re-pinned under the same claim/disposition REUSES the
//     existing representation revision (keyed reuse — the UNIQUE index);
//   - a data change (new content_digest) OR a claimant change (new
//     claim_disposition_fingerprint) mints a FRESH snapshot — a new claimant
//     never reuses another claimant's snapshot.
//
// Mirrors migration core__0047 (existing deployments converge there; fresh
// bootstraps here — idempotent both ways). Bytes never live in
// `objects.data`: the snapshot's bytes live on the blob store like any other
// representation (`src/lib/artifacts/object-content-snapshot.ts` enforces the
// invariant at the write path).
export function objectContentSnapshotSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."object_content_snapshots" (
  id                             text PRIMARY KEY,
  org_id                         text NOT NULL,
  object_id                      text NOT NULL,
  content_digest                 text NOT NULL,
  effective_base_type            text NOT NULL,
  snapshot_schema_version        integer NOT NULL,
  claim_disposition_fingerprint  text NOT NULL,
  representation_revision_id     text NOT NULL,
  resource_id                    text NOT NULL,
  size_bytes                     bigint NOT NULL,
  created_by                     text,
  created_at                     timestamptz NOT NULL DEFAULT now()
)`,
    },
    {
      text: `CREATE UNIQUE INDEX IF NOT EXISTS object_content_snapshots_key_idx ON "${q}"."object_content_snapshots" (org_id, object_id, content_digest, effective_base_type, snapshot_schema_version, claim_disposition_fingerprint)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS object_content_snapshots_object_idx ON "${q}"."object_content_snapshots" (org_id, object_id)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS object_content_snapshots_resource_idx ON "${q}"."object_content_snapshots" (org_id, resource_id)`,
    },
  ];
}

/**
 * THE ARTIFACT-MATERIALIZATION LEDGER (cinatra#923; relocated here for
 * cinatra#3029).
 *
 * MOVED OUT OF drizzle-store.ts VERBATIM, into the leaf that already owns this
 * slice's SQL and that the bootstrap composition already reaches (the
 * #1429 / #1430 extract-leaf precedent: run_context_selections and
 * object_content_snapshots are already here). Nothing about the executed DDL
 * changes -- the statements are spread into the same region, in the same order,
 * against the same schema -- and the core-store schema migration gate reads the
 * relocation as the no-data-impact move it is, because a line removed from one
 * in-scope region and added in another cancels.
 *
 * WHY IT MOVED AT ALL: this slice widens the ledger with the detection ladder's
 * four columns, and drizzle-store.ts is AT its file-size ceiling, which may only
 * ever shrink. The ratchet's own remedy is a thin facade plus vertical slices,
 * and this table is a whole vertical slice -- one journal, its three indexes,
 * and nothing else reaching into it.
 */
export function artifactMaterializationLedgerSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    // Claim-then-write-then-finalize journal for declarative artifact
    // materialization (the install-op-journal shape). One row per attempted
    // materialization; the 4-part unique key is the RETRY-idempotency
    // guarantee: a run re-drive (BullMQ retry / duplicate terminal dispatch)
    // hits the same key, reads the finalized row's refs and returns them
    // instead of writing a second artifact. `phase` transitions
    // claimed→finalized INSIDE createSemanticArtifact's Tx2 (atomic with the
    // artifact write — no window in which a committed artifact is invisible
    // to the ledger). An unfinalized (crashed) claim is re-used by the next
    // re-drive.
    //
    // `output_id` identity per path: the EndNode output name for
    // `end_node_binding`; the calling node id for `materialize_tool` (#925);
    // the authoring step id for `llm_emit` provenance rows (unique per emit,
    // so legitimately distinct same-byte emits never collide on the key);
    // the message identity for `email_fanout` (cinatra#3089, core__0109).
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_materializations" (
  id                          text PRIMARY KEY,
  org_id                      text NOT NULL,
  run_id                      text NOT NULL,
  output_id                   text NOT NULL,
  node_id                     text,
  path                        text NOT NULL CHECK (path IN ('end_node_binding','materialize_tool','llm_emit','derived_output','default_road','email_fanout')),
  extension                   text NOT NULL,
  content_hash                text NOT NULL,
  artifact_id                 text,
  representation_revision_id  text,
  phase                       text NOT NULL DEFAULT 'claimed' CHECK (phase IN ('claimed','finalized')),
  -- cinatra#3029: the detection ladder's recorded verdict for a default_road
  -- row: the DECIDING RUNG, its reason, and (model rung only) the confidence
  -- and the model. Null on every path that does not run the ladder.
  detection_rung              text,
  detection_reason            text,
  detection_confidence        double precision,
  detection_model             text,
  -- cinatra#3032 (plan (C) item 0.28): what produced a picture. The bytes of an
  -- image carry no record of what was asked for, and a regeneration asks
  -- something else of the same artifact, so the prompt, the provider and the
  -- model belong on the row of the write that made THAT revision. Null on every
  -- write that made no picture.
  image_prompt                text,
  image_provider              text,
  image_model                 text,
  created_at                  timestamptz NOT NULL DEFAULT now()
)` },
    // cinatra#4264 (core__0128): the runtime's signed id of the ApiNode that
    // filed the revision, written only when it equals node_id; else NULL.
    // Added here rather than in the CREATE text, so a fresh install and an
    // upgraded one take the same statement (the core__0126 precedent).
    { text: `ALTER TABLE "${q}"."artifact_materializations" ADD COLUMN IF NOT EXISTS verified_step_id text` },
    { text: `ALTER TABLE "${q}"."artifact_materializations" ADD COLUMN IF NOT EXISTS member_key text` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS artifact_materializations_identity_idx ON "${q}"."artifact_materializations" (run_id, output_id, extension, content_hash)` },
    // Advisory cross-path lookup (the WARN-phase LLM-emit dedupe): finalized
    // declarative rows of one run by extension + content hash.
    { text: `CREATE INDEX IF NOT EXISTS artifact_materializations_run_ext_hash_idx ON "${q}"."artifact_materializations" (run_id, extension, content_hash)` },
    { text: `CREATE INDEX IF NOT EXISTS artifact_materializations_org_run_idx ON "${q}"."artifact_materializations" (org_id, run_id)` },
    // cinatra#4264 (core__0128): "which node filed THIS revision" — the
    // Regenerate provenance reader's exact lookup over materialize_tool rows.
    { text: `CREATE INDEX IF NOT EXISTS artifact_materializations_org_artifact_rev_idx ON "${q}"."artifact_materializations" (org_id, artifact_id, representation_revision_id) WHERE path = 'materialize_tool'` },
    ...agentRunStepSnapshotSchemaQueries(schemaName),
  ];
}

/**
 * THE STEP SNAPSHOTS OF A RUN (cinatra#4264, slice B1a; migration twin
 * core__0128).
 *
 * Per run and node, the node's FULL resolved input as the flow runtime
 * serialized it (`inputs_json`, stored verbatim and never re-serialized), the
 * sha256 of those UTF-8 bytes and the sha256 of the flow version that ran. A
 * Regenerate reruns one step from these values. `ambiguous` is set when a
 * second, different snapshot of the same (run, node) arrives: neither is then
 * trusted. A row lives exactly as long as its run (ON DELETE CASCADE).
 *
 * Spread from `artifactMaterializationLedgerSchemaQueries`, which the bootstrap
 * runs after `agent_runs` exists (the foreign key needs it).
 */
export function agentRunStepSnapshotSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."agent_run_step_snapshots" (
  org_id         text NOT NULL,
  run_id         text NOT NULL REFERENCES "${q}"."agent_runs"(id) ON DELETE CASCADE,
  node_id        text NOT NULL,
  inputs_json    text NOT NULL,
  inputs_sha256  text NOT NULL,
  flow_sha256    text NOT NULL,
  ambiguous      boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, node_id)
)` },
  ];
}
