// A plain save of a connection, through the connection service's own save (cinatra#7378), with core and the
// pinned extensions loaded. Three claims: a key of the connect flow can be saved by the requests that the screens
// send, with a connection that has only the fields of one kind of credential; such a save leaves the saved
// connections of the other keys as they were; and a key that does not exist is refused and stores nothing.
// Besides, one connector at most takes part in the save of a key (a save handler), and core never does.
// A key of the connect flow is one with `usesConnectUI` in the connection service's own definitions; the save
// request refuses every other one, whatever a screen says. One of them that the request answers as it does a key
// that does not exist is left out: its connector saves in a way of its own. No key of the table below
// may be lost by either rule. What a save stored is read by core's own reader of the saved connections.
// Everything outside is stood in by what the real one answers: the metadata table, the connection service, and
// the services that a save asks about the account. An address that none of them has gets their 404.
// In the run with only the required extensions on disk, the keys of the connectors that are there are judged;
// everywhere else a missing one fails the test, or skips it where the extensions are not required.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POLICY_VERSION } from "@/lib/authz/actor-context";
import { readStoredConnectionRecords } from "@/lib/connection-use-gate";
import type { requireNangoSystem as RequireSystem } from "@/lib/nango-system";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

/** The metadata table: each row as the text that is stored, and every key that was written or deleted. */
const table = vi.hoisted(() => ({ rows: new Map<string, string>(), changes: [] as string[] }));

// The tests get a stub in place of this module, with a store of its own that nothing here would see.
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/database-metadata")>();
  const openAi = await import("@/lib/connector-config-secret-fields");
  const { rows, changes } = table;
  const write = (key: string, text: string) => {
    changes.push(key);
    rows.set(key, text);
    return true;
  };
  const readRaw = (key: string) => rows.get(key) ?? null;
  const readValue = <T>(key: string, fallback: T): T => {
    const text = readRaw(key);
    return text ? original.safeParseJson(text, fallback) : fallback;
  };
  const insertIfAbsent = (key: string, value: unknown) => !rows.has(key) && write(key, JSON.stringify(value));
  const compareAndSwap = (key: string, next: string, expected: string) => readRaw(key) === expected && write(key, next);
  // The module's own OpenAI functions call the real ones beside them, so they are bound to these rows again.
  const port = { readValue, readRaw, insertIfAbsent, compareAndSwap };
  return {
    ...original,
    readUnsealedOpenAIConnectionRow: () => openAi.readUnsealedOpenAIConnectionRowVia(port),
    readRawOpenAIConnectionRow: () => openAi.readRawOpenAIConnectionRowVia(port),
    writeSealedOpenAIConnectionRow: (next: unknown, options?: { preserveExistingSecret?: boolean }) =>
      openAi.writeSealedOpenAIConnectionRowVia(port, next, options),
    upgradeLegacyOpenAIConnectionRow: () => openAi.upgradeLegacyOpenAIConnectionRowVia(port),
    readMetadataValueInternal: readValue,
    readRawMetadataStringInternal: readRaw,
    writeMetadataValueInternal: (key: string, value: unknown) => void write(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: insertIfAbsent,
    writeMetadataValueIfGuardTokenHeldInternal: (key: string, value: unknown, guard: string, token: string) =>
      JSON.parse(readRaw(guard) ?? "{}").token === token && write(key, JSON.stringify(value)),
    compareAndSwapMetadataValueInternal: compareAndSwap,
    deleteMetadataValueInternal: (key: string) => {
      changes.push(key);
      rows.delete(key);
    },
    deleteMetadataByPrefixInternal: (prefix: string) => {
      changes.push(`${prefix}*`);
      for (const key of [...rows.keys()].filter((row) => row.startsWith(prefix))) rows.delete(key);
    },
  };
});
// Every other statement fails, as it does without a database.
const refuseStatements = vi.hoisted(() => (): never => {
  throw new Error("There is no database in this test.");
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: refuseStatements,
}));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesAsync: async ({ queries: [query, ...more] }: { queries: Array<{ text: string; values?: unknown[] }> }) => {
    // Core's own reader of a stored record asks for one row of the metadata table.
    const { buildReadMetadataQuery } = await import("@/lib/drizzle-store");
    const { postgresSchema } = await import("@/lib/postgres-config");
    const key = String(query?.values?.[0]);
    if (more.length > 0 || query?.text !== buildReadMetadataQuery(postgresSchema, key).text) return refuseStatements();
    const value = table.rows.get(key);
    return [{ rows: value === undefined ? [] : [{ value }] }];
  },
}));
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

