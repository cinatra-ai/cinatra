/**
 * cinatra#8007 — the hourly run stores the newest version of each package and
 * the SDK range that it needs, on an instance without a marketplace login, and
 * sends nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryExtensionUpdateReadModelStore } from "@cinatra-ai/registries/src/update-read-model";
import { runMarketplaceSync } from "../../../packages/marketplace-sync/src";

const h = vi.hoisted(() => ({ config: vi.fn(), list: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: h.config }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/extension-update-read-model-store", () => ({ getExtensionUpdateReadModelStore: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ listExtensionPackages: h.list }));

const REGISTRY = { registryUrl: "https://registry.fixture.test" };
const fetchSpy = vi.fn(async () => {
  throw new Error("nothing may be sent");
});
const load = () => import("@/lib/marketplace-sync-deps");

describe("the hourly run on an instance without a marketplace login", () => {
  beforeEach(() => {
    for (const name of ["MARKETPLACE_SYNC_WORKER_TOKEN", "MARKETPLACE_INSTANCE_TOKEN", "MARKETPLACE_ADMIN_TOKEN"]) vi.stubEnv(name, "");
    vi.stubGlobal("fetch", fetchSpy);
    h.config.mockResolvedValue(REGISTRY);
    h.list.mockResolvedValue([
      { packageName: "@acme/lantern-agent", packageVersion: "2.1.0", description: "Text", sdkAbiRange: "^2.4.0" },
      { packageName: "@acme/plain-agent", packageVersion: "0.3.0", sdkAbiRange: null },
    ]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // red-first-expect: Cannot read properties of null
  it("stores the newest version and its SDK range, and sends nothing", async () => {
    const { buildMarketplaceSyncDeps } = await load();
    const store = new InMemoryExtensionUpdateReadModelStore();
    const deps = await buildMarketplaceSyncDeps({ updateReadModelStore: store });
    const summary = await runMarketplaceSync(deps!);

    expect(summary).toEqual({ total: 2, stored: 2, failures: [] });
    expect([...(await store.read(["@acme/lantern-agent", "@acme/plain-agent"])).values()]).toEqual([
      { packageName: "@acme/lantern-agent", latestVersion: "2.1.0", latestSdkAbiRange: "^2.4.0", refreshedAt: expect.any(String) },
      { packageName: "@acme/plain-agent", latestVersion: "0.3.0", latestSdkAbiRange: null, refreshedAt: expect.any(String) },
    ]);
    expect(h.list.mock.calls[0][1]).toBe(REGISTRY);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // red-first-expect: Cannot read properties of null
  it("reads every package of a registry with more than 10,000", async () => {
    const all = Array.from({ length: 10_001 }, (_, i) => ({ packageName: `@acme/agent-${String(i).padStart(5, "0")}`, packageVersion: "2.1.0" }));
    // The listing cuts as the registry client does: 20 packages when no limit is named.
    h.list.mockImplementation(async ({ offset = 0, limit = 20 }: { offset?: number; limit?: number }) => all.slice(offset, offset + limit));
    const { buildMarketplaceSyncDeps } = await load();
    const store = new InMemoryExtensionUpdateReadModelStore();
    const deps = await buildMarketplaceSyncDeps({ updateReadModelStore: store });

    expect(await runMarketplaceSync(deps!)).toEqual({ total: 10_001, stored: 10_001, failures: [] });
    expect((await store.read(["@acme/agent-10000"])).get("@acme/agent-10000")?.latestVersion).toBe("2.1.0");
  });

  // red-first-expect: to be called at least once
  it("answers null without usable registry settings, which are all it asks for", async () => {
    h.config.mockRejectedValue(new Error("no setup yet"));
    const { buildMarketplaceSyncDeps } = await load();
    expect(await buildMarketplaceSyncDeps()).toBeNull();
    expect(h.config).toHaveBeenCalled();
  });
});
