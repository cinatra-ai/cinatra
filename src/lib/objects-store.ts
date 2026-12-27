import "server-only";
import { AuthzError } from "@/lib/authz/errors";
import { normalizeOwnerLevel } from "@/lib/authz/resource-ref";

import { createHash, randomUUID } from "node:crypto";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { getPostgresConnectionString, ensurePostgresSchema, postgresSchema } from "@/lib/database";
import { buildOwnershipFilter } from "@/lib/derived-store-ownership";
import type { ActorContext } from "@/lib/authz/actor-context";
import { getActorContext } from "@cinatra-ai/llm/actor-context";
// Sealed-room reads resolve ambient vs project-scoped mode and consult the
// per-table feature flag. The SQL `AND project_id = $P` clause lives here
// inside listObjectsByFilter so it intersects with every filter shape,
// including Graphiti / semantic search `id IN (...)` candidate sets. A future
// caller that hands in candidate IDs from P + Q + ambient will still see only
// P rows because the project clause is non-bypassable from the data layer.
import { sealedRoomFilterValue } from "@/lib/sealed-room";
// Sync archive gate consumed by the canonical inheritance write paths. Static
// import keeps the vitest @/-alias resolver on the normal module path.
import { assertProjectWritableSync } from "@/lib/project-writable";
// Write-time project inheritance. The worker entry establishes a
// `projectContext` frame via mcpRequestContextStorage; the canonical objects
// writers read it here and, subject to substrate exclusion, propagate the
// projectId to the new objects row at INSERT time.
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { keepsProjectOfFirstWrite, resolveProjectInheritanceForType } from "@/lib/project-inheritance";

/**
 * Fail-closed guard for write paths.
 *
 * `orgId === null` means "system-level — match any row". A non-admin actor
 * whose call slips through with `orgId === null` could overwrite or
 * soft-delete any object in any org. This helper checks the active ALS frame:
 * if an actor is present, `orgId === null` is permitted only for
 * `platformRole === "platform_admin"`. Throws FORBIDDEN otherwise.
 *
 * When no ALS frame is active (legacy non-LLM call paths — server-only
 * worker code, internal cron, etc.) the guard is a no-op for backward
 * compatibility; LLM-reachable paths are gated upstream.
 */
function assertWriteScopeAllowed(
  op: "softDeleteObject" | "upsertObjectAndEnqueue",
  scopeOrgId: string | null,
): void {
  const actor = getActorContext();
  if (!actor) return;
  if (actor.platformRole === "platform_admin") return;
  if (scopeOrgId === null) {
    const err = new Error(
      `${op}: orgId scope required for non-admin actor (cross-tenant guard)`,
    );
    (err as Error & { code: string }).code = "FORBIDDEN";
    throw err;
  }
  if (scopeOrgId !== actor.organizationId) {
    const err = new Error(
      `${op}: scope.orgId does not match actor.organizationId (cross-tenant guard)`,
    );
    (err as Error & { code: string }).code = "FORBIDDEN";
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ObjectRecord = {
  id: string;
  type: string;
  parentId: string | null;
  parentType: string | null;
  data: unknown; // caller validates with Zod after reading
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  orgId: string | null;
  // Agent run-context provenance. Populated by objects_save / objects_update
  // from the calling agent's run state (forwarded via the X-Cinatra-* MCP
  // headers and read off mcpRequestContextStorage). All five are nullable for
  // legacy rows and non-agent (user/import) writes.
  source: string | null;
  runId: string | null;
  agentId: string | null;
  packageVersion: string | null;
  agentSpecVersion: string | null;
  // Version is bumped on every UPDATE and feeds the projector's version guard.
  // deletedAt enables soft-delete semantics so reads can skip tombstoned rows.
  // Both default to safe legacy values when the underlying columns are missing.
  version: number;
  deletedAt: string | null;
  // Ownership/scope columns. Backfilled to 'organization' for legacy rows;
  // populated explicitly on save by objects_save. Defaults derive from actor:
  // human writes default to user/userId/private, while system writes default to
  // organization/orgId/organization. Read by enforceResourceAccess.
  ownerLevel: "user" | "team" | "organization" | "workspace";
  ownerId: string;
  visibility: "private" | "team" | "organization" | "public";
  // Nullable project refinement. NULL = pan-project (ambient or substrate).
  // Populated by write-time inheritance from
  // `mcpRequestContextStorage.projectContext`.
  projectId: string | null;
};

export type ReadObjectsOptions = {
  parentId?: string;
  orgId?: string;
};

export type UpsertObjectInput = {
  id?: string; // if omitted, randomUUID() is used
  type: string;
  parentId?: string | null;
  parentType?: string | null;
  data: unknown;
  createdBy?: string | null;
  orgId?: string | null;
  // Agent run-context provenance. Forwarded from `actorExt` in the objects
  // MCP handlers so the shadow PG table is fully queryable by
  // run/agent/version dimensions without going through Graphiti.
  source?: string | null;
  runId?: string | null;
  agentId?: string | null;
  packageVersion?: string | null;
  agentSpecVersion?: string | null;
  // Explicit scope on insert. Optional: when omitted on an upsert that hits
  // the INSERT path, the column DEFAULTs apply (owner_level='organization',
  // visibility='organization', owner_id=NULL until backfilled). Handlers
  // supply these explicitly.
  ownerLevel?: "user" | "team" | "organization" | "workspace" | null;
  ownerId?: string | null;
  visibility?: "private" | "team" | "organization" | "public" | null;
};

// ---------------------------------------------------------------------------
// Row mapping helper
// ---------------------------------------------------------------------------

function rowToObjectRecord(row: Record<string, unknown>): ObjectRecord {
  return {
    id: row.id as string,
    type: row.type as string,
    parentId: (row.parent_id as string | null) ?? null,
    parentType: (row.parent_type as string | null) ?? null,
    data: row.data, // already parsed by pg driver
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    createdBy: (row.created_by as string | null) ?? null,
    orgId: (row.org_id as string | null) ?? null,
    // Provenance columns are nullable. `?? null` is defensive: rows written
    // before the columns existed return undefined for these properties.
    source: (row.source as string | null | undefined) ?? null,
    runId: (row.run_id as string | null | undefined) ?? null,
    agentId: (row.agent_id as string | null | undefined) ?? null,
    packageVersion: (row.package_version as string | null | undefined) ?? null,
    agentSpecVersion: (row.agent_spec_version as string | null | undefined) ?? null,
    // `?? 1` is defensive: legacy rows with no `version` column default to
    // version 1, matching the column DEFAULT 1. `deleted_at` is nullable by
    // definition; ISO-stringify Date instances.
    version:
      typeof row.version === "number"
        ? (row.version as number)
        : ((row.version as number | null | undefined) ?? 1),
    deletedAt:
      row.deleted_at instanceof Date
        ? row.deleted_at.toISOString()
        : ((row.deleted_at as string | null | undefined) ?? null),
    // owner_level / owner_id / visibility surface from the canonical SELECT
    // projections. Defaults match the backfill: organization-owned rows whose
    // owner_id falls back to org_id when the backfill has not yet populated
    // owner_id.
    ownerLevel: normalizeOwnerLevel(row.owner_level),
    ownerId:
      (row.owner_id as string | null | undefined) ??
      (row.org_id as string | null | undefined) ??
      "",
    visibility:
      ((row.visibility as string | null | undefined) ?? "organization") as
        | "private"
        | "team"
        | "organization"
        | "public",
    // Nullable refinement column. Defensive ?? null: not every SELECT
    // projection lists project_id yet (e.g. older callers); the column
    // resolves to undefined → null and the consumer treats the row as
    // pan-project, which matches the intended back-compat semantics.
    projectId: (row.project_id as string | null | undefined) ?? null,
  };
}

// ---------------------------------------------------------------------------
// readObjectsByType
// ---------------------------------------------------------------------------

export function readObjectsByType(type: string, opts?: ReadObjectsOptions): ObjectRecord[] {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  const values: unknown[] = [type];
  let whereClause = `WHERE type = $1 AND deleted_at IS NULL`;

  if (opts?.parentId !== undefined) {
    values.push(opts.parentId);
    whereClause += ` AND parent_id = $${values.length}`;
  }
  if (opts?.orgId !== undefined) {
    values.push(opts.orgId);
    whereClause += ` AND org_id = $${values.length}`;
  }

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, type, parent_id, parent_type, data, created_at, updated_at, created_by, org_id, source, run_id, agent_id, package_version, agent_spec_version, owner_level, owner_id, visibility, project_id
FROM "${schema}"."objects"
${whereClause}`,
        values,
      },
    ],
  });

  return (result?.rows ?? []).map(rowToObjectRecord);
}

// ---------------------------------------------------------------------------
// readAllObjects
// ---------------------------------------------------------------------------

export type ReadAllObjectsOptions = {
  typeIds?: string[];
  orgId?: string;
};

export function readAllObjects(opts?: ReadAllObjectsOptions): ObjectRecord[] {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  const values: unknown[] = [];
  const conditions: string[] = [];

  if (opts?.typeIds && opts.typeIds.length > 0) {
    values.push(opts.typeIds);
    conditions.push(`type = ANY($${values.length}::text[])`);
  }
  if (opts?.orgId !== undefined) {
    values.push(opts.orgId);
    conditions.push(`org_id = $${values.length}`);
  }

  conditions.push("deleted_at IS NULL");
  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, type, parent_id, parent_type, data, created_at, updated_at, created_by, org_id, source, run_id, agent_id, package_version, agent_spec_version, owner_level, owner_id, visibility, project_id
FROM "${schema}"."objects"
${whereClause}
ORDER BY created_at DESC
LIMIT 200`,
        values,
      },
    ],
  });

  return (result?.rows ?? []).map(rowToObjectRecord);
}

