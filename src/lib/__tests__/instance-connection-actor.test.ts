// cinatra#967 / cinatra#7169: the shared gating seam of the instance-connection
// connectors. Proves:
//   1. identity is SEEDED (self-heal) when absent — from the supplied
//      {orgId, runBy} binding, else for the installation's ONLY organization;
//   2. the use is decided for the current CALL (person + organization), and
//      nothing is seeded or used without one;
//   3. a refusal propagates;
//   4. a connection whose owner cannot be derived is refused.
// The decision itself is tested against a real database in
// connection-use-for-call.integration.test.ts.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";

const readNangoConnectionByNaturalKey = vi.fn();
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: (...a: unknown[]) => readNangoConnectionByNaturalKey(...a),
}));

const registerSavedConnectionIdentity = vi.fn();
class ConnectionIdentityConflictError extends Error {}
vi.mock("@/lib/connection-identity-seam", () => ({
  registerSavedConnectionIdentity: (...a: unknown[]) => registerSavedConnectionIdentity(...a),
  ConnectionIdentityConflictError,
}));

const CALL = { userId: "caller-1", organizationId: "org-1" };
class DeniedShape extends Error {
  readonly connectionUseDenied = true as const;
}
const enforceConnectionUseForCall = vi.fn();
const requireConnectionCall = vi.fn();
const refuseConnectionForCall = vi.fn();
vi.mock("@/lib/connection-use-gate", () => ({
  enforceConnectionUseForCall: (...a: unknown[]) => enforceConnectionUseForCall(...a),
  requireConnectionCall: (...a: unknown[]) => requireConnectionCall(...a),
  refuseConnectionForCall: (...a: unknown[]) => refuseConnectionForCall(...a),
}));

const countOrganizationsUpToTwo = vi.fn();
vi.mock("@/lib/better-auth-db", () => ({
  countOrganizationsUpToTwo: () => countOrganizationsUpToTwo(),
}));

const resolveSingleTenantContentEditorIdentity = vi.fn();
vi.mock("@/lib/content-editor-run-identity", () => ({
  resolveSingleTenantContentEditorIdentity: (...a: unknown[]) =>
    resolveSingleTenantContentEditorIdentity(...a),
}));

const getAuthSession = vi.fn();
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: (...a: unknown[]) => getAuthSession(...a),
}));

import {
  resolveOrSeedInstanceIdentity,
  enforceInstanceConnectionUse,
  resolveOrSeedPerUserInstanceIdentity,
  enforcePerUserInstanceConnectionUse,
  authorizeWorkerConnectionUse,
  isConnectionUseDeniedError,
  resolveTrustedSessionBinding,
} from "@/lib/instance-connection-actor";

function identity(over: Partial<NangoConnectionIdentity> = {}): NangoConnectionIdentity {
  return {
    id: "identity-1",
    organizationId: "org-1",
    connectorPackageId: "@cinatra-ai/wordpress-mcp-connector",
    connectorKey: "wordpress",
    connectionId: "conn-1",
    ownerUserId: "user-1",
    createdAt: new Date(),
    deletedAt: null,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  enforceConnectionUseForCall.mockResolvedValue({ allowed: true });
  requireConnectionCall.mockResolvedValue(CALL);
  refuseConnectionForCall.mockImplementation(async (input: { message: string }) => {
    throw new DeniedShape(input.message);
  });
  countOrganizationsUpToTwo.mockResolvedValue(1);
});

