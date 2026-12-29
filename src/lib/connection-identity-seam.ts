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
//     never seeds/overwrites the foreign row (fail-closed, actionable). The one
//     exception is a row whose saved record was gone before the save (cinatra#5114):
//     see `takeOverLeftRegistration`.
//   • `revokeConnection` — the central delete helper, ORDERED so revocation
//     is effective on the very next resolution: soft-delete the identity row
//     FIRST (the gate fails closed immediately), then the upstream Nango
//     connection (token), then the blob pointer record.
// ---------------------------------------------------------------------------

import {
  insertNangoConnection,
  replaceConnectionOwner,
  softDeleteNangoConnection,
  readNangoConnectionByNaturalKey,
  type NangoConnectionIdentity,
} from "@cinatra-ai/extensions/connection-identity-store";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { readExtensionAccessPolicy, seedExtensionAccessPolicyIfAbsent } from "@cinatra-ai/extensions/permissions-store";
import { EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL, readStoredConnectionRecords } from "@/lib/connection-use-gate";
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
import { ConnectionIdentityConflictError, requireConnectionKeyOwner, savedConnectionId } from "@/lib/extension-capabilities-registry";
import "@/lib/register-connection-ownership-readers";


/**
 * The live registration that a connection left behind when its saved record went:
 * its connector was disconnected, or a new key was refused. Asked BEFORE a save,
 * which writes a record again. A registration counts as left behind only when the
 * list of the connector's records was read and does not hold it. The reader asks
 * the database, not a cached copy, and throws on a fault or a broken value. An
 * external MCP server never has a saved record, so its registration is never one.
 */
export async function findLeftRegistration(connectorKey: string, connectionId: string): Promise<string | null> {
  if (connectorKey === EXTERNAL_MCP_CONNECTOR_KEY) return null;
  const row = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (!row) return null;
  const stored = await readStoredConnectionRecords();
  const records = stored && Object.hasOwn(stored, connectorKey) ? stored[connectorKey] : undefined;
  if (!Array.isArray(records)) return null;
  const ids = records.map(savedConnectionId);
  return ids.every((id) => id !== undefined && id !== connectionId) ? row.id : null;
}

/**
 * Give a registration that was left behind to the person who connects now, with a
 * new row, so that the sharing starts anew. Only within one organization, only for a
 * connection of the whole app, and only when its stored sharing included the workspace.
 */
async function takeOverLeftRegistration(
  id: string,
  next: { connectorPackageId: string; connectorKey: string; connectionId: string; ownerUserId: string; organizationId: string | null; seed?: "owner" | "workspace" },
): Promise<NangoConnectionIdentity | null> {
  const row = await readNangoConnectionByNaturalKey(next.connectorKey, next.connectionId);
  if (row?.id !== id || row.connectorPackageId !== next.connectorPackageId) return null;
  if (row.ownerUserId === next.ownerUserId || next.seed !== "workspace") return null;
  if (row.organizationId === null || row.organizationId !== next.organizationId) return null;
  const policy = await readExtensionAccessPolicy("connection", id);
  if (!policy || ![policy.runDataVisibility].flat().includes("workspace")) return null;
  return replaceConnectionOwner(id, next.ownerUserId);
}

/**
 * Idempotent save-seam insert + one-time owner-scoped grant seed.
 *
 * Call AFTER the underlying connection save succeeded, with the acting
 * user/org from the VALIDATED session (never request input). Safe to fire on
 * every save/reconnect:
 *   • existing row, same owner → returns the row (org-NULL legacy rows are
 *     tolerated for their owner and stay null-org/owner-only — never widened);
 *   • existing row that `leftRegistrationId` names, its saved record gone before the
 *     save → goes to the acting user when `takeOverLeftRegistration` allows it;
 *   • any other existing row, DIFFERENT owner (or a different non-null org) → HARD-FAIL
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
   * broadening.
   */
  seed?: "owner" | "workspace";
  /** What `findLeftRegistration` answered before the save; only this row can change its owner. */
  leftRegistrationId?: string | null;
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

  const takenOver = input.leftRegistrationId
    ? await takeOverLeftRegistration(input.leftRegistrationId, { ...input, connectorPackageId })
    : null;
  const row = takenOver
    ? { ...takenOver, created: true }
    : await insertNangoConnection({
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
