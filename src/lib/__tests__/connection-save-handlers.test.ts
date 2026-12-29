// At most one save handler takes a connection key (cinatra#7378). A save is
// requested for every connect-flow key, shared and personal, through the
// connection service's own save, with core and the pinned extensions loaded and
// everything outside them stood in.
// A save is requested once per kind of credential until one succeeds. Each
// request has a table of connector rows of its own, and is judged by its own
// answer and by what was done until that answer: its handler calls and the rows
// it wrote or deleted.
// What is due for a key is read from the product: the key lists of the two
// requests, the connector whose manifest owns the key, and whether that
// connector registers a handler.
// In the run with only the required extensions on disk, the keys of the
// connectors that are there are judged; everywhere else a missing one fails the
// test, or skips it where the extensions are not required.
// Not checked here: what is written after the request is answered; whether a
// failed save of a key that the save request takes leaves a connection record;
// what a row holds after the save, or whether it is still there, so also whether
// an entry saved before is still whole; a handler that goes together with the call that hands its key on;
// a handler that stores its row under another name than its key; a change made
// through a database client that a package, or core, uses directly; whether a
// verdict or a list kept about a site is fresh after it; whether a personal save
// reaches its owner's handler; the service's records of other keys, keys saved
// without this request, webhooks and the hooks that run after a save.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import type { CapabilityProvider } from "@/lib/extension-capabilities-registry";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

/** One run of a handler. Two runs of the same handler are two calls. */
type Call = { packageName: string; scope: unknown; handled?: boolean };
/** One write or delete of a row under its full storage key, by the call that made it, or by no handler. */
type Change = { change: string; by?: Call };
/** What one request does: its connector rows, each as the text that is stored, its handler calls and every change of a row. */
type Work = { rows: Map<string, string>; calls: Call[]; changes: Change[] };

// The request, and in it the handler call, on whose behalf the code runs. What belongs to none goes to `outside`.
const current = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const running = new AsyncLocalStorage<{ work: Work; call?: Call }>();
  const outside: Work = { rows: new Map(), calls: [], changes: [] };
  const work = () => running.getStore()?.work ?? outside;
  const changed = (change: string) => {
    work().changes.push({ change, by: running.getStore()?.call });
  };
  /** Every package that a save handler was registered for, also one whose entry was replaced. */
  const registrations: string[] = [];
  return { running, outside, registrations, work, changed };
});
// The tests get a stub in place of this module, with a store of its own that nothing here would see.
vi.mock("@/lib/database", () => import("../database"));
// These roads to a connector's row end in these functions: the host's service, the SDK's accessor, an extension's own
// settings and secrets, and core's own functions that write, update or delete a row, or delete by prefix.
vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const write = (key: string, text: string) => {
    current.changed(`write ${key}`);
    current.work().rows.set(key, text);
    return true;
  };
  const read = (key: string) => current.work().rows.get(key) ?? null;
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    readMetadataValueInternal: (key: string, fallback: unknown) => {
      const text = read(key);
      return text === null ? fallback : JSON.parse(text);
    },
    readRawMetadataStringInternal: read,
    writeMetadataValueInternal: (key: string, value: unknown) => void write(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => void (read(key) !== null || write(key, JSON.stringify(value))),
    writeMetadataValueIfGuardTokenHeldInternal: (key: string, value: unknown, guard: string, token: string) =>
      JSON.parse(read(guard) ?? "{}").token === token && write(key, JSON.stringify(value)),
    compareAndSwapMetadataValueInternal: (key: string, next: string, expected: string) => read(key) === expected && write(key, next),
    deleteMetadataValueInternal: (key: string) => {
      current.changed(`delete ${key}`);
      current.work().rows.delete(key);
    },
    deleteMetadataByPrefixInternal: (prefix: string) => {
      current.changed(`delete ${prefix}*`);
      const { rows } = current.work();
      for (const key of [...rows.keys()].filter((row) => row.startsWith(prefix))) rows.delete(key);
    },
  };
});
// A statement that core's two query functions are given counts as a change too.
const refuseStatements = vi.hoisted(() => ({ queries }: { queries: Array<{ text: string }> }): never => {
  for (const { text } of queries) current.changed(`statement ${text}`);
  throw new Error("There is no database in this test.");
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: refuseStatements,
}));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesAsync: async (input: { queries: Array<{ text: string }> }) => refuseStatements(input),
}));
// Every save handler is registered inside a frame that books its calls. The extension's own object stays as it is.
vi.mock("@/lib/extension-capabilities-registry", async (importOriginal) => {
  const registry = await importOriginal<typeof import("@/lib/extension-capabilities-registry")>();
  const framed = (packageName: string, handler: NangoConnectionMaterializer) => Object.create(handler, {
    materialize: {
      enumerable: true,
      value: async (input: Parameters<NangoConnectionMaterializer["materialize"]>[0]) => {
        const call: Call = { packageName, scope: input.scope };
        const work = current.work();
        work.calls.push(call);
        const answer = await current.running.run({ work, call }, () => handler.materialize(input));
        call.handled = answer?.handled;
        return answer;
      },
    },
  });
  return {
    ...registry,
    registerCapabilityProvider: (capability: string, provider: CapabilityProvider) => {
      if (capability === NANGO_CONNECTION_MATERIALIZER_CAPABILITY) current.registrations.push(provider?.packageName);
      const handler = provider?.impl as Partial<NangoConnectionMaterializer> | undefined;
      const isHandler = capability === NANGO_CONNECTION_MATERIALIZER_CAPABILITY && typeof handler?.materialize === "function";
      registry.registerCapabilityProvider(capability, isHandler
        ? { ...provider, impl: framed(provider.packageName, handler as NangoConnectionMaterializer) }
        : provider);
    },
  };
});
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