describe("resolveOrSeedInstanceIdentity", () => {
  it("returns the existing identity row without seeding when one already exists", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity());

    const result = await resolveOrSeedInstanceIdentity({
      connectorKey: "wordpress",
      connectionId: "conn-1",
    });

    expect(result?.id).toBe("identity-1");
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("seeds a new identity row using the supplied {orgId, runBy} binding when absent", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    registerSavedConnectionIdentity.mockResolvedValue(identity({ ownerUserId: "user-2", organizationId: "org-2" }));

    const result = await resolveOrSeedInstanceIdentity({
      connectorKey: "wordpress",
      connectionId: "conn-1",
      binding: { orgId: "org-2", runBy: "user-2" },
    });

    expect(registerSavedConnectionIdentity).toHaveBeenCalledWith({
      connectorKey: "wordpress",
      connectionId: "conn-1",
      ownerUserId: "user-2",
      organizationId: "org-2",
      seed: "workspace",
    });
    expect(result?.ownerUserId).toBe("user-2");
    expect(resolveSingleTenantContentEditorIdentity).not.toHaveBeenCalled();
  });

  it("falls back to the single-tenant default owner/org when no binding is supplied", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    resolveSingleTenantContentEditorIdentity.mockResolvedValue({ orgId: "default-org", runBy: "default-admin" });
    registerSavedConnectionIdentity.mockResolvedValue(identity({ ownerUserId: "default-admin", organizationId: "default-org" }));

    await resolveOrSeedInstanceIdentity({ connectorKey: "wordpress", connectionId: "conn-1" });

    expect(registerSavedConnectionIdentity).toHaveBeenCalledWith({
      connectorKey: "wordpress",
      connectionId: "conn-1",
      ownerUserId: "default-admin",
      organizationId: "default-org",
      seed: "workspace",
    });
  });

  it("a partial {orgId, runBy} pair is treated as no binding (atomic unit) — falls back to single-tenant", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    resolveSingleTenantContentEditorIdentity.mockResolvedValue({ orgId: "default-org", runBy: "default-admin" });
    registerSavedConnectionIdentity.mockResolvedValue(identity());

    await resolveOrSeedInstanceIdentity({
      connectorKey: "wordpress",
      connectionId: "conn-1",
      binding: { orgId: "org-2" /* runBy missing */ },
    });

    expect(resolveSingleTenantContentEditorIdentity).toHaveBeenCalled();
  });

  it("returns null when no owner can be resolved at all", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    resolveSingleTenantContentEditorIdentity.mockResolvedValue(null);

    const result = await resolveOrSeedInstanceIdentity({ connectorKey: "wordpress", connectionId: "conn-1" });

    expect(result).toBeNull();
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("attributes a connection without a binding to no organization when there are several", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    countOrganizationsUpToTwo.mockResolvedValue(2);

    await expect(
      resolveOrSeedInstanceIdentity({ connectorKey: "wordpress", connectionId: "conn-1" }),
    ).resolves.toBeNull();
    expect(resolveSingleTenantContentEditorIdentity).not.toHaveBeenCalled();
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("a foreign-row conflict during seeding FAILS CLOSED (propagates) — never silently falls back to the ungated read", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    resolveSingleTenantContentEditorIdentity.mockResolvedValue({ orgId: "org-2", runBy: "user-2" });
    registerSavedConnectionIdentity.mockRejectedValue(new ConnectionIdentityConflictError("foreign row"));

    await expect(
      resolveOrSeedInstanceIdentity({ connectorKey: "wordpress", connectionId: "conn-1" }),
    ).rejects.toThrow(ConnectionIdentityConflictError);
  });
});

describe("enforceInstanceConnectionUse", () => {
  const input = {
    connectorKey: "wordpress",
    connectionId: "conn-1",
    binding: { orgId: "org-1", runBy: "user-1" },
    source: "instance-client",
  };

  it("decides for the person and organization of the call, not for the configuring administrator", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity({ ownerUserId: "user-1" }));

    await expect(enforceInstanceConnectionUse({ ...input, runId: "run-1" })).resolves.toMatchObject({
      id: "identity-1",
    });
    expect(enforceConnectionUseForCall).toHaveBeenCalledTimes(1);
    expect(enforceConnectionUseForCall).toHaveBeenCalledWith({
      identity: identity({ createdAt: expect.any(Date) as never }),
      call: CALL,
      runId: "run-1",
      source: "instance-client",
    });
  });

  it("propagates a refusal", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity());
    enforceConnectionUseForCall.mockRejectedValueOnce(new DeniedShape("denied"));

    await expect(enforceInstanceConnectionUse(input)).rejects.toThrow(DeniedShape);
  });

  it("seeds and uses nothing for a call without a person or an organization", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    requireConnectionCall.mockRejectedValueOnce(new DeniedShape("no call"));

    await expect(enforceInstanceConnectionUse(input)).rejects.toThrow(DeniedShape);
    // What the refusal is recorded with.
    expect(requireConnectionCall).toHaveBeenCalledWith(
      expect.objectContaining({ connectorKey: "wordpress", source: "instance-client" }),
    );
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
    expect(enforceConnectionUseForCall).not.toHaveBeenCalled();
  });

  it("refuses a connection whose owner cannot be derived and says who has to save it again", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    resolveSingleTenantContentEditorIdentity.mockResolvedValue(null);

    await expect(
      enforceInstanceConnectionUse({ ...input, binding: undefined }),
    ).rejects.toThrow("An administrator of the organization has to save the connection again.");
    expect(enforceConnectionUseForCall).not.toHaveBeenCalled();
  });
});

