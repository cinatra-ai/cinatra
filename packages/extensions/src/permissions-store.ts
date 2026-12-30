import "server-only";

// ---------------------------------------------------------------------------
// Polymorphic Extension Permissions store helpers.
//
// Single read/write surface for both polymorphic tables added by Wave A:
//   - cinatra.extension_co_owners
//   - cinatra.extension_access_policy
//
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

export async function writeExtensionAccessPolicy(
  resourceKind: ExtensionKind,
  resourceId: string,
  policy: AgentAuthPolicy,
  installedByUserId?: string | null,
): Promise<void> {
  if (resourceKind === "agent_template") {
    const { writeAgentTemplateAccessPolicy } = await import("@cinatra-ai/agents/store");
    return writeAgentTemplateAccessPolicy(resourceId, policy, postgresSchema, installedByUserId);
  }
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  // ON CONFLICT DO UPDATE so save-flow is upsert. installed_by_user_id is
  // preserved on conflict if the caller didn't pass one — only updated when
  // the caller explicitly sets it (e.g. during initial install). The
  // COALESCE pattern is the canonical way to "set only if provided".
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `INSERT INTO "${schema.replaceAll('"', '""')}"."extension_access_policy"
                 (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
               VALUES ($1, $2, $3::jsonb, $4, now())
               ON CONFLICT (resource_kind, resource_id) DO UPDATE
                 SET policy = EXCLUDED.policy,
                     installed_by_user_id = COALESCE(EXCLUDED.installed_by_user_id, "${schema.replaceAll('"', '""')}"."extension_access_policy".installed_by_user_id),
                     updated_at = now()`,
        values: [
          resourceKind,
          resourceId,
          JSON.stringify(policy),
          installedByUserId ?? null,
        ],
      },
    ],
  });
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
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const schemaQ = schema.replaceAll('"', '""');
  const queries: { text: string; values?: unknown[] }[] = [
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
  runPostgresQueriesSync({ connectionString, queries, transaction: true });
}

export async function setExtensionInstalledBy(
  resourceKind: ExtensionKind,
  resourceId: string,
  installedByUserId: string | null,
): Promise<boolean> {
  const connectionString = getPostgresConnectionString();
  const table = `"${postgresSchema.replaceAll('"', '""')}"."extension_access_policy"`;
  // Only a policy save or install can create both agent policy records together.
  const query = resourceKind === "agent_template"
    ? {
        text: `UPDATE ${table} SET installed_by_user_id = $3
               WHERE resource_kind = $1 AND resource_id = $2`,
        values: [resourceKind, resourceId, installedByUserId],
      }
    : {
        text: `INSERT INTO ${table}
                 (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
               VALUES ($1, $2, $3::jsonb, $4, now())
               ON CONFLICT (resource_kind, resource_id) DO UPDATE
                 SET installed_by_user_id = EXCLUDED.installed_by_user_id,
                     updated_at = now()`,
        values: [resourceKind, resourceId, JSON.stringify({
          runListVisibility: ["owner"],
          runDataVisibility: ["owner"],
          runExecuteVisibility: ["owner"],
          allowRunSharing: true,
        }), installedByUserId],
      };
  const [result] = runPostgresQueriesSync({ connectionString, queries: [query] });
  return result.rowCount > 0;
}

/** What a change of the owners of a run answers. */
export type RunOwnersChange =
  | { ok: true }
  | { ok: false; error: "not_found" | "forbidden" | "last_owner" | "access_not_saved" };

const tableOf = (name: string) => `"${postgresSchema.replaceAll('"', '""')}"."${name}"`;

/** The blanks that `trim` takes away in JavaScript, for a text of PostgreSQL. `btrim` alone takes spaces only. */
const BLANKS = String.raw`E' \t\n\x0b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'`;

/**
 * Changes who owns a run. It locks the run, with a lock that excludes itself. Then one statement asks whether `by`
 * has an account and may make the change, and whether somebody owns the run after it, and makes it. `$1` is the run,
 * `$2` the person who asks and `$3` a third value. `last` says that nobody would own the run; `change` takes its rows from `free`, which is
 * empty when the change is refused or the run is gone.
 */
