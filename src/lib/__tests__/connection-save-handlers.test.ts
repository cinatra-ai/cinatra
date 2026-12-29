// One save handler per connection key (cinatra#7378). A save is requested for
// every connect-flow key, shared and personal, through the connection service's
// own save, with core and the pinned extensions loaded and everything outside
// them stood in.
// A save is requested once per kind of credential until one succeeds, and each
// request is judged by its own answer, handler calls and log.
// Which keys are due is read from the product: the key lists of the two
// requests, the connector whose manifest owns the key, and whether that
// connector registers a handler. What such a key's row has to hold is written
// here, in SHARED_BINDING; the test fails when its keys differ from those.
// In the run with only the required extensions on disk, the keys of the
// connectors that are there are judged; everywhere else a missing one fails the
// test, or skips it where the extensions are not required.
// Not checked here: whether a personal save reaches its owner's handler, the
// other fields of the row, the service's records of other keys, keys saved
// without this request, webhooks and the hooks that run after a save.
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES, NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

/** One run of a handler. Two runs of the same handler are two calls. */
type Call = { packageName: string; scope: unknown; handled?: boolean };
/** One write or delete in the store of the connector rows, by the call that made it, or by no handler. */
type Change = { change: string; by?: Call };
/** One request of a save and what it left. Nothing is carried from one attempt to the next. */
type Attempt = {
  status: number;
  body: { success?: unknown };
  calls: Call[];
  /** What the request did, in order: "write <row>", "delete <row>", "evict <site>". */
  log: string[];
  /** Every change of a row, whichever connector's row it is. */
  changes: Change[];
  /** What the site's cached probe says after the request; `STALE` stood there before it. */
  verdict: string;
  /** The connection service's records of the key, and the key's own row. */
  records: unknown[];
  row: unknown;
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
const SERVICE_ROW = "nango_connections";
const siteUrl = "https://site.example";
const EARLIER = "earlier-connection";
/** The verdict from before the save, and the one that a new probe of the site gives. */
const STALE = "auth_error";
const FRESH = "registered";

/** For each key a handler takes on a shared save: the list of the key's row it writes, an entry that stands there before
 * the save, for another member or site, and what binds the new entry to the connection. */
const SHARED_BINDING: Record<string, {
  list: string;
  earlier: Record<string, string>;
  binding: (providerConfigKey: string) => Record<string, string>;
}> = {
  linkedin: {
    list: "accounts",
    earlier: { id: EARLIER, memberId: "earlier-member", name: "Earlier" },
    binding: () => ({ id: connectionId }),
  },
  wordpress: {
    list: "instances",
    earlier: { id: EARLIER, name: "Earlier", siteUrl: "https://earlier.example", username: "probe", applicationPassword: "probe" },
    binding: (providerConfigKey) => ({ connectionId, providerConfigKey }),
  },
};

const succeeded = (attempt: Attempt) => attempt.status === 200 && attempt.body.success === true;

/** What a store gives back: the value as it was written, never the writer's own object. */
const stored = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

type Manifest = { kind?: string; serverEntry?: string; connectionKeys?: string[] };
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
    let siteStatus = 200;
    vi.stubGlobal("fetch", async () =>
      Response.json({ sub: "member", name: "Probe", title: "Site", elements: [] }, { status: siteStatus }));
    vi.spyOn(await import("@/lib/extension-host-actor"), "resolveExtensionActorSummary").mockResolvedValue(null);
    await new Promise<void>((done) => service.listen(0, "localhost", done));
    const serverUrl = `http://localhost:${(service.address() as AddressInfo).port}`;
    const manifests = packs.map((pack) => ({ name: pack.name, cinatra: manifestOf(pack) }));
    await register(manifests);
    const { resolveCapabilityProviders, setConnectionOwnershipReaders } = await import("@/lib/extension-capabilities-registry");
    // A save asks which installed connector owns the key. The pinned manifests stand in for the install records.
    const records = manifests.flatMap(({ name, cinatra }) => cinatra?.kind === "connector"
      ? [{ kind: "connector", status: "active", packageName: name, connectorConnectionDeclaration: cinatra }]
      : []);
    setConnectionOwnershipReaders({
      listConnectorRecords: async () => records as never,
      readConnectionIdentity: async () => null,
    });

    const rows = new Map<string, unknown>();
    const [provider] = resolveCapabilityProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorConfig).filter((p) => p.packageName === "@cinatra-ai/host");
    const host = provider!.impl as Record<string, (...args: unknown[]) => unknown>;
    vi.spyOn(host, "resolveEnvOverrides").mockReturnValue({ secretKey: "probe", serverUrl });
    vi.spyOn(host, "read").mockImplementation((id, fallback) =>
      stored(rows.get(String(id))) ?? (fallback && typeof fallback === "object"
        ? { ...stored(fallback), loggingEnabled: false } : fallback));
    let log: string[] = [];
    let changes: Change[] = [];
    const inCall = new AsyncLocalStorage<Call>();
    const changed = (change: string) => {
      log.push(change);
      changes.push({ change, by: inCall.getStore() });
    };
    vi.spyOn(host, "write").mockImplementation((id, row) => {
      changed(`write ${String(id)}`);
      return rows.set(String(id), stored(row));
    });
    vi.spyOn(host, "delete").mockImplementation((id) => {
      changed(`delete ${String(id)}`);
      return rows.delete(String(id));
    });
    const [sites] = resolveCapabilityProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.wordpressMcp).filter((p) => p.packageName === "@cinatra-ai/host");
    const admin = sites!.impl as { devInvalidateProbeCache(url: string): void };
    const evict = admin.devInvalidateProbeCache.bind(admin);
    vi.spyOn(admin, "devInvalidateProbeCache").mockImplementation((url) => {
      log.push(`evict ${url}`);
      evict(url);
    });

    let calls: Call[] = [];
    for (const { packageName, impl } of resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY)) {
      registered.add(packageName);
      const handler = impl as NangoConnectionMaterializer;
      const materialize = handler.materialize.bind(handler);
      vi.spyOn(handler, "materialize").mockImplementation(async (input) => {
        const call: Call = { packageName, scope: input.scope };
        calls.push(call);
        const answer = await inCall.run(call, () => materialize(input));
        call.handled = answer?.handled;
        return answer;
      });
    }

    const { requireNangoSystem } = await import("@/lib/nango-system");
    const system = requireNangoSystem();
    saveKeys = await keysOf(system.handleNangoConnectionSaveRequest);
    sessionKeys = await keysOf(system.handleNangoConnectSessionRequest);
    const { invalidateWordPressMcpProbeCache, probeWordPressInstanceMcpAdapter } = await import("@/lib/wordpress-mcp-connection");
    const probe = () => probeWordPressInstanceMcpAdapter({ siteUrl, username: "probe", applicationPassword: "probe" });
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) continue;
      const owners = manifests.filter(({ cinatra }) => cinatra?.connectionKeys?.includes(key)).map(({ name }) => name);
      for (const scope of ["app", "user"] as const) {
        const attempts: Attempt[] = [];
        // A key's handler reads one kind of credential; which one is not this test's to know.
        for (const offered of ["BASIC", "OAUTH2"]) {
          kind = offered;
          rows.clear();
          // Every connector with a handler has saved a connection before. This save is to leave it there.
          for (const [saved, { list, earlier }] of Object.entries(SHARED_BINDING)) {
            rows.set(saved, { [list]: [earlier], loggingEnabled: false });
          }
          calls = [];
          log = [];
          // The site refused the last credential, and the real cache keeps that verdict. From here on it accepts.
          invalidateWordPressMcpProbeCache(siteUrl);
          siteStatus = 401;
          expect(await probe()).toBe(STALE);
          siteStatus = 200;
          expect(await probe()).toBe(STALE);
          changes = [];
          const request = new Request("https://app.example/api/nango/connections/save", {
            method: "POST",
            body: JSON.stringify({ connectorKey: key, providerConfigKey, connectionId, scope, siteUrl }),
          });
          const result = await system.handleNangoConnectionSaveRequest(request, { userId: "probe" });
          attempts.push({
            // The route answers with this status, and with 200 where there is none.
            status: result.status ?? 200,
            body: result.body as Attempt["body"],
            calls,
            log: [...log],
            changes: [...changes],
            verdict: await probe(),
            records: system.listSavedNangoConnections(key),
            row: stored(rows.get(key)),
          });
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
  /** The keys whose shared save a handler is to take. */
  const bound = () => Object.keys(SHARED_BINDING).filter((key) => !requiredOnly || saves.some((save) => save.key === key && ownerHere(save))).sort();
  const each = (list: Save[]) => list.flatMap((save) =>
    save.attempts.map((attempt, index) => ({ save, attempt, name: `${label(save)}, attempt ${index + 1}` })));

  it("finds one owner for every connect-flow key, and takes a save for every key a connection can be started for", () => {
    for (const save of saves.filter(ownerHere)) expect.soft(save.owners, label(save)).toHaveLength(1);
    expect(sessionKeys.length).toBeGreaterThan(0);
    expect(saveKeys).toEqual(expect.arrayContaining(sessionKeys));
    expect(saves.map((save) => save.key)).toEqual(expect.arrayContaining(sessionKeys));
  });

  it("answers every request with a status that agrees with its body", () => {
    for (const { attempt, name } of each(saves)) {
      const saved = attempt.body.success === true;
      if (saved) expect.soft(attempt.status, name).toBe(200);
      else expect.soft(attempt.status, name).toBeGreaterThanOrEqual(400);
    }
  });

  it("saves nothing and calls no handler for a key the request does not accept", () => {
    const refused = each(saves.filter((save) => !saveKeys.includes(save.key)));
    for (const { attempt, name } of refused) {
      expect.soft(succeeded(attempt), name).toBe(false);
      expect.soft(attempt.log, name).toEqual([]);
      expect.soft(attempt.calls, name).toEqual([]);
    }
  });

  it("accepts every other save", () => {
    expect(accepted().length).toBeGreaterThan(0);
    for (const save of accepted()) {
      const last = save.attempts.at(-1)!;
      expect.soft([last.status, last.body], label(save)).toEqual([200, expect.objectContaining({ success: true })]);
      expect.soft(last.records, label(save)).toEqual([expect.objectContaining({
        connectionId,
        providerConfigKey: save.providerConfigKey,
        scope: save.scope,
        ...(save.scope === "user" ? { userId: "probe" } : {}),
      })]);
    }
  });

  it("calls no handler for a key whose owner registers none", () => {
    const without = accepted().filter((save) => !ownerHandles(save));
    expect(without.length).toBeGreaterThan(0);
    for (const { attempt, name } of each(without)) expect.soft(attempt.calls, name).toEqual([]);
  });

  it("has the owner's handler take a shared save, once and alone, in the requested scope", () => {
    expect(shared().map((save) => save.key).sort()).toEqual(bound());
    for (const { save, attempt, name } of each(accepted().filter(ownerHandles))) {
      const took = attempt.calls.filter((call) => call.handled === true).map((call) => call.packageName);
      if (!succeeded(attempt)) expect.soft(took, name).toEqual([]);
      else if (save.scope === "app") expect.soft(took, name).toEqual(save.owners);
      // No manifest or list states whether a personal save is handed on. Where it is, the owner takes it, once.
      else expect.soft([[], save.owners], name).toContainEqual(took);
      for (const call of attempt.calls) expect.soft(call.scope, name).toBe(save.scope);
    }
  });

  it("changes no connector's row but the key's own, only on the successful request of a shared save, from the one call that takes it, and adds the connection there", () => {
    expect(shared().map((save) => save.key).sort()).toEqual(bound());
    for (const { save, attempt, name } of each(accepted())) {
      const outside = attempt.changes.filter(({ by }) => !by).map(({ change }) => change);
      expect.soft(outside.filter((change) => change !== `write ${SERVICE_ROW}`), name).toEqual([]);
      const inCalls = attempt.changes.filter(({ by }) => by);
      const target = SHARED_BINDING[save.key];
      if (save.scope !== "app" || !succeeded(attempt) || !target) {
        expect.soft(inCalls, name).toEqual([]);
        continue;
      }
      expect.soft(inCalls.map(({ change }) => change), name).toContain(`write ${save.key}`);
      const others = inCalls.filter(({ change }) => change !== `write ${save.key}` && change !== `delete ${save.key}`);
      expect.soft(others, name).toEqual([]);
      // A call that writes the row and then says it did not take the save is a second writer,
      // also when it is another run of the same handler.
      const took = attempt.calls.filter((call) => call.handled === true);
      expect.soft(took, name).toHaveLength(1);
      expect.soft(inCalls.filter(({ by }) => by !== took[0]), name).toEqual([]);
      expect.soft((attempt.row as Record<string, unknown> | undefined)?.[target.list], name).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: EARLIER }),
          expect.objectContaining(target.binding(save.providerConfigKey)),
        ]),
      );
    }
  });

  it("evicts the site's cached verdict after the row of a shared WordPress save is written", () => {
    const saved = shared().filter((save) => save.key === "wordpress");
    expect(saved).toHaveLength(bound().includes("wordpress") ? 1 : 0);
    for (const { attempts } of saved) {
      const { log, verdict } = attempts.at(-1)!;
      expect(log).toContain("write wordpress");
      expect(log.lastIndexOf(`evict ${siteUrl}`)).toBeGreaterThan(log.lastIndexOf("write wordpress"));
      expect(verdict).toBe(FRESH);
    }
  });
});