/** One request of a save, as it stands when the request is answered. */
type Attempt = {
  status: number;
  body: { success?: unknown };
  calls: Call[];
  changes: Change[];
  /** The connection service's records of the key. */
  records: unknown[];
};
type Save = {
  key: string;
  scope: "app" | "user";
  providerConfigKey: string;
  /** The connectors whose manifest owns the key. */
  owners: string[];
  attempts: Attempt[];
};

const root = join(__dirname, "../../..");
const pinned: Array<{ name: string; sha: string }> = pinnedPacks(root);
const missing = pinnedExtensionsNotOnDisk(root, pinned.map((pack) => pack.name));
const requiredOnly = requiredOnlyTree();
const incomplete = missing.length > 0 && !requiredOnly;
const packs = pinned.filter((pack) => !missing.includes(pack.name));
const connectionId = "saved-connection";
/** The row in which the connection service keeps its records. It is the only row written without a handler. */
const SERVICE_ROW = "connector_config:nango_connections";
/** The row of a connection key, where the product keeps a connector's settings. */
const rowOf = (save: Save) => `connector_config:${save.key}`;
const siteUrl = "https://site.example";

/** A status by which the client takes the save as done. */
const isSuccess = (status: number) => status >= 200 && status < 300;
const succeeded = (attempt: Attempt) => isSuccess(attempt.status) && attempt.body.success === true;

type Manifest = { kind?: string; serverEntry?: string };
/** The `cinatra` block of a pinned pack's package.json, read at its pinned commit. */
function manifestOf({ name, sha }: { name: string; sha: string }): Manifest | undefined {
  const { dir, rel } = packCheckout(root, name, sha);
  const file = "package.json";
  const entry = packFiles(dir, sha, rel).find((candidate: { rel: string }) => candidate.rel === file);
  return readPinnedJson(dir, sha, entry, `${name} ${file}`).cinatra;
}

type Handle = (request: Request, options?: { userId?: string }) => Promise<{ body: Record<string, unknown> }>;
/** The keys a request takes, as its refusal of an unknown key names them. */
async function keysOf(handle: Handle): Promise<string[]> {
  const { body } = await handle(new Request("https://app.example", { method: "POST", body: JSON.stringify({ connectorKey: "" }) }));
  const issues = JSON.parse(String(body.error)) as Array<{ path: unknown[]; values?: string[] }>;
  return issues.find((issue) => issue.path[0] === "connectorKey")?.values ?? [];
}

async function register(manifests: Array<{ name: string; cinatra?: Manifest }>) {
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
  for (const { name, cinatra } of manifests) {
    if (cinatra?.kind === "connector" && cinatra.serverEntry) expect(active.has(name), name).toBe(true);
  }
}

