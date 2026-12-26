import "server-only";

// ---------------------------------------------------------------------------
// Connection-identity SEAM (cinatra#952 W2, step A2) — the host-side write
// path that keeps the `nango_connection` identity table (W1) in lockstep with
// connection creation and deletion.
//
// W1 shipped the table + the one-shot blob backfill but NO save-path caller
// of `insertNangoConnection`: without this seam every connection saved after
// the backfill would have no identity row and fail CLOSED at the W2 use-gate.
//
//   • `registerSavedConnectionIdentity` — idempotent identity insert + the
//     ONE-time owner-scoped grant seed (`OWNER_DEFAULT` — creating a
//     connection NEVER auto-shares; a reconnect NEVER resets a previously
//     widened policy: the seed fires only when NO policy row exists).
//   • Foreign-row HARD-FAIL: the live-unique index is (connector_key,
//     connection_id) GLOBALLY (not org-qualified), so an insert that lands on
//     an EXISTING row owned by a DIFFERENT user hard-fails the save seam and
//     never seeds/overwrites the foreign row (fail-closed, actionable).
//   • `revokeConnection` — the central delete helper, ORDERED so revocation
//     is effective on the very next resolution: soft-delete the identity row
//     FIRST (the gate fails closed immediately), then the upstream Nango
//     connection (token), then the blob pointer record.
// ---------------------------------------------------------------------------

