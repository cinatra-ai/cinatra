// Read connect definitions and providers from the live core + static bundle.
// Observe the service's save calls, shared config rows and site evictions.
// Next stage: a connect-flow key the save request does not accept, behavior of
// keys saved without dispatch, webhooks, post-save hooks and handler effects
// beyond the row and eviction.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer, NangoRouteResult } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { loadDevExtensionPins } from "../../../packages/cli/src/cinatra-dev-extensions.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

type Call = { packageName: string; siteUrl?: string; handled?: boolean };
type Save = {
  label: string;
  shared: boolean;
  result: NangoRouteResult;
  calls: Call[];
  row: Record<string, unknown>;
  evictions: { capability: string; method: string; site: unknown }[];
};

function checkClaims(calls: Call[], label: string) {
  const claims = calls.filter((call) => call.handled === true).map((call) => call.packageName);
  expect(claims, label).toHaveLength(1);
}

// red-first-pin: rejects two or zero claims and accepts one
it("rejects two or zero claims and accepts one", () => {
  const yes = { packageName: "demo", handled: true };
  const no = { packageName: "other", handled: false };
  expect(() => checkClaims([yes, yes], "duplicate")).toThrow();
  expect(() => checkClaims([no], "missing")).toThrow();
  checkClaims([no, yes], "single");
});

const root = join(__dirname, "../../..");
const pins: string[] = [...loadDevExtensionPins(root).keys()];
const missing = pinnedExtensionsNotOnDisk(root, pins);
const incomplete = !existsSync(join(root, "extensions")) || missing.length > 0;
const connectionId = "saved-connection";
// The site the save request names: what is stored and evicted is held against this, not against what was passed on.
const SITE = "https://site.example";

async function register() {
  const load = createRequire(import.meta.url);
  const paths = pins.map((name) => join(root, "extensions", name.slice(1)));
  await import("@/lib/register-host-connector-services");
  await import("@/lib/register-extension-action-guard");
  await import("@/lib/register-extension-connector-config-store");
  await import("@/lib/register-extension-mcp-oauth-client-store");
  await import("@/lib/register-a2a-connection-provider");
  await import("@/lib/register-email-providers");
  await import("@/lib/register-google-oauth-provider");
  await import("@/lib/register-crm-request-actor");
  await import("@/lib/register-objects-provider");
  await import("@/lib/register-crm-providers");
  await import("@/lib/register-pm-providers");
  await import("@/lib/register-pm-work-store-providers");
  await import("@/lib/register-blog-providers");
  await import("@/lib/register-run-wait-notifier");

  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const results = await loadStaticBundleExtensions();
  expect(results.filter((r) => r.status === "failed")).toEqual([]);
  const active = new Set(results.filter((r) => r.status === "registered" || r.status === "bootstrapped")
    .map((r) => r.packageName));
  for (const [index, name] of pins.entries()) {
    const { cinatra } = load(join(paths[index], "package.json"));
    if (cinatra?.kind === "connector" && cinatra.serverEntry) expect(active.has(name), name).toBe(true);
  }
}

