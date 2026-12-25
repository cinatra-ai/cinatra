import "server-only";

// ---------------------------------------------------------------------------
// Instance-flow owner-aware gating (cinatra#967 — W2/W3 residue).
//
// The wordpress/drupal/linkedin(-mcp) instance-connector flows bypass
// `/api/nango/connections/save` (they persist their own connector_config
// instance rows and import straight into Nango), so — before this file —
// their connections never got an identity row and were never routed through
// the W2 owner-aware resolver (`enforceConnectionUse`). #952/#953 pinned them
// as `w3-residue` in the raw-reader caller-inventory ratchet specifically
// because re-routing needs (i) identity-row seeding at the instance-import
// seams and (ii) actor threading through the read call sites — this module
// is that seam + threading, shared by the four pinned files.
//
// SEED BEFORE GATE (owner ruling, cinatra#967): an instance connection
// created before the W1 backfill snapshot (or one whose owner cannot be
// resolved) may still have no identity row. Gating a connection with no
// identity row would fail closed and break a site that has worked all along
// — the exact hazard the W3 residue tracker documented. So
// `resolveOrSeedInstanceIdentity` self-heals (idempotent) at every use: read
// the identity row, and if absent, seed it now (using the instance's own
// {orgId, runBy} binding when known, else the owner of the installation's only
// organization) before gating. When NO owner can be resolved at all, the
// connection is refused until an administrator saves it again (cinatra#7169).
//
// THE CALL DECIDES (cinatra#7169): seeding only records whose connection it
// is. Whether it may be USED is judged for the person and the organization of
// the call, read from the host's trusted context — never for the configuring
// administrator or for a worker bound to the connection's own organization.
//
// LAZY IMPORTS (same rationale as `github-api.ts`/`external-mcp-registry.ts`):
// this module is imported at the TOP of every wordpress/drupal/linkedin
// vendor file, which in turn are imported by many callers that never touch a
// live connection (settings pages, dev-auto-setup, unit tests). Dynamically
// importing the identity-store/use-gate/content-editor-run-identity graph
// keeps that boot cost — and the DB/auth module graph — out of callers that
// never resolve/gate a connection.
// ---------------------------------------------------------------------------

import type { ConnectionCall } from "@/lib/connection-use-gate";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";

/** The per-instance {orgId, runBy} multi-tenant binding (cinatra#274),
 * persisted on the wordpress/drupal instance row at save time. LinkedIn
 * carries no such binding yet — callers simply omit it and the single-tenant
 * default resolves ownership instead. */
export type InstanceOwnerBinding = { orgId?: string; runBy?: string };

function completeBinding(
  binding: InstanceOwnerBinding | undefined,
): { orgId: string; runBy: string } | undefined {
  const orgId = binding?.orgId?.trim();
  const runBy = binding?.runBy?.trim();
  return orgId && runBy ? { orgId, runBy } : undefined;
}

/** The owner of a connection saved without a binding, on an installation with
 * exactly ONE organization. With more than one, whose connection it is cannot
 * be known, so it is never attributed to one of them (cinatra#7169). */
async function resolveOnlyOrganizationOwner(): Promise<{ orgId: string; runBy: string } | null> {
  const { countOrganizationsUpToTwo } = await import("@/lib/better-auth-db");
  if ((await countOrganizationsUpToTwo()) !== 1) return null;
  const { resolveSingleTenantContentEditorIdentity } = await import(
    "@/lib/content-editor-run-identity"
  );
  return resolveSingleTenantContentEditorIdentity();
}

/**
 * Idempotently resolve the identity row for an instance-flow connection,
 * seeding it (self-heal) when absent and an owner can be resolved. Returns
 * `null` only when no identity row exists AND none could be seeded — the
 * use of such a connection is refused (`enforceInstanceConnectionUse`).
 *
 * Seeds with the `"workspace"` grant (org-shared BY CONSTRUCTION), mirroring
 * `core__0015`'s Phase A legacy-`scope:"app"` seed and the external-MCP
 * instance-global seed: these wordpress/drupal/(org-)linkedin connections are
 * INSTALL-level, single-tenant-org credentials — not personal per-user
 * connections — so the connecting admin's org can genuinely use them, not
 * just the resolved owner.
 *
 * A foreign-row conflict (or an unresolvable connector→package mapping)
 * FAILS CLOSED (propagates) — it is a genuine anomaly, not "not yet seeded";
 * silently falling back to the ungated legacy path here would let a
 * cross-tenant identity conflict slip through unaudited (codex round-0
 * finding).
 */