// ---------------------------------------------------------------------------
// readObjectById
// ---------------------------------------------------------------------------

export function readObjectById(id: string): ObjectRecord | null {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, type, parent_id, parent_type, data, created_at, updated_at, created_by, org_id, source, run_id, agent_id, package_version, agent_spec_version, owner_level, owner_id, visibility, project_id
FROM "${schema}"."objects"
WHERE id = $1 AND deleted_at IS NULL`,
        values: [id],
      },
    ],
  });

  const row = result?.rows[0];
  if (!row) return null;
  return rowToObjectRecord(row);
}

// ---------------------------------------------------------------------------
// upsertObject
// ---------------------------------------------------------------------------

export function upsertObject(input: UpsertObjectInput): ObjectRecord {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  const id = input.id ?? randomUUID();

  // Same inheritance contract as upsertObjectAndEnqueue. `upsertObject` is
  // the legacy asset-blog dual-write entry; it's reachable from inside an
  // agent run via the asset-blog shadow writers, so it must honour the same
  // project frame to avoid leaving asset-blog rows untagged.
  const frame = mcpRequestContextStorage.getStore()?.projectContext;
  const projectIdForRow = resolveProjectInheritanceForType(
    frame?.projectId,
    input.type,
  );

  // Archive gate on the inherited projectId. Substrate writes skip the gate;
  // see upsertObjectAndEnqueue for the rationale.
  if (projectIdForRow !== null) {
    assertProjectWritableSync(projectIdForRow);
  }

  // Provenance columns (source, run_id, agent_id, package_version,
  // agent_spec_version) default to null so callers that omit them keep
  // working unchanged.
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `INSERT INTO "${schema}"."objects" (id, type, parent_id, parent_type, data, created_by, org_id, source, run_id, agent_id, package_version, agent_spec_version, project_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
ON CONFLICT (id) DO UPDATE SET
  type               = EXCLUDED.type,
  data               = EXCLUDED.data,
  updated_at         = now(),
  parent_id          = EXCLUDED.parent_id,
  parent_type        = EXCLUDED.parent_type,
  created_by         = EXCLUDED.created_by,
  org_id             = EXCLUDED.org_id,
  source             = EXCLUDED.source,
  run_id             = EXCLUDED.run_id,
  agent_id           = EXCLUDED.agent_id,
  package_version    = EXCLUDED.package_version,
  agent_spec_version = EXCLUDED.agent_spec_version,
  -- Preserve established project_id under conflict; only set when a non-NULL
  -- value is being passed in. Explicit project re-tagging is handled by the
  -- move path. $14: a contact or company keeps it, also when it is NULL.
  project_id         = CASE WHEN $14::boolean THEN "${schema}"."objects".project_id
    ELSE COALESCE(EXCLUDED.project_id, "${schema}"."objects".project_id) END
RETURNING id, type, parent_id, parent_type, data, created_at, updated_at, created_by, org_id, source, run_id, agent_id, package_version, agent_spec_version, owner_level, owner_id, visibility, project_id`,
        // pg driver serialises objects to JSONB automatically — do NOT JSON.stringify(input.data)
        values: [
          id,
          input.type,
          input.parentId ?? null,
          input.parentType ?? null,
          input.data,
          input.createdBy ?? null,
          input.orgId ?? null,
          input.source ?? null,
          input.runId ?? null,
          input.agentId ?? null,
          input.packageVersion ?? null,
          input.agentSpecVersion ?? null,
          projectIdForRow, // $13 — inherited project id
          keepsProjectOfFirstWrite(input.type), // $14
        ],
      },
    ],
  });

  const row = result?.rows[0];
  if (!row) throw new Error(`upsertObject: no row returned for id=${id}`);
  return rowToObjectRecord(row);
}

// ---------------------------------------------------------------------------
// deleteObject
// ---------------------------------------------------------------------------

export function deleteObject(id: string): void {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `DELETE FROM "${schema}"."objects" WHERE id = $1`,
        values: [id],
      },
    ],
  });
}

export function deleteObjectsByParentId(parentId: string): void {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `DELETE FROM "${schema}"."objects" WHERE parent_id = $1`,
        values: [parentId],
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Postgres-primary CRUD
// ---------------------------------------------------------------------------
//
// These exports keep the objects MCP write/read paths Postgres-primary, with
// Graphiti relegated to a derived index updated asynchronously via the
// `graphiti_projection_outbox` table.
//
// Atomic-outbox guarantee: the two write functions (`upsertObjectAndEnqueue`
// and `softDeleteObject`) MUST inline both queries in a single
// `runPostgresQueriesSync({ transaction: true, queries: [...] })` call.
// Splitting into two calls breaks the BEGIN/COMMIT bracket; the outbox row
// could silently go missing on a connection error mid-batch.
//
//   The `graphiti_projection_outbox` is a write-only queue consumed by the
//   in-process projector worker (see packages/objects/src/graphiti-projector.ts).
//   It is never read by user-facing handlers. The projector is system-level
//   and does not enforce per-actor authorization; it only projects rows the
//   transaction already committed under canonical-table guards.
//
//   The downstream Graphiti index is *pre-scoped* per organisation by
//   `group_ids: [resolveGroupId(orgId)]` on every search call, making cross-
//   tenant leakage structurally impossible at the index layer. Read sites
//   that surface Graphiti results to users, such as `objects_list` with a
//   query) re-fetch canonical rows from Postgres and re-check authorization
//   via `enforceResourceAccess`. Therefore the outbox does not need to carry
//   `owner_level`/`owner_id`/`visibility`; `org_id` is sufficient for the
//   projector, and authorization is enforced at the canonical Postgres read
//   boundary, not on the derived index.
// ---------------------------------------------------------------------------

/**
 * Canonical object lookup. Enforces org_id scoping and `deleted_at IS NULL`.
 * `orgId === null` means "no org boundary" (system-level reads). Handlers
 * must reject `null` orgId in production before calling this.
 */
export function getObjectById(
  id: string,
  scope: { orgId: string | null },
  actor?: ActorContext,
  options?: { allowDeleted?: boolean },
): ObjectRecord | null {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  // When an actor is provided, splice buildOwnershipFilter into the WHERE
  // clause so reads scope through the canonical ownership vocabulary
  // (owner axes / organization / public / project membership — cinatra#1428).
  // Callers reachable from LLM tool
  // calls must pass an actor; handlers fail closed at the entry point.
  let ownershipClause = "";
  let ownershipValues: unknown[] = [];
  if (actor) {
    const frag = buildOwnershipFilter(actor);
    // Remap positional placeholders from $1..$N to $3..$N+2 (after id, orgId).
    ownershipClause = ` AND ${frag.sql.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) + 2}`)}`;
    ownershipValues = frag.params;
  }

  // `allowDeleted` lets the serve route distinguish "tombstoned but
  // actor-visible" from "actor-denied" so the deleted-allowed pin override
  // only fires for actor-visible tombstones.
  const deletedAtClause = options?.allowDeleted
    ? ""
    : "AND deleted_at IS NULL";

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, type, parent_id, parent_type, data, created_at, updated_at,
                 created_by, org_id, source, run_id, agent_id, package_version,
                 agent_spec_version, version, deleted_at,
                 owner_level, owner_id, visibility, project_id
               FROM "${schema}"."objects"
               WHERE id = $1
                 AND (org_id = $2 OR $2 IS NULL)
                 ${deletedAtClause}${ownershipClause}
               LIMIT 1`,
        values: [id, scope.orgId, ...ownershipValues],
      },
    ],
  });

  const row = result?.rows[0];
  if (!row) return null;
  return rowToObjectRecord(row);
}

/**
 * Filtered list. Supports an `ids` text[] filter (used by semantic search to
 * fetch the canonical rows for Graphiti-ranked objectIds). When `ids` is
 * provided the SQL uses `id = ANY($n::text[])` and SKIPS implicit `ORDER BY`
 * so the caller can preserve external ranking via `Map<string, ObjectRow>`
 * Without `ids`, results sort by `created_at DESC`.
 */
export type ListObjectsFilter = {
  orgId: string | null;
  type?: string;
  runId?: string;
  ids?: string[];
  limit?: number;
  // Sealed-room filter. When set, the SQL WHERE clause adds
  // `AND project_id = $projectId` so the result contains only rows tagged for
  // this project. Subject to the per-table feature flag
  // (CINATRA_SEALED_ROOM_OBJECTS); when the flag is OFF, this filter is
  // ignored and the call reverts to ambient behavior.
  //
  // The handler should call `assertProjectReadAccess(actor, projectId)`
  // BEFORE passing through to this store; the store does NOT re-authorize
  // (it has no actor for system-internal calls). The 404-hidden gate is
  // a handler-boundary concern; this is the SQL-data-layer half.
  //
  // When both `ids` (Graphiti candidate set) and `projectId` are present,
  // both clauses apply: `id = ANY($ids) AND project_id = $projectId`.
  // Candidates from project Q or ambient are dropped. This intersection is
  // the non-bypassable canonical filter.
  projectId?: string | null;
  // cinatra#3031 (epic #3023 W7, plan (C) 0.26): the KEYSET a cursor rides on.
  // The listing's order is `created_at DESC, id DESC`, so "the page after this
  // row" is `(created_at, id) < (cursor.createdAt, cursor.id)` — one indexable
  // comparison, no OFFSET, and no row dropped or repeated when a write lands
  // between two pages. Placed with the other narrowing clauses, BEFORE the
  // per-actor ownership filter, so it can only ever narrow the read.
  before?: { createdAt: string; id: string };
  // cinatra#1456: indexed equality filters over the JSONB `data` column, used
  // by the email correlation query seam (thread / campaign / contact views) so
  // those reads are a server-side indexed lookup, never a client-side scan.
  // Each entry compiles to `data->>'<key>' = $n`. Because the KEY is
  // interpolated into SQL (jsonb `->>` needs a literal key), every key is
  // validated against DATA_EQUALS_ALLOWED_KEYS + a strict identifier pattern in
  // `compileDataEqualsClause`; the VALUE is always parameterized. Multiple
  // entries AND together (e.g. contact view = connectorId AND contactId).
  dataEquals?: ReadonlyArray<{ key: string; value: string }>;
  // cinatra#1378: BATCH equality over `data->>'externalId'`, the memory-sync
  // preflight. One statement answers "which of these N concepts already have a
  // row", instead of N round trips or a full type scan the client filters
  // itself. Compiles to `data->>'externalId' = ANY($n::text[])` with the array
  // parameterized (the key is a fixed literal here, not caller-supplied, so
  // the dataEquals interpolation guard does not apply). Bounded by
  // MAX_EXTERNAL_IDS_BATCH. It is a FILTER, never an authorization bypass: the
  // per-actor ownership fragment below and the caller's per-row `object.read`
  // probe still decide what comes back, so a row the caller cannot read is
  // absent from the answer exactly as a non-existent one is.
  externalIds?: ReadonlyArray<string>;
  // cursor pagination not yet implemented — omitted intentionally
};

/**
 * Cap on one `externalIds` batch.
 *
 * Matches `objects_list`'s own `limit` maximum: a batch larger than the number
 * of rows the call could return would silently look like "those rows do not
 * exist", which is the single misreading that turns a sync skip into a
 * duplicate write. The two bounds are pinned equal rather than left to agree
 * by coincidence: `objects-store-postgres-primary.test.ts` asserts this
 * constant equals BOTH of `objectsListSchema`'s ceilings, discovering them by
 * probing rather than restating them, so raising one number in isolation
 * fails.
 */
export const MAX_EXTERNAL_IDS_BATCH = 500;

/**
 * Allow-list of `data.<key>` fields the indexed `dataEquals` filter may target
 * (cinatra#1456). The key is interpolated into the SQL `data->>'<key>'`
 * expression, so it is NOT free-form: only these correlation keys are permitted,
 * each served by a partial expression index on the `objects` table (see
 * `buildEmailCorrelationIndexQueries`):
 *   - `threadId`   → objects_data_thread_idx
 *   - `campaignId` → objects_data_campaign_idx
 *   - `contactId`  → objects_data_contact_idx (composite, so a contactId filter
 *                    MUST be paired with `connectorId`)
 *   - `connectorId`→ the LEADING column of objects_data_contact_idx; index-served
 *                    only when paired with `contactId` (the contact view's pair).
 * `runId` is intentionally ABSENT — run-scoped reads use the dedicated indexed
 * `run_id` provenance column (`filter.runId`), not a `data->>` scan.
 */
export const DATA_EQUALS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "threadId",
  "campaignId",
  "contactId",
  "connectorId",
]);

const DATA_EQUALS_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]*$/;

/**
 * Compile a `dataEquals` filter into `data->>'<key>' = $n` SQL fragments,
 * appending each value to `values` at the caller's running parameter index.
 * Defense-in-depth against SQL injection through the interpolated key:
 *   1. the key must be in DATA_EQUALS_ALLOWED_KEYS (closed set), AND
 *   2. it must match a strict identifier pattern (no quotes / whitespace).
 * A key failing either check THROWS — a mis-typed correlation filter is a
 * programming error, never a silently-dropped clause that would widen the read.
 */
export function compileDataEqualsClause(
  dataEquals: ReadonlyArray<{ key: string; value: string }> | undefined,
  values: unknown[],
  startIndex: number,
): { clauses: string[]; nextIndex: number } {
  const clauses: string[] = [];
  let pIdx = startIndex;
  if (!dataEquals || dataEquals.length === 0) return { clauses, nextIndex: pIdx };
  for (const { key, value } of dataEquals) {
    if (!DATA_EQUALS_ALLOWED_KEYS.has(key) || !DATA_EQUALS_KEY_PATTERN.test(key)) {
      throw new Error(
        `listObjectsByFilter: dataEquals key "${key}" is not an allow-listed indexed correlation key ` +
          `(${[...DATA_EQUALS_ALLOWED_KEYS].join(", ")})`,
      );
    }
    clauses.push(`data->>'${key}' = $${pIdx}`);
    values.push(value);
    pIdx += 1;
  }
  return { clauses, nextIndex: pIdx };
}

// ---------------------------------------------------------------------------
// Deterministic graph-node -> canonical-row resolution (cinatra#2591).
// ---------------------------------------------------------------------------
//
// `search_nodes` ranks and returns entity-node UUIDs. This turns them back into
// canonical object ids by reading the DETERMINISTIC anchor node each projected
// row is seeded as (`graphiti_anchor_node_uuid`, written by the projector).
//
// It replaces a chain of four probes that read an id off whatever the
// extraction model happened to emit — three of which were already measured
// inert against the graph, and the fourth of which fired only when the model
// incidentally produced the row UUID as an entity name. That chain is why
// recall could answer `no_ids_extracted` for a row that was definitely indexed.
//
// AUTHORIZATION IS DELIBERATELY NOT HERE. This is id resolution only: it takes
// UUIDs the graph already returned and says which rows they name. Every
// resolved id is then re-fetched through `listObjectsByFilter` with the caller's
// actor, which applies the ownership filter, the sealed-room project clause and
// the soft-delete filter in SQL. That is the same shape the Graphiti-extracted
// ids already flowed through, so the read boundary is unchanged — this only
// makes the candidate set correct.
//
// Returns a Map so the caller can preserve the graph's RANK order (a plain
// array of rows would lose it; `rows.find()` per uuid would be O(n^2)).
//
// ONE NODE CAN NAME SEVERAL ROWS, so the value is a LIST. graphiti resolves a
// newly-seeded node against existing near-duplicates, so two rows with very
// similar names in the same lane can legitimately end up sharing one anchor
// UUID — both rows then store it. Mapping uuid -> single id would silently drop
// whichever row Postgres happened to return second, making it permanently
// unrecoverable. Returning both keeps recovery complete; the per-row authz
// filter downstream is what decides which of them the caller may actually see.
export function resolveObjectIdsByAnchorNodeUuids(
  nodeUuids: readonly string[],
  orgId: string | null,
): Map<string, string[]> {
  const resolved = new Map<string, string[]>();
  const unique = [...new Set(nodeUuids.filter((u) => typeof u === "string" && u.length > 0))];
  if (unique.length === 0) return resolved;

  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        // `(org_id = $2 OR $2 IS NULL)` mirrors listObjectsByFilter's own org
        // clause, so an org-scoped recall can never resolve a UUID onto another
        // tenant's row even before the actor filter runs.
        text: `SELECT id, graphiti_anchor_node_uuid
