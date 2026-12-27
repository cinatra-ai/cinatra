// Read literal keys from pinned connectors' materializeNangoConnection calls
// and check the registered handlers in isolation from post-save hooks.
import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { loadDevExtensionPins } from "../../../packages/cli/src/cinatra-dev-extensions.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

type Provider = { packageName: string; impl: NangoConnectionMaterializer };

async function claimErrors(keys: Iterable<string>, providers: Provider[]) {
  const errors: string[] = [];
  for (const connectorKey of keys) {
    const claims: string[] = [];
    for (const { packageName, impl } of providers) {
      try {
        const result = await impl.materialize({
          connectorKey, scope: "user", userId: "probe", providerConfigKey: "probe", connectionId: "probe",
        });
        if (result?.handled === false) continue;
      } catch {
        // A handler can reject a save after recognizing its key.
      }
      claims.push(packageName);
    }
    if (claims.length !== 1) {
      errors.push(`${connectorKey} claimed by ${claims.join(", ") || "nobody"}`);
    }
  }
  return errors;
}

// red-first-pin: reports duplicate and missing claims and accepts a single claim
it("reports duplicate and missing claims and accepts a single claim", async () => {
  const providers: Provider[] = [
    {
      packageName: "@demo/first",
      impl: { materialize: async ({ connectorKey }) => ({ handled: connectorKey !== "absent" }) },
    },
    {
      packageName: "@demo/second",
      impl: {
        async materialize({ connectorKey }) {
          if (connectorKey === "shared") throw new Error("rejected");
          return { handled: false };
        },
      },
    },
  ];
  expect(await claimErrors(["shared", "absent", "solo"], providers)).toEqual([
    "shared claimed by @demo/first, @demo/second",
    "absent claimed by nobody",
  ]);
});

function propertyName(prop: ts.ObjectLiteralElementLike) {
  const name = prop.name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

function readKeys(dir: string, keys: Map<string, boolean>) {
  for (const file of globSync("src/**/*.{ts,tsx,js,mjs}", { cwd: dir })) {
    if (file.includes("__tests__") || /\.(test|spec)\./.test(file)) continue;
    const source = readFileSync(join(dir, file), "utf8");
    if (!source.includes("materializeNangoConnection")) continue;
    function visit(node: ts.Node) {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
      if (node.expression.text !== "materializeNangoConnection") return;
      const input = node.arguments[0];
      if (!input || !ts.isObjectLiteralExpression(input)) return;
      for (const prop of input.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteralLike(prop.initializer)) continue;
        if (propertyName(prop) === "connectorKey") {
          const hasSite = input.properties.some((p) => propertyName(p) === "siteUrl");
          keys.set(prop.initializer.text, hasSite);
        }
      }
    }
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  }
}

const root = join(__dirname, "../../..");
const pins: string[] = [...loadDevExtensionPins(root).keys()];
const missing = pinnedExtensionsNotOnDisk(root, pins);
const incomplete = !existsSync(join(root, "extensions")) || missing.length > 0;

describe.skipIf(incomplete && process.env.CINATRA_REQUIRE_EXTENSIONS !== "1")("pinned connection saves", () => {
  const keys = new Map<string, boolean>();
  let providers: Provider[];

  beforeAll(async () => {
    expect(missing, "Missing pinned extensions").toEqual([]);
    await import("@/lib/register-host-connector-services");
    const boot = readFileSync(join(root, "src/instrumentation.node.ts"), "utf8");
    for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) {
      await import(/* @vite-ignore */ spec);
    }

    const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
    const results = await loadStaticBundleExtensions();
    expect(results.filter((r) => r.status === "failed")).toEqual([]);
    const active = new Set(results.filter((r) => r.status === "registered" || r.status === "bootstrapped")
      .map((r) => r.packageName));
    for (const name of pins) {
      const dir = join(root, "extensions", name.slice(1));
      const { cinatra } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (cinatra?.kind !== "connector") continue;
      if (cinatra.serverEntry) expect(active.has(name), name).toBe(true);
      readKeys(dir, keys);
    }
    expect(keys.size).toBeGreaterThan(0);
    const { resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
    providers = resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY) as Provider[];
  }, 300_000);

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("each key has exactly one handler", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline probe")));
    const packages = providers.map((p) => p.packageName).join(", ");
    expect(await claimErrors(keys.keys(), providers), `Registered by ${packages}`).toEqual([]);
  });

  // red-first-pin: shared saves persist the connection and evict site caches
  it("shared saves persist the connection and evict site caches", async () => {
    const { resolveCapabilityProviders, snapshotCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
    vi.spyOn(await import("@/lib/extension-host-actor"), "resolveExtensionActorSummary").mockResolvedValue(null);
    vi.stubGlobal("fetch", async () => Response.json({ sub: "member", name: "Probe", title: "Site", elements: [] }));

    const rows = new Map<string, Record<string, unknown>>();
    const invalidate = vi.fn();
    for (const { capability, packageName } of snapshotCapabilityProviders()) {
      const provider = resolveCapabilityProviders(capability).find((p) => p.packageName === packageName)!;
      const service = provider.impl as Record<string, (...args: unknown[]) => unknown>;
      if (typeof service?.getNangoCredentials === "function" && typeof service.getNangoConnection === "function") {
        vi.spyOn(service, "getNangoCredentials").mockResolvedValue({ username: "probe", password: "probe" });
        vi.spyOn(service, "getNangoConnection").mockResolvedValue({ credentials: { type: "OAUTH2", access_token: "probe" } });
      }
      if (packageName !== "@cinatra-ai/host" || !service) continue;
      if (capability === HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig) {
        vi.spyOn(service, "read").mockReturnValue({ loggingEnabled: false });
        vi.spyOn(service, "write").mockImplementation((id, row) => rows.set(String(id), row as Record<string, unknown>));
      }
      for (const name of Object.keys(service)) {
        if (/invalidate/i.test(name) && typeof service[name] === "function") {
          vi.spyOn(service, name).mockImplementation(invalidate);
        }
      }
    }

    for (const [connectorKey, hasSite] of keys) {
      rows.clear();
      invalidate.mockClear();
      const connectionId = "saved-connection";
      const site = hasSite ? { siteUrl: "https://site.example" } : {};
      for (const { impl } of providers) {
        await impl.materialize({ connectorKey, providerConfigKey: "probe", connectionId, ...site });
      }
      const entries = Object.values(rows.get(connectorKey) ?? {}).filter(Array.isArray).flat();
      const saved = entries.find((entry) => (entry.connectionId ?? entry.id) === connectionId);
      expect(saved, connectorKey).toBeDefined();
      if (hasSite) {
        expect(saved.siteUrl).toBe(site.siteUrl);
        expect(invalidate).toHaveBeenCalledWith(site.siteUrl);
      }
    }
  });
});
