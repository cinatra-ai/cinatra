// The /api/nango/connect/session route must require a
// VALIDATED session for all scopes and additionally require manage authority
// (org-admin/org-owner OR platform-admin) for app / missing scope — the
// app-scope path mutates shared, instance-global connector state. A missing
// `scope` is the privileged *app* default and must be gated as such.

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

const getAuthSession = vi.fn();
const resolveOrgRoleForSession = vi.fn();
const isPlatformAdmin = vi.fn();
// The installed connector that declares the connection key used below (cinatra#5317).
const listInstalledExtensions = vi.fn();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => listInstalledExtensions() ?? [
    { id: "row-code", packageName: "@made-up/code-connector", kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: ["github"] } },
  ],
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: (...args: unknown[]) => getAuthSession(...args),
  resolveOrgRoleForSession: (...args: unknown[]) => resolveOrgRoleForSession(...args),
  isPlatformAdmin: (...args: unknown[]) => isPlatformAdmin(...args),
}));

const readIdentity = vi.fn(async () => null);
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: () => readIdentity(),
}));

import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { POST } from "../route";

const handleNangoConnectSessionRequest = vi.fn(async () => ({
  body: { token: "tok" } as Record<string, unknown>,
  status: 200,
}));

function registerNangoSurface() {
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@cinatra-ai/nango-connector",
    impl: {
      isNangoConfigured: () => true,
      getNangoStatus: () => ({ status: "connected", detail: "" }),
      getNangoSettings: () => ({}),
      providerConfigKeys: {},
      handleNangoConnectSessionRequest,
    },
  });
}

function sessionRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/nango/connect/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  listInstalledExtensions.mockReset();
  __resetCapabilityRegistry();
  registerNangoSurface();
  handleNangoConnectSessionRequest.mockResolvedValue({ body: { token: "tok" }, status: 200 } as never);
  isPlatformAdmin.mockReturnValue(false);
  resolveOrgRoleForSession.mockResolvedValue(undefined);
});

describe("nango connect/session — session + manage authz", () => {
  it("denies app scope with NO session (401) and never delegates", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "app" }));
    expect(res.status).toBe(401);
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });

  it("denies MISSING scope with no session (treated as privileged app) → 401", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await POST(sessionRequest({ connectorKey: "github" }));
    expect(res.status).toBe(401);
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });

  it("denies user scope with no session (401)", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "user" }));
    expect(res.status).toBe(401);
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });

  it("denies app scope for a non-admin authenticated user (403)", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" } });
    resolveOrgRoleForSession.mockResolvedValue("member");
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "app" }));
    expect(res.status).toBe(403);
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });

  it("denies MISSING scope for a non-admin authenticated user (privileged app → 403)", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" } });
    resolveOrgRoleForSession.mockResolvedValue("member");
    const res = await POST(sessionRequest({ connectorKey: "github" }));
    expect(res.status).toBe(403);
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });

  it("allows app scope for an org-admin (delegates)", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" } });
    resolveOrgRoleForSession.mockResolvedValue("org_admin");
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "app" }));
    expect(res.status).toBe(200);
    expect(handleNangoConnectSessionRequest).toHaveBeenCalledTimes(1);
  });

  it("allows app scope for an org-owner (delegates)", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" } });
    resolveOrgRoleForSession.mockResolvedValue("org_owner");
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "app" }));
    expect(res.status).toBe(200);
    expect(handleNangoConnectSessionRequest).toHaveBeenCalledTimes(1);
  });

  it("allows app scope for a platform admin (delegates)", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" } });
    isPlatformAdmin.mockReturnValue(true);
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "app" }));
    expect(res.status).toBe(200);
    expect(handleNangoConnectSessionRequest).toHaveBeenCalledTimes(1);
  });

  it("allows user scope for an authenticated user and passes the validated userId", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1", email: "u@x", name: "U" } });
    const res = await POST(sessionRequest({ connectorKey: "github", scope: "user" }));
    expect(res.status).toBe(200);
    expect(handleNangoConnectSessionRequest).toHaveBeenCalledTimes(1);
    const opts = (handleNangoConnectSessionRequest.mock.calls[0] as unknown as unknown[])[1] as {
      userId?: string;
    };
    expect(opts.userId).toBe("u1");
  });
});