FROM "${schema}"."objects"
WHERE graphiti_anchor_node_uuid = ANY($1::text[])
  AND (org_id = $2 OR $2 IS NULL)
  AND deleted_at IS NULL`,
        values: [unique, orgId],
      },
    ],
  });

  for (const row of result?.rows ?? []) {
    const nodeUuid = (row as { graphiti_anchor_node_uuid?: unknown }).graphiti_anchor_node_uuid;
    const id = (row as { id?: unknown }).id;
    if (typeof nodeUuid === "string" && typeof id === "string") {
      const existing = resolved.get(nodeUuid);
      if (existing) existing.push(id);
      else resolved.set(nodeUuid, [id]);
    }
  }
  return resolved;
}

export function listObjectsByFilter(
  filter: ListObjectsFilter,
  actor?: ActorContext,
): ObjectRecord[] {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  const where: string[] = [`(org_id = $1 OR $1 IS NULL)`, `deleted_at IS NULL`];
  const values: unknown[] = [filter.orgId];
  let pIdx = 2;

  if (filter.type) {
    where.push(`type = $${pIdx}`);
    values.push(filter.type);
    pIdx += 1;
  }
  if (filter.runId) {
    where.push(`run_id = $${pIdx}`);
    values.push(filter.runId);
    pIdx += 1;
  }
  if (filter.ids && filter.ids.length > 0) {
    where.push(`id = ANY($${pIdx}::text[])`);
    values.push(filter.ids);
    pIdx += 1;
  }

  // sealedRoomFilterValue() returns the effective projectId, or null when
  // ambient or when the per-table feature flag is OFF. When non-null, append
  // `AND project_id = $projectId` so the result is intersected with the
  // project boundary. This clause runs before the per-actor ownership filter
  // and after the `id IN (...)` clause, so a Graphiti candidate set from
  // P+Q+ambient is filtered down to P-only. The decision lives here in the
  // data layer; handlers can't bypass it.
  const effectiveProjectId = sealedRoomFilterValue("objects", filter.projectId);
  if (effectiveProjectId !== null) {
    where.push(`project_id = $${pIdx}`);
    values.push(effectiveProjectId);
    pIdx += 1;
  }

  // cinatra#3031: the cursor keyset. Same placement rule — it narrows only.
  if (filter.before) {
    where.push(`(created_at, id) < ($${pIdx}::timestamptz, $${pIdx + 1})`);
    values.push(filter.before.createdAt, filter.before.id);
    pIdx += 2;
  }

  // cinatra#1456: indexed `data->>'<key>' = $n` correlation filters. Runs
  // BEFORE the per-actor ownership filter so it intersects with org/type/
  // sealed-room and cannot widen the read. Keys are allow-listed + pattern-
  // validated in compileDataEqualsClause (the interpolated-key injection guard).
  {
    const { clauses, nextIndex } = compileDataEqualsClause(filter.dataEquals, values, pIdx);
    for (const clause of clauses) where.push(clause);
    pIdx = nextIndex;
  }

  // cinatra#1378: the memory-sync preflight's batch key lookup. Same placement
  // rule as dataEquals — BEFORE the per-actor ownership filter, so it can only
  // ever narrow the read. An empty array is treated as "no filter supplied"
  // rather than compiled to `= ANY('{}')`, which would match nothing and read
  // as an empty result; a caller with nothing to look up should not issue the
  // call at all, and the handler refuses an empty batch outright.
  if (filter.externalIds && filter.externalIds.length > 0) {
    if (filter.externalIds.length > MAX_EXTERNAL_IDS_BATCH) {
      throw new Error(
        `listObjectsByFilter: externalIds batch of ${filter.externalIds.length} exceeds the ${MAX_EXTERNAL_IDS_BATCH} cap`,
      );
    }
    where.push(`data->>'externalId' = ANY($${pIdx}::text[])`);
    values.push([...filter.externalIds]);
    pIdx += 1;
  }

  // Splice buildOwnershipFilter into WHERE when actor present.
  if (actor) {
    const frag = buildOwnershipFilter(actor);
    const remapped = frag.sql.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) + pIdx - 1}`);
    where.push(remapped);
    values.push(...frag.params);
    pIdx += frag.params.length;
  }

  const orderBy =
    filter.ids && filter.ids.length > 0
      ? "" // caller preserves Graphiti rank
      // cinatra#3031: `id DESC` is a TIE-BREAK, not a new order — two rows
      // sharing a `created_at` had no defined order between them before, and a
      // cursor needs one or a page boundary that lands inside a tie drops or
      // repeats a row.
      : `ORDER BY created_at DESC, id DESC`;
  const limitClause = filter.limit
    ? `LIMIT ${Math.min(filter.limit, 1000)}`
    : "LIMIT 100";

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, type, parent_id, parent_type, data, created_at, updated_at,
                 created_by, org_id, source, run_id, agent_id, package_version,
                 agent_spec_version, version, deleted_at,
                 owner_level, owner_id, visibility, project_id
               FROM "${schema}"."objects"
               WHERE ${where.join(" AND ")}
               ${orderBy}
               ${limitClause}`,
        values,
      },
    ],
  });

  return (result?.rows ?? []).map(rowToObjectRecord);
}

/**
 * Soft-delete: sets `deleted_at` and atomically appends a 'delete' outbox
 * row. NEVER split into two `runPostgresQueriesSync` calls.
 *
 * Conditional outbox via CTE: the CTE below bumps `version`, flips
 * `deleted_at`, and emits the outbox row in the same statement, only when a
 * row actually transitioned. This preserves the atomic-outbox guarantee while
 * eliminating spurious outbox rows for wrong-org or already-deleted updates.
 */
export function softDeleteObject(
  id: string,
  scope: { orgId: string | null },
): { changeSetId: string | null } {
  const { query } = buildSoftDeleteObjectQuery({ id, orgId: scope.orgId });
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [query],
  });
  return { changeSetId: readSoftDeleteChangeSetId(result) };
}

/**
 * Read the change_set id surfaced by a `buildSoftDeleteObjectQuery`
 * statement result. NULL when the delete was a no-op (wrong org /
 * already-deleted) — never an Undo deep-link to a change_set that was not
 * created.
 */
export function readSoftDeleteChangeSetId(
  result: { rows: Array<Record<string, unknown>> } | undefined,
): string | null {
  return (result?.rows?.[0]?.change_set_id as string | null | undefined) ?? null;
}

/**
 * Build the CANONICAL soft-delete statement: one atomic CTE that flips
 * `deleted_at`, bumps `version`, enqueues the Graphiti 'delete' outbox row,
 * and appends the object_change_event + auto-closed restorable change_set
 * (undo eligibility). This is the ONE soft-delete shape — `softDeleteObject`
 * executes it standalone, and the artifact tombstone path (cinatra#1428
 * deletion unification) composes it into the SAME transaction as its
 * retention + provider-cache companions so an artifact delete can never
 * bypass object history or the outbox again.
 *
 * The statement's final SELECT returns `change_set_id` (NULL on a no-op);
 * read it with `readSoftDeleteChangeSetId`.
 *
 * `actorId`/`actorKind` attribute the change event + change_set; they
 * default to the legacy system attribution when omitted.
 */
export function buildSoftDeleteObjectQuery(input: {
  id: string;
  orgId: string | null;
  actorId?: string | null;
  actorKind?: "user" | "agent" | "system";
}): { query: { text: string; values: unknown[] }; changeSetId: string } {
  assertWriteScopeAllowed("softDeleteObject", input.orgId);
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');

  // Emit object_change_event in the same atomic CTE so legacy soft-delete
  // callers participate in the data-safety history substrate.
  const legacyChangeSetId = `cs_legacy_${randomUUID()}`;
  const legacyEventId = randomUUID();
  const legacyIdempotencyKey = `che_legacy_${randomUUID()}`;
  const legacyChecksum = createHash("sha256")
    .update(`legacy-writer:softDeleteObject:${input.id}:${legacyIdempotencyKey}`)
    .digest("hex");

  const query = {
    text: `WITH base_row AS (
                 SELECT version, row_to_json(o.*)::jsonb AS payload, type, org_id,
                        project_id, owner_level, owner_id, visibility
                 FROM "${schema}"."objects" o WHERE id = $1
               ),
               deleted AS (
                 UPDATE "${schema}"."objects"
                 SET deleted_at = now(),
                     graphiti_sync_status = 'pending',
                     version = COALESCE(version, 0) + 1,
                     updated_at = now()
                 WHERE id = $1
                   AND (org_id = $2 OR $2 IS NULL)
                   AND deleted_at IS NULL
                 RETURNING id, version AS object_version, org_id, type, project_id,
                           owner_level, owner_id, visibility,
                           row_to_json("${schema}"."objects".*)::jsonb AS row_json
               ),
               outbox_row AS (
                 INSERT INTO "${schema}"."graphiti_projection_outbox"
                   (id, object_id, object_version, org_id, operation, payload_hash, status, attempts)
                 SELECT gen_random_uuid()::text,
                        deleted.id, deleted.object_version, deleted.org_id,
                        'delete', NULL, 'pending', 0
                 FROM deleted
               ),
               new_changeset AS (
                 INSERT INTO "${schema}"."change_set"
                   (id, org_id, opened_at, actor_id, actor_kind, run_id,
                    effect_rollup, restorable, closed_at, closure_reason,
                    created_by, created_at, updated_at)
                 SELECT $3, deleted.org_id, now(), $7, $8, NULL,
                        'reversible-internal', true, now(), 'legacy-writer-auto-close',
                        NULL, now(), now()
                 FROM deleted
                 RETURNING id
               ),
               event_row AS (
                 INSERT INTO "${schema}"."object_change_event"
                   (id, change_set_id, sequence, object_id, object_type, operation,
                    history_effect, before_snapshot, after_snapshot,
                    base_version, result_version, object_schema_version,
                    restore_eligible, restore_ineligible_reason,
                    compensating_template_id, remote_revision_ref,
                    actor_id, actor_kind, run_id, audit_event_id,
                    org_id, project_id, owner_level, owner_id, visibility,
                    idempotency_key, event_checksum, created_at)
                 SELECT $4, $3, 1, deleted.id, deleted.type, 'soft-delete',
                        'reversible-internal',
                        (SELECT payload FROM base_row), deleted.row_json,
                        (SELECT version FROM base_row),
                        deleted.object_version, 'v1',
                        true, NULL, NULL, NULL,
                        $7, $8, NULL, NULL,
                        deleted.org_id, deleted.project_id, deleted.owner_level,
                        deleted.owner_id, deleted.visibility,
                        $5, $6, now()
                 FROM deleted
               )
               -- Surface the change_set id ONLY when a row actually transitioned
               -- (new_changeset inserts FROM deleted, so a no-op delete — wrong
               -- org / already-deleted — yields NULL, never an Undo deep-link to a
               -- change_set that was not created).
               SELECT (SELECT id FROM new_changeset) AS change_set_id`,
    values: [
      input.id,
      input.orgId,
      legacyChangeSetId,
      legacyEventId,
      legacyIdempotencyKey,
      legacyChecksum,
      input.actorId ?? null,
      input.actorKind ?? "system",
    ],
  };
  return { query, changeSetId: legacyChangeSetId };
}

/**
 * Atomic upsert + outbox enqueue. Two queries inlined in a single
 * `runPostgresQueriesSync({ transaction: true })` call. NEVER split — see
 * the atomic-outbox guarantee above.
 *
 * On INSERT: `version` starts at 1 (column DEFAULT).
 * On UPDATE: version is bumped by one (the outbox row reads the
 * post-UPDATE value via SELECT-after-UPDATE in the second query — safe
 * because the worker source executes queries sequentially inside the
 * transaction).
 *
 * Cross-tenant guard: the `ON CONFLICT DO UPDATE` clause carries a `WHERE`
 * requiring the existing row's `org_id` to match the caller's `org_id`, or
 * either side to be NULL for system-level rows. If a caller from Tenant B
 * supplies an objectId already owned by Tenant A, the WHERE evaluates false,
 * no row is returned by RETURNING, and the `if (!row) throw` fires,
 * preventing silent cross-tenant overwrite. Postgres 9.5+ supports WHERE on
 * DO UPDATE; the deployed Postgres is 13+.
 */
export type UpsertAndEnqueueInput = {
  upsertInput: UpsertObjectInput;
  operation: "upsert" | "delete";
  payloadHash?: string;
  /**
   * Explicit project binding (cinatra#1377, epic #1373) — the escape hatch for
   * a caller that has NO ambient `projectContext` frame (an external CLI writer
   * over the authenticated MCP transport).
   *
   * Keyed on PRESENCE, matching the `objects_save` schema's three-state
   * precedence:
   *   - key absent (`undefined`) → ambient frame inheritance, unchanged.
   *   - `null`                   → explicit substrate write; the ambient frame
   *                                is IGNORED, not consulted.
   *   - `string`                 → bind to that project; ambient frame IGNORED.
   *
   * This writer is NOT an authorization boundary for the binding: the caller's
   * write grant on the target project is enforced upstream (the `objects_save`
   * handler's `assertProjectWritable`). The archive gate below still runs on
   * the resolved id, and the substrate-exclusion list is still applied through
   * the SAME `resolveProjectInheritanceForType` helper the ambient path uses,
   * so an explicit binding can never project a substrate type.
   */
  explicitProjectBinding?: string | null;
  /**
   * Optimistic-concurrency guard for a caller that AUTHORIZED against a row it
   * read first (cinatra#1377). `objects_save` probes `object.update` against the
   * existing row before writing; without this guard the probe is advisory —
   * between the read and this write another transaction can insert or change the
   * row, and the `ON CONFLICT DO UPDATE` arm would then write (and, with an
   * explicit binding, RE-TAG) a row nobody authorized.
   *
   * When present, the DO UPDATE arm additionally requires the row to be exactly
   * what the caller authorized:
   *   - `expectedVersion: null` — the caller saw NO row, so ANY conflict is a
   *     race: the update arm is blocked outright and the write is refused.
   *   - `expectedVersion: n` — the row must still be at version `n` AND still
   *     carry `expectedProjectId`.
   *
   * A blocked guard returns no row from RETURNING, which the `if (!row)` branch
   * below turns into a TERMINAL refusal — the same fail-closed shape the
   * cross-tenant `org_id` guard already uses, and deliberately not a retryable
   * one: the two predicates that can block the arm are indistinguishable from
   * outside the failed statement, and a write whose authorization could not be
   * confirmed must not be auto-retried. The INSERT arm is untouched: a genuine
   * first write still lands.
   */
  collisionGuard?: {
    expectedVersion: number | null;
    expectedProjectId: string | null;
  };
};

export function upsertObjectAndEnqueue(
  input: UpsertAndEnqueueInput,
): ObjectRecord & { changeSetId: string } {
  assertWriteScopeAllowed(
    "upsertObjectAndEnqueue",
    input.upsertInput.orgId ?? null,
  );
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  const id = input.upsertInput.id ?? randomUUID();

  // Resolve the projectId to tag. An EXPLICIT binding (cinatra#1377) wins and
  // the ambient frame is not consulted at all — that is the whole point for an
  // external caller with no frame, and it also means a stray frame cannot bleed
  // into an explicitly-bound (or explicitly-substrate) write. Otherwise: read
  // the active projectContext frame — NULL when no frame, NULL when the type is
  // substrate, and the frame's projectId otherwise. On non-run paths (chat
  // synchronous tool calls outside an agent run), the frame is whatever the
  // transport boundary set or NULL.
  //
  // Both branches funnel through the SAME pure helper, so the
  // substrate-exclusion list applies identically to explicit and ambient
  // bindings.
  const hasExplicitBinding = input.explicitProjectBinding !== undefined;
  const frame = hasExplicitBinding
    ? undefined
    : mcpRequestContextStorage.getStore()?.projectContext;
  const projectIdForRow = resolveProjectInheritanceForType(
    hasExplicitBinding ? input.explicitProjectBinding : frame?.projectId,
    input.upsertInput.type,
  );

  // Archive gate. When the resolved projectId is non-NULL, this row is being
  // tagged to the frame's project, not substrate, so assert the project is not
  // archived. The sync gate is a partial-indexed SELECT on projects.archived_at
  // and throws AuthzError(403) when blocked. Substrate writes
  // (projectIdForRow === null) skip the gate because substrate is pan-project
  // and never owned by an archived project even when the run's frame is
  // project-scoped.
  // A contact or company keeps its stored project; the update checks that one.
  if (projectIdForRow !== null) {
    assertProjectWritableSync(projectIdForRow);
  }

  // Every legacy mutation MUST emit an object_change_event in the same DB
  // transaction as the object mutation + the Graphiti outbox enqueue. The
  // history-coverage check allowlist captures the LEGACY-FACADE call sites; this
  // CTE wires them into the canonical history substrate so no application-level
  // mutation is invisible to the timeline. We auto-open + auto-close an
  // ephemeral change_set per call (legacy callers don't supply one).
  const legacyChangeSetId = `cs_legacy_${randomUUID()}`;
  const legacyEventId = randomUUID();
  const legacyIdempotencyKey = `che_legacy_${randomUUID()}`;
  const legacyChecksum = createHash("sha256")
    .update(`legacy-writer:upsertObjectAndEnqueue:${id}:${legacyIdempotencyKey}`)
    .digest("hex");
  const legacyActorId = input.upsertInput.createdBy ?? null;
  const legacyRunId = input.upsertInput.runId ?? null;

  // Single CTE so the outbox INSERT only fires when the upsert actually wrote
  // a row. This prevents an outbox INSERT when the ON CONFLICT DO UPDATE
  // WHERE guard blocks the update for a cross-tenant collision, which would
  // otherwise let the projector read and project another tenant's data.
  const [upsertResult] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      {
        text: `WITH base_row AS (
                 SELECT version, org_id, project_id, type AS prev_type, row_to_json(o.*)::jsonb AS payload
                 FROM "${schema}"."objects" o WHERE id = $1
               ),
               upserted AS (
                 INSERT INTO "${schema}"."objects"
                   (id, type, parent_id, parent_type, data, created_by, org_id,
                    source, run_id, agent_id, package_version, agent_spec_version,
                    graphiti_sync_status, version,
                    owner_level, owner_id, visibility,
                    project_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', 1,
                         COALESCE($15, 'organization'),
                         COALESCE($16, $7, $6, ''),
                         COALESCE($17, 'organization'),
                         $18)
                 ON CONFLICT (id) DO UPDATE SET
                   type = EXCLUDED.type,
                   data = EXCLUDED.data,
                   parent_id = EXCLUDED.parent_id,
                   parent_type = EXCLUDED.parent_type,
                   created_by = EXCLUDED.created_by,
                   org_id = EXCLUDED.org_id,
                   source = EXCLUDED.source,
                   run_id = EXCLUDED.run_id,
                   agent_id = EXCLUDED.agent_id,
                   package_version = EXCLUDED.package_version,
                   agent_spec_version = EXCLUDED.agent_spec_version,
                   graphiti_sync_status = 'pending',
                   graphiti_projection_error = NULL,
                   version = "${schema}"."objects".version + 1,
                   updated_at = now(),
                   project_id = CASE WHEN $28::boolean THEN "${schema}"."objects".project_id
                     ELSE COALESCE(EXCLUDED.project_id, "${schema}"."objects".project_id) END
                 WHERE ("${schema}"."objects".org_id = EXCLUDED.org_id
                        OR "${schema}"."objects".org_id IS NULL
                        OR EXCLUDED.org_id IS NULL)
                   AND ($28::boolean IS NOT TRUE OR NOT EXISTS (
                     SELECT 1 FROM "${schema}"."projects" p
                     WHERE p.id = "${schema}"."objects".project_id
                       AND p.archived_at IS NOT NULL
                   ))
                   -- Optimistic-concurrency guard (cinatra#1377). Inert unless
                   -- the caller armed it. Armed with a NULL expectedVersion the
                   -- arm is blocked outright: the caller authorized a CREATE, so
                   -- any conflicting row appeared after its probe and was never
                   -- authorized. Armed with a version it must still be that
                   -- version AND still carry the same project tag.
                   AND ($25::boolean IS NOT TRUE
                        OR ($26::int IS NOT NULL
                            AND "${schema}"."objects".version = $26::int
                            AND "${schema}"."objects".project_id
                                IS NOT DISTINCT FROM $27::text))
                 RETURNING id, type, parent_id, parent_type, data, created_at, updated_at,
                   created_by, org_id, source, run_id, agent_id, package_version,
                   agent_spec_version, version, deleted_at,
                   owner_level, owner_id, visibility, project_id
               ),
               outbox_row AS (
                 INSERT INTO "${schema}"."graphiti_projection_outbox"
                   (id, object_id, object_version, org_id, operation, payload_hash, status, attempts)
                 SELECT gen_random_uuid()::text,
                        upserted.id, upserted.version, upserted.org_id, $13, $14, 'pending', 0
                 FROM upserted
               ),
               new_changeset AS (
                 INSERT INTO "${schema}"."change_set"
                   (id, org_id, opened_at, actor_id, actor_kind, run_id,
                    effect_rollup, restorable, closed_at, closure_reason,
                    created_by, created_at, updated_at)
                 SELECT $19, upserted.org_id, now(), $20, 'system', $21,
                        'reversible-internal', true, now(), 'legacy-writer-auto-close',
                        $20, now(), now()
                 FROM upserted
                 RETURNING id
               ),
               event_row AS (
                 INSERT INTO "${schema}"."object_change_event"
                   (id, change_set_id, sequence, object_id, object_type, operation,
                    history_effect, before_snapshot, after_snapshot,
                    base_version, result_version, object_schema_version,
                    restore_eligible, restore_ineligible_reason,
                    compensating_template_id, remote_revision_ref,
                    actor_id, actor_kind, run_id, audit_event_id,
                    org_id, project_id, owner_level, owner_id, visibility,
                    idempotency_key, event_checksum, created_at)
                 SELECT $22, $19, 1, upserted.id, upserted.type,
                        CASE WHEN (SELECT version FROM base_row) IS NULL THEN 'create' ELSE 'update' END,
                        'reversible-internal',
                        (SELECT payload FROM base_row),
                        row_to_json(upserted)::jsonb,
                        (SELECT version FROM base_row),
                        upserted.version, 'v1',
                        true, NULL, NULL, NULL,
                        $20, 'system', upserted.run_id, NULL,
                        upserted.org_id, upserted.project_id, upserted.owner_level, upserted.owner_id, upserted.visibility,
                        $23, $24, now()
                 FROM upserted
               ),
               binding_reconcile_enqueue AS (
                 -- Durable object-side binding/floor reconcile (cinatra#1429 +
                 -- #1433, epic #1424). Enqueue a per-artifact
                 -- 'binding-reconcile-write' row
                 -- IN THIS transaction (atomic with the object write — never lost
                 -- to a crash) when a CREATE or a TYPE CHANGE could affect this
                 -- row's claim-derived identity: the row's CURRENT type carries a
                 -- live claim of EITHER kind (a create/type-change INTO a
                 -- dedicated-claimed type needs a binding INSERT; into a
                 -- DEFAULT-claimed type — objects:object / an org-approved
                 -- dynamic type, cinatra#1433 — it is owed a floor assertion),
                 -- OR the artifact still carries an active binding (a
                 -- type-change AWAY from a claimed / since-retired type needs the
                 -- stale binding ARCHIVED — no later TYPE sweep can select that
                 -- row, which is exactly why the object-side axis must be a
                 -- per-artifact record, not a type sweep). A content-only update
                 -- (same type) enqueues nothing. A null-org write has no binding
                 -- surface. The consumer (processBindingReconcileQueue) resolves
                 -- the live winner under the per-artifact advisory lock at
                 -- REPEATABLE READ — so this write path never takes that lock nor
                 -- changes its own isolation, and the reconcile stays crash-safe.
                 INSERT INTO "${schema}"."artifact_binding_reconcile_queue"
                   (scope, object_type_id, object_id, org_id, kind, status)
                 SELECT 'org:' || upserted.org_id, upserted.type, upserted.id, upserted.org_id,
                        'binding-reconcile-write', 'pending'
                 FROM upserted
                 WHERE upserted.org_id IS NOT NULL
                   AND ((SELECT version FROM base_row) IS NULL
                        OR (SELECT prev_type FROM base_row) IS DISTINCT FROM upserted.type)
                   AND (
                     EXISTS (
                       SELECT 1 FROM "${schema}"."artifact_type_claims" c
                       WHERE c.object_type_id = upserted.type
                         AND c.status IN ('active','retiring')
                         AND (c.scope = 'platform' OR c.scope = 'org:' || upserted.org_id))
                     OR EXISTS (
                       SELECT 1 FROM "${schema}"."semantic_assertion" sa
                       WHERE sa.org_id = upserted.org_id AND sa.artifact_id = upserted.id
                         AND sa.assertion_basis = 'binding' AND sa.eligibility <> 'archived')
                   )
               )
               SELECT upserted.*, NULL::text AS archived_project_id FROM upserted
               UNION ALL
               -- Report the archive only when the other guards admitted this row.
               SELECT u.*, p.id AS archived_project_id
               FROM base_row b
               JOIN "${schema}"."projects" p ON p.id = b.project_id
               LEFT JOIN upserted u ON TRUE
               WHERE $28::boolean AND NOT EXISTS (SELECT 1 FROM upserted)
                 AND p.archived_at IS NOT NULL
                 AND (b.org_id = $7 OR b.org_id IS NULL OR $7 IS NULL)
                 AND ($25::boolean IS NOT TRUE OR
                      (b.version = $26::int AND b.project_id IS NOT DISTINCT FROM $27::text))`,
        values: [
          id,
          input.upsertInput.type,
          input.upsertInput.parentId ?? null,
          input.upsertInput.parentType ?? null,
          input.upsertInput.data,
          input.upsertInput.createdBy ?? null,
          input.upsertInput.orgId ?? null,
          input.upsertInput.source ?? null,
          input.upsertInput.runId ?? null,
          input.upsertInput.agentId ?? null,
          input.upsertInput.packageVersion ?? null,
          input.upsertInput.agentSpecVersion ?? null,
          input.operation,       // $13
          input.payloadHash ?? null, // $14
          input.upsertInput.ownerLevel ?? null, // $15
          input.upsertInput.ownerId ?? null,    // $16
          input.upsertInput.visibility ?? null, // $17
          projectIdForRow,                      // $18 — inherited project id
          legacyChangeSetId,                    // $19 — synthetic change_set id
          legacyActorId,                        // $20 — actor (createdBy or null)
          legacyRunId,                          // $21 — run_id (for change_set.run_id)
          legacyEventId,                        // $22 — event id
          legacyIdempotencyKey,                 // $23 — event idempotency_key
          legacyChecksum,                       // $24 — event checksum
          input.collisionGuard !== undefined,             // $25 — guard armed?
          input.collisionGuard?.expectedVersion ?? null,  // $26 — expected version
          input.collisionGuard?.expectedProjectId ?? null, // $27 — expected project
          keepsProjectOfFirstWrite(input.upsertInput.type), // $28
        ],
      },
    ],
  });

  const row = upsertResult?.rows[0];
  if (typeof row?.archived_project_id === "string") {
    throw new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: `Project is archived; new writes rejected (${row.archived_project_id})`,
    });
  }
  if (!row) {
    // TWO predicates can block the DO UPDATE arm: the cross-tenant `org_id`
    // guard and, when the caller armed it, the collision guard. An empty
    // RETURNING cannot tell them apart, and nothing outside the failed statement
    // can either — a later re-read sees a newer snapshot, so it would answer
    // about a different moment than the one that blocked the write.
    //
    // So do not guess. Both causes mean the same thing to the caller — the
    // precondition this write required did not hold and NOTHING was written —
    // and both are reported TERMINALLY. A caller that wants to try again re-reads
    // the row and re-authorizes against what is actually there, which is a fresh
    // save, not a retry of this one. Auto-retrying a write whose authorization
    // could not be confirmed is exactly what this guard exists to prevent.
    if (input.collisionGuard) {
      const err = new Error(
        `upsertObjectAndEnqueue: refused for id=${id} — the write precondition did not hold: the row changed between the caller's authorization probe and this write, or a cross-tenant collision blocked it`,
      );
      (err as Error & { code: string }).code = "OBJECTS_WRITE_PRECONDITION_FAILED";
      throw err;
    }
    throw new Error(
      `upsertObjectAndEnqueue: no row returned for id=${id} — possible cross-tenant collision (org_id mismatch on ON CONFLICT DO UPDATE)`,
    );
  }

  // Binding/floor write-path composition (cinatra#1429 + #1433, epic #1424)
  // rides the upsert transaction above: the `binding_reconcile_enqueue` CTE arm
  // durably records a per-artifact 'binding-reconcile-write' reconcile —
  // atomically with the object write, so a crash never loses it — whenever a
  // create/type-change could affect this row's binding or default-coverage
  // floor. The reconcile itself (live-winner resolution under the per-artifact
  // advisory lock at REPEATABLE READ, plus the guarded floor rebalance) is
  // performed by the queue consumer, keeping this universal writer's hot path
  // free of both the advisory lock and any isolation-level change.

  // Surface the synthetic legacy change-set id so write callers
  // (objects_update → MutationResult) can offer an Undo. Additive spread on
  // the ObjectRecord: existing field readers (objects_save etc.) are
  // unaffected; the extra `changeSetId` is internal.
  return { ...rowToObjectRecord(row), changeSetId: legacyChangeSetId };
}

