import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionHostContext, HostWordPressMcpService, NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY, NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { requireWordPressInstanceAdmin, type WordPressInstanceRow } from "@/lib/connector-client-providers";
import { CATALOG_DEFAULT_SERVER_ID } from "@/lib/connector-instance-catalog-cache";
import { acquireSnapshots } from "@/lib/connector-instance-invoker";
import { TRIAD_DISCOVER_ABILITIES, TRIAD_GET_ABILITY_INFO } from "@/lib/connector-instance-mcp-transport";
import { invalidateProvidersForPackage, registerCapabilityProvider, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { resolveExtensionActorSummary } from "@/lib/extension-host-actor";
import { buildConnectorInstanceInvokerDeps, registerHostConnectorServices } from "@/lib/register-host-connector-services";
import { probeWordPressInstanceMcpAdapter as probe } from "@/lib/wordpress-mcp-connection";

// The suite's database stub, with the connector settings held in memory so that
// a saved instance can be read back.
vi.mock("@/lib/database", async (importOriginal) => {
  const rows = new Map<string, unknown>();
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    readConnectorConfigFromDatabase: (key: string, fallback: unknown) => rows.get(key) ?? fallback,
    writeConnectorConfigToDatabase: (key: string, value: unknown) => rows.set(key, structuredClone(value)),
    readOpenAIConnectionFromDatabase: () => null,
    readAnthropicConnectionFromDatabase: () => null,
  };
});

const wordpressPackage = "@cinatra-ai/wordpress-mcp-connector";
const registerPath = resolve("extensions/cinatra-ai/wordpress-mcp-connector/src/register.ts");

async function connect(siteUrl: string, connectionId: string) {
  const handlers: string[] = [];
  for (const { packageName, impl } of resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY)) {
    const result = await (impl as NangoConnectionMaterializer).materialize({
      connectorKey: "wordpress", providerConfigKey: "wordpress", scope: "app", siteUrl, connectionId,
    });
    if (result.handled) handlers.push(packageName);
  }
  expect(handlers).toEqual([wordpressPackage]);
  const row = requireWordPressInstanceAdmin().listInstances().find((item) => item.connectionId === connectionId);
  if (!row || row.siteUrl !== siteUrl) throw new Error("Missing saved instance");
  return row;
}

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateProvidersForPackage(wordpressPackage);
});

it("the host evicts the probe and all instance catalogs for just the requested site", async () => {
  const credentials = { username: "editor", applicationPassword: "old" };
  const site = { ...credentials, id: "host-a", siteUrl: "https://host.example" };
  const sibling = { ...site, id: "host-b" };
  const other = { ...credentials, id: "host-c", siteUrl: "https://host.example/blog" };
  const instances = [site, sibling, other];
  const capability = HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressMcp;
  registerHostConnectorServices();
  registerCapabilityProvider(capability, {
    packageName: wordpressPackage,
    // The host checks the full admin client shape before reading settings.
    impl: {
      getAPISettings: () => ({ instances }),
      listInstances: () => instances,
      getAPIStatus: vi.fn(),
      readInstanceById: vi.fn(),
      deleteInstance: vi.fn(),
      validateWordPressInstanceConnection: vi.fn(),
      saveWordPressInstance: vi.fn(),
      persistLocalDevWordPressInstanceUnvalidated: vi.fn(),
      setWordPressInstanceBlogConnector: vi.fn(),
      saveWordPressLoggingSettings: vi.fn(),
      getWordPressLoggingSettings: vi.fn(),
      listWordPressInstances: vi.fn(),
      readLatestPublishedWordPressPost: vi.fn(),
      webhookSubscriptions: { list: vi.fn(), register: vi.fn(), remove: vi.fn() },
    },
  });
  const host = resolveCapabilityProviders(capability)
    .find((provider) => provider.packageName === "@cinatra-ai/host")!.impl as HostWordPressMcpService;
  const { cache } = buildConnectorInstanceInvokerDeps("wordpress");
  for (const { id } of instances) {
    cache.set(id, {
      serverId: CATALOG_DEFAULT_SERVER_ID, exposureMode: "triad-only", tools: [],
      catalogRevision: id, fetchedAtMs: Date.now(),
    });
    expect(cache.listForInstance(id)).toHaveLength(1);
  }

  let status = 401;
  vi.stubGlobal("fetch", async () => new Response(null, { status }));
  expect(await probe(site)).toBe("auth_error");
  expect(await probe(other)).toBe("auth_error");
  status = 200;
  expect(await probe(site)).toBe("auth_error");

  host.devInvalidateProbeCache!(site.siteUrl + "/");
  expect(await probe(site)).toBe("registered");
  expect(await probe(other)).toBe("auth_error");
  expect(cache.listForInstance(site.id)).toEqual([]);
  expect(cache.listForInstance(sibling.id)).toEqual([]);
  expect(cache.get(other.id, CATALOG_DEFAULT_SERVER_ID)?.catalogRevision).toBe(other.id);
});