describe.skipIf(incomplete && process.env.CINATRA_REQUIRE_EXTENSIONS !== "1")("pinned connection saves", () => {
  const saves: Save[] = [];
  /** The packages that register a handler, and the keys the two requests take. */
  const registered = new Set<string>();
  let connectors: string[] = [];
  let saveKeys: string[] = [];
  let sessionKeys: string[] = [];
  let kind = "";
  // Stands in for the connection service: a real client asks it over HTTP.
  const service = createServer((_request, response) => {
    const credentials = { type: kind, access_token: "probe", username: "probe", password: "probe" };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ credentials, email: "probe@example.org" }));
  });

  beforeAll(async () => {
    if (!requiredOnly) expect(missing, "Missing pinned extensions").toEqual([]);
    vi.stubGlobal("fetch", async () =>
      Response.json({ sub: "member", name: "Probe", title: "Site", elements: [] }));
    vi.spyOn(await import("@/lib/extension-host-actor"), "resolveExtensionActorSummary").mockResolvedValue(null);
    await new Promise<void>((done) => service.listen(0, "localhost", done));
    const serverUrl = `http://localhost:${(service.address() as AddressInfo).port}`;
    const manifests = packs.map((pack) => ({ name: pack.name, cinatra: manifestOf(pack) }));
    connectors = manifests.filter(({ cinatra }) => cinatra?.kind === "connector").map(({ name }) => name);
    await register(manifests);
    const { readConnectionKeyDeclarers, resolveCapabilityProviders, setConnectionOwnershipReaders } = await import("@/lib/extension-capabilities-registry");
    // A save asks which installed connector owns the key. The pinned manifests stand in for the install records.
    const records = manifests.map(({ name, cinatra }) =>
      ({ kind: cinatra?.kind, status: "active", packageName: name, connectorConnectionDeclaration: cinatra }));
    setConnectionOwnershipReaders({
      listConnectorRecords: async () => records as never,
      readConnectionIdentity: async () => null,
    });

    const [provider] = resolveCapabilityProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig).filter((p) => p.packageName === "@cinatra-ai/host");
    const host = provider!.impl as Record<string, (...args: unknown[]) => unknown>;
    vi.spyOn(host, "resolveEnvOverrides").mockReturnValue({ secretKey: "probe", serverUrl });
    // A connector that has no row yet would write a log file.
    const read = host.read!;
    vi.spyOn(host, "read").mockImplementation((id, fallback) =>
      read(id, fallback && typeof fallback === "object" ? { ...fallback, loggingEnabled: false } : fallback));
    // Every read takes the row of its own request, never one that an earlier request left in the cache.
    globalThis.__cinatraConnectorConfigCache = Object.assign(new Map(), { get: () => undefined });

    for (const { packageName } of resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY)) registered.add(packageName);

    const { requireNangoSystem } = await import("@/lib/nango-system");
    const system = requireNangoSystem();
    saveKeys = await keysOf(system.handleNangoConnectionSaveRequest);
    sessionKeys = await keysOf(system.handleNangoConnectSessionRequest);
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) continue;
      // The product's own reading: a declaration counts only in a connector.
      const owners = await readConnectionKeyDeclarers(key);
      for (const scope of ["app", "user"] as const) {
        const attempts: Attempt[] = [];
        // A key's handler reads one kind of credential; which one is not this test's to know.
        for (const offered of ["BASIC", "OAUTH2"]) {
          kind = offered;
          const work: Work = { rows: new Map(), calls: [], changes: [] };
          const request = new Request("https://app.example/api/nango/connections/save", {
            method: "POST",
            body: JSON.stringify({ connectorKey: key, providerConfigKey, connectionId, scope, siteUrl }),
          });
          attempts.push(await current.running.run({ work }, async () => {
            const result = await system.handleNangoConnectionSaveRequest(request, { userId: "probe" });
            return {
              // The route answers with this status, and with 200 where there is none.
              status: result.status ?? 200,
              body: result.body as Attempt["body"],
              // A copy: what is written from here on is not seen, and is not booked on another request.
              ...structuredClone({ calls: work.calls, changes: work.changes }),
              records: system.listSavedNangoConnections(key),
            };
          }));
          if (succeeded(attempts.at(-1)!)) break;
        }
        saves.push({ key, scope, providerConfigKey, owners, attempts });
      }
    }
  }, 300_000);

  afterAll(() => {
    service.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const label = (save: Save) => `${save.key} ${save.scope}`;
  /** A key without an owner is a finding, but with only the required extensions on disk its connector is not there. */
  const ownerHere = (save: Save) => !requiredOnly || save.owners.length > 0;
  const accepted = () => saves.filter((save) => saveKeys.includes(save.key) && ownerHere(save));
  const ownerHandles = (save: Save) => save.owners.some((owner) => registered.has(owner));
  const shared = () => accepted().filter((save) => ownerHandles(save) && save.scope === "app");
  const each = (list: Save[]) => list.flatMap((save) =>
    save.attempts.map((attempt, index) => ({ save, attempt, name: `${label(save)}, attempt ${index + 1}` })));

  it("has save handlers of connectors only, and none of core", () => {
    expect(current.registrations.length > 0 || requiredOnly).toBe(true);
    expect(current.registrations.filter((name) => !connectors.includes(name))).toEqual([]);
  });

  it("finds one owner for every connect-flow key, and every key the session request takes is one the save request takes", () => {
    for (const save of saves.filter(ownerHere)) expect.soft(save.owners, label(save)).toHaveLength(1);
    expect(sessionKeys.length).toBeGreaterThan(0);
    expect(saveKeys).toEqual(expect.arrayContaining(sessionKeys));
    expect(saves.map((save) => save.key)).toEqual(expect.arrayContaining(sessionKeys));
  });

  it("answers every request with a status that agrees with its body", () => {
    for (const { attempt, name } of each(saves)) {
      const agrees = attempt.body.success === true ? isSuccess(attempt.status) : attempt.status >= 400;
      expect.soft(agrees, `${name}: ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(true);
    }
  });

  it("changes no row and calls no handler before it refuses a key that the save request does not take", () => {
    const refused = each(saves.filter((save) => !saveKeys.includes(save.key)));
    for (const { attempt, name } of refused) {
      expect.soft(succeeded(attempt), name).toBe(false);
      expect.soft(attempt.changes, name).toEqual([]);
      expect.soft(attempt.calls, name).toEqual([]);
    }
  });

  it("accepts every other save with one kind of credential or the other, and has one record of it", () => {
    expect(accepted().length).toBeGreaterThan(0);
    for (const save of accepted()) {
      const last = save.attempts.at(-1)!;
      expect.soft(succeeded(last), `${label(save)}: ${last.status} ${JSON.stringify(last.body)}`).toBe(true);
      expect.soft(last.records, label(save)).toEqual([expect.objectContaining({
        connectorKey: save.key,
        connectionId,
        providerConfigKey: save.providerConfigKey,
        scope: save.scope,
        ...(save.scope === "user" ? { userId: "probe" } : {}),
      })]);
    }
  });

  it("calls no handler, before it answers, for a key whose owner registers none", () => {
    const without = accepted().filter((save) => !ownerHandles(save));
    expect(without.length).toBeGreaterThan(0);
    for (const { attempt, name } of each(without)) expect.soft(attempt.calls, name).toEqual([]);
  });

  it("has the owner's handler, once, and no other say that it took a shared save, and hands on the requested scope", () => {
    // The required extensions alone may hold no connector with a handler.
    expect(shared().length > 0 || requiredOnly).toBe(true);
    for (const { save, attempt, name } of each(accepted().filter(ownerHandles))) {
      const took = attempt.calls.filter((call) => call.handled === true).map((call) => call.packageName);
      if (!succeeded(attempt)) expect.soft(took, name).toEqual([]);
      else if (save.scope === "app") expect.soft(took, name).toEqual(save.owners);
      // No manifest or list states whether a personal save is handed on. Where it is, the owner takes it, once.
      else expect.soft([[], save.owners], name).toContainEqual(took);
      for (const call of attempt.calls) expect.soft(call.scope, name).toBe(save.scope);
    }
  });

  it("changes, before it answers, no connector's row but the key's own, only on the successful request of a shared save, and only from the one call that takes it", () => {
    expect(accepted().length).toBeGreaterThan(0);
    // Everything that was seen belongs to one of the requests.
    expect({ calls: current.outside.calls, changes: current.outside.changes }).toEqual({ calls: [], changes: [] });
    for (const { save, attempt, name } of each(accepted())) {
      const outside = attempt.changes.filter(({ by }) => !by).map(({ change }) => change);
      expect.soft(outside.filter((change) => change !== `write ${SERVICE_ROW}`), name).toEqual([]);
      const inCalls = attempt.changes.filter(({ by }) => by);
      if (save.scope !== "app" || !succeeded(attempt) || !ownerHandles(save)) {
        expect.soft(inCalls, name).toEqual([]);
        continue;
      }
      expect.soft(inCalls.map(({ change }) => change), name).toContain(`write ${rowOf(save)}`);
      const others = inCalls.filter(({ change }) => change !== `write ${rowOf(save)}` && change !== `delete ${rowOf(save)}`);
      expect.soft(others, name).toEqual([]);
      // A call that writes the row and then says it did not take the save is a second writer,
      // also when it is another run of the same handler.
      const took = attempt.calls.filter((call) => call.handled === true);
      expect.soft(took, name).toHaveLength(1);
      expect.soft(inCalls.filter(({ by }) => by !== took[0]), name).toEqual([]);
    }
  });
});