describe("per-user (org-less) instance identity — cinatra#967 LinkedIn scope:user path", () => {
  it("seeds a NULL-org identity owned by the exact live userId when absent", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    registerSavedConnectionIdentity.mockResolvedValue(identity({ ownerUserId: "user-42", organizationId: null }));

    const result = await resolveOrSeedPerUserInstanceIdentity({
      connectorKey: "linkedin",
      connectionId: "li-conn",
      userId: "user-42",
    });

    expect(registerSavedConnectionIdentity).toHaveBeenCalledWith({
      connectorKey: "linkedin",
      connectionId: "li-conn",
      ownerUserId: "user-42",
      organizationId: null,
    });
    expect(result?.organizationId).toBeNull();
  });

  it("decides a person's own connection for that person's call", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity({ ownerUserId: "user-42", organizationId: null }));
    const call = { userId: "user-42", organizationId: "org-1" };
    requireConnectionCall.mockResolvedValue(call);

    await enforcePerUserInstanceConnectionUse({
      connectorKey: "linkedin",
      connectionId: "li-conn",
      userId: "user-42",
      source: "linkedin-api",
    });
    expect(enforceConnectionUseForCall.mock.calls[0][0]).toMatchObject({ call, source: "linkedin-api" });
  });

  it("refuses another person's connection before anything is read or seeded", async () => {
    await expect(
      enforcePerUserInstanceConnectionUse({
        connectorKey: "linkedin",
        connectionId: "li-conn",
        userId: "user-42",
        source: "linkedin-api",
      }),
    ).rejects.toThrow(DeniedShape);
    expect(readNangoConnectionByNaturalKey).not.toHaveBeenCalled();
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("a foreign-row conflict during per-user seeding FAILS CLOSED (propagates)", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    registerSavedConnectionIdentity.mockRejectedValue(new ConnectionIdentityConflictError("foreign row"));

    await expect(
      resolveOrSeedPerUserInstanceIdentity({ connectorKey: "linkedin", connectionId: "li-conn", userId: "user-42" }),
    ).rejects.toThrow(ConnectionIdentityConflictError);
  });
});

// ---------------------------------------------------------------------------
// #975 Wave 3 prerequisite (epic #978): the actor-less worker gate + the
// cross-boundary deny classifier the `@cinatra-ai/host:instance-connection-gate`
// capability service publishes to relocated vendor clients.
// ---------------------------------------------------------------------------

