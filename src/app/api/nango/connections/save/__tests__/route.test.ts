// Transport-registration cutover: the nango connection-save route runs REGISTRATION-DRIVEN post-save
// hooks (the `nango-connection-saved` capability) instead of a hardcoded
// connector branch. A hook fires only when connectorKey/scope match; hook
// failures never fail the save response.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { key, resolve, row, storedKey, surface } from "@/lib/__tests__/indexer-key-fixture";
import { POST as webhook } from "@/app/api/nango/webhook/route";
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

import { LLM_PROVIDER_SURFACE_CAPABILITY, NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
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

const saved: { connectionId: string }[] = [];
let notice: "ignored" | "changed" | "unreadable" = "ignored";
let handled = false;

function registerNangoSurface() {
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@cinatra-ai/nango-connector",
    impl: {
      isNangoConfigured: () => true,
      getNangoStatus: () => ({ status: "connected", detail: "" }),
      getNangoSettings: () => ({}),
      providerConfigKeys: { model: "model-config", other: "other-config" },
      connectorDefinitions: {
        model: { key: "model", providerConfigKey: "model-config" },
        other: { key: "other", providerConfigKey: "other-config" },
      },
      listSavedNangoConnections: () => {
        if (handled && notice === "unreadable") throw new Error();
        return saved;
      },
      handleNangoWebhookRequest: async () => {
        expect(resolve().key).toBe(key);
        handled = true;
        if (notice === "changed") saved.push({ connectionId: "new" });
        return { body: { ok: true } };
      },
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
  saved.length = 0;
  handled = false;
  notice = "ignored";
  installed.keysOf = { "@made-up/mail-connector": ["gmail"], "@made-up/people-connector": ["apollo"] };
  installed.keysOf["@example/model"] = ["model"];
  installed.keysOf["@example/other"] = ["other"];
  __resetCapabilityRegistry();
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { packageName: "@example/model", impl: {} });
  registerNangoSurface();
  handleNangoConnectionSaveRequest.mockResolvedValue({
    body: { success: true },
    status: 200,
  } as never);
});

describe("nango connection-save route — registration-driven post-save hooks", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it.each(["app", undefined])("refreshes after provider hooks even on failure (%s)", async (scope) => {
    await storedKey();
    surface.mockReturnValue(null);
    let during: string | null = null;
    registerHook("model", undefined, async () => {
      during = resolve().key;
      throw new Error();
    });
    await POST(saveRequest({ connectorKey: "model", scope }));
    expect(during).toBe(key);
    expect(resolve().key).toBeNull();
  });

  it.each(["other", "model"])("keeps the key on an unrelated or user save (%s)", async (connectorKey) => {
    await storedKey();
    surface.mockReturnValue(null);
    const generation = row().generation;
    const scope = connectorKey === "model" ? "user" : "app";
    expect((await POST(saveRequest({ connectorKey, scope }))).status).toBe(200);
    expect(row().generation).toBe(generation);
    expect(resolve().key).toBe(key);
  });

  it.each([
    ["model-config", "ignored", key],
    ["other-config", "changed", key],
    ["model-config", "changed", null],
    ["model-config", "unreadable", null],
  ] as const)("checks saved connections for %s (%s)", async (providerConfigKey, state, expected) => {
    await storedKey();
    surface.mockReturnValue(null);
    const generation = row().generation;
    notice = state;
    const response = await webhook(saveRequest({ type: "auth", providerConfigKey, connectionId: "new" }));
    expect(response.status).toBe(200);
    expect(resolve().key).toBe(expected);
    expect(row().generation === generation).toBe(expected === key);
  });

  it("runs the matching hook with the session user id", async () => {
    const run = vi.fn(async () => {});
    registerHook("gmail", "user", run);
    const res = await POST(saveRequest({ connectorKey: "gmail", scope: "user" }));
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
