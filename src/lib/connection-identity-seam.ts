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
//   • A connector with ONE shared connection can save under a new id: the row,
//     and with it owner and sharing, follows (`noteSharedConnections`).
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
  saveSharedConnectionIdentity,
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

/** The shared connection ids seen before a save, per connector key. A failed save leaves them for the next one. */
const notedConnections = new Map<string, Set<string>>();

/** Call BEFORE a save writes. The result, handed to the registration, lets the record follow to a new id. */
export function noteSharedConnections(gateway: NangoSystemSurface, connectorKey: string, scope: string) {
  if (scope !== "app" || connectorKey === EXTERNAL_MCP_CONNECTOR_KEY) return;
  try {
    const definition = gateway.connectorDefinitions?.[connectorKey];
    if (!definition || definition.multiple) return;

    const saved = gateway.listSavedNangoConnections(connectorKey, { scope: "app" })
      .filter((row) => (row.scope ?? "app") === "app");
    // Nothing is connected: this save replaces no connection, so no record follows it.
    const noted = (saved.length > 0 && notedConnections.get(connectorKey)) || new Set<string>();
    notedConnections.set(connectorKey, noted);
    for (const row of saved) noted.add(row.connectionId);
  } catch (error) {
    console.error(
      "[connection-identity] Could not list saved connections",
      error instanceof Error ? error.constructor.name : "Unknown",
    );
  }
  return gateway;
}

type SavedConnection = {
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
};
type Registered = NangoConnectionIdentity & { created: boolean };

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
export function registerSavedConnectionIdentity(input: SavedConnection): Promise<Registered>;
export function registerSavedConnectionIdentity(input: SavedConnection, gateway?: NangoSystemSurface): Promise<Registered | null>;
export async function registerSavedConnectionIdentity(input: SavedConnection, gateway?: NangoSystemSurface) {
  const { connectorKey, connectionId, ownerUserId, organizationId } = input;
  const connectorPackageId = await connectorPackageForKey(connectorKey);
  if (!connectorPackageId) {
    throw new ConnectionIdentityConflictError(
      `No connector package is known for connector key "${connectorKey}": no installed ` +
        `connector declares it in cinatra.connectionKeys, or more than one does, so ` +
        `connections of this kind cannot be registered.`,
    );
  }

  // The row found under this id belongs to somebody else.
  function checkConflict(row: NangoConnectionIdentity) {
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
  }

  if (gateway) {
    const result = await saveSharedConnectionIdentity({
      connectorKey, connectorPackageId, connectionId, ownerUserId, organizationId,
      checkConflict, seedPolicy,
      readPointers() {
        const pointers = gateway.listSavedNangoConnections(connectorKey);
        const app = new Set(pointers.filter((p) => (p.scope ?? "app") === "app").map((p) => p.connectionId));
        return {
          app,
          listed: new Set(pointers.map((p) => p.connectionId)),
          noted: notedConnections.get(connectorKey) ?? new Set<string>(),
        };
      },
    });
    if (!result) return null;
    notedConnections.set(connectorKey, result.app);
    return result.identity;
  }

  const row = await insertNangoConnection({
    organizationId,
    connectorPackageId,
    connectorKey,
    connectionId,
    ownerUserId,
  });
  input.onIdentityRow?.(row);

  checkConflict(row);
  // One-time seed. A row without an organization is for its owner only: nothing would limit a workspace grant.
  const policy = seedPolicy(row.organizationId === null ? "owner" : input.seed);
  await seedExtensionAccessPolicyIfAbsent("connection", row.id, policy, ownerUserId);
  return row;
}

// `seededDefault` lets the sharing picker tell an untouched seed from a choice of the
// owner; saving a choice drops it (cinatra#953).
function seedPolicy(effectiveSeed: "owner" | "workspace" = "owner") {
  const basePolicy: AgentAuthPolicy =
    effectiveSeed === "workspace"
      ? {
          runListVisibility: ["workspace"],
          runDataVisibility: ["workspace"],
          runExecuteVisibility: ["workspace"],
          allowRunSharing: false,
        }
      : defaultAccessPolicyForKind("connection");
  return { ...basePolicy, seededDefault: true };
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