export async function resolveOrSeedInstanceIdentity(input: {
  connectorKey: string;
  connectionId: string;
  binding?: InstanceOwnerBinding;
}): Promise<NangoConnectionIdentity | null> {
  const { connectorKey, connectionId, binding } = input;
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const existing = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (existing) return existing;

  const owner = completeBinding(binding) ?? (await resolveOnlyOrganizationOwner());
  if (!owner) return null;

  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  return registerSavedConnectionIdentity({
    connectorKey,
    connectionId,
    ownerUserId: owner.runBy,
    organizationId: owner.orgId,
    seed: "workspace",
  });
}

/** Refusal of a connection whose owner is not known and cannot be derived. */
async function refuseUnownedConnection(input: {
  connectorKey: string;
  connectionId: string;
  source: string;
  runId?: string;
}, call: ConnectionCall): Promise<never> {
  const { refuseConnectionForCall } = await import("@/lib/connection-use-gate");
  return refuseConnectionForCall({
    ...input,
    call,
    message:
      `It is not recorded which organization this ${input.connectorKey} connection belongs to. ` +
      "An administrator of the organization has to save the connection again.",
  });
}

/**
 * Resolve-or-seed the identity, then decide, audit and enforce the use for the
 * current call. Throws `ConnectionUseDeniedError` on a refusal, also when no
 * identity can be resolved or seeded.
 */
export async function enforceInstanceConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  binding?: InstanceOwnerBinding;
  source: string;
  runId?: string;
}): Promise<NangoConnectionIdentity> {
  const { enforceConnectionUseForCall, requireConnectionCall } = await import(
    "@/lib/connection-use-gate"
  );
  // A call without a person or an organization records no owner either.
  const call = await requireConnectionCall(input);
  const identity =
    (await resolveOrSeedInstanceIdentity(input)) ??
    (await refuseUnownedConnection(input, call));
  await enforceConnectionUseForCall({ identity, call, runId: input.runId, source: input.source });
  return identity;
}

// ---------------------------------------------------------------------------
// Per-USER (org-less) instance connections — e.g. LinkedIn's `scope:"user"`
// personal profile connections, addressed by an actual live `userId` rather
// than a resolved tenant {orgId, runBy} binding. Strictly per-actor: seeded
// with a NULL organization (mirrors the `only:"user"` class documented on
// `packages/google-oauth-connection/src/index.ts`'s own w3-residue pin). The
// person asked for has to be the person of the call (cinatra#7169).
// ---------------------------------------------------------------------------

export async function resolveOrSeedPerUserInstanceIdentity(input: {
  connectorKey: string;
  connectionId: string;
  userId: string;
}): Promise<NangoConnectionIdentity | null> {
  const { connectorKey, connectionId, userId } = input;
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const existing = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (existing) return existing;

  // A foreign-row conflict FAILS CLOSED (propagates) — see the parallel note
  // on `resolveOrSeedInstanceIdentity` above (codex round-0 finding).
  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  return registerSavedConnectionIdentity({
    connectorKey,
    connectionId,
    ownerUserId: userId,
    organizationId: null,
  });
}

export async function enforcePerUserInstanceConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  userId: string;
  source: string;
  runId?: string;
}): Promise<NangoConnectionIdentity> {
  const { enforceConnectionUseForCall, refuseConnectionForCall, requireConnectionCall } =
    await import("@/lib/connection-use-gate");
  const call = await requireConnectionCall(input);
  if (call.userId !== input.userId) {
    return refuseConnectionForCall({
      connectorKey: input.connectorKey,
      connectionId: input.connectionId,
      source: input.source,
      runId: input.runId,
      call,
      message: `This ${input.connectorKey} connection belongs to another person, who alone can use it.`,
    });
  }
  const identity =
    (await resolveOrSeedPerUserInstanceIdentity(input)) ??
    (await refuseUnownedConnection(input, call));
  await enforceConnectionUseForCall({ identity, call, runId: input.runId, source: input.source });
  return identity;
}

