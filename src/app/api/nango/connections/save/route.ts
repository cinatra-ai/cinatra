import { NextResponse } from "next/server";
import { getNangoSystem } from "@/lib/nango-system";
import type { NangoConnectionSavedHook } from "@cinatra-ai/sdk-extensions";
import { NANGO_CONNECTION_SAVED_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { getAuthSession, isPlatformAdmin, resolveOrgRoleForSession } from "@/lib/auth-session";
import {
  registerSavedConnectionIdentity,
  connectorPackageForKey,
  ConnectionIdentityConflictError,
} from "@/lib/connection-identity-seam";

export const dynamic = "force-dynamic";

// Structural guard: a capability impl is `unknown` by contract.
function isConnectionSavedHook(impl: unknown): impl is NangoConnectionSavedHook {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as { connectorKey?: unknown; run?: unknown };
  return typeof candidate.connectorKey === "string" && typeof candidate.run === "function";
}

export async function POST(request: Request) {
  // Resolution miss => a DEFINED 503 with a marker (never a silent success).
  // Unreachable in prod: nango is a systemExtension whose REQUIRED activation
  // is boot-armed; this guards degraded/build contexts only (test-pinned).
  const nango = getNangoSystem();
  if (!nango) {
    return NextResponse.json(
      { error: "The connection service is not available.", code: "nango-system-unavailable" },
      { status: 503 },
    );
  }
  // Normalize scope BEFORE authz (missing scope === privileged *app* default).
  const body = (await request.clone().json().catch(() => null)) as
    | { connectorKey?: string; scope?: string; connectionId?: string }
    | null;
  const scope = body?.scope ?? "app";

  // Require a VALIDATED session for ALL scopes; a null session must not fall
  // through to the connector via optional chaining.
  const session = await getAuthSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  if (scope === "user") {
    if (!session.user.id) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }
  } else {
    // app / missing scope mutates shared, instance-global connector state.
    const orgRole = await resolveOrgRoleForSession(session);
    const isManager =
      isPlatformAdmin(session) || orgRole === "org_owner" || orgRole === "org_admin";
    if (!isManager) {
      return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    }
  }

  // A key no installed connector owns (none declares it, or more than one does)
  // is refused BEFORE the vault/blob write (cinatra#5317): the seam below would
  // refuse its identity row, but only after the credential was stored.
  if (body?.connectorKey && !(await connectorPackageForKey(body.connectorKey))) {
    return NextResponse.json(
      {
        error:
          `No installed connector owns the connection key "${body.connectorKey}": none ` +
          `declares it, or more than one does.`,
      },
      { status: 409 },
    );
  }

  // PRE-save foreign-identity guard (codex diff-round finding 3): when the
  // request addresses a connection that is already registered to a DIFFERENT
  // user (or a different non-null org), reject BEFORE the vault/blob write —
  // the 409 must be a true fail-closed boundary, not a post-hoc flag on an
  // already-mutated vault. The post-save hard-fail below stays as defense in
  // depth (races, server-derived connection ids).
  const activeOrganizationId = session.session?.activeOrganizationId ?? null;
  if (body?.connectorKey && typeof body.connectionId === "string" && body.connectionId) {
    const { readNangoConnectionByNaturalKey } = await import(
      "@cinatra-ai/extensions/connection-identity-store"
    );
    const existing = await readNangoConnectionByNaturalKey(
      body.connectorKey,
      body.connectionId,
    );
    if (
      existing &&
      (existing.ownerUserId !== session.user.id ||
        (existing.organizationId != null &&
          activeOrganizationId != null &&
          existing.organizationId !== activeOrganizationId))
    ) {
      return NextResponse.json(
        {
          error:
            `This ${body.connectorKey} connection is already registered to a different ` +
            `owner or workspace — disconnect the existing connection first.`,
        },
        { status: 409 },
      );
    }
  }

  const result = await nango.handleNangoConnectionSaveRequest(request, {
    userId: session.user.id,
  });

  // Identity-seam insert (cinatra#952 W2, step A2): a successfully saved
  // connection gets its `nango_connection` identity row (owner = the
  // VALIDATED session user; org = the session's active organization) plus the
  // one-time OWNER-scoped grant seed — never auto-shared, never resetting a
  // previously widened policy. A conflict with a FOREIGN identity row
  // hard-fails the save (fail-closed) — the connection was saved to the vault
  // but is NOT usable until the ownership conflict is resolved.
  // The connection id comes from the response echo when present, else from
  // the request body (codex diff-round finding 2: the RouteResult does not
  // CONTRACT the echo — a successful save must never be born identity-less).
  if (result.body.success === true && body?.connectorKey && session.user.id) {
    const savedConnection = (result.body as { connection?: { connectionId?: unknown } })
      .connection;
    const savedConnectionId =
      typeof savedConnection?.connectionId === "string"
        ? savedConnection.connectionId
        : typeof body.connectionId === "string" && body.connectionId
          ? body.connectionId
          : null;
    if (savedConnectionId) {
      try {
        await registerSavedConnectionIdentity({
          connectorKey: body.connectorKey,
          connectionId: savedConnectionId,
          ownerUserId: session.user.id,
          organizationId: activeOrganizationId,
          // APP-scope saves are org-admin-gated above and org-shared BY
          // CONSTRUCTION (pre-#950 semantics) — behavior-preserving workspace
          // seed. USER-scope saves get the never-auto-share OWNER default.
          seed: scope === "app" ? "workspace" : "owner",
        });
      } catch (err) {
        if (err instanceof ConnectionIdentityConflictError) {
          return NextResponse.json({ error: err.message }, { status: 409 });
        }
        throw err;
      }
    }
  }

  // Registration-driven post-save hooks: a connector that needs to react to a
  // saved connection (e.g. a mailbox provider refreshing its send-as aliases)
  // registers a `nango-connection-saved` capability provider from its
  // serverEntry. Hooks run best-effort — the connection save itself already
  // succeeded; a failed hook can be retried from the connector's tools UI.
  if (result.body.success === true && body?.connectorKey && session?.user.id) {
    const hooks = resolveCapabilityProviders(NANGO_CONNECTION_SAVED_CAPABILITY)
      .map((p) => p.impl)
      .filter(isConnectionSavedHook)
      .filter(
        (hook) =>
          hook.connectorKey === body.connectorKey &&
          (hook.scope === undefined || hook.scope === body.scope),
      );
    for (const hook of hooks) {
      try {
        await hook.run({ userId: session.user.id });
      } catch {
        // Best-effort by contract — never fail the save response.
      }
    }
  }

  return NextResponse.json(result.body, result.status ? { status: result.status } : undefined);
}
