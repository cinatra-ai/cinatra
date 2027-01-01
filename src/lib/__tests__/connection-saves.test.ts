// A plain save of a connection, through the connection service's own save (cinatra#7378), with core and the
// pinned extensions loaded. Three claims: a key of the connect flow can be saved by the requests that the screens
// send, with a connection that has only the fields of one kind of credential; such a save leaves the saved
// connections of the other keys as they were; and a key that does not exist is refused and stores nothing.
// Three more are about the save handlers that the connectors register: core registers none, and each of them takes
// the shared save of a key of its own; it is handed that save as it was asked for; and a refused key asks neither the
// connection service, nor any other address, nor a handler. And while a handler is called, no row of another
// connector's key changes. And outside such a call, up to a moment after the answer, a save changes only the row of
// all saved connections and the rows that are written down for a hook of its connector.
// Two more are about what a save leaves: an entry that an earlier shared save made, and what there is after a failed one.
// A key of the connect flow is one with `usesConnectUI` in the connection service's own definitions; the save
// request refuses every other one, whatever a screen says. One of them that the request answers as it does a key
// that does not exist is left out: its connector saves in a way of its own. No key of the table below
// may be lost by either rule. What a save stored is read by core's own reader of the saved connections.
// Everything outside is stood in by what the real one answers: the metadata table, the connection service, and
// the services that a save asks about the account. An address that none of them has gets their 404.
// In the run with only the required extensions on disk, the keys of the connectors that are there are judged;
// everywhere else a missing one fails the test, or skips it where the extensions are not required.
// red-first-pin: has save handlers of connectors only, and each takes a shared save of a key that its own package alone declares
// red-first-pin: hands a handler the save as it was asked for, once
// red-first-pin: asks nothing of a service or of a handler for a refused key
// red-first-pin: changes no row of another connector's key while a handler is called
// red-first-pin: changes outside a handler's call only the rows written down here, up to a moment after the answer
// red-first-pin: keeps the earlier entry of a shared save whole when another one is stored beside it
// red-first-pin: leaves of a failed save no more than its connection record
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer, NangoConnectionMaterializerInput } from "@cinatra-ai/sdk-extensions";
import { NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { POLICY_VERSION } from "@/lib/authz/actor-context";
import { readStoredConnectionRecords } from "@/lib/connection-use-gate";
import type { requireNangoSystem as RequireSystem } from "@/lib/nango-system";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../../scripts/audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

/**
 * The metadata table: each row as the text that is stored, every key that was written or deleted, and of these the
 * ones that were changed while no save handler was called.
 */
const table = vi.hoisted(() => {
  const made = {
    rows: new Map<string, string>(), changes: [] as string[], outsideHandlers: [] as string[], handlersCalled: 0,
    note: (key: string) => {
      made.changes.push(key);
      if (made.handlersCalled === 0) made.outsideHandlers.push(key);
    },
  };
  return made;
});

// The tests get a stub in place of this module, with a store of its own that nothing here would see.
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/database-metadata")>();
  const openAi = await import("@/lib/connector-config-secret-fields");
  const { rows, note } = table;
  const write = (key: string, text: string) => {
    note(key);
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
      note(key);
      rows.delete(key);
    },
    deleteMetadataByPrefixInternal: (prefix: string) => {
      note(`${prefix}*`);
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
  TWO_STEP: { type: "TWO_STEP", token, expires_at: "2099-01-01T00:00:00.000Z", raw: { access_token: token }, client_id: "probe", client_secret: "probe" },
};
type Kind = keyof typeof credentials;
const kinds = Object.keys(credentials) as Kind[];
/** The kind of the connection that the connection service has now. */
let kind: Kind = "BASIC";
/** The provider key under which it has that connection. */
let provider = "";
/** The person who saves. No stand-in gives this id for anything but that person. */
const person = "person-who-saves";
/**
 * The keys that the connect flow saves today, each with its provider key, the kind of credential that its connection
 * has, the name that the connection service has for the service behind it, and the one that answers with a profile of the account. Written out here, because the connection service,
 * whose definitions and answers would say the same, is what this test judges. One key of today is not in the table:
 * it is saved as a later one would be, with the kind that works and under the provider key of those definitions.
 * `handled` names the scopes in which a save goes through a save handler today; in the other one it does not.
 * `hookRows` names, for each scope, the rows that a hook of the connector may change once the connection is saved.
 * `several` says that the workspace may have more than one connection of the key.
 */
const savedToday: Record<string, { providerConfigKey: string; kind: Kind; provider: string; account?: "google" | "linkedIn"; handled?: Array<"app" | "user">; hookRows?: { app?: string[]; user?: string[] }; several?: boolean }> = {
  apollo: { providerConfigKey: "cinatra-apollo", kind: "API_KEY", provider: "apollo" },
  github: { providerConfigKey: "cinatra-github", kind: "OAUTH2", provider: "github" },
  gmail: { providerConfigKey: "cinatra-gmail", kind: "OAUTH2", provider: "google-mail", account: "google", hookRows: { user: [`connector_config:gmail_user:${person}`] } },
  googleCalendar: { providerConfigKey: "cinatra-google-calendar", kind: "OAUTH2", provider: "google-calendar", account: "google" },
  googleOAuth: { providerConfigKey: "cinatra-google-oauth", kind: "OAUTH2", provider: "google", account: "google" },
  linkedin: { providerConfigKey: "cinatra-linkedin", kind: "OAUTH2", provider: "linkedin", account: "linkedIn", handled: ["app"], several: true },
  openai: { providerConfigKey: "cinatra-openai", kind: "API_KEY", provider: "openai" },
  wordpress: { providerConfigKey: "cinatra-wordpress", kind: "BASIC", provider: "private-api-basic", handled: ["app", "user"], several: true },
  youtube: { providerConfigKey: "cinatra-youtube", kind: "OAUTH2", provider: "youtube", account: "google" },
};
/** The kind of credential of a key, and every kind for one that is not in the table. */
const kindsOf = (key: string) => (savedToday[key] ? [savedToday[key].kind] : kinds);
/** The key of the connection that the connection service has now, when it is one of the table. */
const savedNow = () => Object.values(savedToday).find((saved) => saved.providerConfigKey === provider);
/** Whose account that connection is. */
const account = () => savedNow()?.account;

const noKey = "no-such-key";
/** Whether the person who saves manages the connectors. */
let isManager = true;
/** The id of the connection that the connection service has now. */
let connectionId = "saved-connection";
const secretKey = "probe-secret";
/** The address of a site that does not stand at the root of its host. */
const firstSite = "https://site.example/blog";
/** The site that is connected now; every one answers alike. */
let siteUrl = firstSite;
/** The LinkedIn member whose account is connected now. */
let member = "member";
/** Whether the connection service has the connection, and whether the account's own service takes its credentials. */
let connectionIsThere = true;
let accountIsTaken = true;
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
type Body = Connected & { scope?: "app" | "user"; siteUrl?: string };
/** What these screens send, and the same for a personal connection where none of them does. */
const bodiesOf = (from: Screen[], made: Connected): Body[] => {
  const bodies: Body[] = from.map((screen) => screens[screen].body(made));
  return bodies.some(({ scope }) => scope === "user") ? bodies : [...bodies, { ...bodies[0]!, scope: "user" }];
};
const root = join(__dirname, "../../..");
const pinned: Array<{ name: string; sha: string }> = pinnedPacks(root);
const missing = pinnedExtensionsNotOnDisk(root, pinned.map((pack) => pack.name));
const requiredOnly = requiredOnlyTree();
const incomplete = missing.length > 0 && !requiredOnly;

/** Every request that was sent, to the connection service or to another address. */
const requests: string[] = [];
type HandlerCall = { packageName: string; input: NangoConnectionMaterializerInput; handled: boolean; changes: string[] };
/** Every call of a save handler, with the rows that were written or deleted from its start to its end. */
const handlerCalls: HandlerCall[] = [];
/** Whether the made-up handlers take a save. */
let madeUpHandlersTake = false;

/** For which key and in which scope the connect flow made the connection that the connection service has now. */
let madeFor: { connectorKey: string; scope: "app" | "user" } = { connectorKey: "", scope: "app" };
/** What the connect flow tells the connection service of who connects: for the workspace nobody in person. */
const connectedBy = () => {
  const tags = { connector_key: madeFor.connectorKey, app: "cinatra", scope: madeFor.scope };
  return madeFor.scope === "user"
    ? { end_user: { id: `cinatra-user:${person}`, display_name: "Probe", email: "probe@example.org", tags: null, organization: null }, tags: { ...tags, user_id: person } }
    : { end_user: { id: "cinatra-local-user", display_name: "Cinatra User", email: null, tags: null, organization: null }, tags };
};

/** The connection service: the connection, and what the account's own service says of it through the proxy. */
const service = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url!, "http://localhost");
  requests.push(`${request.method} ${pathname}`);
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.headers.authorization !== `Bearer ${secretKey}`) {
    return answer(401, { error: { code: "unknown_account", message: "Unauthorized" } });
  }
  if (request.method !== "GET") return answer(404, { error: { code: "not_found", message: "Not found" } });
  if (connectionIsThere && pathname === `/connections/${connectionId}` && searchParams.get("provider_config_key") === provider) {
    const at = "2026-01-01T00:00:00.000Z";
    return answer(200, {
      id: 1, connection_id: connectionId, provider_config_key: provider, provider: savedNow()?.provider ?? provider.replace(/^cinatra-|-oauth$/g, ""),
      connection_config: {}, metadata: null, errors: [], created_at: at, updated_at: at, last_fetched_at: at,
      ...connectedBy(),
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
  ["https://api.linkedin.com/v2/userinfo", [bearer, { get sub() { return member; }, name: "Probe", given_name: "Probe", family_name: "Member" }]],
  // The connect flow does not ask for the right to read organizations.
  ["https://api.linkedin.com/v2/organizationAcls", [bearer, { status: 403, code: "ACCESS_DENIED", message: "Not enough permissions" }, 403]],
  // Google's own address for the addresses that a mailbox can send from.
  ["https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs", [bearer, { sendAs: [{ sendAsEmail: "account@example.org", displayName: "", isPrimary: true, isDefault: true }] }]],
  [`${firstSite}/wp-json/wp/v2/users/me`, [basic, { id: 1, name: "Probe", slug: "probe" }]],
  [`${firstSite}/wp-json/wp/v2/settings`, [basic, { title: "Site" }]],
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
  /** The packages that had a save handler before the extensions were loaded, and those that had one afterwards. */
  let handlersOfCore: string[] = [];
  let handlersOfConnectors: string[] = [];
  /** The keys that the save refuses, each with the provider key of its definition. */
  const refusedKeys: Array<{ key: string; providerConfigKey: string }> = [{ key: noKey, providerConfigKey: noKey }];
  let declarersOf: (key: string) => Promise<string[]>;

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
      requests.push(`${request.method} ${origin}${pathname}`);
      let address = origin + pathname;
      const atSite = `${address}/`.startsWith(`${siteUrl}/`);
      if (atSite) {
        // The WordPress site, and only it, takes a road of its own below /wp-json or as the query `rest_route`.
        const below = address.slice(siteUrl.length);
        const road = /^(\/(index\.php)?)?$/.test(below) ? searchParams.get("rest_route") : /^\/wp-json(\/.*)$/.exec(below)?.[1];
        address = `${firstSite}/wp-json${road ?? ""}`;
      }
      const [authorization, body, status = 200] = (request.method === "GET" && outside.get(address)) || [];
      if (!authorization) return Response.json({ message: "Not found" }, { status: 404 });
      // LinkedIn and Gmail do not know the token of another service's account.
      const own = atSite || (origin === "https://gmail.googleapis.com" ? savedNow() === savedToday.gmail : account() === "linkedIn");
      return accountIsTaken && own && request.headers.get("authorization") === authorization
        ? Response.json(body, { status })
        : Response.json({ message: "Unauthorized" }, { status: 401 });
    });
    // The signed-in user who saves, with an active organization.
    vi.spyOn(await import("@/lib/auth-session"), "getActorContext").mockResolvedValue(
      { principalType: "HumanUser", principalId: person, organizationId: "probe-organization", authSource: "ui", policyVersion: POLICY_VERSION });

    // The address for a save asks who is signed in and keeps whose connection it is in tables that are not here.
    vi.spyOn(await import("@/lib/auth-session"), "getAuthSession").mockResolvedValue(
      { user: { id: person, role: "admin" }, session: {} } as never);
    vi.spyOn(await import("@/lib/connection-identity-seam"), "registerSavedConnectionIdentity").mockResolvedValue(undefined as never);
    vi.spyOn(await import("@cinatra-ai/extensions/connection-identity-store"), "readNangoConnectionByNaturalKey").mockResolvedValue(null);

    // Core's own registrations, as the server's start imports them, and then the extensions.
    const start = readFileSync(join(root, "src/instrumentation.node.ts"), "utf8");
    const modules = [...start.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)].map(([, name]) => name!);
    expect(modules).toContain("@/lib/register-host-connector-services");
    for (const name of modules) await import(/* @vite-ignore */ name);
    const { registerCapabilityProvider, resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
    const handlers = () => resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY);
    handlersOfCore = handlers().map(({ packageName }) => packageName);
    const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
    const loaded = await loadStaticBundleExtensions();
    expect(loaded.filter((result) => result.status === "failed")).toEqual([]);
    const registered = new Set(loaded.filter((result) => result.status === "registered").map((result) => result.packageName));

    handlersOfConnectors = handlers().map(({ packageName }) => packageName);
    /** Registers the handler of a package again, inside a frame that books each call. The object itself stays as it is. */
    const book = (packageName: string, impl: NangoConnectionMaterializer) =>
      registerCapabilityProvider(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, {
        packageName,
        impl: {
          materialize: async (input: NangoConnectionMaterializerInput) => {
            const call: HandlerCall = { packageName, input: { ...input }, handled: false, changes: [] };
            handlerCalls.push(call);
            const from = table.changes.length;
            table.handlersCalled += 1;
            try {
              const answer = await impl.materialize(input);
              call.handled = answer?.handled;
              return answer;
            } finally {
              table.handlersCalled -= 1;
              call.changes = table.changes.slice(from);
            }
          },
        },
      });
    for (const { packageName, impl } of handlers()) book(packageName, impl as NangoConnectionMaterializer);

    // The pinned manifests stand in for the install records. No connection has an owner yet.
    const { readConnectionKeyDeclarers, setConnectionOwnershipReaders } = await import("@/lib/extension-capabilities-registry");
    const records = pinned.filter((pack) => !missing.includes(pack.name)).map((pack) => ({ pack, cinatra: manifestOf(pack) }))
      .filter(({ cinatra }) => cinatra?.kind === "connector")
      .map(({ pack, cinatra }) => ({ kind: "connector", status: "active", packageName: pack.name, connectorConnectionDeclaration: cinatra }));
    // One more connector owns the key that does not exist, so that the save request itself answers for it.
    records.push({ kind: "connector", status: "active", packageName: "no-such-connector", connectorConnectionDeclaration: { connectionKeys: [noKey] } });
    setConnectionOwnershipReaders({ listConnectorRecords: async () => records, readConnectionIdentity: async () => null, mayManageConnector: async () => isManager });

    const { requireNangoSystem } = await import("@/lib/nango-system");
    system = requireNangoSystem();
    for (const key of Object.keys(savedToday)) if (!requiredOnly || (await readConnectionKeyDeclarers(key)).length > 0) due.push(key);
    for (const { key, providerConfigKey, usesConnectUI } of Object.values(system.connectorDefinitions)) {
      if (!usesConnectUI) {
        refusedKeys.push({ key, providerConfigKey });
        continue;
      }
      const owners = await readConnectionKeyDeclarers(key);
      // With only the required extensions on disk, the connector of a key may not be there.
      if (requiredOnly && owners.length === 0) continue;
      // The records say active for each pinned connector, so what was really loaded is asked here.
      expect(owners.length, `No pinned connector owns ${key}`).toBeGreaterThan(0);
      expect(owners.filter((owner) => !registered.has(owner)), `Connectors of ${key} that were not loaded`).toEqual([]);
      flowKeys.push({ key, providerConfigKey: savedToday[key]?.providerConfigKey ?? providerConfigKey });
    }
    declarersOf = readConnectionKeyDeclarers;
    // Where the owner of a key has no handler, a made-up one stands in, so that a question to it shows. It takes a save
    // only in the test of the refused keys; in every other one a save that needs it fails, as it does without a handler.
    for (const { key } of [...refusedKeys, ...flowKeys]) {
      for (const owner of await readConnectionKeyDeclarers(key)) {
        if (!handlers().some(({ packageName }) => packageName === owner)) book(owner, { materialize: async () => ({ handled: madeUpHandlersTake }) });
      }
    }
  }, 300_000);

  // A save starts with an empty table, and with nothing of an earlier one in the cache.
  const empty = () => {
    table.rows.clear();
    table.changes.length = 0;
    table.outsideHandlers.length = 0;
    requests.length = 0;
    handlerCalls.length = 0;
    globalThis.__cinatraConnectorConfigCache?.clear();
  };
  beforeEach(() => {
    connectionId = "saved-connection";
    [siteUrl, member, connectionIsThere, accountIsTaken] = [firstSite, "member", true, true];
    madeUpHandlersTake = false;
    empty();
  });

  afterAll(() => {
    service.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (logs) rmSync(logs, { recursive: true, force: true });
  });

  const save = (screen: Screen, connectorKey: string, providerConfigKey: string) =>
    send(screens[screen].body({ connectorKey, providerConfigKey, connectionId }), providerConfigKey);
  const send = (body: Body, providerConfigKey: string) => {
    provider = providerConfigKey;
    madeFor = { connectorKey: body.connectorKey, scope: body.scope ?? "app" };
    return system.handleNangoConnectionSaveRequest(saveRequest(body), { userId: person });
  };
  const saveRequest = (body: Body) =>
    new Request("https://app.example/api/nango/connections/save", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const succeeded = ({ status = 200, body }: Awaited<ReturnType<typeof save>>) => status >= 200 && status < 300 && body.success === true;

  /** The answers to one key from one screen: one for its own kind, or for each kind until a save succeeds when the key is not in the table. */
  const attempt = async (screen: Screen, key: string, providerConfigKey: string) => {
    const answers: string[] = [];
    let done = false;
    for (kind of kindsOf(key)) {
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
        const user = scope === "user" ? { userId: person } : {};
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

  it("has save handlers of connectors only, and each takes a shared save of a key that its own package alone declares", async () => {
    expect(handlersOfCore, "Save handlers that core registers").toEqual([]);
    const taking = new Set<string>();
    for (const { key, providerConfigKey } of flowKeys) {
      for (kind of kindsOf(key)) {
        empty();
        await save(screensOf(key)[0]!, key, providerConfigKey);
        for (const { packageName, handled } of handlerCalls) {
          expect(await declarersOf(key), key).toEqual([packageName]);
          if (handled) taking.add(packageName);
        }
      }
    }
    // One that is never asked, as a second one for the same key, takes no save.
    expect([...taking].sort()).toEqual([...handlersOfConnectors].sort());
  }, 120_000);

  it("hands a handler the save as it was asked for, once", async () => {
    for (const { key, providerConfigKey } of flowKeys) {
      const owner = (await declarersOf(key)).join(" and ");
      // A key that is not in the table is saved with each kind of credential, for the first one that works may not be its own.
      for (const body of bodiesOf(screensOf(key), { connectorKey: key, providerConfigKey, connectionId })) {
        const { scope = "app" } = body;
        for (kind of kindsOf(key)) {
          empty();
          const answer = await send(body, providerConfigKey);
          // The owner's handler, which took the save unless the save failed.
          const call = { packageName: owner, input: { ...body, scope, ...(scope === "user" ? { userId: person } : {}) }, handled: succeeded(answer), changes: expect.any(Array) };
          // A key without a handler today may get one later, so there one call is fine too. Two never are.
          const handled = savedToday[key]?.handled;
          const none = handled ? !handled.includes(scope) : handlerCalls.length === 0;
          expect(handlerCalls, `${key} ${scope}: ${JSON.stringify(answer)}`).toEqual(none ? [] : [call]);
          // What was asked is booked: a save that was let through has asked for its connection.
          if (succeeded(answer)) expect(requests, `${key} ${scope}`).toContain(`GET /connections/${connectionId}`);
          if (savedToday[key]) expect(succeeded(answer), `${key} ${scope}: ${JSON.stringify(answer)}`).toBe(true);
        }
      }
    }
  }, 120_000);

  it("changes no row of another connector's key while a handler is called", async () => {
    /** The rows that the saves of a key change, and of these the ones that change while its handler is called. */
    const changed = flowKeys.map(({ key }) => ({ key, bySave: new Set<string>(), byHandler: new Set<string>() }));
    // First each save alone from an empty table. Then every key once to fill the table, and once more beside all the others.
    for (const round of ["alone", "first", "beside"]) {
      for (const [at, { key, providerConfigKey }] of flowKeys.entries()) {
        for (const body of bodiesOf(screensOf(key), { connectorKey: key, providerConfigKey, connectionId })) {
          // A connection of the workspace is not saved as a personal one too, so each has an id of its own.
          connectionId = `connection-of-${key}-${body.scope ?? "app"}-${round}`;
          for (kind of kindsOf(key)) {
            if (round === "alone") empty();
            const [rows, calls] = [table.changes.length, handlerCalls.length];
            const answer = await send({ ...body, connectionId }, providerConfigKey);
            if (savedToday[key]) expect(succeeded(answer), `${connectionId}: ${JSON.stringify(answer)}`).toBe(true);
            for (const row of table.changes.slice(rows)) changed[at]!.bySave.add(row);
            for (const row of handlerCalls.slice(calls).flatMap((call) => call.changes)) changed[at]!.byHandler.add(row);
          }
        }
      }
    }
    // A deletion by prefix is noted with a star at its end.
    const meet = (one: string, other: string) =>
      one === other || (one.endsWith("*") && other.startsWith(one.slice(0, -1))) || (other.endsWith("*") && one.startsWith(other.slice(0, -1)));
    for (const { key, byHandler } of changed) {
      const owners = await declarersOf(key);
      const foreign: string[] = [];
      for (const other of new Set([...Object.keys(system.connectorDefinitions), ...flowKeys.map((flow) => flow.key)])) {
        // One connector may have several keys, and its handler may change the rows of each.
        if (other === key || (await declarersOf(other)).some((owner) => owners.includes(owner))) continue;
        foreign.push(`connector_config:${other}`, ...(changed.find((rows) => rows.key === other)?.bySave ?? []));
      }
      // Every key is judged. When a handler changes the row of another key, that key is reported too, though its own handler is fine.
      expect.soft([...byHandler].filter((row) => foreign.some((one) => meet(row, one))), `Rows of other connectors' keys, changed while the handler of ${key} is called`).toEqual([]);
    }
    // A handler of today stores what it is handed, so a row has to have been noted.
    expect(changed.some(({ byHandler }) => byHandler.size > 0)).toBe(handlersOfConnectors.length > 0);
  }, 120_000);

  it("changes outside a handler's call only the rows written down here, up to a moment after the answer", async () => {
    // The address that the screens call: it saves, notes whose connection it is, and calls the hooks of the connectors.
    const { POST } = await import("@/app/api/nango/connections/save/route");
    /** Waits until nothing was asked or changed for a moment, for what goes on after the answer. */
    const quiet = async () => {
      for (let seen = -1; seen !== requests.length + table.changes.length; ) {
        seen = requests.length + table.changes.length;
        await new Promise((done) => setTimeout(done, 50));
      }
    };
    const connections = "connector_config:nango_connections";
    // First each save alone from an empty table. Then every key once to fill the table, and once more beside all the others.
    for (const round of ["alone", "first", "beside"]) {
      for (const { key, providerConfigKey } of flowKeys) {
        for (const body of bodiesOf(screensOf(key), { connectorKey: key, providerConfigKey, connectionId })) {
          const scope = body.scope ?? "app";
          connectionId = `connection-of-${key}-${scope}-${round}`;
          for (kind of kindsOf(key)) {
            if (round === "alone") empty();
            const from = table.outsideHandlers.length;
            [provider, madeFor] = [providerConfigKey, { connectorKey: key, scope }];
            const response = await POST(saveRequest({ ...body, connectionId }));
            await quiet();
            const saved = `${connectionId} ${kind}: ${response.status} ${await response.text()}`;
            if (savedToday[key]) expect(response.status, saved).toBe(200);
            const rows = new Set(table.outsideHandlers.slice(from));
            // A save that succeeds writes the saved connections, so a change is known to be noted.
            if (response.ok) expect(rows.has(connections), saved).toBe(true);
            const fine = [connections, ...(savedToday[key]?.hookRows?.[scope] ?? [])];
            expect([...rows].filter((row) => !fine.includes(row)), saved).toEqual([]);
          }
        }
      }
    }
  }, 120_000);

  /** The entries of a stored row that name a connection in a field of their own. */
  const entriesOf = (row: string | undefined, id: string): object[] => {
    const found: object[] = [];
    const look = (value: unknown) => {
      if (typeof value !== "object" || value === null) return;
      if (!Array.isArray(value) && Object.values(value).includes(id)) found.push(value);
      Object.values(value).forEach(look);
    };
    look(JSON.parse(row ?? "null"));
    return found;
  };
  const savedOf = async (key: string) => ((await readStoredConnectionRecords())?.[key] ?? []) as object[];
  /** Another connection of the same key: of another site, and of another member. */
  const connectAnother = () => {
    [connectionId, siteUrl, member] = ["second", "https://second.example", "other-member"];
  };
  /** What the first screen of a key sends for the connection that there is now. It saves for the workspace. */
  const sharedBody = (connectorKey: string, providerConfigKey: string) =>
    bodiesOf(screensOf(connectorKey), { connectorKey, providerConfigKey, connectionId })[0]!;

  it("keeps the earlier entry of a shared save whole when another one is stored beside it", async () => {
    for (const { key, providerConfigKey } of flowKeys) {
      const today = savedToday[key];
      for (kind of kindsOf(key)) {
        empty();
        [connectionId, siteUrl, member] = ["first", firstSite, "member"];
        const first = await send(sharedBody(key, providerConfigKey), providerConfigKey);
        const [earlier, rows] = [await savedOf(key), new Map(table.rows)];
        connectAnother();
        const second = await send(sharedBody(key, providerConfigKey), providerConfigKey);
        const both = `${key} ${kind}: ${JSON.stringify([first, second])}`;
        if (today) expect([succeeded(first), succeeded(second)], both).toEqual([true, true]);
        if (!succeeded(first) || !succeeded(second)) continue;
        // The saved connections: beside each other where a key has several, and else the new one in place of the earlier one.
        const saved = await savedOf(key);
        expect(saved, both).toContainEqual(expect.objectContaining({ connectionId, connectorKey: key, scope: "app" }));
        const several = today ? today.several === true : saved.length > 1;
        expect(saved, both).toHaveLength(several ? 2 : 1);
        if (several) expect(saved, both).toContainEqual(earlier[0]);
        // The rows of the handler.
        const own = [...new Set(handlerCalls.flatMap((call) => call.changes))];
        if (today?.handled?.includes("app")) expect(own, both).not.toEqual([]);
        for (const row of own) {
          const before = entriesOf(rows.get(row), "first");
          expect(before, `${row} after the first save`).not.toEqual([]);
          const after = entriesOf(table.rows.get(row), "first");
          expect(after, `${row} after the second save`).toHaveLength(before.length);
          // An earlier entry may get a field more. None of its own is lost or changed.
          for (const entry of before) expect(after, `${row} after the second save`).toContainEqual(expect.objectContaining(entry));
          expect(entriesOf(table.rows.get(row), connectionId), `${row} after the second save`).not.toEqual([]);
        }
      }
    }
  }, 120_000);

  it("leaves of a failed save no more than its connection record", async () => {
    /** The table as it is before the save that fails: empty, or with an earlier connection of the same key. */
    const before = async (key: string, providerConfigKey: string, beside: boolean) => {
      empty();
      [connectionId, siteUrl, member] = ["first", firstSite, "member"];
      if (beside) await send(sharedBody(key, providerConfigKey), providerConfigKey);
      connectAnother();
      return { rows: new Map(table.rows), saved: await savedOf(key) };
    };
    for (const beside of [false, true]) {
      for (const { key, providerConfigKey } of flowKeys) {
        for (kind of kindsOf(key)) {
          // The connection service does not have the connection: nothing is stored, for the workspace or for the person.
          for (const { scope } of bodiesOf(screensOf(key), { connectorKey: key, providerConfigKey, connectionId })) {
            const { rows } = await before(key, providerConfigKey, beside);
            connectionIsThere = false;
            const answer = await send({ ...sharedBody(key, providerConfigKey), ...(scope ? { scope } : {}) }, providerConfigKey);
            connectionIsThere = true;
            expect(succeeded(answer), `${key} ${scope}: ${JSON.stringify(answer)}`).toBe(false);
            expect(table.rows, `${key} ${scope}: ${JSON.stringify(answer)}`).toEqual(rows);
          }
          if (!savedToday[key]?.handled?.includes("app")) continue;
          // The account's own service refuses the credentials, so the handler fails. By then the connection record is stored,
          // and today it stays; the earlier one stays whole beside it, and no other row changes.
          const { rows, saved } = await before(key, providerConfigKey, beside);
          accountIsTaken = false;
          const answer = await send(sharedBody(key, providerConfigKey), providerConfigKey);
          accountIsTaken = true;
          expect(succeeded(answer), `${key}: ${JSON.stringify(answer)}`).toBe(false);
          expect(handlerCalls.at(-1)?.input.connectionId, key).toBe(connectionId);
          const left = await savedOf(key);
          expect(left, key).toHaveLength(saved.length + 1);
          for (const one of [...saved, expect.objectContaining({ connectionId, connectorKey: key, scope: "app" })]) expect(left, key).toContainEqual(one);
          const others = (all: Map<string, string>) => [...all].filter(([row]) => row !== "connector_config:nango_connections");
          expect(others(table.rows), key).toEqual(others(rows));
        }
      }
    }
  }, 120_000);

  it("asks nothing of a service or of a handler for a refused key", async () => {
    madeUpHandlersTake = true;
    // Each refused key with its own provider key, the one that does not exist also with that of a connector, and each
    // key of the connect flow with the provider key of the next one.
    const refused = [
      ...refusedKeys,
      ...flowKeys.slice(0, 1).map(({ providerConfigKey }) => ({ key: noKey, providerConfigKey })),
      ...(flowKeys.length > 1 ? flowKeys.map(({ key }, at) => ({ key, providerConfigKey: flowKeys[(at + 1) % flowKeys.length]!.providerConfigKey })) : []),
    ];
    for (const { key, providerConfigKey } of refused) {
      const made = { connectorKey: key, providerConfigKey, connectionId };
      // The bodies of all screens, for a refused key has none of its own.
      for (const sent of [...bodiesOf(["card", "button"], made), ...bodiesOf(["siteCard"], made)]) {
        for (kind of kinds) {
          empty();
          const { status = 200, body } = await send(sent, providerConfigKey);
          expect([status >= 400, body.success === true], `${JSON.stringify(sent)}: ${JSON.stringify(body)}`).toEqual([true, false]);
          expect({ requests, handlerCalls, changes: table.changes }, JSON.stringify(sent)).toEqual({ requests: [], handlerCalls: [], changes: [] });
        }
      }
    }
  }, 120_000);

  it("the one connection of the installation is replaced by a manager only", async ({ skip }) => {
    const key = "github";
    skip(requiredOnly && !due.includes(key), "With only the required extensions on disk, its connector is not there.");
    const { providerConfigKey } = savedToday[key]!;
    kind = savedToday[key]!.kind;
    const ids = async () => ((await readStoredConnectionRecords())?.[key] as { connectionId: string }[]).map((saved) => saved.connectionId);
    try {
      // A manager saves it for the workspace, and then as a connection of their own.
      for (const [screen, manager, id, status, after] of [
        ["card", true, "first", 200, "first"], ["button", false, "second", 409, "first"],
        ["button", true, "third", 200, "third"], ["button", false, "fourth", 409, "third"], ["card", false, "fourth", 409, "third"],
      ] as const) {
        isManager = manager;
        connectionId = id;
        expect([(await save(screen, key, providerConfigKey)).status ?? 200, await ids()]).toEqual([status, [after]]);
      }
    } finally {
      isManager = true;
    }
  });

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
