// A plain save of every connect-flow key, shared and personal, through the
// connection service's own save (cinatra#7378), with core and the pinned
// extensions loaded and everything outside them stood in.
// A save is requested once per kind of credential until one succeeds. What is due
// for a key is read from the product: the save request takes a key unless it answers
// as it does for a key that does not exist, and the connector whose manifest lists
// the key owns it. Nothing here depends on whether a
// connector has a save handler of its own.
// In the run with only the required extensions on disk, the keys of the connectors
// that are there are judged; everywhere else a missing one fails the test, or
// skips it where the extensions are not required.
// Not checked here: who registers a handler, and whether a save that needs one
// reaches it; a change that no handler call made, or that is made after the answer
// or by a statement of its own; a connector's row that is not named by its key; what
// a failed save leaves; what a row holds.
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ClientRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { POLICY_VERSION } from "@/lib/authz/actor-context";
import type { CapabilityProvider } from "@/lib/extension-capabilities-registry";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

/** One run of a handler. Two runs of the same handler are two calls. */
type Call = { packageName: string; scope: unknown; handled?: boolean };
/** One write or delete of a row, or of every row that begins with `key`, by the handler call that made it. */
type Change = { key: string; prefix?: boolean; by?: Call };
/** The credentials of a saved connection, as the connection service answers them: each kind with its own fields only. */
const credentials = {
  BASIC: { type: "BASIC", username: "probe", password: "probe" },
  OAUTH2: { type: "OAUTH2", access_token: "probe" },
  API_KEY: { type: "API_KEY", apiKey: "probe" },
};
type Kind = keyof typeof credentials;
/** What one request does: its rows, each as the text that is stored, its handler calls and every change of a row. */
type Work = {
  /** The kind of credential that the connection service has for it. */
  kind?: Kind;
  rows: Map<string, string>;
  calls: Call[];
  changes: Change[];
  /** How often it asked the connection service, counted when it sends, and what of that is not answered yet. */
  asked: number;
  open: Set<Promise<unknown>>;
};

// The request, and in it the handler call, on whose behalf the code runs. What belongs to none goes to `outside`, which nothing judges.
const current = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const running = new AsyncLocalStorage<{ work: Work; call?: Call }>();
  const outside: Work = { rows: new Map(), calls: [], changes: [], asked: 0, open: new Set() };
  const work = () => running.getStore()?.work ?? outside;
  const changed = (key: string, prefix = false) => {
    work().changes.push({ key, prefix, by: running.getStore()?.call });
  };
  return { running, work, changed };
});
// The tests get a stub in place of this module, with a store of its own that nothing here would see.
vi.mock("@/lib/database", () => import("../database"));
// These roads to a connector's row end in these functions: the host's service, the SDK's accessor, an extension's own
// settings and secrets, the host's OpenAI service, and core's own functions that write, update or delete a row, or delete by prefix.
vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const openAi = await import("@/lib/connector-config-secret-fields");
  const write = (key: string, text: string) => {
    current.changed(key);
    current.work().rows.set(key, text);
    return true;
  };
  const read = (key: string) => current.work().rows.get(key) ?? null;
  const readValue = <T>(key: string, fallback: T): T => {
    const text = read(key);
    return text === null ? fallback : JSON.parse(text);
  };
  const insertIfAbsent = (key: string, value: unknown) => void (read(key) !== null || write(key, JSON.stringify(value)));
  const compareAndSwap = (key: string, next: string, expected: string) => read(key) === expected && write(key, next);
  // The module's own OpenAI functions call the real ones beside them, so they are bound to these rows again.
  const port = { readValue, readRaw: read, insertIfAbsent, compareAndSwap };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    readUnsealedOpenAIConnectionRow: () => openAi.readUnsealedOpenAIConnectionRowVia(port),
    readRawOpenAIConnectionRow: () => openAi.readRawOpenAIConnectionRowVia(port),
    writeSealedOpenAIConnectionRow: (next: unknown, options?: { preserveExistingSecret?: boolean }) =>
      openAi.writeSealedOpenAIConnectionRowVia(port, next, options),
    upgradeLegacyOpenAIConnectionRow: () => openAi.upgradeLegacyOpenAIConnectionRowVia(port),
    readMetadataValueInternal: readValue,
    readRawMetadataStringInternal: read,
    writeMetadataValueInternal: (key: string, value: unknown) => void write(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: insertIfAbsent,
    writeMetadataValueIfGuardTokenHeldInternal: (key: string, value: unknown, guard: string, token: string) =>
      JSON.parse(read(guard) ?? "{}").token === token && write(key, JSON.stringify(value)),
    compareAndSwapMetadataValueInternal: compareAndSwap,
    deleteMetadataValueInternal: (key: string) => {
      current.changed(key);
      current.work().rows.delete(key);
    },
    deleteMetadataByPrefixInternal: (prefix: string) => {
      current.changed(prefix, true);
      const { rows } = current.work();
      for (const key of [...rows.keys()].filter((row) => row.startsWith(prefix))) rows.delete(key);
    },
  };
});
const refuseStatements = vi.hoisted(() => (): never => {
  throw new Error("There is no database in this test.");
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: refuseStatements,
}));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesAsync: async () => refuseStatements(),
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
      const handler = provider?.impl as Partial<NangoConnectionMaterializer> | undefined;
      const isHandler = capability === NANGO_CONNECTION_MATERIALIZER_CAPABILITY && typeof handler?.materialize === "function";
      registry.registerCapabilityProvider(capability, isHandler
        ? { ...provider, impl: framed(provider.packageName, handler as NangoConnectionMaterializer) }
        : provider);
    },
  };
});
// The framework refuses to refresh a page outside a request of its own.
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  revalidatePath: () => undefined,
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

