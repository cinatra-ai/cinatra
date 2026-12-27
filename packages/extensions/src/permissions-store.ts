import "server-only";

// ---------------------------------------------------------------------------
// Polymorphic Extension Permissions store helpers.
//
// Single read/write surface for both polymorphic tables added by Wave A:
//   - cinatra.extension_co_owners
//   - cinatra.extension_access_policy
//
// Per-kind checks and compatibility hooks live in `./permissions-kind-hooks.ts`.
// Agent template saves and installs delegate to the agent store so the
// template column and the permissions row share a transaction.
// ---------------------------------------------------------------------------

import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { getPostgresConnectionString, postgresSchema } from "@/lib/database";

// Import the schema from the client-safe types module (zod only) rather than
// the server auth-policy barrel — a VALUE import of the barrel would drag its
// server-only enforcement graph (authz, mcp-server) across the package
// boundary. This module needs the schema solely to coerce a stored scalar
// visibility field to a non-empty array on read.
import { AgentAuthPolicySchema, type AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy-types";

import type { ExtensionKind } from "./permissions-kind-hooks";

export type ExtensionCoOwnerRow = {
  resourceKind: ExtensionKind;
  resourceId: string;
  userId: string;
  grantedBy: string;
  grantedAt: Date;
};

export type ExtensionAccessPolicyRow = {
  resourceKind: ExtensionKind;
  resourceId: string;
  policy: AgentAuthPolicy;
  installedByUserId: string | null;
  updatedAt: Date;
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function readExtensionCoOwners(
  resourceKind: ExtensionKind,
  resourceId: string,
): Promise<ExtensionCoOwnerRow[]> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const [result] = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `SELECT resource_kind, resource_id, user_id, granted_by, granted_at
               FROM "${schema.replaceAll('"', '""')}"."extension_co_owners"
               WHERE resource_kind = $1 AND resource_id = $2
               ORDER BY granted_at ASC`,
        values: [resourceKind, resourceId],
      },
    ],
  });
  type Row = {
    resource_kind: string;
    resource_id: string;
    user_id: string;
    granted_by: string;
    granted_at: string | Date;
  };
  const rows = (result?.rows ?? []) as Row[];
  return rows.map((r) => ({
    resourceKind: r.resource_kind as ExtensionKind,
    resourceId: r.resource_id,
    userId: r.user_id,
    grantedBy: r.granted_by,
    grantedAt: r.granted_at instanceof Date ? r.granted_at : new Date(r.granted_at),
  }));
}

export async function readExtensionAccessPolicy(
  resourceKind: ExtensionKind,
  resourceId: string,
): Promise<AgentAuthPolicy | null> {
  // Delegates to the batch reader (cinatra#953 W3) — ONE sync-bridge call
  // site serves both the single and the batch shape (the sync-bridge
  // inventory is a shrinking ratchet; this refactor keeps the file's call
  // count flat).
  const policies = await readExtensionAccessPolicies(resourceKind, [resourceId]);
  return policies.get(resourceId) ?? null;
}

/**
 * Batch policy read for LIST surfaces (cinatra#953 W3 — the `/connectors`
 * scope filter reads every candidate connection's grant in ONE query instead
 * of N). Returns a map keyed by resource_id; ids without a policy row are
 * simply absent (the caller applies the kind's fail-closed default). A
 * malformed jsonb string row is treated as absent (fail-closed) — pg returns
 * jsonb as a parsed object via node-postgres, but be defensive against a
 * string fallback (some drivers / cast permutations).
 * `readExtensionAccessPolicy` (the single-id shape) delegates here.
 */