// ===========================================================================
// Shared objects + graphiti_projection_outbox single-CTE builder
// (cinatra#1894, epic #1883 §D7 / decomposition #1944 B1b — drift-control tier b).
//
// Relocated here (cinatra#1894 B1b) from the former standalone
// `src/lib/objects/objects-outbox-cte.ts` so it co-locates with the object-write
// query builders it belongs beside (`buildSoftDeleteObjectQuery`,
// `upsertObjectAndEnqueue`) AND stops being a NET-NEW first-party module on the
// artifact-creation hot path's route graph (route-graph ratchet, cinatra#732):
// `objects-store.ts` is already reachable from every tracked route, so
// artifact-creation reaching the builder through it adds ZERO graph pressure.
// The builder itself is unchanged (byte-identical output — pinned by the golden
// test) and remains the ONE shared shape for both consumers.
//
// ONE place mints the `objects`-write → `graphiti_projection_outbox` CTE so the
// cross-cutting substrate invariant is pinned in exactly one shape:
//
//   the outbox INSERT fires ONLY when the `objects` write actually happened.
//
// The outbox INSERT `SELECT … FROM upserted` reads the objects-write CTE's
// RETURNING set, so a suppressed write (a cross-tenant collision on the plain
// INSERT path, or a no-op ON-CONFLICT update whose change-gate WHERE evaluates
// false) yields ZERO `upserted` rows ⇒ ZERO outbox rows — never a phantom
// projector job.
//
// TWO consumers, ONE column set (`OBJECTS_WRITE_COLUMNS`):
//   - `createSemanticArtifact` (the artifact-creation hot path under
//     src/lib/artifacts) — uses mode `"insert"` (a fresh UUID, plain INSERT,
//     `version` = 1). Behaviour is byte-for-byte the string this module inlines
//     (extracted verbatim, pinned by the golden test).
//   - the dashboards-artifact TWIN WRITER (src/lib/dashboards/…) — uses mode
//     `"upsert"` so a dashboard mutation that already has a substrate row patches
//     it in place (scope-axis + data), bumping `version`, and — per delta D3 —
//     the graphiti outbox is emitted ONLY on a REAL objects-row change (a no-op
//     update advances the twin's representation/audit but NOT the outbox).
//
// A parity/contract test (`objects-outbox-cte.test.ts`) pins
// `OBJECTS_WRITE_COLUMNS` against the live objects-write column set so a future
// canonical column-add the twin misses fails CI (drift-control tier c).
// ===========================================================================

