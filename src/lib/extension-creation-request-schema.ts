// Bootstrap DDL for the proposal table of artifact types and skill packages
// made in the chat (cinatra#6304) — a pure string builder with ZERO imports (a
// synchronous leaf, safe for `drizzle-store.ts`'s synchronous composition).
//
// BORN HERE: the table is NET-NEW, so this leaf is purely additive to the
// bootstrap text (the pattern of `trigger-schedule-proposal-schema.ts`). Under
// migrations/README.md a new table needs no numbered migration: the idempotent
// bootstrap carries it onto existing deployments at the next boot.
//
//   extension_creation_request — one row per proposed package of the kinds
//     `artifact` and `skill`. It is the agent road's `agent_creation_request`
//     for these two kinds, in its own table so that no reader of the agent
//     table (the approvals list, the decide, the publish retry) ever meets a
//     row of another kind. `files` holds EVERY file of the proposed package as
//     `[{ path, content }]`; nothing of it is written to the live source tree
//     or the registry by a proposal. State machine as on the agent road:
//     proposed → approved → published, plus rejected → (author edits) →
//     proposed.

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
  ];
}