export async function readExtensionAccessPolicies(
  resourceKind: ExtensionKind,
  resourceIds: string[],
): Promise<Map<string, AgentAuthPolicy>> {
  const out = new Map<string, AgentAuthPolicy>();
  if (resourceIds.length === 0) return out;
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const [result] = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `SELECT resource_id, policy
               FROM "${schema.replaceAll('"', '""')}"."extension_access_policy"
               WHERE resource_kind = $1 AND resource_id = ANY($2)`,
        values: [resourceKind, resourceIds],
      },
    ],
  });
  type Row = { resource_id: string; policy: AgentAuthPolicy | string };
  for (const r of (result?.rows ?? []) as Row[]) {
    let raw: unknown;
    if (typeof r.policy === "string") {
      try {
        raw = JSON.parse(r.policy);
      } catch {
        raw = null;
      }
    } else {
      raw = r.policy;
    }
    if (raw == null) continue;
    // Multi-scope W1: coerce stored SCALAR visibility fields to non-empty
    // arrays on read via the canonical schema (its z.union transform). Legacy
    // rows persisted one token per field; without this a downstream `field[0]`
    // read would index into the string. A schema-invalid row is treated as
    // absent (fail-closed — the caller applies the kind's default).
    const parsed = AgentAuthPolicySchema.safeParse(raw);
    if (!parsed.success) continue;
    // SEED-PROVENANCE MARKER (cinatra#3408). The connect-time grant seed
    // (`registerSavedConnectionIdentity`) stores `seededDefault: true` inside
    // the policy jsonb so a share surface can tell an UNTOUCHED seed from an
    // explicit owner save. The canonical schema is a `z.object`, so its parse
    // strips every key it does not name — the marker with them, which left no
    // reader able to see an untouched seed (the Sharing tab's recommending
    // connector drew no line and no pre-selected scope). Re-attach the marker
    // the stored row actually carried, and ONLY that: never synthesized, only
    // the literal `true`, so an explicitly saved policy (the save's own zod
    // parse strips the marker durably) stays unmarked.
    const seeded = (raw as { seededDefault?: unknown }).seededDefault === true;
    const policy: AgentAuthPolicy & { seededDefault?: true } = seeded
      ? { ...parsed.data, seededDefault: true }
      : parsed.data;
    out.set(r.resource_id, policy);
  }
  return out;
}

export async function readExtensionInstalledBy(
  resourceKind: ExtensionKind,
  resourceId: string,
): Promise<string | null> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const [result] = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `SELECT installed_by_user_id
               FROM "${schema.replaceAll('"', '""')}"."extension_access_policy"
               WHERE resource_kind = $1 AND resource_id = $2`,
        values: [resourceKind, resourceId],
      },
    ],
  });
  type Row = { installed_by_user_id: string | null };
  const rows = (result?.rows ?? []) as Row[];
  return rows[0]?.installed_by_user_id ?? null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type Query = { text: string; values: unknown[] };

/**
 * Run changes of who may use or change one resource as ONE transaction. They
 * wait for each other until they commit, so a statement here sees what the
 * change before it left behind.
 *
 * The wait is short: this bridge parks the whole process, so a row that an open
 * transaction of the same process holds could never come free while it waits.
 * After it the change fails, and nothing of it is stored. Answers the rows of
 * each statement of the change.
 */
export function changeAccess(
  resourceKind: ExtensionKind,
  resourceId: string,
  change: readonly Query[],
): Array<Record<string, unknown>[]> {
  const results = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      { text: `SET LOCAL lock_timeout = '5s'`, values: [] },
      {
        text: `SELECT pg_advisory_xact_lock(hashtext($1))`,
        values: [`cinatra-extension-access:${resourceKind}:${resourceId}`],
      },
      ...change,
    ],
    transaction: true,
  });
  return results.slice(2).map((result) => result.rows);
}

/**
 * What an installation sends instead of storing its policy a second time: an
 * error, and with it no change at all, once the stored policy is another one. A
 * person has changed the access since the installation stored it, and their
 * choice stays.
 */
function storedPolicyIsStill(
  resourceKind: ExtensionKind,
  resourceId: string,
  policy: AgentAuthPolicy,
): Query {
  return {
    // Reading a setting that does not exist is what raises the error.
    text: `SELECT CASE WHEN count(*) = 1 THEN 1
             ELSE current_setting('cinatra.the_access_was_changed_since')::int END AS unchanged
           FROM "${postgresSchema.replaceAll('"', '""')}"."extension_access_policy"
           WHERE resource_kind = $1 AND resource_id = $2 AND policy = $3::jsonb`,
    values: [resourceKind, resourceId, JSON.stringify(policy)],
  };
}