/** One request of a save, as it stands when the request is answered. */
type Attempt = {
  status: number;
  body: { success?: unknown };
  /** How often the connection service was asked, also by what goes on after the answer. */
  asked: number;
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
  /** Whether the save request takes the key. */
  taken: boolean;
  attempts: Attempt[];
};

const root = join(__dirname, "../../..");
const pinned: Array<{ name: string; sha: string }> = pinnedPacks(root);
const missing = pinnedExtensionsNotOnDisk(root, pinned.map((pack) => pack.name));
const requiredOnly = requiredOnlyTree();
const incomplete = missing.length > 0 && !requiredOnly;
const packs = pinned.filter((pack) => !missing.includes(pack.name));
const connectionId = "saved-connection";
/** The row of a connection key, where the product keeps a connector's settings. */
const rowOf = (key: string) => `connector_config:${key}`;
const siteUrl = "https://site.example";

/** A status by which the client takes the save as done. */
const isSuccess = (status: number) => status >= 200 && status < 300;
const succeeded = (attempt: Attempt) => isSuccess(attempt.status) && attempt.body.success === true;

type Manifest = { kind?: string; serverEntry?: string; connectionKeys?: string[] };
/** The `cinatra` block of a pinned pack's package.json, read at its pinned commit. */
function manifestOf({ name, sha }: { name: string; sha: string }): Manifest | undefined {
  const { dir, rel } = packCheckout(root, name, sha);
  const file = "package.json";
  const entry = packFiles(dir, sha, rel).find((candidate: { rel: string }) => candidate.rel === file);
  return readPinnedJson(dir, sha, entry, `${name} ${file}`).cinatra;
}

/** What a request was answered. */
const answerOf = ({ status, body }: Pick<Attempt, "status" | "body">) => JSON.stringify([status, body]);