const token = "probe-token";
/** The credentials of a connection as the connection service answers them, one for each kind that the connect flow makes. */
const credentials = {
  BASIC: { type: "BASIC", username: "probe", password: "probe-password" },
  OAUTH2: { type: "OAUTH2", access_token: token, expires_at: "2099-01-01T00:00:00.000Z", raw: { access_token: token, token_type: "Bearer" } },
  API_KEY: { type: "API_KEY", apiKey: "probe-key" },
};
type Kind = keyof typeof credentials;
const kinds = Object.keys(credentials) as Kind[];
/** The kind of the connection that the connection service has now. */
let kind: Kind = "BASIC";
/** The provider key under which it has that connection. */
let provider = "";
/**
 * The keys that the connect flow saves today, each with its provider key, the kind of credential that its connection
 * has, and the service that answers with a profile of the account. Written out here, because the connection service,
 * whose definitions and answers would say the same, is what this test judges. One key of today is not in the table:
 * it is saved as a later one would be, with the kind that works and under the provider key of those definitions.
 */
const savedToday: Record<string, { providerConfigKey: string; kind: Kind; account?: "google" | "linkedIn" }> = {
  apollo: { providerConfigKey: "cinatra-apollo", kind: "API_KEY" },
  github: { providerConfigKey: "cinatra-github", kind: "OAUTH2" },
  gmail: { providerConfigKey: "cinatra-gmail", kind: "OAUTH2", account: "google" },
  googleCalendar: { providerConfigKey: "cinatra-google-calendar", kind: "OAUTH2", account: "google" },
  googleOAuth: { providerConfigKey: "cinatra-google-oauth", kind: "OAUTH2", account: "google" },
  linkedin: { providerConfigKey: "cinatra-linkedin", kind: "OAUTH2", account: "linkedIn" },
  openai: { providerConfigKey: "cinatra-openai", kind: "API_KEY" },
  wordpress: { providerConfigKey: "cinatra-wordpress", kind: "BASIC" },
  youtube: { providerConfigKey: "cinatra-youtube", kind: "OAUTH2", account: "google" },
};
/** Whose account the connection is that the connection service has now. */
const account = () => Object.values(savedToday).find((saved) => saved.providerConfigKey === provider)?.account;

const noKey = "no-such-key";
/** The id of the connection that the connection service has now. */
let connectionId = "saved-connection";
const secretKey = "probe-secret";
const siteUrl = "https://site.example";
type Connected = { connectorKey: string; providerConfigKey: string; connectionId: string };
/** What each screen sends when a connection was made, field by field, and the scope it is saved in. */
const screens = {
  // packages/sdk-ui/src/managed-api-card.tsx
  card: { scope: "app", body: (made: Connected) => ({ ...made }) },
  // packages/sdk-ui/src/user-connect-button.tsx
  button: { scope: "user", body: (made: Connected) => ({ ...made, scope: "user" }) },
  // The connect card of the WordPress connector, the one screen with a site address.
  siteCard: { scope: "app", body: (made: Connected) => ({ ...made, siteUrl }) },
} as const;
type Screen = keyof typeof screens;
const screensOf = (key: string): Screen[] => (key === "wordpress" ? ["siteCard"] : ["card", "button"]);
const root = join(__dirname, "../../..");
const pinned: Array<{ name: string; sha: string }> = pinnedPacks(root);
const missing = pinnedExtensionsNotOnDisk(root, pinned.map((pack) => pack.name));
const requiredOnly = requiredOnlyTree();
const incomplete = missing.length > 0 && !requiredOnly;