it.runIf(existsSync(registerPath))("a shared save refreshes only the saved site's probe and tool catalog", async () => {
  const { register: registerWordPress } = await import(/* @vite-ignore */ registerPath);
  let accepting = false;
  const probes: string[] = [];
  const discoveries: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { origin, searchParams } = new URL(request.url);
    if (request.method === "HEAD") {
      probes.push(origin);
      return new Response(null, { status: accepting ? 200 : 401 });
    }
    // REST credential validation succeeds independently of the MCP probe.
    const route = searchParams.get("rest_route");
    if (route === "/wp/v2/users/me") return Response.json({ name: "Editor" });
    if (route === "/wp/v2/settings") return Response.json({ title: "Test site" });
    if (request.method === "GET") return new Response(null, { status: 405 });

    // The default server lists tools via discovery and per-ability info.
    const { id, method, params } = await request.json();
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "server/discover") {
      return Response.json({
        jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: Missing Mcp-Session-Id header" },
      }, { status: 400 });
    }
    if (method === "initialize") {
      return reply({
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "adapter", version: "1" },
      });
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/call" && params.name === TRIAD_DISCOVER_ABILITIES) {
      discoveries.push(origin);
      return reply({ content: [], structuredContent: { abilities: [{ name: "site/read" }] } });
    }
    if (method === "tools/call" && params.name === TRIAD_GET_ABILITY_INFO) {
      return reply({ content: [], structuredContent: { input_schema: { type: "object" } } });
    }
    throw new Error(`Unexpected request: ${method}`);
  });

  registerHostConnectorServices();
  const passwords = new Map([["first", "old"], ["second", "new"], ["other", "unchanged"]]);
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@cinatra-ai/nango-connector",
    impl: {
      getNangoCredentials: async (_key: string, id: string) => ({ username: "editor", password: passwords.get(id) }),
    },
  });
  registerWordPress({
    capabilities: { registerProvider: registerCapabilityProvider, resolveProviders: resolveCapabilityProviders },
    authSession: { getActor: resolveExtensionActorSummary },
    logger: {},
  } as unknown as ExtensionHostContext);

  const deps = buildConnectorInstanceInvokerDeps("wordpress");
  // The enrollment table contains only the default server for each instance.
  deps.listEnrolledServers = async () => [{
    serverId: CATALOG_DEFAULT_SERVER_ID, exposureMode: "triad-only", restPath: "/mcp/mcp-adapter-default-server",
  }];
  async function catalog(row: WordPressInstanceRow) {
    const target = await deps.resolveInstanceEndpoint("wordpress", row.id);
    if (!target) throw new Error("Cannot resolve saved instance");
    const [snapshot] = await acquireSnapshots({
      connectorKey: "wordpress",
      instanceId: row.id,
      ...target,
    }, deps);
    expect(snapshot.tools.map((tool) => tool.name)).toEqual(["site/read"]);
    return snapshot;
  }

  const site = "https://saved.example";
  const otherSite = "https://other.example";
  const first = await connect(site, "first");
  const other = await connect(otherSite, "other");
  expect(await probe(first)).toBe("auth_error");
  expect(await probe(other)).toBe("auth_error");
  const original = await catalog(first);
  const untouched = await catalog(other);

  accepting = true;
  expect(await probe(first)).toBe("auth_error");
  expect(await catalog(first)).toBe(original);
  expect(probes).toEqual([site, otherSite]);
  expect(discoveries).toEqual([site, otherSite]);

  const second = await connect(site, "second");
  expect(second.applicationPassword).toBe("new");
  expect(await probe(second)).toBe("registered");
  expect(probes).toEqual([site, otherSite, site]);
  expect(deps.cache.listForInstance(second.id)).toEqual([]);
  const refreshed = await catalog(second);
  expect(deps.cache.get(second.id, CATALOG_DEFAULT_SERVER_ID)).toBe(refreshed);
  expect(discoveries).toEqual([site, otherSite, site]);

  // A new connectionId replaces the row with a new UUID. Rotate once more
  // on the SAME connection so a changed cache key cannot hide missed eviction.
  passwords.set("second", "rotated");
  const rotated = await connect(site, "second");
  expect(rotated.id).toBe(second.id);
  expect(rotated.applicationPassword).toBe("rotated");
  expect(deps.cache.listForInstance(second.id)).toEqual([]);
  expect(await catalog(rotated)).not.toBe(refreshed);

  expect(await probe(other)).toBe("auth_error");
  expect(await catalog(other)).toBe(untouched);
  expect(probes).toEqual([site, otherSite, site]);
  expect(discoveries).toEqual([site, otherSite, site, site]);
});