/**
 * The ORDERED column set every objects write in the artifact/dashboard substrate
 * shares. Pinned by the parity/contract test against the live `objects` table so
 * a canonical column-add is a compile/CI signal, not a silent twin drift.
 */
export const OBJECTS_WRITE_COLUMNS = [
  "id",
  "type",
  "parent_id",
  "parent_type",
  "data",
  "created_by",
  "org_id",
  "source",
  "graphiti_sync_status",
  "version",
  "owner_level",
  "owner_id",
  "visibility",
  "project_id",
] as const;

/** Every column the `"upsert"` DO-UPDATE SET writes is compared by the change-gate
 *  (delta D3): a write that leaves ALL of these — AND does not resurrect a
 *  tombstoned row — unchanged is a no-op ⇒ no outbox. Covering the FULL set (not
 *  just the scope axis) is required so a change to ANY written column still emits
 *  the projection event (codex Q2: a partial gate could suppress a needed
 *  projection). `created_by`/`source`/`version`/`graphiti_sync_status`/`updated_at`
 *  are provenance/bookkeeping, not identity, and are intentionally NOT gated. */
export const OBJECTS_UPSERT_CHANGE_COLUMNS = [
  "data",
  "type",
  "parent_id",
  "parent_type",
  "org_id",
  "owner_level",
  "owner_id",
  "visibility",
  "project_id",
] as const;