describe("isConnectionUseDeniedError (cross-boundary deny classifier)", () => {
  it("classifies an Error carrying the connectionUseDenied marker as a deny", () => {
    expect(isConnectionUseDeniedError(new DeniedShape("denied"))).toBe(true);
  });

  it("does NOT classify a generic Error, a non-Error, or a spoofed non-true marker", () => {
    expect(isConnectionUseDeniedError(new Error("boom"))).toBe(false);
    expect(isConnectionUseDeniedError({ connectionUseDenied: true })).toBe(false);
    const nonTrue = new Error("boom") as Error & { connectionUseDenied?: unknown };
    nonTrue.connectionUseDenied = "yes";
    expect(isConnectionUseDeniedError(nonTrue)).toBe(false);
    expect(isConnectionUseDeniedError(undefined)).toBe(false);
  });

  it("classifies the REAL ConnectionUseDeniedError class (marker stays in sync)", async () => {
    // Import the ACTUAL module (bypassing this file's mock) so a drift
    // between the class's marker field and the structural classifier fails
    // here, not in production.
    const actual = await vi.importActual<typeof import("@/lib/connection-use-gate")>(
      "@/lib/connection-use-gate",
    );
    const denied = new actual.ConnectionUseDeniedError({ statusCode: 403, reason: "forbidden" });
    expect(isConnectionUseDeniedError(denied)).toBe(true);
  });
});

describe("authorizeWorkerConnectionUse (the boolean form of the gate)", () => {
  it("fails CLOSED (false) when NO identity row exists — never seeds one", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);

    const result = await authorizeWorkerConnectionUse({
      connectorKey: "youtube",
      connectionId: "yt-conn",
      source: "media-feeds-scraper",
    });

    expect(result).toBe(false);
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
    expect(resolveSingleTenantContentEditorIdentity).not.toHaveBeenCalled();
    expect(enforceConnectionUseForCall).not.toHaveBeenCalled();
  });

  it("decides for the current call", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity({ organizationId: "org-7" }));

    await expect(
      authorizeWorkerConnectionUse({
        connectorKey: "youtube",
        connectionId: "yt-conn",
        source: "media-feeds-scraper",
        runId: "run-1",
      }),
    ).resolves.toBe(true);
    expect(enforceConnectionUseForCall).toHaveBeenCalledWith({
      identity: expect.objectContaining({ organizationId: "org-7" }),
      runId: "run-1",
      source: "media-feeds-scraper",
    });
  });

  it("folds a use-gate DENY to a bare false (the gate audited before throwing) — falsy so `if (await …)` reads a deny correctly", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity());
    enforceConnectionUseForCall.mockRejectedValueOnce(new DeniedShape("denied"));

    const result = await authorizeWorkerConnectionUse({
      connectorKey: "youtube",
      connectionId: "yt-conn",
      source: "media-feeds-scraper",
    });

    expect(result).toBe(false);
  });

  it("rethrows an UNEXPECTED error fail-loud (never folded to a boolean)", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(identity());
    enforceConnectionUseForCall.mockRejectedValueOnce(new Error("db down"));

    await expect(
      authorizeWorkerConnectionUse({
        connectorKey: "youtube",
        connectionId: "yt-conn",
        source: "media-feeds-scraper",
      }),
    ).rejects.toThrow("db down");
  });
});

describe("resolveTrustedSessionBinding (the trusted FRESH-binding source — codex round-0 finding)", () => {
  it("resolves {orgId, runBy} from the validated session (both ids required)", async () => {
    getAuthSession.mockResolvedValue({
      session: { activeOrganizationId: "org-5" },
      user: { id: "admin-5" },
    });

    await expect(resolveTrustedSessionBinding()).resolves.toEqual({
      orgId: "org-5",
      runBy: "admin-5",
    });
  });

  it("returns null — never half a binding — when the org or user id is missing/blank", async () => {
    getAuthSession.mockResolvedValue({
      session: { activeOrganizationId: "  " },
      user: { id: "admin-5" },
    });
    await expect(resolveTrustedSessionBinding()).resolves.toBeNull();

    getAuthSession.mockResolvedValue({ session: {}, user: { id: "admin-5" } });
    await expect(resolveTrustedSessionBinding()).resolves.toBeNull();

    getAuthSession.mockResolvedValue(null);
    await expect(resolveTrustedSessionBinding()).resolves.toBeNull();
  });

  it("NEVER throws: a session-less / no-request-context path yields null (import-era drupal-api semantics)", async () => {
    getAuthSession.mockRejectedValue(new Error("headers() called outside a request scope"));

    await expect(resolveTrustedSessionBinding()).resolves.toBeNull();
  });
});
