// Bootstrap DDL for extension_update_read_model (cinatra#1041 outcome 3) — the
// cached per-package update read model (latest registry version + declared
// sdkAbiRange) the hourly catalog-sync loop refreshes and the §III installed
// screen reads. Purely ADDITIVE new table → bootstrap DDL, no numbered
// migration (migrations/README.md: the idempotent bootstrap owns additive
// evolution; node-pg-migrate is for transformational change to populated
// tables). Written via src/lib/extension-update-read-model-store.ts; the PK on
// package_name covers the `package_name = ANY(...)` read, so no extra index.
//
// A pure string builder with ZERO imports — a synchronous leaf, safe for
// drizzle-store.ts's synchronous require() composition (same contract as
// co-owner-constraint-schema.ts / skill-lifecycle-schema.ts; the
// postgres-sync-leaf-imports test walks this edge). Extracted from
// buildCreateStoreSchemaQueries to hold the drizzle-store file-size ratchet
// (the #1317 / #1405 extract-leaf pattern); the schema-drift guard
// (extension-update-read-model-schema-drift.test.ts) still reads the spread
// result through buildCreateStoreSchemaQueries, so the boot SSOT contract is
// unchanged.
//
// The file also holds extensionCreationRequestSchemaQueries (cinatra#6304,
// cinatra#8895), two more additive tables of the extension road, under the same
// contract: a file of its own would add a module to every route that reaches
// drizzle-store.ts.
export function extensionUpdateReadModelSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const q = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."extension_update_read_model" (
      package_name text PRIMARY KEY,
      latest_version text,
      latest_sdk_abi_range text,
      refreshed_at timestamptz NOT NULL
    )` },
  ];
}

/** The proposal table of artifact types and skill packages made in the chat
 * (cinatra#6304). NET-NEW, so purely additive: under migrations/README.md a new
 * table needs no numbered migration, the idempotent bootstrap carries it onto
 * existing deployments at the next boot.
 *
 * extension_creation_request — one row per proposed package of the kinds
 * `artifact` and `skill`. It is the agent road's `agent_creation_request` for
 * these two kinds, in its own table so that no reader of the agent table (the
 * approvals list, the decide, the publish retry) ever meets a row of another
 * kind. `files` holds EVERY file of the proposed package as
 * `[{ path, content }]`; nothing of it is written to the live source tree or
 * the registry by a proposal. State machine as on the agent road: proposed →
 * approved → published, plus rejected → (author edits) → proposed. */
export function extensionCreationRequestSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."extension_creation_request" (
      id               text PRIMARY KEY,
      org_id           text NOT NULL,
      author_id        text NOT NULL,
      kind             text NOT NULL,
      package_name     text NOT NULL,
      package_version  text NOT NULL,
      status           text NOT NULL,
      files            jsonb NOT NULL,
      snapshot_hash    text NOT NULL,
      review_report    jsonb,
      decided_by       text,
      decided_at       timestamptz,
      rejection_reason text,
      created_at       timestamptz NOT NULL DEFAULT now(),
      updated_at       timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ecr_kind_chk CHECK (kind IN ('artifact','skill')),
      CONSTRAINT ecr_status_chk CHECK (status IN ('proposed','approved','rejected','published'))
    )` },
    { text: `CREATE INDEX IF NOT EXISTS extension_creation_request_org_kind_status_idx ON "${s}"."extension_creation_request" (org_id, kind, status)` },
    { text: `CREATE INDEX IF NOT EXISTS extension_creation_request_author_idx ON "${s}"."extension_creation_request" (author_id, kind, status)` },
    // extension_submission_check (cinatra#8895) — one row per automatic check of a
    // submission of any kind. `running_until` holds its place among the open
    // submissions while it runs (src/lib/extension-submission-limits.ts).
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."extension_submission_check" (
      id            text PRIMARY KEY,
      org_id        text NOT NULL,
      author_id     text NOT NULL,
      kind          text NOT NULL,
      started_at    timestamptz NOT NULL,
      running_until timestamptz,
      CONSTRAINT esc_kind_chk CHECK (kind IN ('agent','artifact','skill'))
    )` },
    { text: `CREATE INDEX IF NOT EXISTS extension_submission_check_org_author_idx ON "${s}"."extension_submission_check" (org_id, author_id, started_at)` },
  ];
}