export type ObjectsOutboxMode = "insert" | "upsert";

export interface ObjectsOutboxInput {
  /** `objects.id` — the artifact/dashboard id (also the outbox `object_id`). */
  readonly id: string;
  readonly type: string;
  readonly parentId?: string | null;
  readonly parentType?: string | null;
  /** PRE-SERIALIZED jsonb body — the caller passes `JSON.stringify(data)` so the
   *  bound value is a `text` the SQL casts `$n::jsonb`. */
  readonly dataJson: string;
  readonly createdBy: string | null;
  readonly orgId: string | null;
  /** Provenance tag: `'route'` on the artifact-creation path (byte-identical to
   *  the extracted string), the twin's own tag on the dashboards path. Inlined as
   *  a validated SQL literal (never a bound param) so the create-mode string is
   *  reproduced verbatim. */
  readonly source: string;
  readonly ownerLevel: string | null;
  readonly ownerId: string | null;
  readonly visibility: string | null;
  readonly projectId: string | null;
}

/** Inline a controlled provenance tag as a single-quoted SQL literal. The tag is
 *  a fixed internal constant (`'route'` / `'dashboards-twin'`); we still assert a
 *  conservative shape and escape embedded quotes so it can never be an injection
 *  vector even if a future caller passes an unexpected tag. */