describe("shared connection keys", () => {
  const connectorKey = "probeDesk";
  const personal = {
    packageName: "@made-up/desk-connector",
    kind: "connector",
    status: "active",
    connectorConnectionDeclaration: { connectionKeys: [connectorKey] },
  };
  const empty = {
    ...personal,
    connectorConnectionDeclaration: { connectionKeys: [connectorKey], sharedConnectionKeys: [] },
  };
  const shared = {
    ...personal,
    connectorConnectionDeclaration: { connectionKeys: [connectorKey], sharedConnectionKeys: [connectorKey] },
  };

  beforeEach(() => {
    getAuthSession.mockResolvedValue({ user: { id: "probe-user" } });
    resolveOrgRoleForSession.mockResolvedValue("member");
    listInstalledExtensions.mockResolvedValue([shared]);
  });

  for (const reconnectConnectionId of [undefined, "probe-reconnect"]) {
    for (const scope of ["user", "app", undefined]) {
      const body = { connectorKey, scope, reconnectConnectionId };
      it(`refuses a member for ${JSON.stringify(body)}`, async () => {
        const res = await POST(sessionRequest(body));
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Forbidden." });
        expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
        expect(readIdentity).not.toHaveBeenCalled();
        expect(listInstalledExtensions).toHaveBeenCalledTimes(scope === "user" ? 1 : 0);
      });

      it.each(["org_admin", "org_owner", "platform_admin"])(`allows %s for ${JSON.stringify(body)}`, async (role) => {
        if (role === "platform_admin") isPlatformAdmin.mockReturnValue(true);
        else resolveOrgRoleForSession.mockResolvedValue(role);
        const request = sessionRequest(body);
        expect((await POST(request)).status).toBe(200);
        expect(handleNangoConnectSessionRequest).toHaveBeenCalledWith(request, expect.objectContaining({ userId: "probe-user" }));
        expect(await request.json()).toEqual(body);
      });
    }
  }

  for (const [label, rows] of [
    ["absent", [personal]],
    ["empty", [empty]],
    ["archived", [personal, { ...shared, packageName: "@made-up/old-connector", status: "archived" }]],
  ] as const) {
    it(`allows only user scope for a member when the shared declaration is ${label}`, async () => {
      listInstalledExtensions.mockResolvedValue(rows);
      expect((await POST(sessionRequest({ connectorKey, scope: "app" }))).status).toBe(403);
      expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
      expect((await POST(sessionRequest({ connectorKey, scope: "user" }))).status).toBe(200);
      expect(handleNangoConnectSessionRequest).toHaveBeenCalledTimes(1);
    });
  }

  it("checks the session before reading declarations", async () => {
    getAuthSession.mockResolvedValue(null);
    expect((await POST(sessionRequest({ connectorKey, scope: "user" }))).status).toBe(401);
    expect(listInstalledExtensions).not.toHaveBeenCalled();
  });

  it.each([undefined, "", 7])("skips the lookup for an unusable key %j", async (key) => {
    await POST(sessionRequest({ connectorKey: key, scope: "user" }));
    expect(listInstalledExtensions).not.toHaveBeenCalled();
  });

  it("stops before identity lookup and delegation if install records cannot be read", async () => {
    listInstalledExtensions.mockRejectedValue(new Error("records unavailable"));
    const request = sessionRequest({ connectorKey, scope: "user", reconnectConnectionId: "probe-id" });
    await expect(POST(request)).rejects.toThrow("records unavailable");
    expect(readIdentity).not.toHaveBeenCalled();
    expect(handleNangoConnectSessionRequest).not.toHaveBeenCalled();
  });
});
