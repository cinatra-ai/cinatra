// red-first-expect: Cannot find package '@/lib/extension-newest-versions-deps'
/**
 * cinatra#8007 — the hourly run stores the newest version of each package and
 * the SDK range that it needs, on an instance without a marketplace login, and
 * sends nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryExtensionUpdateReadModelStore } from "@cinatra-ai/registries/src/update-read-model";
import { refreshNewestVersions } from "../../../packages/marketplace-sync/src";

const h = vi.hoisted(() => ({ config: vi.fn(), list: vi.fn(), summary: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: h.config }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/extension-update-read-model-store", () => ({ getExtensionUpdateReadModelStore: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ listExtensionPackages: h.list, getPublishedExtensionSummary: h.summary }));

const REGISTRY = { registryUrl: "https://registry.fixture.test" };
const fetchSpy = vi.fn(async () => {
  throw new Error("nothing may be sent");
});
const load = () => import("@/lib/extension-newest-versions-deps");

describe("the hourly run on an instance without a marketplace login", () => {
  beforeEach(() => {
    for (const name of ["MARKETPLACE_SYNC_WORKER_TOKEN", "MARKETPLACE_INSTANCE_TOKEN", "MARKETPLACE_ADMIN_TOKEN"]) vi.stubEnv(name, "");
    vi.stubGlobal("fetch", fetchSpy);
    h.config.mockResolvedValue(REGISTRY);
    h.list.mockResolvedValue([{ packageName: "@acme/lantern-agent" }, { packageName: "@acme/gone-agent" }]);
    h.summary.mockImplementation(async ({ packageName }: { packageName: string }) => ({
      kind: "agent",
      resolvedVersion: "2.1.0",
      manifest: packageName === "@acme/gone-agent" ? null : { version: "2.1.0", description: "Text", cinatra: { kind: "agent", sdkAbiRange: "^2.4.0" } },
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("stores the newest version and its SDK range, and sends nothing", async () => {
    const { buildNewestVersionsDeps } = await load();
    const store = new InMemoryExtensionUpdateReadModelStore();
    const deps = await buildNewestVersionsDeps({ updateReadModelStore: store });
    const summary = await refreshNewestVersions(deps!);

    expect(summary).toEqual({
      total: 2,
      stored: 1,
      failures: [{ packageName: "@acme/gone-agent", reason: "@acme/gone-agent: no resolvable version in the registry" }],
    });
    expect([...(await store.read(["@acme/lantern-agent", "@acme/gone-agent"])).values()]).toEqual([
      { packageName: "@acme/lantern-agent", latestVersion: "2.1.0", latestSdkAbiRange: "^2.4.0", refreshedAt: expect.any(String) },
    ]);
    expect(h.list.mock.calls[0][1]).toBe(REGISTRY);
    expect(h.summary).toHaveBeenCalledWith({ packageName: "@acme/lantern-agent" }, REGISTRY);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads every package of a registry with more than 10,000", async () => {
    const all = Array.from({ length: 10_001 }, (_, i) => ({ packageName: `@acme/agent-${String(i).padStart(5, "0")}` }));
    // The listing cuts as the registry client does: 20 packages when no limit is named.
    h.list.mockImplementation(async ({ offset = 0, limit = 20 }: { offset?: number; limit?: number }) => all.slice(offset, offset + limit));
    const { buildNewestVersionsDeps } = await load();
    const store = new InMemoryExtensionUpdateReadModelStore();
    const deps = await buildNewestVersionsDeps({ updateReadModelStore: store });

    expect(await refreshNewestVersions(deps!)).toEqual({ total: 10_001, stored: 10_001, failures: [] });
    expect((await store.read(["@acme/agent-10000"])).get("@acme/agent-10000")?.latestVersion).toBe("2.1.0");
  });

  it("answers null without usable registry settings", async () => {
    h.config.mockRejectedValue(new Error("no setup yet"));
    const { buildNewestVersionsDeps } = await load();
    expect(await buildNewestVersionsDeps()).toBeNull();
  });
});