/** The connection service: the connection, and what the account's own service says of it through the proxy. */
const service = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url!, "http://localhost");
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.headers.authorization !== `Bearer ${secretKey}`) {
    return answer(401, { error: { code: "unknown_account", message: "Unauthorized" } });
  }
  if (request.method !== "GET") return answer(404, { error: { code: "not_found", message: "Not found" } });
  if (pathname === `/connections/${connectionId}` && searchParams.get("provider_config_key") === provider) {
    const at = "2026-01-01T00:00:00.000Z";
    return answer(200, {
      id: 1, connection_id: connectionId, provider_config_key: provider, provider: "probe",
      connection_config: {}, metadata: null, errors: [], tags: {}, created_at: at, updated_at: at, last_fetched_at: at,
      end_user: { id: "probe", display_name: "Probe", email: "probe@example.org", tags: null, organization: null },
      credentials: credentials[kind],
    });
  }
  const { "connection-id": connection, "provider-config-key": providerKey, "base-url-override": base } = request.headers;
  if (pathname === "/proxy/oauth2/v3/userinfo" && base === "https://www.googleapis.com" && connection === connectionId && providerKey === provider) {
    if (kind !== "OAUTH2" || account() !== "google") return answer(401, { error: "invalid_request", error_description: "Invalid Credentials" });
    // The connect flow asks only for the address, so there is no name.
    return answer(200, { sub: "1", email: "account@example.org", email_verified: true });
  }
  return answer(404, { error: { code: "not_found", message: "Not found" } });
});

/** The services that a save asks directly, by address without the query. Each takes only a GET with the credentials of its own accounts. */
const bearer = `Bearer ${token}`;
const basic = `Basic ${Buffer.from("probe:probe-password").toString("base64")}`;
const outside = new Map<string, [authorization: string, body: unknown, status?: number]>([
  ["https://api.linkedin.com/v2/userinfo", [bearer, { sub: "member", name: "Probe", given_name: "Probe", family_name: "Member" }]],
  // The connect flow does not ask for the right to read organizations.
  ["https://api.linkedin.com/v2/organizationAcls", [bearer, { status: 403, code: "ACCESS_DENIED", message: "Not enough permissions" }, 403]],
  [`${siteUrl}/wp-json/wp/v2/users/me`, [basic, { id: 1, name: "Probe", slug: "probe" }]],
  [`${siteUrl}/wp-json/wp/v2/settings`, [basic, { title: "Site" }]],
]);

type Manifest = { kind?: string; connectionKeys?: string[] };
/** The `cinatra` block of a pinned pack's package.json, read at its pinned commit. */
function manifestOf({ name, sha }: { name: string; sha: string }): Manifest | undefined {
  const { dir, rel } = packCheckout(root, name, sha);
  const file = "package.json";
  const entry = packFiles(dir, sha, rel).find((candidate: { rel: string }) => candidate.rel === file);
  return readPinnedJson(dir, sha, entry, `${name} ${file}`).cinatra;
}

