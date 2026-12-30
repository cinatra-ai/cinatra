import {
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS,
  getNangoSystem,
} from "@/lib/nango-system";
import { clearGoogleOAuthNangoSyncMarker, deleteStoredGoogleOAuthSettings } from "./index";

// ---------------------------------------------------------------------------
// Google OAuth DISCONNECT surface (org-level + per-user), split out of the
// package barrel ON PURPOSE (cinatra#952 W2).
//
// WHY a separate module: the disconnect path owns the cinatra#952 revocation
// ordering — soft-delete the `nango_connection` identity row FIRST so the
// per-connection use-gate fails closed on the very next resolution, THEN the
// upstream token, THEN the pointer records. That ordering imports the
// connection-identity-store; the barrel (./index) is on the static graph of
// every server consumer of the facade — including /sign-in via auth.ts +
// layout.tsx — and /sign-in's route-graph-ratchet ceiling (132 first-party
// modules) is a locked dev-perf budget. Keeping the identity-store edge here,
// UNREACHABLE from the barrel (deliberately not re-exported), keeps /sign-in
// at its ceiling while preserving the ordering invariant verbatim.
//
// Import via the `@cinatra-ai/google-oauth-connection/disconnect` alias.
// ---------------------------------------------------------------------------

type Removed = { connectionId: string; providerConfigKey?: string };

/** The ownership decision of the disconnect road (cinatra#5317), asked before the first of its writes: a refused
 * disconnect changes nothing. It returns the connections to remove, each of which it was asked about. */
async function requireGoogleOAuthKeyOwner(options?: { scope: "user"; userId: string }): Promise<Removed[]> {
  const gateway = getNangoSystem();
  const { requireConnectionKeyOwner } = await import("@/lib/connection-identity-seam");
  const { withOneConnectorConfigReading } = await import("@/lib/connector-config-fresh-scope");
  return withOneConnectorConfigReading(async () => {
    const saved = gateway?.listSavedNangoConnections("googleOAuth", options) ?? [];
    // Without a person the installation-wide connection only: a person's own stays (cinatra#7095).
    const removed: Removed[] = options ? saved : saved.filter((c) => c.scope !== "user");
    // Without a record the service can still have the one of the installation, under its first id.
    if (!options && removed.length === 0) removed.push({ connectionId: "cinatra-google-oauth" });
    await requireConnectionKeyOwner({ connectorKey: "googleOAuth", connectionIds: [...saved, ...removed].map((c) => c.connectionId) }, gateway);
    return removed;
  });
}

/** Revokes each in the one order of a revocation (cinatra#952 W2): identity row, upstream token, pointer record. */
async function revokeEach(connections: readonly Removed[]) {
  const { revokeConnection } = await import("@/lib/connection-identity-seam");
  for (const { connectionId, providerConfigKey = CINATRA_NANGO_PROVIDER_CONFIG_KEYS.googleOAuth } of connections) {
    await revokeConnection({ connectorKey: "googleOAuth", connectionId, providerConfigKey });
  }
}

export async function clearGoogleOAuthConnection() {
  const removed = await requireGoogleOAuthKeyOwner();
  // The row is removed, not blanked: a write without a secret keeps the sealed one.
  deleteStoredGoogleOAuthSettings();
  // cinatra#2545 — the client this marker described is gone, so the marker must
  // not outlive it and degrade the status of a later, unrelated save.
  clearGoogleOAuthNangoSyncMarker();
  await revokeEach(removed);
}

export async function clearUserGoogleOAuthConnection(userId: string) {
  await revokeEach(await requireGoogleOAuthKeyOwner({ scope: "user", userId }));
}