function objectsOutboxSourceLiteral(source: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(source)) {
    throw new Error(`objects-outbox-cte: invalid source tag "${source}"`);
  }
  return `'${source.replaceAll("'", "''")}'`;
}

/**
 * Build the objects-write + outbox single-CTE for one row.
 *
 * `"insert"` (artifact creation): plain `INSERT … RETURNING` — a PK collision
 * throws and rolls the caller's tx back (never a silent DO NOTHING that would
 * strand representation/audit rows). Reproduces the extracted create string
 * verbatim.
 *
 * `"upsert"` (twin): `INSERT … ON CONFLICT (id) DO UPDATE SET … WHERE <changed>
 * RETURNING` — a first mutation INSERTs (outbox fires), a scope/data change
 * UPDATEs (outbox fires), a no-op UPDATE is suppressed by the change-gate WHERE
 * (RETURNING empty ⇒ outbox suppressed, delta D3). A tombstoned row is
 * resurrected (`deleted_at → NULL`) and counts as a change.
 *
 * `$1..$11` bind: id, type, parent_id, parent_type, data(jsonb), created_by,
 * org_id, owner_level, owner_id, visibility, project_id. `source`,
 * `graphiti_sync_status`, `version` and the outbox `operation` are SQL literals.
 */
export function buildObjectsWithOutboxQuery(
  schemaName: string,
  mode: ObjectsOutboxMode,
  input: ObjectsOutboxInput,
): { text: string; values: unknown[] } {
  const schema = schemaName.replaceAll('"', '""');
  const src = objectsOutboxSourceLiteral(input.source);

  const values: unknown[] = [
    input.id,
    input.type,
    input.parentId ?? null,
    input.parentType ?? null,
    input.dataJson,
    input.createdBy ?? null,
    input.orgId,
    input.ownerLevel,
    input.ownerId,
    input.visibility,
    input.projectId,
  ];

  if (mode === "insert") {
    // VERBATIM the extracted create string (cinatra#1894 tier-b extraction).
    // Byte-for-byte identical to the prior inline SQL — pinned by the golden
    // test — so the artifact-creation hot path is behaviour-preserving. The
    // ONLY interpolations are the escaped schema and the validated source
    // literal (which is `'route'` on this path).
    const text = `WITH upserted AS (
  INSERT INTO "${schema}"."objects"
    (id, type, parent_id, parent_type, data, created_by, org_id, source,
     graphiti_sync_status, version, owner_level, owner_id, visibility,
     project_id)
  VALUES ($1::text, $2::text, $3::text, $4::text, $5::jsonb, $6::text, $7::text, ${src},
          'pending', 1, $8::text, $9::text, $10::text,
          $11::text)
  RETURNING id, version, org_id
)
INSERT INTO "${schema}"."graphiti_projection_outbox"
  (id, object_id, object_version, org_id, operation, payload_hash, status, attempts)
SELECT gen_random_uuid()::text, upserted.id, upserted.version, upserted.org_id,
       'upsert', NULL, 'pending', 0
FROM upserted`;
    return { text, values };
  }

  // mode === "upsert" — the twin's gated create-or-patch.
  // Cross-tenant guard mirrors upsertObjectAndEnqueue (org match or either
  // NULL). The change-gate (delta D3) suppresses a no-op update so the outbox
  // fires ONLY on a real objects-row change; a tombstoned row is resurrected and
  // counts as a change. `version` bumps via the schema-qualified target-row
  // reference (the same reference form upsertObjectAndEnqueue uses).
  const text = `WITH upserted AS (
  INSERT INTO "${schema}"."objects"
    (id, type, parent_id, parent_type, data, created_by, org_id, source,
     graphiti_sync_status, version, owner_level, owner_id, visibility,
     project_id)
  VALUES ($1::text, $2::text, $3::text, $4::text, $5::jsonb, $6::text, $7::text, ${src},
          'pending', 1, $8::text, $9::text, $10::text,
          $11::text)
  ON CONFLICT (id) DO UPDATE SET
    type = EXCLUDED.type,
    parent_id = EXCLUDED.parent_id,
    parent_type = EXCLUDED.parent_type,
    data = EXCLUDED.data,
    created_by = COALESCE(EXCLUDED.created_by, "${schema}"."objects".created_by),
    org_id = EXCLUDED.org_id,
    source = EXCLUDED.source,
    graphiti_sync_status = 'pending',
    version = COALESCE("${schema}"."objects".version, 0) + 1,
    owner_level = EXCLUDED.owner_level,
    owner_id = EXCLUDED.owner_id,
    visibility = EXCLUDED.visibility,
    project_id = EXCLUDED.project_id,
    updated_at = now(),
    deleted_at = NULL
  WHERE ("${schema}"."objects".org_id = EXCLUDED.org_id
         OR "${schema}"."objects".org_id IS NULL
         OR EXCLUDED.org_id IS NULL)
    AND ("${schema}"."objects".data IS DISTINCT FROM EXCLUDED.data
         OR "${schema}"."objects".type IS DISTINCT FROM EXCLUDED.type
         OR "${schema}"."objects".parent_id IS DISTINCT FROM EXCLUDED.parent_id
         OR "${schema}"."objects".parent_type IS DISTINCT FROM EXCLUDED.parent_type
         OR "${schema}"."objects".org_id IS DISTINCT FROM EXCLUDED.org_id
         OR "${schema}"."objects".owner_level IS DISTINCT FROM EXCLUDED.owner_level
         OR "${schema}"."objects".owner_id IS DISTINCT FROM EXCLUDED.owner_id
         OR "${schema}"."objects".visibility IS DISTINCT FROM EXCLUDED.visibility
         OR "${schema}"."objects".project_id IS DISTINCT FROM EXCLUDED.project_id
         OR "${schema}"."objects".deleted_at IS NOT NULL)
  RETURNING id, version, org_id
)
INSERT INTO "${schema}"."graphiti_projection_outbox"
  (id, object_id, object_version, org_id, operation, payload_hash, status, attempts)
SELECT gen_random_uuid()::text, upserted.id, upserted.version, upserted.org_id,
       'upsert', NULL, 'pending', 0
FROM upserted`;
  return { text, values };
}

