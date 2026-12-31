// Bootstrap DDL for the durable publication-operation ledger (cinatra#1450,
// epic #1448) — one table: `artifact_publication_operations`.
//
// A draftable artifact publishes through a durable OPERATION record, never
// directly; queue jobs are DELIVERY, not authority. Each row pins the exact
// representation revision to publish, the destination, the due time, the
// attempt + idempotency key, the cancellation-generation fence, and the
// operation state (pending → running → succeeded | failed | cancelled). The
// artifact's scheduled/published status is a projection written only via this
// ledger's transitions (the #1449 trusted commands).
//
// CONSTRAINT MODEL the DB itself enforces:
//   - artifact_publication_operations_idempotency_uniq — partial UNIQUE
//     (org_id, idempotency_key) WHERE state <> 'cancelled': the no-double-publish
//     backstop. The idempotency key is derived from the external identity (org,
//     artifact, pinned revision, destination), so at most ONE live-or-succeeded
//     operation per intent may exist — a duplicate schedule (double-click) or a
//     re-publish of an already-succeeded identical revision is refused. A
//     cancelled operation FREES the slot (an edit-after-unschedule can
//     re-schedule); a genuinely new publish carries a new revision → a new key.
//   - state / attempt / cancellation_generation CHECKs — the state set and the
//     non-negative counters (the project_dispatch_attempts precedent).
//
// NO foreign keys ON PURPOSE (the artifact_uninstall_operations / dispatch-
// ledger precedent): the operation ledger is durable history that must outlive
// artifact deletion and representation-table evolution; the pinned revision and
// artifact ids are provenance the ledger validates at WRITE time (schedule
// refuses a revision that does not exist), not FK-enforced at rest.
//
// A pure string builder with ZERO imports — a synchronous leaf safe for
// drizzle-store.ts's synchronous composition (same contract as
// artifact-claim-schema.ts / skill-lifecycle-schema.ts). On an EXISTING
// deployment the table arrives via migration core__0055; on a fresh bootstrap
// it ships directly here — the two paths converge (idempotent DDL).

export function publicationOperationLedgerSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."artifact_publication_operations" (
  id                                  text PRIMARY KEY,
  org_id                              text NOT NULL,
  artifact_id                         text NOT NULL,
  object_type_id                      text NOT NULL,
  pinned_representation_revision_id   text NOT NULL,
  destination_connector               text NOT NULL,
  destination_account                 text,
  destination_ref                     text,
  due_at                              timestamptz NOT NULL,
  state                               text NOT NULL DEFAULT 'pending',
  attempt                             integer NOT NULL DEFAULT 0,
  idempotency_key                     text NOT NULL,
  cancellation_generation             integer NOT NULL DEFAULT 0,
  receipt                             jsonb,
  error                               text,
  created_by                          text,
  created_at                          timestamptz NOT NULL DEFAULT now(),
  updated_at                          timestamptz NOT NULL DEFAULT now(),
  started_at                          timestamptz,
  settled_at                          timestamptz,
  CONSTRAINT artifact_publication_operations_state_check
    CHECK (state IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT artifact_publication_operations_attempt_check
    CHECK (attempt >= 0),
  CONSTRAINT artifact_publication_operations_generation_check
    CHECK (cancellation_generation >= 0)
)`,
    },
    {
      text: `CREATE UNIQUE INDEX IF NOT EXISTS artifact_publication_operations_idempotency_uniq ON "${q}"."artifact_publication_operations" (org_id, idempotency_key) WHERE state <> 'cancelled'`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS artifact_publication_operations_artifact_idx ON "${q}"."artifact_publication_operations" (org_id, artifact_id, cancellation_generation)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS artifact_publication_operations_type_idx ON "${q}"."artifact_publication_operations" (org_id, object_type_id, created_at DESC)`,
    },
    {
      // Due-scan seam: the delivery scanner finds due pending operations without
      // touching settled rows.
      text: `CREATE INDEX IF NOT EXISTS artifact_publication_operations_due_idx ON "${q}"."artifact_publication_operations" (due_at) WHERE state = 'pending'`,
    },
    {
      // Reconcile seam: the stale-lease sweep finds running operations by start time.
      text: `CREATE INDEX IF NOT EXISTS artifact_publication_operations_running_idx ON "${q}"."artifact_publication_operations" (started_at) WHERE state = 'running'`,
    },
  ];
}