/**
 * Cross-boundary deny classifier (#975 Wave 3 / epic #978): `true` iff `err`
 * is the host use-gate's `ConnectionUseDeniedError`. STRUCTURAL (checks the
 * class's `connectionUseDenied` marker field) rather than `instanceof`, so
 * this stays SYNCHRONOUS with no static import of the use-gate module — this
 * seam deliberately keeps the DB/auth module graph out of its load path (see
 * the LAZY IMPORTS note above), and the classifier is published to extensions
 * as the `@cinatra-ai/host:instance-connection-gate` service's
 * `isConnectionUseDenied` member (extensions cannot import the error class).
 * Keep in sync with the marker on `ConnectionUseDeniedError`
 * (`@/lib/connection-use-gate`).
 */
export function isConnectionUseDeniedError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as { connectionUseDenied?: unknown }).connectionUseDenied === true
  );
}

/**
 * The boolean form of the gate (#975 Wave 3 / epic #978), for a vendor client
 * that itself knows no actor. The name is the published contract's; the
 * decision is for the current CALL like everywhere else (cinatra#7169).
 *
 * NO seeding (unlike `enforceInstanceConnectionUse`): a connection with no
 * identity row is `false`, and so is a refusal (its audit row is written
 * before). Any OTHER error propagates. Returns a BARE boolean: a result record
 * would be truthy even when unauthorized, so `if (await …)` would misread a
 * refusal.
 */
export async function authorizeWorkerConnectionUse(input: {
  connectorKey: string;
  connectionId: string;
  source: string;
  runId?: string;
}): Promise<boolean> {
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const identity = await readNangoConnectionByNaturalKey(input.connectorKey, input.connectionId);
  if (!identity) return false;
  const { enforceConnectionUseForCall } = await import("@/lib/connection-use-gate");
  try {
    await enforceConnectionUseForCall({ identity, runId: input.runId, source: input.source });
  } catch (err) {
    if (isConnectionUseDeniedError(err)) return false;
    throw err;
  }
  return true;
}

/**
 * The TRUSTED save-time `{orgId, runBy}` binding source (#975 Wave 3 / epic
 * #978, codex round-0 finding): resolves the CURRENT request's validated
 * admin session to the install→org binding persisted on instance rows
 * (cinatra#274). This mirrors drupal-api's private
 * `resolveActorBindingFromSession` EXACTLY — the host session is the only
 * sanctioned origin for a FRESH binding (the identity seam's "validated
 * session, never request input" rule), so the relocated vendor clients
 * resolve it here instead of importing `@/lib/auth-session`.
 *
 * - Returns `null` unless BOTH the active organization id and the user id
 *   resolve — never half a binding.
 * - NEVER throws or redirects: a session-less call path (local-dev /
 *   dev-auto-setup, or a request with no cookies) simply yields `null`, so
 *   the row keeps whatever binding it already had and the resolver falls
 *   back to single-tenant identity. Read-only — it gates nothing (the
 *   caller's `requireExtensionAction("manage")` already did).
 * - Lazy-imports `@/lib/auth-session` (see the LAZY IMPORTS note above).
 */
export async function resolveTrustedSessionBinding(): Promise<
  { orgId: string; runBy: string } | null
> {
  try {
    const { getAuthSession } = await import("@/lib/auth-session");
    const session = await getAuthSession();
    const orgId = session?.session?.activeOrganizationId?.trim() || "";
    const runBy = session?.user?.id?.trim() || "";
    if (!orgId || !runBy) return null;
    return { orgId, runBy };
  } catch {
    // No request context / headers unavailable / no session — the caller
    // keeps the existing binding and single-tenant fallback semantics.
    return null;
  }
}