/** The column of the kind's own table that its readers decide access from. */
export type KindPolicyColumn = { table: "agent_runs"; column: "auth_policy" };

/**
 * Store a policy. With `ownColumn` it is written to the kind's own column in the
 * same transaction, so the stored policy and the one in force cannot differ
 * after a failed save. A resource that is gone by then changes no row there;
 * that raises an error too, and nothing is stored for it.
 *
 * `alreadyStored`: the policy is only handed over to that column, and only while
 * it is still the stored one (see storedPolicyIsStill).
 */
export async function writeExtensionAccessPolicy(
  resourceKind: ExtensionKind,
  resourceId: string,
  policy: AgentAuthPolicy,
  installedByUserId?: string | null,
  ownColumn?: KindPolicyColumn,
  alreadyStored = false,
): Promise<void> {
  if (resourceKind === "agent_template") {
    const { writeAgentTemplateAccessPolicy } = await import("@cinatra-ai/agents/store");
    return writeAgentTemplateAccessPolicy(resourceId, policy, postgresSchema, installedByUserId);
  }
  const schemaQ = postgresSchema.replaceAll('"', '""');
  // ON CONFLICT DO UPDATE so save-flow is upsert. installed_by_user_id is
  // preserved on conflict if the caller didn't pass one — only updated when
  // the caller explicitly sets it (e.g. during initial install). The
  // COALESCE pattern is the canonical way to "set only if provided".
  const store: Query = {
    text: `INSERT INTO "${schemaQ}"."extension_access_policy"
             (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, now())
           ON CONFLICT (resource_kind, resource_id) DO UPDATE
             SET policy = EXCLUDED.policy,
                 installed_by_user_id = COALESCE(EXCLUDED.installed_by_user_id, "${schemaQ}"."extension_access_policy".installed_by_user_id),
                 updated_at = now()`,
    values: [resourceKind, resourceId, JSON.stringify(policy), installedByUserId ?? null],
  };
  if (!ownColumn) {
    runPostgresQueriesSync({ connectionString: getPostgresConnectionString(), queries: [store] });
    return;
  }
  changeAccess(resourceKind, resourceId, [
    ...lockResource(resourceKind, resourceId),
    alreadyStored ? storedPolicyIsStill(resourceKind, resourceId, policy) : store,
    {
      text: `UPDATE "${schemaQ}"."${ownColumn.table}"
             SET "${ownColumn.column}" = $2
             WHERE id = $1`,
      values: [resourceId, JSON.stringify(policy)],
    },
  ]);
}

/**
 * ATOMIC insert-if-absent policy seed (cinatra#952 W2 save seam). Unlike
 * `writeExtensionAccessPolicy` (ON CONFLICT DO UPDATE — an intentional
 * overwrite for the sanctioned policy-write path), this seeds the row ONLY
 * when none exists (`ON CONFLICT DO NOTHING`), so a reconnect's seed can
 * NEVER clobber a concurrent widen/narrow that landed between the caller's
 * read and this write. Returns true when this call created the row.
 */
export async function seedExtensionAccessPolicyIfAbsent(
  resourceKind: ExtensionKind,
  resourceId: string,
  policy: AgentAuthPolicy,
  installedByUserId: string | null,
): Promise<boolean> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const [result] = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `INSERT INTO "${schema.replaceAll('"', '""')}"."extension_access_policy"
                 (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
               VALUES ($1, $2, $3::jsonb, $4, now())
               ON CONFLICT (resource_kind, resource_id) DO NOTHING
               RETURNING resource_id`,
        values: [resourceKind, resourceId, JSON.stringify(policy), installedByUserId ?? null],
      },
    ],
  });
  return ((result?.rows ?? []) as unknown[]).length === 1;
}

/**
 * Atomically write the canonical install-time access for a resource: the
 * access policy (+ installer pointer) and any seed co-owners in ONE
 * transaction, including the template column for agents. Either every
 * canonical row lands or none do — no partially-configured access after a
 * mid-write failure. Legacy projection hooks (best-effort) run separately by
 * the caller; they are not part of this atomic unit.
 */