/**
 * Build the spliceable row guard for one object row: "this row is live in this
 * organization and still at this version, locked for the transaction".
 *
 * For a caller that read a row BEFORE its transaction and writes it back INSIDE
 * one: the caller splices this op ahead of its write. It takes the row lock
 * (`FOR UPDATE`) and requires the row to be not deleted, still in the given
 * organization and still at the version that was read. A row deleted, moved to
 * another organization or changed since that read leaves the subquery empty, so
 * the projected `1 / COUNT(*)` is a division by zero, which aborts the caller's
 * whole transaction.
 *
 * A pure builder: it executes nothing. `$1..$3` bind id, org_id and the expected
 * version; a null version reads as 1, as `getObjectById` reports it. The
 * organization must be a non-empty string (the condition is never widened to a
 * null scope) and the version an integer.
 */
export function buildObjectRowLiveAtVersionGuardQuery(
  schemaName: string,
  input: { id: string; orgId: string; expectedVersion: number },
): { text: string; values: unknown[] } {
  if (typeof input.orgId !== "string" || input.orgId.length === 0) {
    throw new Error("objects row guard: orgId must be a non-empty string");
  }
  if (!Number.isInteger(input.expectedVersion)) {
    throw new Error("objects row guard: expectedVersion must be an integer");
  }
  const schema = schemaName.replaceAll('"', '""');
  const text = `SELECT 1 / COUNT(*)::int AS row_live_at_version
FROM (
  SELECT 1 FROM "${schema}"."objects"
  WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL AND COALESCE(version, 1) = $3
  FOR UPDATE
) AS live`;
  return { text, values: [input.id, input.orgId, input.expectedVersion] };
}
