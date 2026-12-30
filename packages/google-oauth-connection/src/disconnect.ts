import {
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS,
  clearNangoConnectionRecords,
  deleteNangoConnection,
  getNangoSystem,
  getPrimarySavedNangoConnection,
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

/** Soft-delete the `nango_connection` identity row for a connection so the
 * cinatra#952 use-gate fails closed on the next resolution (revocation
 * ordering: identity FIRST, then upstream token, then pointer records).
 * Best-effort in degraded/unit contexts where the identity store is not
 * provisioned. */
async function softDeleteConnectionIdentity(
  connectorKey: string,
  connectionId: string | undefined,
): Promise<void> {
  if (!connectionId) return;
  try {
    const { readNangoConnectionByNaturalKey, softDeleteNangoConnection } = await import(
      "@cinatra-ai/extensions/connection-identity-store"
    );
    const identity = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
    if (identity) await softDeleteNangoConnection(identity.id);
  } catch {
    // Identity store unavailable (unit env) — the delete below still removes
    // the credential itself.
  }
}

/** The ownership decision of the disconnect road (cinatra#5317), asked before
 * the first of its writes: a refused disconnect changes nothing. */
async function requireGoogleOAuthKeyOwner(options?: { scope: "user"; userId: string }): Promise<void> {
  const gateway = getNangoSystem();
  const { requireConnectionKeyOwner } = await import("@/lib/connection-identity-seam");
  const { withFreshConnectorConfig } = await import("@/lib/connector-config-fresh-scope");
  await requireConnectionKeyOwner(
    {
      connectorKey: "googleOAuth",
      connectionIds: (withFreshConnectorConfig(() => gateway?.listSavedNangoConnections("googleOAuth", options)) ?? []).map((c) => c.connectionId),
    },
    gateway,
  );
}

export async function clearGoogleOAuthConnection() {
  await requireGoogleOAuthKeyOwner();
  // The row is removed, not blanked: a write without a secret keeps the sealed one.
  deleteStoredGoogleOAuthSettings();
  // cinatra#2545 — the client this marker described is gone, so the marker must
  // not outlive it and degrade the status of a later, unrelated save.
  clearGoogleOAuthNangoSyncMarker();
  // The installation-wide connection only: a person's own stays (cinatra#7095).
  const savedConnection = getPrimarySavedNangoConnection("googleOAuth", { scope: "app" });
  // Revocation ordering (cinatra#952 W2): soft-delete the identity row FIRST
  // so the per-connection use-gate fails closed on the very next resolution,
  // then the upstream token, then the pointer records below.
  await softDeleteConnectionIdentity("googleOAuth", savedConnection?.connectionId);
  await deleteNangoConnection(
    savedConnection?.providerConfigKey ?? CINATRA_NANGO_PROVIDER_CONFIG_KEYS.googleOAuth,
    savedConnection?.connectionId ?? "cinatra-google-oauth",
  );
  await clearNangoConnectionRecords("googleOAuth", { scope: "app" });
}

export async function clearUserGoogleOAuthConnection(userId: string) {
  await requireGoogleOAuthKeyOwner({ scope: "user", userId });
  const savedConnection = getPrimarySavedNangoConnection("googleOAuth", {
    scope: "user",
    userId,
  });

  if (savedConnection) {
    // Same revocation ordering as the org-level clear: identity row first.
    await softDeleteConnectionIdentity("googleOAuth", savedConnection.connectionId);
    await deleteNangoConnection(
      savedConnection.providerConfigKey ?? CINATRA_NANGO_PROVIDER_CONFIG_KEYS.googleOAuth,
      savedConnection.connectionId,
    );
  }

  await clearNangoConnectionRecords("googleOAuth", {
    scope: "user",
    userId,
  });
}
