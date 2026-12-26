// Transport-registration cutover: the nango connection-save route runs REGISTRATION-DRIVEN post-save
// hooks (the `nango-connection-saved` capability) instead of a hardcoded
// connector branch. A hook fires only when connectorKey/scope match; hook
// failures never fail the save response.

import { describe, it, expect, beforeEach, vi } from "vitest";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("@/lib/knowledge-graph-key-refresh", () => ({ requestKnowledgeGraphKeyRefresh: refresh }));
vi.mock("server-only", () => ({}));
// The route now also gates app-scope on manage authority.
// Mock the caller as a platform admin so the post-save-hook behaviour under
// test (app + user scope) is reached regardless of scope.
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-1" } })),
  isPlatformAdmin: () => true,
  resolveOrgRoleForSession: async () => "org_admin",
}));

// The installed connectors that declare the connection keys used below (cinatra#5317).
const installed = vi.hoisted(() => ({ keysOf: {} as Record<string, string[]> }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () =>
    Object.entries(installed.keysOf).map(([packageName, connectionKeys]) => ({
      id: `row-${packageName}`,
      packageName,
      kind: "connector",
      status: "active",
      connectorConnectionDeclaration: { connectionKeys },
    })),
}));

import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import { POST } from "../route";

// Post serverEntry cutover (cinatra#151) the route resolves the
// connector-authored nango-system surface instead of importing the package —
// register a fake surface through the REAL resolver path.
const handleNangoConnectionSaveRequest = vi.fn(async () => ({
  body: { success: true } as Record<string, unknown>,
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
      handleNangoConnectionSaveRequest,
    },
  });
}

function saveRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/nango/connections/save", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function registerHook(connectorKey: string, scope: "app" | "user" | undefined, run: () => Promise<void>) {
  registerCapabilityProvider("nango-connection-saved", {
    packageName: `@v/${connectorKey}-connector`,
    impl: { connectorKey, ...(scope ? { scope } : {}), run },
  });
}

beforeEach(() => {
  refresh.mockClear();
  installed.keysOf = { "@made-up/mail-connector": ["gmail"], "@made-up/people-connector": ["apollo"] };
  __resetCapabilityRegistry();
  registerNangoSurface();
  handleNangoConnectionSaveRequest.mockResolvedValue({
    body: { success: true },
    status: 200,
  } as never);
});

describe("nango connection-save route — registration-driven post-save hooks", () => {
  it.each(["app", undefined])("refreshes after all hooks even on failure (%s)", async (scope) => {
    const run = vi.fn(async () => { throw new Error(); });
    registerHook("gmail", undefined, run);
    await POST(saveRequest({ connectorKey: "gmail", scope }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledBefore(refresh);
  });

  it("runs the matching hook with the session user id", async () => {
    const run = vi.fn(async () => {});
    registerHook("gmail", "user", run);
    const res = await POST(saveRequest({ connectorKey: "gmail", scope: "user" }));
    expect(refresh).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(run).toHaveBeenCalledWith({ userId: "user-1" });
  });

  it("does not run hooks for a different connectorKey or scope", async () => {
    const run = vi.fn(async () => {});
    registerHook("gmail", "user", run);
    await POST(saveRequest({ connectorKey: "apollo", scope: "user" }));
    await POST(saveRequest({ connectorKey: "gmail", scope: "app" }));
    expect(run).not.toHaveBeenCalled();
  });

  it("a scope-less hook matches any scope", async () => {
    const run = vi.fn(async () => {});
    registerHook("gmail", undefined, run);
    await POST(saveRequest({ connectorKey: "gmail", scope: "app" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a throwing hook never fails the save response", async () => {
    registerHook("gmail", "user", async () => {
      throw new Error("refresh failed");
    });
    const res = await POST(saveRequest({ connectorKey: "gmail", scope: "user" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
  });

  it("does not run hooks when the save itself failed", async () => {
    handleNangoConnectionSaveRequest.mockResolvedValue({
      body: { success: false },
      status: 400,
    } as never);
    const run = vi.fn(async () => {});
    registerHook("gmail", "app", run);
    const res = await POST(saveRequest({ connectorKey: "gmail", scope: "app" }));
    expect(refresh).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores malformed hook impls (structural guard)", async () => {
    registerCapabilityProvider("nango-connection-saved", {
      packageName: "@v/bad",
      impl: { not: "a hook" },
    });
    const res = await POST(saveRequest({ connectorKey: "gmail", scope: "user" }));
    expect(res.status).toBe(200);
  });
});

describe("nango connection-save route — a key without an owner", () => {
  it("refuses a key two installed connectors declare, and one none declares, before anything is stored", async () => {
    const save = () => POST(saveRequest({ connectorKey: "gmail", scope: "user" }));
    handleNangoConnectionSaveRequest.mockClear();
    installed.keysOf = { "@made-up/mail-connector": ["gmail"], "@other-vendor/mail-connector": ["gmail"] };
    expect((await save()).status).toBe(409);
    installed.keysOf = {};
    expect((await save()).status).toBe(409);
    expect(handleNangoConnectionSaveRequest).not.toHaveBeenCalled();
  });
});