async function changeRunOwners(
  runId: string,
  by: string,
  { change, last, value, installer }: { change: string; last?: string; value?: string; installer: boolean },
): Promise<RunOwnersChange> {
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const ofRun = "resource_kind = 'agent_run' AND resource_id = $1";
  // The role of an administrator as `readUserIsPlatformAdminStrict` reads it.
  const text = `WITH allowed AS MATERIALIZED (
      SELECT run_by FROM ${tableOf("agent_runs")} WHERE id = $1 AND EXISTS (SELECT 1 FROM public."user" WHERE id = $2) AND (run_by = $2
        OR EXISTS (SELECT 1 FROM ${tableOf("extension_co_owners")} WHERE ${ofRun} AND user_id = $2)
        ${installer ? `OR EXISTS (SELECT 1 FROM ${tableOf("extension_access_policy")} WHERE ${ofRun} AND installed_by_user_id = $2)` : ""}
        OR EXISTS (SELECT 1 FROM public."user" person, unnest(string_to_array(person.role, ',')) part
                   WHERE person.id = $2 AND btrim(part, ${BLANKS}) = 'admin'))
    ), free AS MATERIALIZED (SELECT 1 FROM allowed WHERE NOT (${last ?? "false"})), changed AS (${change})
    SELECT EXISTS (SELECT 1 FROM allowed) AS allowed, EXISTS (SELECT 1 FROM free) AS free`;
  try {
    const [, run, answer] = await runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      transaction: true,
      queries: [
        { text: "SET LOCAL lock_timeout = '5s'" },
        { text: `SELECT 1 FROM ${tableOf("agent_runs")} WHERE id = $1 FOR NO KEY UPDATE`, values: [runId] },
        { text, values: value === undefined ? [runId, by] : [runId, by, value] },
      ],
    });
    if (run!.rows.length === 0) return { ok: false, error: "not_found" };
    const { allowed, free } = answer!.rows[0]!;
    if (allowed !== true) return { ok: false, error: "forbidden" };
    return free === true ? { ok: true } : { ok: false, error: "last_owner" };
  } catch (error) {
    // Another change held the run too long; nothing is stored.
    if ((error as { code?: unknown }).code === "55P03") return { ok: false, error: "access_not_saved" };
    throw error;
  }
}

export async function addRunOwner(runId: string, userId: string, by: string): Promise<RunOwnersChange> {
  return changeRunOwners(runId, by, {
    change: `INSERT INTO ${tableOf("extension_co_owners")} (resource_kind, resource_id, user_id, granted_by)
      SELECT 'agent_run', $1::text, $3::text, $2::text FROM free
      ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`,
    value: userId,
    installer: true,
  });
}

/**
 * Takes away a co-owner. Answers `last_owner` when nobody else owns the run. The starter counts only while the account
 * exists; an entry of a co-owner goes with the account.
 */
export async function removeRunOwner(runId: string, userId: string, by: string): Promise<RunOwnersChange> {
  const coOwners = `SELECT 1 FROM ${tableOf("extension_co_owners")} WHERE resource_kind = 'agent_run' AND resource_id = $1`;
  return changeRunOwners(runId, by, {
    change: `DELETE FROM ${tableOf("extension_co_owners")} USING free
      WHERE resource_kind = 'agent_run' AND resource_id = $1 AND user_id = $3`,
    last: `NOT EXISTS (SELECT 1 FROM public."user" WHERE id = run_by) AND EXISTS (${coOwners} AND user_id = $3) AND NOT EXISTS (${coOwners} AND user_id <> $3)`,
    value: userId,
    installer: true,
  });
}

/** Takes away the person who started the run. Answers `last_owner` when no co-owner remains. */
export async function removeRunStarter(runId: string, by: string): Promise<RunOwnersChange> {
  return changeRunOwners(runId, by, {
    change: `UPDATE ${tableOf("agent_runs")} SET run_by = NULL FROM free WHERE id = $1`,
    last: `run_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${tableOf("extension_co_owners")}
                                               WHERE resource_kind = 'agent_run' AND resource_id = $1)`,
    installer: false,
  });
}

/** The kinds other than a run, whose owners change only under its lock. */
type OtherKind = Exclude<ExtensionKind, "agent_run">;

export async function addExtensionCoOwner(
  resourceKind: OtherKind,
  resourceId: string,
  userId: string,
  grantedBy: string,
): Promise<void> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `INSERT INTO "${schema.replaceAll('"', '""')}"."extension_co_owners"
                 (resource_kind, resource_id, user_id, granted_by)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`,
        values: [resourceKind, resourceId, userId, grantedBy],
      },
    ],
  });
}

export async function removeExtensionCoOwner(
  resourceKind: OtherKind,
  resourceId: string,
  userId: string,
): Promise<void> {
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."extension_co_owners"
               WHERE resource_kind = $1 AND resource_id = $2 AND user_id = $3`,
        values: [resourceKind, resourceId, userId],
      },
    ],
  });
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
export async function syncLegacyCoOwnersFromCanonical(args: {
  resourceKind: ExtensionKind;
  resourceId: string;
  legacyTable: "run_co_owners" | "skill_co_owners" | "skill_package_co_owners";
  legacyIdColumn: "run_id" | "skill_id" | "package_id";
}): Promise<void> {
  const { resourceKind, resourceId, legacyTable, legacyIdColumn } = args;
  const connectionString = getPostgresConnectionString();
  const schema = postgresSchema;
  const schemaQ = schema.replaceAll('"', '""');
  runPostgresQueriesSync({
    connectionString,
    queries: [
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
    ],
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