describe.skipIf(incomplete && process.env.CINATRA_REQUIRE_EXTENSIONS !== "1")("a plain save of a connection", () => {
  type System = ReturnType<typeof RequireSystem>;
  let system: System;
  /** The keys of the connect flow that an installed connector owns. */
  const flowKeys: Array<{ key: string; providerConfigKey: string }> = [];
  /** The keys of `savedToday` whose connector is there. */
  const due: string[] = [];
  let logs = "";

  beforeAll(async () => {
    if (!requiredOnly) expect(missing, "Missing pinned extensions").toEqual([]);
    await new Promise<void>((done) => service.listen(0, "localhost", done));
    const serverUrl = `http://localhost:${(service.address() as AddressInfo).port}`;
    vi.stubEnv("NANGO_SECRET_KEY", secretKey);
    vi.stubEnv("NANGO_SERVER_URL", serverUrl);
    // The logs of a connector go below this folder.
    logs = mkdtempSync(join(tmpdir(), "connection-saves-"));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", logs);
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (...asked: Parameters<typeof fetch>) => {
      const request = new Request(...asked);
      if (request.url.startsWith(`${serverUrl}/`)) return send(request);
      const { origin, pathname, searchParams } = new URL(request.url);
      let address = origin + pathname;
      if (origin === siteUrl) {
        // The WordPress site, and only it, takes a road of its own below /wp-json or as the query `rest_route`.
        const road = /^\/(index\.php)?$/.test(pathname) ? searchParams.get("rest_route") : /^\/wp-json(\/.*)$/.exec(pathname)?.[1];
        address = `${origin}/wp-json${road ?? ""}`;
      }
      const [authorization, body, status = 200] = (request.method === "GET" && outside.get(address)) || [];
      if (!authorization) return Response.json({ message: "Not found" }, { status: 404 });
      // LinkedIn does not know the token of another service's account.
      const own = origin === siteUrl || account() === "linkedIn";
      return own && request.headers.get("authorization") === authorization
        ? Response.json(body, { status })
        : Response.json({ message: "Unauthorized" }, { status: 401 });
    });
    // The signed-in user who saves, with an active organization.
    vi.spyOn(await import("@/lib/auth-session"), "getActorContext").mockResolvedValue(
      { principalType: "HumanUser", principalId: "probe", organizationId: "probe-organization", authSource: "ui", policyVersion: POLICY_VERSION });

    // Core's own registrations, as the server's start imports them, and then the extensions.
    const start = readFileSync(join(root, "src/instrumentation.node.ts"), "utf8");
    const modules = [...start.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)].map(([, name]) => name!);
    expect(modules).toContain("@/lib/register-host-connector-services");
    for (const name of modules) await import(/* @vite-ignore */ name);
    const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
    const loaded = await loadStaticBundleExtensions();
    expect(loaded.filter((result) => result.status === "failed")).toEqual([]);
    const registered = new Set(loaded.filter((result) => result.status === "registered").map((result) => result.packageName));

    // The pinned manifests stand in for the install records. No connection has an owner yet.
    const { readConnectionKeyDeclarers, setConnectionOwnershipReaders } = await import("@/lib/extension-capabilities-registry");
    const records = pinned.filter((pack) => !missing.includes(pack.name)).map((pack) => ({ pack, cinatra: manifestOf(pack) }))
      .filter(({ cinatra }) => cinatra?.kind === "connector")
      .map(({ pack, cinatra }) => ({ kind: "connector", status: "active", packageName: pack.name, connectorConnectionDeclaration: cinatra }));
    // One more connector owns the key that does not exist, so that the save request itself answers for it.
    records.push({ kind: "connector", status: "active", packageName: "no-such-connector", connectorConnectionDeclaration: { connectionKeys: [noKey] } });
    setConnectionOwnershipReaders({ listConnectorRecords: async () => records, readConnectionIdentity: async () => null });

    const { requireNangoSystem } = await import("@/lib/nango-system");
    system = requireNangoSystem();
    for (const key of Object.keys(savedToday)) if (!requiredOnly || (await readConnectionKeyDeclarers(key)).length > 0) due.push(key);
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) continue;
      const owners = await readConnectionKeyDeclarers(key);
      // With only the required extensions on disk, the connector of a key may not be there.
      if (requiredOnly && owners.length === 0) continue;
      // The records say active for each pinned connector, so what was really loaded is asked here.
      expect(owners.length, `No pinned connector owns ${key}`).toBeGreaterThan(0);
      expect(owners.filter((owner) => !registered.has(owner)), `Connectors of ${key} that were not loaded`).toEqual([]);
      flowKeys.push({ key, providerConfigKey: savedToday[key]?.providerConfigKey ?? providerConfigKey });
    }
  }, 300_000);

  // A save starts with an empty table, and with nothing of an earlier one in the cache.
  const empty = () => {
    table.rows.clear();
    table.changes.length = 0;
    globalThis.__cinatraConnectorConfigCache?.clear();
  };
  beforeEach(() => {
    connectionId = "saved-connection";
    empty();
  });

  afterAll(() => {
    service.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (logs) rmSync(logs, { recursive: true, force: true });
  });

  const save = (screen: Screen, connectorKey: string, providerConfigKey: string) => {
    provider = providerConfigKey;
    return system.handleNangoConnectionSaveRequest(
      new Request("https://app.example/api/nango/connections/save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(screens[screen].body({ connectorKey, providerConfigKey, connectionId })),
      }),
      { userId: "probe" },
    );
  };

  const succeeded = ({ status = 200, body }: Awaited<ReturnType<typeof save>>) => status >= 200 && status < 300 && body.success === true;

  /** The answers to one key from one screen: one for its own kind, or for each kind until a save succeeds when the key is not in the table. */
  const attempt = async (screen: Screen, key: string, providerConfigKey: string) => {
    const answers: string[] = [];
    let done = false;
    for (kind of savedToday[key] ? [savedToday[key].kind] : kinds) {
      empty();
      const answer = await save(screen, key, providerConfigKey);
      answers.push(JSON.stringify(answer));
      done = succeeded(answer);
      if (done) break;
    }
    return { screen, answers, done };
  };

  it("works for every key of the connect flow, with only the fields of one kind of credential", async () => {
    const attempts = async (key: string, providerConfigKey: string, from: Screen[]) => {
      const all: Array<Awaited<ReturnType<typeof attempt>> & { saved: unknown }> = [];
      for (const screen of from) {
        const made = await attempt(screen, key, providerConfigKey);
        // Core itself reads what is stored, past the cache. The service that saved is not asked.
        all.push({ ...made, saved: made.done ? (await readStoredConnectionRecords())?.[key] : undefined });
      }
      return all;
    };
    const judged: string[] = [];
    for (const { key, providerConfigKey } of flowKeys) {
      const given = await attempts(key, providerConfigKey, screensOf(key));
      if (!savedToday[key]) {
        // Left out only when every answer, to each of its screens, is the one to the key that does not exist, as it would read for this one.
        const unknown = await attempts(noKey, noKey, screensOf(key));
        if (JSON.stringify(given) === JSON.stringify(unknown).replaceAll(noKey, key)) continue;
      }
      judged.push(key);
      for (const { screen, answers, saved } of given) {
        const { scope } = screens[screen];
        const user = scope === "user" ? { userId: "probe" } : {};
        expect.soft(saved, `${key} ${screen}: ${answers.join(" ")}`).toEqual(
          [expect.objectContaining({ connectorKey: key, connectionId, providerConfigKey, scope, ...user })]);
      }
    }
    expect(judged).toEqual(expect.arrayContaining(due));
  }, 120_000);

  it.each(["card", "button"] as const)("leaves the saved connections of the other keys as they were (%s)", async (chosen) => {
    // Which keys can be saved is settled first, each alone in an empty table. From then on each of them has to be saved.
    const able: Array<{ screen: Screen; key: string; providerConfigKey: string; kind: Kind }> = [];
    for (const { key, providerConfigKey } of flowKeys) {
      const screen = screensOf(key).find((one) => one === chosen) ?? screensOf(key)[0]!;
      if ((await attempt(screen, key, providerConfigKey)).done) able.push({ screen, key, providerConfigKey, kind });
    }
    expect(able.map(({ key }) => key)).toEqual(expect.arrayContaining(due));
    empty();
    /** The keys that have a saved connection, each with what is stored of it, but for this one. */
    const storedBeside = async (key: string) =>
      Object.fromEntries(Object.entries((await readStoredConnectionRecords()) ?? {}).filter(([other, saved]) => other !== key && Array.isArray(saved) && saved.length > 0));
    // Twice, so that each key is also saved when all the others are there. Each connection has an id of its own.
    for (const round of [1, 2]) {
      for (const one of able) {
        const { screen, key, providerConfigKey } = one;
        kind = one.kind;
        connectionId = `connection-of-${key}-${round}`;
        const others = await storedBeside(key);
        expect(Object.keys(others)).toHaveLength(round === 1 ? able.indexOf(one) : able.length - 1);
        const answer = await save(screen, key, providerConfigKey);
        expect(succeeded(answer), `${key}: ${JSON.stringify(answer)}`).toBe(true);
        expect((await readStoredConnectionRecords())?.[key], key).toContainEqual(expect.objectContaining({ connectorKey: key, connectionId, providerConfigKey }));
        expect(await storedBeside(key), `The other connections after the save of ${key}`).toEqual(others);
      }
    }
  }, 120_000);

  it("no key has more than one save handler, and core registers none", async () => {
    const { resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
    const handlers = resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY);
    expect(handlers.map(({ packageName }) => packageName).filter((name) => !pinned.some((pack) => pack.name === name))).toEqual([]);
    /** The handlers that took the key that is asked now. One that says yes has taken it; so has one that fails, at once or later, and one that stores something. */
    const takers = new Set<string>();
    for (const { packageName, impl } of handlers) {
      const handler = impl as NangoConnectionMaterializer;
      const own = handler.materialize;
      // Noted at every call, also at the ones that a save makes itself.
      vi.spyOn(handler, "materialize").mockImplementation(async (asked) => {
        const before = table.changes.length;
        let handled = true;
        try {
          const answer = await own.call(handler, asked);
          handled = answer.handled;
          return answer;
        } finally {
          if (handled || table.changes.length > before) takers.add(packageName);
        }
      });
    }
    const taken: string[] = [];
    const takenTwice: string[] = [];
    for (const { key, providerConfigKey } of Object.values(system.connectorDefinitions)) {
      takers.clear();
      for (const [screen, { scope, body }] of Object.entries(screens)) {
        for (const { impl } of handlers) {
          // The save stores the connection, and asks the handlers itself for some keys and scopes. Then each handler is asked for every one.
          empty();
          kind = savedToday[key]?.kind ?? "API_KEY";
          await save(screen as Screen, key, providerConfigKey);
          // What a save knows: what the screen sent, the scope, and the person only for a personal connection.
          const asked = { ...body({ connectorKey: key, providerConfigKey, connectionId }), scope, ...(scope === "user" ? { userId: "probe" } : {}) };
          await (impl as NangoConnectionMaterializer).materialize(asked).catch(() => undefined);
        }
      }
      // One handler for the key on all screens: not one for the workspace and another one for a person.
      if (takers.size > 1) takenTwice.push(`${key}: ${[...takers].join(" and ")}`);
      taken.push(...takers);
    }
    expect(takenTwice).toEqual([]);
    // Every handler that is there takes at least one key.
    expect([...new Set(taken)].sort()).toEqual([...new Set(handlers.map(({ packageName }) => packageName))].sort());
    if (!requiredOnly) expect(handlers).not.toEqual([]);
  }, 120_000);

  const refusals = (["card", "button"] as const).flatMap((screen) => kinds.map((given) => [screen, given] as const));
  it.each(refusals)("is refused for a key that does not exist, and stores nothing (%s, %s)", async (screen, given) => {
    kind = given;
    // Also with the provider key of a connector that exists, under which the service has the connection.
    const existing = flowKeys.slice(0, 1).map((flow) => flow.providerConfigKey);
    for (const providerConfigKey of [noKey, ...existing]) {
      const { status = 200, body } = await save(screen, noKey, providerConfigKey);
      expect(status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(body.success).not.toBe(true);
      expect(table.changes).toEqual([]);
    }
  });
});