export async function writeExtensionInstallAccessAtomic(args: {
  resourceKind: ExtensionKind;
  resourceId: string;
  policy: AgentAuthPolicy;
  installedByUserId: string | null;
  coOwners: Array<{ userId: string; grantedBy: string }>;
}): Promise<void> {
  const { resourceKind, resourceId, policy, installedByUserId, coOwners } = args;
  if (resourceKind === "agent_template") {
    const { writeAgentTemplateAccessPolicy } = await import("@cinatra-ai/agents/store");
    return writeAgentTemplateAccessPolicy(resourceId, policy, postgresSchema, installedByUserId, coOwners);
  }
  const schema = postgresSchema;
  const schemaQ = schema.replaceAll('"', '""');
  const queries: Query[] = [
    ...lockResource(resourceKind, resourceId),
    {
      text: `INSERT INTO "${schemaQ}"."extension_access_policy"
               (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
             VALUES ($1, $2, $3::jsonb, $4, now())
             ON CONFLICT (resource_kind, resource_id) DO UPDATE
               SET policy = EXCLUDED.policy,
                   installed_by_user_id = COALESCE(EXCLUDED.installed_by_user_id, "${schemaQ}"."extension_access_policy".installed_by_user_id),
                   updated_at = now()`,
      values: [resourceKind, resourceId, JSON.stringify(policy), installedByUserId ?? null],
    },
  ];
  for (const co of coOwners) {
    if (!co.userId) continue;
    queries.push({
      text: `INSERT INTO "${schemaQ}"."extension_co_owners"
               (resource_kind, resource_id, user_id, granted_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`,
      values: [resourceKind, resourceId, co.userId, co.grantedBy],
    });
  }
  changeAccess(resourceKind, resourceId, queries);
}

export async function setExtensionInstalledBy(
  resourceKind: ExtensionKind,
  resourceId: string,
  installedByUserId: string | null,
): Promise<void> {
  const schema = postgresSchema;
  // If no policy row exists yet, seed one with a permissive default so the
  // install_by pointer has somewhere to land. The default is "owner"
  // visibility + sharing enabled — same defaults the loader applies for
  // resources without a stored policy.
  // Multi-scope W1: seed the default in array form (all writes are arrays).
  const defaultPolicy = JSON.stringify({
    runListVisibility: ["owner"],
    runDataVisibility: ["owner"],
    runExecuteVisibility: ["owner"],
    allowRunSharing: true,
  });
  changeAccess(resourceKind, resourceId, [
    ...lockResource(resourceKind, resourceId),
    {
      text: `INSERT INTO "${schema.replaceAll('"', '""')}"."extension_access_policy"
               (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
             VALUES ($1, $2, $3::jsonb, $4, now())
             ON CONFLICT (resource_kind, resource_id) DO UPDATE
               SET installed_by_user_id = EXCLUDED.installed_by_user_id,
                   updated_at = now()`,
      values: [resourceKind, resourceId, defaultPolicy, installedByUserId],
    },
  ]);
}

/** The kind's own co-owner table, which that kind's readers decide access from. */
export type KindCoOwnerTable = {
  legacyTable: "run_co_owners" | "skill_co_owners" | "skill_package_co_owners";
  legacyIdColumn: "run_id" | "skill_id" | "package_id";
};

/** The statements that make the kind's own table equal to the shared one. */
function coOwnerHandOver(
  resourceKind: ExtensionKind,
  resourceId: string,
  { legacyTable, legacyIdColumn }: KindCoOwnerTable,
): Query[] {
  const schemaQ = postgresSchema.replaceAll('"', '""');
  return [
    // Delete legacy rows whose user is no longer in canonical.
    {
      text: `DELETE FROM "${schemaQ}"."${legacyTable}"
             WHERE "${legacyIdColumn}" = $2
               AND user_id NOT IN (
                 SELECT user_id FROM "${schemaQ}"."extension_co_owners"
                 WHERE resource_kind = $1 AND resource_id = $2
               )`,
      values: [resourceKind, resourceId],
    },
    // Insert anything in canonical that's missing from legacy. Idempotent
    // via the legacy table's composite PK + ON CONFLICT DO NOTHING.
    {
      text: `INSERT INTO "${schemaQ}"."${legacyTable}"
               ("${legacyIdColumn}", user_id, granted_by)
             SELECT resource_id, user_id, granted_by
             FROM "${schemaQ}"."extension_co_owners"
             WHERE resource_kind = $1 AND resource_id = $2
             ON CONFLICT ("${legacyIdColumn}", user_id) DO NOTHING`,
      values: [resourceKind, resourceId],
    },
  ];
}