// Bootstrap DDL for the publish-decision record (cinatra#4150): one row per stop in front of a
// declared publishing step. The DB enforces one row per stop (park_uniq) and the closed status
// set (the status CHECK). No foreign keys, as for artifact_publication_operations: the history
// outlives the run row. In this leaf so no new module joins a route's graph; an existing
// deployment gets the table through migration core__0119.
export function publishDecisionSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."agent_run_publish_decisions" (
  id               text PRIMARY KEY,
  org_id           text,
  run_id           text NOT NULL,
  node_id          text NOT NULL,
  gate_task_id     text NOT NULL,
  a2a_context_id   text,
  status           text NOT NULL DEFAULT 'parked',
  surfaced_values  text NOT NULL,
  decided_by       text,
  decided_at       timestamptz,
  decision_note    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  CONSTRAINT agent_run_publish_decisions_status_check
    CHECK (status IN ('parked', 'released', 'declined', 'expired', 'run_ended'))
)`,
    },
    {
      text: `CREATE UNIQUE INDEX IF NOT EXISTS agent_run_publish_decisions_park_uniq ON "${q}"."agent_run_publish_decisions" (run_id, node_id, gate_task_id)`,
    },
    {
      // The expiry sweep finds due open decisions without touching settled rows.
      text: `CREATE INDEX IF NOT EXISTS agent_run_publish_decisions_due_idx ON "${q}"."agent_run_publish_decisions" (expires_at) WHERE status = 'parked'`,
    },
    {
      // declared_rows: the rows the template declared for the node at the park, JSON-as-text. NULLABLE, no default,
      // no backfill: null = not recorded. Operator-upgrade twin in migrations/core/core__0133.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS declared_rows text`,
    },
    {
      // run_generation: the run's reset_generation at the park; the decision belongs to the run's current attempt only
      // while the two are equal. NULLABLE, no default: null = a row older than the column, read as generation 0. The
      // backfill of existing rows is the operator-upgrade twin's, in migrations/core/core__0133.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS run_generation integer`,
    },
    {
      // released_pause_generation: the run's pause_generation at which the Allow released the decision, written in the
      // releasing UPDATE. NULLABLE, no default, no backfill: null = not released, or released by older code.
      // Operator-upgrade twin in migrations/core/core__0134.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS released_pause_generation bigint`,
    },
    {
      // calls_in_flight (cinatra#4762): the publishing calls of a released decision now in flight; while a decision of
      // the run's current attempt has one, no output or review of the run is written. NULLABLE, no default: null =
      // none. Operator-upgrade twin in migrations/core/core__0135.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS calls_in_flight integer`,
    },
    {
      // release_basis (cinatra#5649): the rule of the review fence the release passed on ('own_review' or
      // 'earlier_reviews'), written in the releasing UPDATE. NULLABLE, no default, no backfill: null = not released, or
      // released by older code. Operator-upgrade twin in migrations/core/core__0138.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS release_basis text`,
    },
    {
      // first_call_at (cinatra#5983): when the first publishing call under the released decision was started, stamped
      // once by the call's claim and never cleared. It does not prove the action outside completed. NULLABLE, no
      // default, no backfill: null = no call was ever started. Operator-upgrade twin in migrations/core/core__0141.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS first_call_at timestamptz`,
    },
    {
      // released_items (cinatra#7468): the recorded items the card showed at another revision when it was allowed
      // (JSON object, recorded revision id to shown revision id), written in the releasing UPDATE. NULLABLE, no
      // default, no backfill: null = every item allowed at its recorded revision. Operator-upgrade twin in
      // migrations/core/core__0166.
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS released_items text`,
    },
    {
      // held_calls_leg (cinatra#6469): the leg of the run that stopped for the calls an AI step left for a person, set
      // only on the decision of such a stop. NULLABLE, no default, no backfill: null = the decision of a publishing
      // step. A new nullable column rides this DDL alone, with no numbered migration (migrations/README.md).
      text: `ALTER TABLE "${q}"."agent_run_publish_decisions" ADD COLUMN IF NOT EXISTS held_calls_leg integer`,
    },
  ];
}

// ---------------------------------------------------------------------------
// `page_capture_leases` (cinatra#4223): the page capture budget's shared store
// (src/lib/artifacts/page-capture-budget.ts). One row is one capture the budget
// admitted; `released_at` is set when it ends; a lease never released stops
// counting as in flight at `expires_at` but always counts toward the run's
// total. A PURELY ADDITIVE table, so it ships in the idempotent bootstrap DDL
// (buildCreateStoreSchemaQueries), not a numbered migration. It lives in THIS
// leaf, which drizzle-store.ts already imports, because a new module imported
// by drizzle-store.ts would join the first-party graph of every locked route
// (scripts/audit/route-graph-ratchet.mjs) and grow each ceiling by one.
// ---------------------------------------------------------------------------

/** The table name, shared by the schema builder, the store and the tests. */
export const PAGE_CAPTURE_LEASES_TABLE = "page_capture_leases";

export function pageCaptureLeasesSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""');
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."page_capture_leases" (
      id text PRIMARY KEY,
      org_id text NOT NULL,
      run_id text NOT NULL,
      acquired_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      released_at timestamptz,
      CHECK (expires_at > acquired_at)
    )`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS page_capture_leases_run_idx ON "${q}"."page_capture_leases" (org_id, run_id)`,
    },
  ];
}