async function register(manifests: Array<{ name: string; cinatra?: Manifest }>) {
  // Core's own registrations, as the server's start imports them.
  const start = readFileSync(join(root, "src/instrumentation.node.ts"), "utf8");
  const modules = [...start.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)].map(([, name]) => name!);
  expect(modules).toContain("@/lib/register-host-connector-services");
  for (const name of modules) await import(/* @vite-ignore */ name);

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
  /** The owners of every connection key that a connector lists, whether its connection is made in the connect flow or not. */
  const ownersOf = new Map<string, string[]>();
  // Stands in for the connection service: a real client asks it over HTTP. Each question brings the kind of its sender.
  const kindHeader = "x-probe-kind";
  const service = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ credentials: credentials[request.headers[kindHeader] as Kind], email: "probe@example.org" }));
  });
  /** Books a question to the connection service on the request that sends it; answers the kind to send with it. */
  const ask = (answered: Promise<unknown>) => {
    const work = current.work();
    work.asked += 1;
    const settled = answered.catch(() => undefined).then(() => work.open.delete(settled));
    work.open.add(settled);
    return work.kind ?? "";
  };
  /** Runs while the client makes its request, so in the sender's own context, before anything is sent. */
  const onClientRequest = (message: unknown) => {
    const { request } = message as { request: ClientRequest };
    if (request.getHeader("host") !== `localhost:${(service.address() as AddressInfo).port}`) return;
    request.setHeader(kindHeader, ask(once(request, "close")));
  };

  beforeAll(async () => {
    if (!requiredOnly) expect(missing, "Missing pinned extensions").toEqual([]);
    // The signed-in user who saves, with an active organization.
    vi.spyOn(await import("@/lib/auth-session"), "getActorContext").mockResolvedValue(
      { principalType: "HumanUser", principalId: "probe", organizationId: "probe-organization", authSource: "ui", policyVersion: POLICY_VERSION });
    await new Promise<void>((done) => service.listen(0, "localhost", done));
    const serverUrl = `http://localhost:${(service.address() as AddressInfo).port}`;
    subscribe("http.client.request.created", onClientRequest);
    // Every other address gets a made-up answer. What asks the connection service reaches it, and is counted as it is sent.
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", (...asks: Parameters<typeof fetch>) => {
      const request = new Request(...asks);
      if (!request.url.startsWith(`${serverUrl}/`)) {
        return Promise.resolve(Response.json({ sub: "member", name: "Probe", title: "Site", elements: [] }));
      }
      const { promise, resolve } = Promise.withResolvers<unknown>();
      request.headers.set(kindHeader, ask(promise));
      const answer = send(request);
      resolve(answer);
      return answer;
    });
    const manifests = packs.map((pack) => ({ name: pack.name, cinatra: manifestOf(pack) }));
    await register(manifests);
    const { readConnectionKeyDeclarers, resolveCapabilityProviders, setConnectionOwnershipReaders } = await import("@/lib/extension-capabilities-registry");
    // A save asks which installed connector owns the key. The pinned manifests stand in for the install records.
    const records = manifests.map(({ name, cinatra }) =>
      ({ kind: cinatra?.kind, status: "active", packageName: name, connectorConnectionDeclaration: cinatra }));
    // One more connector owns a key that does not exist, so that the save request itself answers for that key.
    const noKey = "no-such-key";
    records.push({ kind: "connector", status: "active", packageName: "no-such-connector", connectorConnectionDeclaration: { connectionKeys: [noKey] } });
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
      read(id, fallback && typeof fallback === "object" && !Array.isArray(fallback) ? { ...fallback, loggingEnabled: false } : fallback));
    // Every read takes the row of its own request, never one that an earlier request left in the cache.
    globalThis.__cinatraConnectorConfigCache = Object.assign(new Map(), { get: () => undefined });

    const { requireNangoSystem } = await import("@/lib/nango-system");
    const system = requireNangoSystem();
    for (const key of new Set(manifests.flatMap(({ cinatra }) => cinatra?.connectionKeys ?? []))) {
      // The product's own reading: a declaration counts only in a connector.
      ownersOf.set(key, await readConnectionKeyDeclarers(key));
    }
    const save = async (key: string, providerConfigKey: string, scope: Save["scope"], kind: Kind): Promise<Attempt> => {
      const work: Work = { kind, rows: new Map(), calls: [], changes: [], asked: 0, open: new Set() };
      const request = new Request("https://app.example/api/nango/connections/save", {
        method: "POST",
        body: JSON.stringify({ connectorKey: key, providerConfigKey, connectionId, scope, siteUrl }),
      });
      const attempt = await current.running.run({ work }, async () => {
        const result = await system.handleNangoConnectionSaveRequest(request, { userId: "probe" });
        return {
          // The route answers with this status, and with 200 where there is none.
          status: result.status ?? 200,
          body: result.body as Attempt["body"],
          // A copy: what is written from here on is not seen, and is not booked on another request.
          ...structuredClone({ calls: work.calls, changes: work.changes }),
          records: system.listSavedNangoConnections(key as Parameters<typeof system.listSavedNangoConnections>[0]),
        };
      });
      // What goes on after the answer may still ask, and may ask again once it is answered.
      do {
        await Promise.all(work.open);
        await nextTurn();
      } while (work.open.size > 0);
      return { ...attempt, asked: work.asked };
    };
    const unknown = answerOf(await save(noKey, noKey, "app", "BASIC"));
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) continue;
      for (const scope of ["app", "user"] as const) {
        const attempts: Attempt[] = [];
        // A key's handler reads one kind of credential; which one is not this test's to know.
        for (const kind of Object.keys(credentials) as Kind[]) {
          attempts.push(await save(key, providerConfigKey, scope, kind));
          if (succeeded(attempts.at(-1)!)) break;
        }
        // The refusal of the key that does not exist, as it would read for this one.
        const refusal = unknown.replaceAll(noKey, key);
        const taken = attempts.some((attempt) => answerOf(attempt) !== refusal);
        saves.push({ key, scope, providerConfigKey, owners: ownersOf.get(key) ?? [], taken, attempts });
      }
    }
  }, 300_000);

  afterAll(() => {
    unsubscribe("http.client.request.created", onClientRequest);
    service.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const label = (save: Save) => `${save.key} ${save.scope}`;
  /** A key without an owner is a finding, but with only the required extensions on disk its connector is not there. */
  const ownerHere = (save: Save) => !requiredOnly || save.owners.length > 0;
  const accepted = () => saves.filter((save) => save.taken && ownerHere(save));
  const each = (list: Save[]) => list.flatMap((save) =>
    save.attempts.map((attempt, index) => ({ save, attempt, name: `${label(save)}, attempt ${index + 1}` })));

  it("finds one owner for every connect-flow key", () => {
    for (const save of saves.filter(ownerHere)) expect.soft(save.owners, label(save)).toHaveLength(1);
  });

  it("answers every request with a status that agrees with its body", () => {
    for (const { attempt, name } of each(saves)) {
      const agrees = attempt.body.success === true ? isSuccess(attempt.status) : attempt.status >= 400;
      expect.soft(agrees, `${name}: ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(true);
    }
  });

  it("asks neither the connection service nor a handler before it refuses a key that the save request does not take", () => {
    const refused = each(saves.filter((save) => !save.taken));
    for (const { attempt, name } of refused) {
      expect.soft(succeeded(attempt), name).toBe(false);
      expect.soft(attempt.asked, name).toBe(0);
      expect.soft(attempt.calls, name).toEqual([]);
    }
  });

  it("accepts every other save with one of the kinds of credential, and has one record of it", () => {
    // The required extensions alone may hold no connector with such a key.
    expect(accepted().length > 0 || requiredOnly).toBe(true);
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

  /** The successful request of every accepted save. */
  const done = () => accepted().flatMap((save) => save.attempts.filter(succeeded).map((attempt) => ({ save, attempt })));

  it("has at most one handler call say that it took a save, one of the key's owner, and hands on the requested scope", () => {
    for (const { save, attempt } of done()) {
      const took = attempt.calls.filter((call) => call.handled === true).map((call) => call.packageName);
      expect.soft([[], save.owners], label(save)).toContainEqual(took);
      for (const call of attempt.calls) expect.soft(call.scope, label(save)).toBe(save.scope);
    }
  });

  it("has a handler call change no row of a key of another connector, and of the saved key only when it says that it took the save", () => {
    for (const { save, attempt } of done()) {
      const others = [...ownersOf].filter(([, owners]) => owners.length > 0 && !owners.some((owner) => save.owners.includes(owner)))
        .map(([key]) => key);
      for (const { key, prefix, by } of attempt.changes.filter((change) => change.by)) {
        const hits = (row: string) => (prefix ? row.startsWith(key) : row === key);
        const name = `${label(save)}: ${by!.packageName} changes ${key}${prefix ? "*" : ""}`;
        expect.soft(others.filter((other) => hits(rowOf(other))), name).toEqual([]);
        if (hits(rowOf(save.key))) expect.soft(by!.handled, name).toBe(true);
      }
    }
  });
});