import {
  insertNangoConnection,
  listNangoConnectionsForScopeFilter,
  reconcileAppConnectionIdentities,
  softDeleteNangoConnection,
  readNangoConnectionByNaturalKey,
  type NangoConnectionIdentity,
} from "@cinatra-ai/extensions/connection-identity-store";
import type { NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { seedExtensionAccessPolicyIfAbsent } from "@cinatra-ai/extensions/permissions-store";
import { EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL } from "@/lib/connection-use-gate";
import {
  deleteNangoConnection,
  getNangoSystem,
  removeNangoConnectionRecord,
  type NangoConnectorKey,
} from "@/lib/nango-system";

/**
 * The connection key of external MCP servers. It is host vocabulary (external
 * MCP servers are host rows, not connector packages) and maps to the sentinel
 * the use-gate special-cases.
 */
const EXTERNAL_MCP_CONNECTOR_KEY = "externalMcp";

/**
 * connectorKey → the connector package that owns it, read from the installed
 * connectors: the one whose own manifest declares the key in
 * `cinatra.connectionKeys` (the install records' declared connection fields, read
 * anew on each call: the answer is written into an identity row). Core holds no list of keys and names no
 * connector. `null` when no installed connector declares the key (or more than
 * one does): the key has no owner, and the save seam below refuses it
 * (fail-closed).
 */
export async function connectorPackageForKey(connectorKey: string): Promise<string | null> {
  if (connectorKey === EXTERNAL_MCP_CONNECTOR_KEY) return EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL;
  const { readConnectionKeyOwner } = await import("@/lib/static-bundle-lifecycle");
  return readConnectionKeyOwner(connectorKey);
}

// The errors and the ownership decision of every road that changes a connection
// (cinatra#5317) live in the capability registry, which every route already
// reaches; re-exported here, where the callers of the seam find them.
export {
  ConnectionIdentityConflictError,
  ConnectionKeyOwnershipError,
  requireConnectionKeyOwner,
  type ConnectionChange,
} from "@/lib/extension-capabilities-registry";
import { ConnectionIdentityConflictError, requireConnectionKeyOwner } from "@/lib/extension-capabilities-registry";
import "@/lib/register-connection-ownership-readers";


/**
 * Idempotent save-seam insert + one-time owner-scoped grant seed.
 *
 * Call AFTER the underlying connection save succeeded, with the acting
 * user/org from the VALIDATED session (never request input). Safe to fire on
 * every save/reconnect:
 *   • existing row, same owner → returns the row (org-NULL legacy rows are
 *     tolerated for their owner and stay null-org/owner-only — never widened);
 *   • existing row, DIFFERENT owner (or a different non-null org) → HARD-FAIL
 *     (fail-closed; the global unique index means this save addressed someone
 *     else's connection identity);
 *   • the grant seed fires ONLY when no policy row exists — a reconnect never
 *     resets a previously widened policy back to owner-only.
 */
export async function registerSavedConnectionIdentity(input: {
  connectorKey: string;
  connectionId: string;
  ownerUserId: string;
  organizationId: string | null;
  /**
   * Seed policy for the ONE-time grant seed. Omitted = the connection kind's
   * OWNER_DEFAULT (never auto-shares — the rule for per-user connections).
   * The org-admin APP-scope flows (blob scope:"app" saves, external-MCP
   * instance-global rows) pass `"workspace"` — those connections are
   * org-shared BY CONSTRUCTION (the save route admin-gates them; pre-#950
   * semantics were org-global) and are minted by org-bound InternalWorker
   * principals that an owner-only grant would deny. Behavior-preserving, not
   * broadening — mirrors the core__0015 legacy seed.
   */
  seed?: "owner" | "workspace";
  /**
   * Called the instant the identity row is known and BEFORE the grant seed,
   * with whether THIS call inserted it (cinatra#3485 fix leg 5). A caller that
   * must compensate for an identity it installed needs that answer even when
   * the seed below throws, because the row is standing by then; and it cannot
   * derive it from a lookup of its own, since another request can insert
   * between that lookup and this insert.
   */
  onIdentityRow?: (row: NangoConnectionIdentity & { created: boolean }) => void;
}): Promise<NangoConnectionIdentity & { created: boolean }> {
  const { connectorKey, connectionId, ownerUserId, organizationId } = input;
  const connectorPackageId = await connectorPackageForKey(connectorKey);
  if (!connectorPackageId) {
    throw new ConnectionIdentityConflictError(
      `No connector package is known for connector key "${connectorKey}": no installed ` +
        `connector declares it in cinatra.connectionKeys, or more than one does, so ` +
        `connections of this kind cannot be registered.`,
    );
  }

  const row = await insertNangoConnection({
    organizationId,
    connectorPackageId,
    connectorKey,
    connectionId,
    ownerUserId,
  });
  input.onIdentityRow?.(row);

  // Conflict hard-fail (codex round-1 finding 2 of the pre-stage): the store
  // returns the EXISTING live row on conflict, so a mismatch means this save
  // addressed a foreign identity.
  if (row.connectorPackageId !== connectorPackageId) {
    throw new ConnectionIdentityConflictError(
      `The ${connectorKey} connection "${connectionId}" is already registered to another ` +
        `connector. Disconnect the existing connection first.`,
    );
  }
  if (row.ownerUserId !== ownerUserId) {
    throw new ConnectionIdentityConflictError(
      `The ${connectorKey} connection "${connectionId}" is already registered to a ` +
        `different user — it cannot be re-saved under this account. Disconnect the ` +
        `existing connection (its owner or an admin) first.`,
    );
  }
  if (
    row.organizationId != null &&
    organizationId != null &&
    row.organizationId !== organizationId
  ) {
    throw new ConnectionIdentityConflictError(
      `The ${connectorKey} connection "${connectionId}" is registered under a ` +
        `different organization — it cannot be re-saved from this workspace.`,
    );
  }

  // One-time grant seed. Seed-idempotency is ATOMIC (codex diff-round-2
  // finding 1): `seedExtensionAccessPolicyIfAbsent` inserts with ON CONFLICT
  // DO NOTHING, so a reconnect's seed can never clobber a concurrent
  // widen/narrow (round-2 finding 4: a reconnect must never reset a widened
  // policy). NULL-ORG NARROWING (codex diff-round finding 1): a null-org
  // identity row must NEVER gain a workspace grant — `workspace` has no
  // cross-org guard to contain it — so a null-org row is force-seeded
  // owner-only regardless of the requested seed.
  const effectiveSeed = row.organizationId === null ? "owner" : input.seed;
  // SEED-PROVENANCE MARKER (cinatra#953 W3, codex round-0 finding 1): the
  // seeded policy jsonb carries `seededDefault: true` so the share surface
  // can distinguish "untouched seed" (pre-select the connector's
  // `access.scope.default` recommendation) from an EXPLICIT owner save. Every
  // explicit save flows through `saveExtensionAccessPolicy`'s zod parse
  // (`AgentAuthPolicySchema` strips unknown keys), so the first owner save —
  // even re-choosing owner-only — durably clears the marker and the picker
  // thereafter always shows the stored choice. Readers of the policy consume
  // named fields only; the extra key is inert to evaluation.
  const basePolicy: AgentAuthPolicy =
    effectiveSeed === "workspace"
      ? {
          runListVisibility: ["workspace"],
          runDataVisibility: ["workspace"],
          runExecuteVisibility: ["workspace"],
          allowRunSharing: false,
        }
      : defaultAccessPolicyForKind("connection");
  const policy = { ...basePolicy, seededDefault: true };
  await seedExtensionAccessPolicyIfAbsent("connection", row.id, policy, ownerUserId);
  return row;
}

type SaveActor = { ownerUserId: string; organizationId: string | null };

async function connectorActor(): Promise<SaveActor | null> {
  try {
    const { getAuthSession } = await import("@/lib/auth-session");
    const session = await getAuthSession();
    if (!session?.user?.id) return null;
    return {
      ownerUserId: session.user.id,
      organizationId: session.session?.activeOrganizationId ?? null,
    };
  } catch {
    return null;
  }
}

type AppWrites = {
  tail: Promise<unknown>;
  active: number;
  ids: Set<string>;
  mark: number;
  // By mark: the id a change saved, null for a disconnect. An open dialog names the id it wants.
  changes: Map<number, { id: string | null; open?: boolean }>;
  // The last save that left its record to an open dialog.
  waiting?: { mark: number; connectionId: string; actor: SaveActor };
  repair: boolean;
};
/** After this time an open dialog no longer keeps an earlier save from its record. */
const OPEN_DIALOG_MS = 60_000;
const appWrites = new Map<string, AppWrites>();

/** A missing savedId callback means disconnect. A missing id means the save failed. */
export async function withConnectionIdentityChange<T>(
  gateway: NangoSystemSurface,
  connectorKey: string,
  scope: "app" | "user",
  invoke: () => Promise<T>,
  savedId?: (result: T) => unknown,
  dialog?: SaveActor & { connectionId?: string },
): Promise<T> {
  const dialogActor = dialog && { ownerUserId: dialog.ownerUserId, organizationId: dialog.organizationId };
  const single = scope === "app" && connectorKey !== EXTERNAL_MCP_CONNECTOR_KEY
    && gateway.connectorDefinitions?.[connectorKey]?.multiple !== true
    && typeof gateway.listSavedNangoConnections === "function";
  const pointers = () => gateway.listSavedNangoConnections(connectorKey, { scope: "app" })
    .filter((row) => (row.scope ?? "app") === "app")
    .map((row) => row.connectionId);

  function savedConnectionId(result: T) {
    const id = savedId?.(result);
    return typeof id === "string" && id ? id : null;
  }

  async function register(connectionId: string, actor: SaveActor, seed: "workspace" | "owner") {
    await registerSavedConnectionIdentity({ connectorKey, connectionId, ...actor, seed });
  }

  if (!single) {
    const result = await invoke();
    const id = savedConnectionId(result);
    const actor = id ? dialogActor ?? await connectorActor() : null;
    if (id && actor) await register(id, actor, scope === "app" ? "workspace" : "owner");
    return result;
  }

  const writes: AppWrites = appWrites.get(connectorKey) ?? {
    tail: Promise.resolve(), active: 0, ids: new Set(), mark: 0, changes: new Map(), repair: false,
  };
  appWrites.set(connectorKey, writes);
  writes.active++;

  async function finish(mark: number, connectionId: string | null, actor: SaveActor | null) {
    if (connectionId && !actor) throw new Error("Missing connection owner");
    const current = new Set(pointers());
    if (connectionId) {
      if (!current.has(connectionId)) return;
      const later = [...writes.changes].filter(([other]) => other > mark).map(([, change]) => change);
      if (later.some(({ id, open }) => !open && (id === null || id === connectionId))) return;
      if (actor && later.some(({ id, open }) => open && (id === null || id === connectionId))) {
        writes.waiting = { mark, connectionId, actor };
        return;
      }
    }
    const formerIds = [...writes.ids].filter((id) => !current.has(id));
    const connectorPackageId = await connectorPackageForKey(connectorKey);
    if (!connectorPackageId) throw new ConnectionIdentityConflictError("No unique connector owns this key.");
    const former = { connectorKey, connectorPackageId, formerIds };

    if (!connectionId || !actor) {
      await reconcileAppConnectionIdentities(former);
    } else {
      // A previous save may have changed the pointer but left its record behind.
      // Count personal pointers too. Never share an existing row missing its seed.
      const named = new Set(gateway.listSavedNangoConnections(connectorKey).map((row) => row.connectionId));
      const rows = await listNangoConnectionsForScopeFilter(actor.organizationId, actor.ownerUserId);
      const ownerOnly = rows.some((row) =>
        row.connectorKey === connectorKey && row.connectorPackageId === connectorPackageId &&
        (row.connectionId === connectionId || !named.has(row.connectionId)),
      );
      const moved = formerIds.length > 0 &&
        await reconcileAppConnectionIdentities({ ...former, replacement: { connectionId, ...actor } });
      if (!moved) {
        await register(connectionId, actor, ownerOnly ? "owner" : "workspace");
        if (formerIds.length) await reconcileAppConnectionIdentities(former);
      }
    }
    writes.ids = current;
    writes.repair = false;
  }

  async function record(result: T, mark: number, id: string | null) {
    // Keep the former ids for the next change while this record is open.
    writes.repair = true;
    await finish(mark, id, id ? dialogActor ?? await connectorActor() : null);
    return result;
  }

  // An open dialog failed or took too long: the save that waited for it gets its record.
  async function release() {
    const { waiting } = writes;
    if (!waiting) return;
    writes.waiting = undefined;
    try {
      await finish(waiting.mark, waiting.connectionId, waiting.actor);
    } catch (error) {
      writes.repair = true;
      console.error(
        `[connection-identity] The "${connectorKey}" connection identity could not be updated ` +
          `(${error instanceof Error ? error.constructor?.name ?? "Error" : "Unknown"}).`,
      );
    }
  }

  const snapshot = () => {
    const before = pointers();
    for (const id of before) writes.ids.add(id);
    return before;
  };
  function enqueue<R>(work: () => Promise<R>) {
    const pending = writes.tail.then(work, work);
    writes.tail = pending;
    return pending;
  }
  try {
    // The dialog awaits a remote lookup. Never block disconnect on it. Its mark is
    // taken at the start, so a change that begins later decides about a reused id.
    if (dialogActor) {
      snapshot();
      const mark = ++writes.mark;
      writes.changes.set(mark, { id: dialog?.connectionId ?? null, open: true });
      const drop = () => {
        writes.changes.delete(mark);
        return enqueue(release);
      };
      const limit = setTimeout(() => void drop(), OPEN_DIALOG_MS);
      limit.unref?.();
      let result: T;
      try {
        result = await invoke();
      } catch (error) {
        await drop();
        throw error;
      } finally {
        clearTimeout(limit);
      }
      const id = savedConnectionId(result);
      if (!id) {
        await drop();
        return result;
      }
      writes.changes.set(mark, { id });
      return await enqueue(() => record(result, mark, id));
    }
    return await enqueue(async () => {
      const before = snapshot();
      const result = await invoke();
      const id = savedConnectionId(result);
      if (savedId && !id) return result;
      if (!savedId) {
        const current = new Set(pointers());
        if (before.every((former) => current.has(former))) return result;
      }
      const mark = ++writes.mark;
      writes.changes.set(mark, { id });
      return record(result, mark, id);
    });
  } finally {
    if (--writes.active === 0) {
      writes.changes.clear();
      writes.waiting = undefined;
      writes.tail = Promise.resolve();
      if (!writes.repair || !writes.ids.size) appWrites.delete(connectorKey);
    }
  }
}

/**
 * Central revocation helper (codex round-1 finding 7 of the pre-stage).
 * ORDER is the contract:
 *   1. soft-delete the identity row — every reader is live-rows-only, so the
 *      use-gate/resolver fail CLOSED immediately (revocation-next-use);
 *   2. delete the upstream Nango connection (the token itself);
 *   3. remove the blob pointer record.
 * A failure in (2)/(3) leaves a soft-deleted identity — an availability
 * residue, never a credential leak (the gate already denies).
 */
export async function revokeConnection(input: {
  connectorKey: string;
  connectionId: string;
  providerConfigKey: string;
  /** Skip the blob-record removal for connections that never had a pointer
   * record (external-MCP rows, key-less imports). */
  hasBlobRecord?: boolean;
}): Promise<void> {
  const { connectorKey, connectionId, providerConfigKey, hasBlobRecord = true } = input;
  // Before the identity row goes: a refused delete changes nothing (cinatra#5317).
  await requireConnectionKeyOwner(
    { connectorKey, providerConfigKey, connectionIds: [connectionId] },
    getNangoSystem(),
  );
  const identity = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (identity) {
    await softDeleteNangoConnection(identity.id);
  }
  await deleteNangoConnection(providerConfigKey, connectionId);
  if (hasBlobRecord) {
    await removeNangoConnectionRecord(connectorKey as NangoConnectorKey, connectionId);
  }
}