describe.skipIf(incomplete && process.env.CINATRA_REQUIRE_EXTENSIONS !== "1")("pinned connection saves", () => {
  const saves: Save[] = [];
  // Stands in for the connection service: every read answers one made-up connection of the kind set here.
  let kind = "";
  const service = createServer((_request, response) => {
    const credentials = { type: kind, access_token: "probe", username: "probe", password: "probe" };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ credentials, email: "probe@example.org" }));
  });

  beforeAll(async () => {
    expect(missing, "Missing pinned extensions").toEqual([]);
    vi.stubGlobal("fetch", async () => Response.json({ sub: "member", name: "Probe", title: "Site", elements: [] }));
    vi.spyOn(await import("@/lib/extension-host-actor"), "resolveExtensionActorSummary").mockResolvedValue(null);
    await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
    const serverUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    await register();
    const { resolveCapabilityProviders, snapshotCapabilityProviders, setConnectionOwnershipReaders } = await import(
      "@/lib/extension-capabilities-registry"
    );
    // A save asks which installed connector owns the key. The pinned manifests stand in for the install records.
    const load = createRequire(import.meta.url);
    const records = pins.flatMap((name) => {
      const { cinatra } = load(join(root, "extensions", name.slice(1), "package.json"));
      return cinatra?.kind === "connector"
        ? [{ kind: "connector", status: "active", packageName: name, connectorConnectionDeclaration: cinatra }]
        : [];
    });
    setConnectionOwnershipReaders({
      listConnectorRecords: async () => records as never,
      readConnectionIdentity: async () => null,
    });
    const rows = new Map<string, Record<string, unknown>>();
    let evictions: Save["evictions"] = [];
    for (const { capability, packageName } of snapshotCapabilityProviders()) {
      if (packageName !== "@cinatra-ai/host") continue;
      const provider = resolveCapabilityProviders(capability).find((p) => p.packageName === packageName)!;
      const host = provider.impl as Record<string, (...args: unknown[]) => unknown>;
      if (capability === HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig) {
        vi.spyOn(host, "resolveEnvOverrides").mockReturnValue({ secretKey: "probe", serverUrl });
        vi.spyOn(host, "read").mockImplementation((id, fallback) =>
          rows.get(String(id)) ?? (fallback && typeof fallback === "object"
            ? { ...structuredClone(fallback), loggingEnabled: false } : fallback));
        vi.spyOn(host, "write").mockImplementation((id, row) => rows.set(String(id), row as Record<string, unknown>));
        vi.spyOn(host, "delete").mockImplementation((id) => rows.delete(String(id)));
      }
      for (const name of Object.keys(host ?? {})) {
        if (/invalidate/i.test(name) && typeof host[name] === "function") {
          vi.spyOn(host, name).mockImplementation((site) => { evictions.push({ capability, method: name, site }); });
        }
      }
    }

    let calls: Call[] = [];
    for (const provider of resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY)) {
      const impl = provider.impl as NangoConnectionMaterializer;
      const materialize = impl.materialize.bind(impl);
      vi.spyOn(impl, "materialize").mockImplementation(async (input) => {
        const call: Call = { packageName: provider.packageName, siteUrl: input.siteUrl };
        calls.push(call);
        const answer = await materialize(input);
        call.handled = answer?.handled;
        return answer;
      });
    }

    const { requireNangoSystem } = await import("@/lib/nango-system");
    const system = requireNangoSystem();
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) continue;
      for (const scope of ["app", "user"]) {
        let result: NangoRouteResult;
        // A key's handler reads one kind of credential; which one is not this test's to know.
        for (const offered of ["BASIC", "OAUTH2"]) {
          kind = offered;
          rows.clear();
          calls = [];
          evictions = [];
          const request = new Request("https://app.example/api/nango/connections/save", {
            method: "POST",
            body: JSON.stringify({ connectorKey: key, providerConfigKey, connectionId, scope, siteUrl: SITE }),
          });
          result = await system.handleNangoConnectionSaveRequest(request, { userId: "probe" });
          if ((result.body as { success?: unknown }).success === true) break;
        }
        // The request's own key list refuses it: nothing was saved (next stage).
        if (String((result!.body as { error?: unknown }).error ?? "").includes('"connectorKey"')) continue;
        saves.push({ label: `${key} ${scope}`, shared: scope === "app", result: result!, calls, row: rows.get(key) ?? {}, evictions });
      }
    }
  }, 300_000);

  afterAll(() => {
    service.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // red-first-pin: every accepted save succeeds
  it("every accepted save succeeds", () => {
    expect(saves.length).toBeGreaterThan(0);
    for (const { label, result } of saves) expect.soft(result.body, label).toMatchObject({ success: true });
  });

  it("each dispatched save has one claim", () => {
    const dispatched = saves.filter((save) => save.calls.length);
    expect(dispatched.length).toBeGreaterThan(0);
    for (const { calls, label } of dispatched) checkClaims(calls, label);
  });

  // red-first-pin: shared rows hold the connection and the request's site
  it("shared rows hold the connection and the request's site", () => {
    for (const { shared, calls, row, label } of saves) {
      if (!shared || !calls.length) continue;
      const entries = Object.values(row).filter(Array.isArray).flat();
      const saved = entries.find((entry) => (entry.connectionId ?? entry.id) === connectionId);
      expect(saved, label).toBeDefined();
      const siteSave = saved.siteUrl !== undefined || calls.some((call) => call.siteUrl !== undefined);
      if (siteSave) expect(saved.siteUrl, label).toBe(SITE);
    }
  });

  it("only the owning service evicts the request's site, by its site eviction", () => {
    let seen = 0;
    for (const { shared, calls, evictions, label } of saves) {
      if (!shared) continue;
      for (const { packageName, handled, siteUrl } of calls) {
        if (!handled || !siteUrl) continue;
        seen += 1;
        const slug = /^@cinatra-ai\/(.+)-connector$/.exec(packageName)?.[1];
        expect(slug, packageName).toBeTruthy();
        const done = evictions.map(({ capability, method, site }) => `${capability}.${method}(${site})`);
        expect([...new Set(done)], label).toEqual([`@cinatra-ai/host:${slug}.devInvalidateProbeCache(${SITE})`]);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});