/**
 * Run a co-owner change. With `ownTable` the change and its hand-over to the
 * kind's own table are ONE transaction, so a failed hand-over leaves neither
 * table changed and the same change can simply be made again. A change of more
 * than one statement takes the lock (changeAccess); without it one transaction's
 * INSERT could bring back a row another one is removing.
 */
function writeCoOwners(
  resourceKind: ExtensionKind,
  resourceId: string,
  change: readonly Query[],
  ownTable: KindCoOwnerTable | undefined,
): void {
  const queries = [...lockResource(resourceKind, resourceId), ...change];
  if (ownTable) queries.push(...coOwnerHandOver(resourceKind, resourceId, ownTable));
  if (queries.length > 1) changeAccess(resourceKind, resourceId, queries);
  else runPostgresQueriesSync({ connectionString: getPostgresConnectionString(), queries });
}

/** Where a kind keeps the person it belongs to, apart from its co-owners. */
const OWNER_COLUMN: Partial<Record<ExtensionKind, { table: string; column: string }>> = {
  agent_run: { table: "agent_runs", column: "run_by" },
  agent_template: { table: "agent_templates", column: "creator_id" },
};

/** Lock the resource before shared rows. Deletes and template saves wait for commit. */
function lockResource(kind: ExtensionKind, id: string): Query[] {
  const owner = OWNER_COLUMN[kind];
  if (!owner) return [];
  return [{
    text: `SELECT CASE WHEN count(*) = 1 THEN 1
             ELSE current_setting('cinatra.access_resource_is_gone')::int END AS present
           FROM (
             SELECT id FROM "${postgresSchema.replaceAll('"', '""')}"."${owner.table}"
             WHERE id = $1 FOR UPDATE
           ) AS locked`,
    values: [id],
  }];
}

/**
 * Behind the lock: may `userId` still change who has access, as the installer, a
 * co-owner or the person the resource belongs to? If not, an error. The check
 * before the lock cannot see a change that is on its way: two people who remove
 * each other at the same moment both pass it, and only the first may count.
 */
function mayStillChangeAccess(resourceKind: ExtensionKind, resourceId: string, userId: string): Query {
  const schemaQ = postgresSchema.replaceAll('"', '""');
  const owner = OWNER_COLUMN[resourceKind];
  return {
    // Reading a setting that does not exist is what raises the error.
    text: `SELECT CASE WHEN EXISTS (
               SELECT 1 FROM "${schemaQ}"."extension_co_owners"
               WHERE resource_kind = $1 AND resource_id = $2 AND user_id = $3
             ) OR EXISTS (
               SELECT 1 FROM "${schemaQ}"."extension_access_policy"
               WHERE resource_kind = $1 AND resource_id = $2 AND installed_by_user_id = $3
             )${owner ? ` OR EXISTS (
               SELECT 1 FROM "${schemaQ}"."${owner.table}" WHERE id = $2 AND "${owner.column}" = $3
             )` : ""} THEN 1
             ELSE current_setting('cinatra.may_not_change_the_access_any_more')::int END AS still`,
    values: [resourceKind, resourceId, userId],
  };
}

/** Behind the lock: an error if a run would be left without an owner or co-owner. */
function someoneKeepsTheRun(runId: string, leavingUserId: string): Query {
  const schemaQ = postgresSchema.replaceAll('"', '""');
  return {
    text: `SELECT CASE WHEN EXISTS (
               SELECT 1 FROM "${schemaQ}"."extension_co_owners"
               WHERE resource_kind = $1 AND resource_id = $2 AND user_id <> $3
             ) OR EXISTS (
               SELECT 1 FROM "${schemaQ}"."agent_runs" WHERE id = $2 AND run_by IS NOT NULL
             ) THEN 1
             ELSE current_setting('cinatra.nobody_would_keep_the_run')::int END AS kept`,
    values: ["agent_run", runId, leavingUserId],
  };
}

/** `by`: the person who makes the change, unless a platform admin does (mayStillChangeAccess). */
export async function addExtensionCoOwner(
  resourceKind: ExtensionKind,
  resourceId: string,
  userId: string,
  grantedBy: string,
  ownTable?: KindCoOwnerTable,
  by?: string,
): Promise<void> {
  const add: Query = {
    text: `INSERT INTO "${postgresSchema.replaceAll('"', '""')}"."extension_co_owners"
             (resource_kind, resource_id, user_id, granted_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`,
    values: [resourceKind, resourceId, userId, grantedBy],
  };
  const change = by ? [mayStillChangeAccess(resourceKind, resourceId, by), add] : [add];
  writeCoOwners(resourceKind, resourceId, change, ownTable);
}

/** `by`: as for addExtensionCoOwner. The last person of a run cannot be removed. */
export async function removeExtensionCoOwner(
  resourceKind: ExtensionKind,
  resourceId: string,
  userId: string,
  ownTable?: KindCoOwnerTable,
  by?: string,
): Promise<void> {
  const change: Query[] = [];
  if (by) change.push(mayStillChangeAccess(resourceKind, resourceId, by));
  if (resourceKind === "agent_run") change.push(someoneKeepsTheRun(resourceId, userId));
  change.push({
    text: `DELETE FROM "${postgresSchema.replaceAll('"', '""')}"."extension_co_owners"
           WHERE resource_kind = $1 AND resource_id = $2 AND user_id = $3`,
    values: [resourceKind, resourceId, userId],
  });
  writeCoOwners(resourceKind, resourceId, change, ownTable);
}

/**
 * Hand the stored co-owners over to the kind's own table without changing them,
 * for an installation, which stores them in its own transaction.
 */
export async function handOverStoredCoOwners(
  resourceKind: ExtensionKind,
  resourceId: string,
  ownTable: KindCoOwnerTable,
): Promise<void> {
  writeCoOwners(resourceKind, resourceId, [], ownTable);
}

/**
 * Snapshot-sync the canonical polymorphic co-owner state into one of the
 * legacy per-kind co-owner tables. This avoids per-event mirror drift:
 * concurrent add/remove on the same (resource, user) can reorder the
 * canonical and legacy writes and leave the legacy table out of sync with
 * canonical.
 *
 * Two-statement sync per call: DELETE anything not in canonical, INSERT
 * anything missing from legacy (idempotent via ON CONFLICT DO NOTHING).
 * Each statement is atomic so even concurrent invocations converge: the
 * legacy table eventually matches the canonical snapshot for the targeted
 * (resource_kind, resource_id).
 *
 * Note: `granted_by` is carried from the polymorphic row so the legacy
 * audit column stays meaningful. `granted_at` falls through to the legacy
 * table's now() default for newly inserted rows (the polymorphic insert
 * timestamp isn't preserved across the projection — that's a deliberate
 * simplification, the canonical timestamp is the source of truth).
 *
 * Remove this helper when readers migrate off the legacy tables.
 */
export async function syncLegacyCoOwnersFromCanonical(
  args: { resourceKind: ExtensionKind; resourceId: string } & KindCoOwnerTable,
): Promise<void> {
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: coOwnerHandOver(args.resourceKind, args.resourceId, args),
  });
}

/**
 * Clear the primary owner pointer + delete the policy row entirely (no
 * resource-scoped row left behind). Used when a resource is deleted and the
 * caller wants to release its permissions footprint.
 */
export async function deleteExtensionPermissions(
  resourceKind: ExtensionKind,
  resourceId: string,
): Promise<void> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."extension_co_owners"
               WHERE resource_kind = $1 AND resource_id = $2`,
        values: [resourceKind, resourceId],
      },
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."extension_access_policy"
               WHERE resource_kind = $1 AND resource_id = $2`,
        values: [resourceKind, resourceId],
      },
    ],
  });
}
