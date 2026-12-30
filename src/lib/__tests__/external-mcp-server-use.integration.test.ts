import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm";
import * as identities from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import {
  buildRegisteredExternalMcpServerTools,
  buildSingleExternalMcpTool,
  deleteExternalMcpServer,
  externalMcpKeylessConnectionId,
  importExternalMcpApiKeyConnection,
  listExternalMcpServers,
  registerExternalMcpKeylessConnectionIdentity,
  upsertExternalMcpServer,
} from "@/lib/external-mcp-registry";
import { decideExternalMcpServerUse } from "@/lib/external-mcp-server-use";
import { fetchExternalMcpToolNames } from "../../../packages/agents/src/external-mcp-caller";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { POST } from "@/app/api/external-mcp/proxy/[serverId]/route";

/**
 * cinatra#7169: who may use a registered outside server through the proxy
 * route, as the server that an agent names, and in the list that is offered to
 * a model. Registrations, records of connections, memberships, sharing settings
 * and audit records are real rows; the session, the key store and the outside
 * server are supplied. The database is the suite's own (7169.global-setup.ts).
 */
const h = vi.hoisted(() => ({
  session: undefined as ActorContext | undefined,
  keys: new Map<string, string>(),
  contacts: [] as Array<{ url: string; authorization: string | null }>,
  sites: [] as string[],
  /** The role with which the projects of a person were read. */
  grantRoles: [] as Array<string | undefined>,
  /** Runs once, after a call was decided and before its key arrives. */
  beforeKey: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getActorContext: async () => h.session,
}));
vi.mock("@/lib/connector-client-providers", async (original) => ({
  ...(await original<object>()),
  listManagedExternalMcpEndpointUrls: () => h.sites,
}));
vi.mock("@cinatra-ai/mcp-server/credentials", async (original) => ({
  ...(await original<object>()),
  getMcpPublicBaseUrl: () => ({ publicBaseUrl: "https://app.example.test" }),
}));
vi.mock("@/lib/nango-system", async (original) => ({
  ...(await original<object>()),
  isNangoConfigured: () => true,
  ensureNangoIntegration: async () => undefined,
  importNangoConnection: async (input: { connectionId: string; credentials: { apiKey: string } }) => {
    h.keys.set(input.connectionId, input.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, id: string) => {
    const work = h.beforeKey;
    h.beforeKey = undefined;
    await work?.();
    return { apiKey: h.keys.get(id) };
  },
}));
vi.mock("@/lib/fetch-with-timeout", async (original) => ({
  ...(await original<object>()),
  fetchWithTimeout: async (url: string, init: RequestInit) => {
    h.contacts.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  },
}));

// What an agent is compiled with is read from the server itself. This one never lists a tool.
vi.mock("undici", async (original) => ({
  ...(await original<object>()),
  fetch: async (url: string | URL, init: RequestInit) => {
    h.contacts.push({ url: String(url), authorization: new Headers(init.headers).get("authorization") });
    return new Response(null, { status: 404 });
  },
}));

// The cache of one request, as the server has it: here it lasts for the whole file.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  cache: <A extends unknown[], R>(read: (...args: A) => R) => {
    const answers = new Map<string, R>();
    return (...args: A) => {
      const key = JSON.stringify(args);
      if (!answers.has(key)) answers.set(key, read(...args));
      return answers.get(key)!;
    };
  },
}));
vi.mock("@/lib/better-auth-db", async (original) => {
  const real = await original<typeof import("@/lib/better-auth-db")>();
  return {
    ...real,
    readProjectGrantsForUser: (...args: Parameters<typeof real.readProjectGrantsForUser>) => {
      h.grantRoles.push(args[2].orgRole);
      return real.readProjectGrantsForUser(...args);
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
if (!DB_URL && process.env.CINATRA_CONNECTION_USE_FOR_CALL_REALDB === "1") {
  throw new Error("SUPABASE_DB_URL is required for the connection-use real-database suite.");
}
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x7169";
const OWN = randomUUID();
const OTHER = randomUUID();
const OWNER = randomUUID();
const MEMBER = randomUUID();
const OUTSIDER = randomUUID();
/** A signed-in person whose session names the organization, but who is a member of the other one only by now. */
const FORMER = randomUUID();
let db: Client;

type Sharing = "organization" | "owner" | "no organization" | "no record";
type Registration = Parameters<typeof upsertExternalMcpServer>[0];

/** A registration as the set-up forms save it: global and without an organization. */
async function register(keyed: boolean, sharing: Sharing, over: Partial<Registration> = {}, owner = OWNER) {
  const id = over.id ?? randomUUID();
  const connectionId = keyed ? randomUUID() : externalMcpKeylessConnectionId(id);
  const identity = { ownerUserId: owner, organizationId: sharing === "no organization" ? null : OWN, seed: "workspace" as const };
  const key = randomUUID();
  if (sharing === "no record") {
    if (keyed) h.keys.set(connectionId, key);
  } else {
    if (keyed) await importExternalMcpApiKeyConnection(connectionId, key, identity);
    else await registerExternalMcpKeylessConnectionIdentity(connectionId, identity);
  }
  const record = await identities.readNangoConnectionByNaturalKey("externalMcp", connectionId);
  // A connection without an organization is shared here on purpose: that alone must not open it.
  const visibility: ["owner"] | ["workspace"] | null =
    sharing === "owner" ? ["owner"] : sharing === "no organization" ? ["workspace"] : null;
  if (visibility) {
    await writeExtensionAccessPolicy("connection", record!.id, {
      ...defaultAccessPolicyForKind("connection"),
      runListVisibility: visibility, runDataVisibility: visibility, runExecuteVisibility: visibility,
    });
  }
  const server: Registration = {
    id, label: id, serverUrl: `https://server.example.test/${randomUUID()}`,
    nangoConnectionId: keyed ? connectionId : null, scope: "global", orgId: null, userId: null,
    enabled: true, allowedTools: null, allowedCatalogTools: ["find"], ...over,
  };
  upsertExternalMcpServer(server);
  return { server, connectionId, recordId: record?.id, key: keyed ? key : null };
}

function signIn(principalId: string, over: Partial<ActorContext> = {}) {
  h.session = {
    principalType: "HumanUser", principalId, organizationId: principalId === OUTSIDER ? OTHER : OWN,
    orgRole: "member", authSource: "ui", policyVersion: "test", ...over,
  };
}

async function callThroughProxy(serverId: string) {
  h.contacts.length = 0;
  const response = await POST(
    new NextRequest(`https://app.example.test/api/external-mcp/proxy/${serverId}`, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "execute_tool", arguments: { toolName: "find" } },
      }),
    }),
    { params: Promise.resolve({ serverId }) },
  );
  return { status: response.status, body: await response.json(), contacts: [...h.contacts] };
}

/** Runs in the actor frame of `signIn`: the signed-in session itself does not count here. */
async function inFrame<T>(work: () => Promise<T>): Promise<T> {
  const frame = h.session!;
  h.session = undefined;
  try {
    return await withActorContext(frame, work);
  } finally {
    h.session = frame;
  }
}

/** The addresses and keys that were used to read the tool names an agent is compiled with. */
async function compileFor(userId: string, organizationId: string | null) {
  h.contacts.length = 0;
  expect(await fetchExternalMcpToolNames({ userId, organizationId })).toEqual([]);
  return [...new Set(h.contacts.map(({ url, authorization }) => `${url} ${authorization}`))];
}

type Call = Parameters<typeof buildSingleExternalMcpTool>[1];

/** The tool that an agent gets for a server it names, for the actor frame of `signIn` when no call is given. */
const nameServer = (idOrLabel: string, call?: Call) => inFrame(() => buildSingleExternalMcpTool(idOrLabel, call));

/** The tool for this server in the list that is offered to a model. */
const findInList = async (id: string, call?: Call) =>
  (await inFrame(() => buildRegisteredExternalMcpServerTools(call))).find((tool) => tool.serverLabel === `external-${id}`) ?? null;

/** The ways a model gets the tool for a server. */
type Offer = [way: string, offer: typeof nameServer];
const OFFERS: Offer[] = [["named by an agent", nameServer], ["in the list for a model", findInList]];
const forEachOffer = <Row extends unknown[]>(rows: Row[]) =>
  OFFERS.flatMap((offer) => rows.map((row): [...Offer, ...Row] => [...offer, ...row]));

/** The tool for a server that is contacted directly, with its key. */
const directly = (server: Registration, key: string | null) => ({
  type: "mcp", serverLabel: `external-${server.id}`, serverUrl: server.serverUrl, headers: { Authorization: `Bearer ${key}` },
});

/** Every record of the use of this server: by its registration, or by the record of its connection. */
async function records(serverId: string, recordId?: string) {
  const { rows } = await db.query(
    `SELECT decision, metadata->>'reason' AS reason FROM "${SCHEMA}".audit_events
      WHERE operation = 'use' AND resource_type = 'connection'
        AND (metadata->>'registrationId' = $1 OR resource_id = $2) ORDER BY created_at`,
    [serverId, recordId ?? ""],
  );
  return rows as Array<{ decision: string; reason: string | null }>;
}

/** Every record of a use of a connection by one person, allowed or refused. */
async function usesBy(person: string) {
  const { rows } = await db.query(
    `SELECT decision, run_id FROM "${SCHEMA}".audit_events
      WHERE operation = 'use' AND resource_type = 'connection' AND actor_principal_id = $1 ORDER BY created_at`, [person]);
  return rows.map((row) => [row.decision, row.run_id]);
}

/** The refusals of one person: the reason and the registration of each. */
async function refusalsOf(person: string) {
  const { rows } = await db.query(
    `SELECT metadata->>'reason' AS reason, metadata->>'registrationId' AS id FROM "${SCHEMA}".audit_events
      WHERE operation = 'use' AND decision = 'denied' AND actor_principal_id = $1 ORDER BY created_at`, [person]);
  return rows.map((row) => [row.reason, row.id]);
}

/** Another process changes the registrations: the list this process holds stays as it was. */
async function inAnotherProcess(work: () => unknown) {
  const slots = globalThis as unknown as Record<string, unknown>;
  const slot = "__cinatraExternalMcpServerCache";
  const held = slots[slot];
  await work();
  slots[slot] = held;
}

describe.skipIf(!DB_URL)("the proxy route uses a registered server for the person and the organization of the call", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query("SELECT current_database() AS name");
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    for (const organization of [OWN, OTHER]) {
      await db.query('INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())', [organization]);
    }
    const memberships = [[OWNER, OWN], [OWNER, OTHER], [MEMBER, OWN], [OUTSIDER, OTHER], [FORMER, OTHER]];
    for (const user of [OWNER, MEMBER, OUTSIDER, FORMER]) {
      await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [user, `${user}@example.test`]);
    }
    for (const [user, organization] of memberships) {
      await db.query(
        `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), 'member')`,
        [randomUUID(), organization, user],
      );
    }
  });

  afterAll(async () => {
    await db?.end();
  });

  type Case = [name: string, keyed: boolean, sharing: Sharing, who: string, refused: string | null, over?: Partial<Registration>, session?: Partial<ActorContext>];
  const cases: Case[] = [
    ["a member uses a key that is open to the organization", true, "organization", MEMBER, null],
    ["another organization does not", true, "organization", OUTSIDER, "cross_org"],
    ["the owner does not either when the call is for another organization of the owner", true, "organization", OWNER, "cross_org", {}, { organizationId: OTHER }],
    ["a person who left the organization does not", true, "organization", FORMER, "not_a_member"],
    ["a call without an organization does not", true, "organization", MEMBER, "no_person_or_organization", {}, { organizationId: undefined }],
    ["the owner uses a private key", true, "owner", OWNER, null],
    ["a colleague does not", true, "owner", MEMBER, "not_visible"],
    ["the platform administrator role adds nothing", true, "owner", MEMBER, "not_visible", {}, { platformRole: "platform_admin" }],
    ["nobody uses a key without a recorded owner", true, "no record", MEMBER, "no_recorded_owner"],
    ["the owner uses a connection without an organization", true, "no organization", OWNER, null],
    ["nobody else does, also when it is shared", true, "no organization", MEMBER, "not_visible"],
    ["a member uses a registration of the own organization", true, "organization", MEMBER, null, { scope: "org", orgId: OWN }],
    ["a server without a saved key names no connection: a member does not use it", false, "organization", MEMBER, "no_saved_connection"],
    ["a server without a saved key names no connection: its owner does not either", false, "owner", OWNER, "no_saved_connection"],
    ["a server that is switched off is used by nobody", true, "organization", OWNER, "switched_off", { enabled: false }],
    ["a person uses the own registration", true, "organization", OWNER, null, { scope: "user", userId: OWNER }],
    ["a colleague does not, also when its connection is open to the organization", true, "organization", MEMBER, "not_open_to_call", { scope: "user", userId: OWNER }],
    ["a registration of another organization is not open", true, "organization", MEMBER, "not_open_to_call", { scope: "org", orgId: OTHER }],
    ["a global registration that names another organization is not open", true, "organization", MEMBER, "not_open_to_call", { scope: "global", orgId: OTHER }],
    ["a registration for the workspace that names another organization is not open", true, "organization", MEMBER, "not_open_to_call", { scope: "workspace", orgId: OTHER }],
    ["a registration for the workspace that names the own organization is open", true, "organization", MEMBER, null, { scope: "workspace", orgId: OWN }],
    ["a registration for the workspace follows the record of its connection", true, "organization", MEMBER, null, { scope: "workspace" }],
  ];

  it.each(cases)("%s", async (_name, keyed, sharing, who, refused, over, session) => {
    const { server, recordId, key } = await register(keyed, sharing, over);
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const read = vi.spyOn(h.keys, "get");
    onTestFinished(() => read.mockRestore());
    signIn(who, session);
    const first = await callThroughProxy(server.id);
    if (refused === null) {
      expect(first).toMatchObject({
        status: 200, contacts: [{ url: server.serverUrl, authorization: key ? `Bearer ${key}` : null }],
      });
      expect(await records(server.id, recordId)).toEqual([{ decision: "allowed", reason: null }]);
      return;
    }
    const again = await callThroughProxy(server.id);
    for (const answer of [first, again]) {
      expect(answer).toMatchObject({ status: 403, body: { error: "forbidden", message: expect.any(String) }, contacts: [] });
    }
    expect(read).not.toHaveBeenCalled();
    // The refusal is the only record: nothing was recorded as allowed before the last question.
    expect(await records(server.id, recordId)).toEqual([{ decision: "denied", reason: refused }]);
  });

  it("decides on the connection that the registration names, not on one found by the id of the server", async () => {
    // Saved for one organization without a key, then for the other one with another address.
    const { server, connectionId, recordId } = await register(false, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const moved = { ...server, serverUrl: `${server.serverUrl}/moved` };
    upsertExternalMcpServer(moved);
    expect(await identities.readNangoConnectionByNaturalKey("externalMcp", connectionId)).toMatchObject({ id: recordId, organizationId: OWN });
    for (const who of [MEMBER, OWNER, OUTSIDER]) {
      signIn(who);
      expect(await callThroughProxy(server.id)).toMatchObject({ status: 403, contacts: [] });
    }
    const refused = { decision: "denied", reason: "no_saved_connection" };
    expect(await records(server.id, recordId)).toEqual([refused, refused, refused]);
    // Saved with a key, it names its connection: the organization of that one counts.
    const key = randomUUID();
    const saved = randomUUID();
    await importExternalMcpApiKeyConnection(saved, key, { ownerUserId: OUTSIDER, organizationId: OTHER, seed: "workspace" });
    upsertExternalMcpServer({ ...moved, nangoConnectionId: saved });
    signIn(MEMBER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 403, contacts: [] });
    signIn(OUTSIDER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 200, contacts: [{ url: moved.serverUrl, authorization: `Bearer ${key}` }] });
  });

  it.each(["team", "Global", "", "everyone"])("a registration with the scope %j is open to nobody", async (scope) => {
    const { server, recordId } = await register(true, "organization", { orgId: OWN });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    await db.query(`UPDATE "${SCHEMA}".external_mcp_servers SET scope = $2 WHERE id = $1`, [server.id, scope]);
    signIn(OWNER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 403, contacts: [] });
    expect(await records(server.id, recordId)).toEqual([{ decision: "denied", reason: "not_open_to_call" }]);
  });

  it.each(["deleted", "switched off", "moved", "replaced by a private one", "record retired"])(
    "decides on the stored registration, not on the held one: %s", async (event) => {
      const { server, recordId, key } = await register(true, "organization");
      onTestFinished(() => deleteExternalMcpServer(server.id));
      listExternalMcpServers();
      const moved = { ...server, serverUrl: `${server.serverUrl}/moved` };
      await inAnotherProcess(async () => {
        if (event === "deleted") deleteExternalMcpServer(server.id);
        if (event === "switched off") upsertExternalMcpServer({ ...server, enabled: false });
        if (event === "moved") upsertExternalMcpServer(moved);
        if (event === "record retired") await identities.softDeleteNangoConnection(recordId!);
        if (event === "replaced by a private one") await register(true, "owner", { id: server.id });
      });
      expect(listExternalMcpServers().find((row) => row.id === server.id)).toMatchObject(server);
      signIn(MEMBER);
      expect(await callThroughProxy(server.id)).toMatchObject(event === "moved"
        ? { status: 200, contacts: [{ url: moved.serverUrl, authorization: `Bearer ${key}` }] }
        : { status: 403, contacts: [] });
    });

  it.each([
    ["contacted directly", null], ["reached through the proxy route", ["find"]],
  ])("the tool names of an agent are read from a server only for the one who may use it: a server %s", async (_how, allowedCatalogTools) => {
    const { server, connectionId, key } = await register(true, "organization", { allowedCatalogTools });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const contact = [`${server.serverUrl} Bearer ${key}`];
    for (const [who, organizationId, open] of [
      [MEMBER, OWN, true], [OUTSIDER, OTHER, false], [FORMER, OWN, false], [MEMBER, null, false], [OWNER, OTHER, false],
    ] as const) {
      expect(await compileFor(who, organizationId), `${who} in ${organizationId}`).toEqual(open ? contact : []);
    }
    h.keys.delete(connectionId);
    expect(await compileFor(MEMBER, OWN), "without its saved key").toEqual([]);
    h.keys.set(connectionId, key!);
    expect(await compileFor(OWNER, OWN)).toEqual(contact);
    await inAnotherProcess(() => upsertExternalMcpServer({ ...server, scope: "user", userId: OWNER }));
    expect(await compileFor(OWNER, OWN), "registered for one person by now").toEqual([]);
  });

  it("the registrations are listed once for all servers of an agent, also when the kept list runs out meanwhile", async () => {
    const servers = [await register(true, "organization"), await register(true, "organization")];
    onTestFinished(() => servers.forEach(({ server }) => deleteExternalMcpServer(server.id)));
    const slots = globalThis as unknown as Record<string, unknown>;
    h.beforeKey = async () => { slots.__cinatraExternalMcpServerCache = null; };
    expect(await compileFor(MEMBER, OWN)).toEqual(servers.map(({ server, key }) => `${server.serverUrl} Bearer ${key}`));
    expect(slots.__cinatraExternalMcpServerCache, "listed again").toBeNull();
  });

  it("a list holds a server only while it is registered for the whole installation", async () => {
    const { server, key } = await register(true, "organization", { allowedCatalogTools: null });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(OWNER);
    expect(await findInList(server.id)).toMatchObject(directly(server, key));
    await inAnotherProcess(() => upsertExternalMcpServer({ ...server, scope: "user", userId: OWNER }));
    expect(await findInList(server.id)).toBeNull();
    // Its person still gets it by name.
    expect(await nameServer(server.id)).toMatchObject(directly(server, key));
  });

  it("a list takes the server registered for the whole installation, also beside a person's own one of the same name", async () => {
    const label = `shared-name-${randomUUID()}`;
    const own = await register(true, "organization", { allowedCatalogTools: null, scope: "user", userId: OWNER, label });
    onTestFinished(() => deleteExternalMcpServer(own.server.id));
    signIn(OWNER);
    const listed = (name: string) => inFrame(() => buildSingleExternalMcpTool(name, undefined, true));
    expect(await listed(label)).toBeNull();
    expect(await listed(own.server.id)).toBeNull();
    expect(await nameServer(label)).toMatchObject(directly(own.server, own.key));
    const forAll = await register(true, "organization", { allowedCatalogTools: null, label });
    onTestFinished(() => deleteExternalMcpServer(forAll.server.id));
    expect(await listed(label)).toMatchObject(directly(forAll.server, forAll.key));
  });

  it("a server whose saved key cannot be read is left out", async () => {
    const { server, connectionId, key } = await register(true, "organization", { allowedCatalogTools: null });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(MEMBER);
    expect(await nameServer(server.id)).toMatchObject(directly(server, key));
    h.keys.delete(connectionId);
    expect(await nameServer(server.id)).toBeNull();
    expect(await findInList(server.id)).toBeNull();
  });

  it("binds the key to the registration that was decided", async () => {
    const { server, key } = await register(true, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const decided = await decideExternalMcpServerUse(server.id, { userId: MEMBER, organizationId: OWN });
    await register(true, "owner", { id: server.id });
    expect(decided.server.serverUrl).toBe(server.serverUrl);
    expect(await decided.readKey()).toBe(key);
  });

  it.each(["disconnected", "disconnected and connected again by another organization"])(
    "refuses a call whose connection was %s before its key arrived", async (event) => {
      const { server, connectionId, recordId } = await register(true, "organization");
      onTestFinished(() => deleteExternalMcpServer(server.id));
      const otherKey = randomUUID();
      h.beforeKey = async () => {
        deleteExternalMcpServer(server.id);
        await identities.softDeleteNangoConnection(recordId!);
        if (event === "disconnected") return;
        await importExternalMcpApiKeyConnection(connectionId, otherKey, { ownerUserId: OUTSIDER, organizationId: OTHER, seed: "workspace" });
        upsertExternalMcpServer(server);
      };
      signIn(MEMBER);
      expect(await callThroughProxy(server.id)).toMatchObject({
        status: 403, body: { error: "forbidden", message: expect.stringContaining("changed during the call") }, contacts: [],
      });
      expect(h.beforeKey).toBeUndefined();
      expect(await records(server.id, recordId)).toEqual([
        { decision: "allowed", reason: null }, { decision: "denied", reason: "connection_changed" },
      ]);
      if (event === "disconnected") return;
      signIn(OUTSIDER);
      expect(await callThroughProxy(server.id)).toMatchObject({
        status: 200, contacts: [{ url: server.serverUrl, authorization: `Bearer ${otherKey}` }],
      });
    });

  it.each([
    ["an ordinary one", "-other", ""],
    ["a long one", "x".repeat(5_000), ""],
    ["one with a NUL", "\0", "\uFFFD"],
    ["a registered one and a NUL", "\0", ""],
    ["one with half a character", "\uD83D", "\uFFFD"],
  ])("refuses an unknown server with a record and an answer: the id is %s", async (_name, asked, registered) => {
    const start = randomUUID();
    // The registered server with the nearest id is not used in its place.
    const { server } = await register(true, "organization", { id: `${start}${registered}` });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(MEMBER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 200 });
    const person = randomUUID();
    signIn(person);
    expect(await callThroughProxy(`${start}${asked}`)).toMatchObject({
      status: 403, body: { error: "forbidden", message: expect.stringContaining("not registered") }, contacts: [],
    });
    expect(await refusalsOf(person)).toEqual([["not_registered", null]]);
  });

  it.each([
    ["another organization", "organization_id", OTHER],
    ["another owner", "owner_user_id", OUTSIDER],
    ["another connection id", "connection_id", randomUUID()],
    ["another connector", "connector_key", "another"],
    ["another package", "connector_package_id", "another"],
    ["another time of its making", "created_at", "2026-01-01T00:00:00Z"],
    ["the mark of a disconnect", "deleted_at", "2026-01-01T00:00:00Z"],
  ])("refuses a call whose record got %s before its key arrived", async (_name, column, value) => {
    const { server, recordId } = await register(true, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    h.beforeKey = async () => {
      await db.query(`UPDATE "${SCHEMA}".nango_connection SET ${column} = $2 WHERE id = $1`, [recordId, value]);
    };
    signIn(MEMBER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 403, contacts: [] });
    expect(h.beforeKey).toBeUndefined();
    expect((await records(server.id, recordId)).at(-1)).toEqual({ decision: "denied", reason: "connection_changed" });
  });

  it("does not take the record of another connector with the same connection id", async () => {
    const { server, recordId } = await register(true, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    await db.query(`UPDATE "${SCHEMA}".nango_connection SET connector_key = 'another' WHERE id = $1`, [recordId]);
    signIn(MEMBER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 403, contacts: [] });
    expect(await records(server.id)).toEqual([{ decision: "denied", reason: "no_recorded_owner" }]);
  });

  it.each([
    ["made in an organization", "owner", true, [["not_visible", null], ["cross_org", OTHER]]],
    ["without an organization", "no organization", false, [["not_visible", OWN], ["not_visible", OTHER]]],
  ] as const)("records a refusal once for each organization, and names the owner only inside the own one: a connection %s",
    async (_name, sharing, named, expected) => {
      const { server, recordId } = await register(true, sharing, {}, MEMBER);
      onTestFinished(() => deleteExternalMcpServer(server.id));
      const messages: string[] = [];
      for (const organizationId of [OWN, OWN, OTHER]) {
        signIn(OWNER, { organizationId });
        const { status, body } = await callThroughProxy(server.id);
        expect(status).toBe(403);
        messages.push(body.message);
      }
      expect(messages.map((message) => message.includes(MEMBER))).toEqual([named, named, false]);
      const { rows } = await db.query(
        `SELECT metadata->>'reason' AS reason, metadata->>'callOrganizationId' AS org FROM "${SCHEMA}".audit_events
          WHERE resource_id = $1 AND operation = 'use' ORDER BY created_at`, [recordId]);
      expect(rows.map((row) => [row.reason, row.org])).toEqual(expected);
    });

  it.each([
    ["an unknown server", false, "not_registered"],
    ["a connection of another organization", true, "cross_org"],
  ])("refuses the call also when the record of the refusal cannot be written: %s", async (_name, known, reason) => {
    const made = known ? await register(true, "organization") : null;
    const id = made?.server.id ?? randomUUID();
    onTestFinished(() => deleteExternalMcpServer(id));
    const table = `"${SCHEMA}".audit_events`;
    const person = known ? OUTSIDER : randomUUID();
    const reasons = async () => made
      ? (await records(id, made.recordId)).map((row) => row.reason)
      : (await refusalsOf(person)).map(([why]) => why);
    signIn(person);
    await db.query(`ALTER TABLE ${table} ADD CONSTRAINT no_refusals CHECK (decision <> 'denied') NOT VALID`);
    try {
      expect(await callThroughProxy(id)).toEqual({ status: 403, body: { error: "forbidden" }, contacts: [] });
    } finally {
      await db.query(`ALTER TABLE ${table} DROP CONSTRAINT no_refusals`);
    }
    expect(await reasons()).toEqual([]);
    // The failed one does not count as recorded: the next refusal has its record and its reason.
    expect(await callThroughProxy(id)).toMatchObject({ status: 403, body: { message: expect.any(String) }, contacts: [] });
    expect(await reasons()).toEqual([reason]);
  });

  it("refuses a call that is allowed when the record of its use cannot be written, before the key is read", async () => {
    const { server, recordId } = await register(true, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const table = `"${SCHEMA}".audit_events`;
    let keyReads = 0;
    h.beforeKey = async () => { keyReads += 1; };
    signIn(MEMBER);
    await db.query(`ALTER TABLE ${table} ADD CONSTRAINT no_uses CHECK (decision <> 'allowed') NOT VALID`);
    try {
      expect(await callThroughProxy(server.id)).toEqual({ status: 403, body: { error: "forbidden" }, contacts: [] });
    } finally {
      await db.query(`ALTER TABLE ${table} DROP CONSTRAINT no_uses`);
    }
    expect(keyReads).toBe(0);
    expect(await records(server.id, recordId)).toEqual([]);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 200 });
    expect(keyReads).toBe(1);
    expect(await records(server.id, recordId)).toEqual([{ decision: "allowed", reason: null }]);
  });

  it("reads the role of the person for this call, not the one that the request read before", async () => {
    const { server } = await register(true, "organization");
    const role = (value: string) => db.query('UPDATE public."member" SET role = $1 WHERE "userId" = $2 AND "organizationId" = $3', [value, MEMBER, OWN]);
    onTestFinished(async () => {
      deleteExternalMcpServer(server.id);
      await role("member");
    });
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    expect((await resolveActorGrantsForUserInOrg(MEMBER, OWN)).orgRole).toBe("member");
    await role("admin");
    expect((await resolveActorGrantsForUserInOrg(MEMBER, OWN)).orgRole).toBe("member");
    h.grantRoles.length = 0;
    signIn(MEMBER);
    expect(await callThroughProxy(server.id)).toMatchObject({ status: 200 });
    expect(h.grantRoles).toEqual(["org_admin"]);
  });

  it("records a refusal without a connection once for each reason, server and organization", async () => {
    const ids = [randomUUID(), randomUUID()];
    const person = randomUUID();
    const call = async (id: string, organizationId = OWN) => {
      signIn(person, { organizationId });
      expect(await callThroughProxy(id)).toMatchObject({ status: 403, contacts: [] });
    };
    // Servers that are not registered count as one.
    await call(ids[0]);
    await call(ids[1]);
    await call(ids[0], OTHER);
    const servers: Registration[] = [];
    for (const id of ids) servers.push((await register(false, "no record", { id, enabled: false })).server);
    onTestFinished(() => ids.forEach((id) => deleteExternalMcpServer(id)));
    await call(ids[0]);
    await call(ids[0]);
    await call(ids[1]);
    upsertExternalMcpServer({ ...servers[0], enabled: true });
    await call(ids[0]);
    expect(await refusalsOf(person)).toEqual([
      ["not_registered", null], ["not_registered", null],
      ["switched_off", ids[0]], ["switched_off", ids[1]], ["not_a_member", ids[0]],
    ]);
  });

  // -------------------------------------------------------------------------
  // The server that an agent names.
  // -------------------------------------------------------------------------

  const DIRECT = { allowedCatalogTools: null };

  // The list holds the registrations that are global and switched on, whoever asks.
  const isListed = (over?: Partial<Registration>) => (over?.scope ?? "global") === "global" && over?.enabled !== false;

  it.each(forEachOffer(cases))("a server %s: %3$s", async (_way, offer, _name, keyed, sharing, who, reason, over, session) => {
    const refused = offer === findInList && !isListed(over) ? "not listed" : reason;
    const { server, recordId, key } = await register(keyed, sharing, { ...DIRECT, ...over });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const read = vi.spyOn(h.keys, "get");
    onTestFinished(() => read.mockRestore());
    signIn(who, session);
    const tool = await offer(server.id);
    if (refused === null) {
      expect(tool).toMatchObject(directly(server, key));
      expect(await records(server.id, recordId)).toEqual([{ decision: "allowed", reason: null }]);
      return;
    }
    expect(tool).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(await records(server.id, recordId)).toEqual(refused === "not listed" ? [] : [{ decision: "denied", reason: refused }]);
  });

  it("the list for a model leaves out only the server whose use is refused", async () => {
    const made = [await register(true, "organization", DIRECT), await register(true, "owner", DIRECT), await register(true, "organization")];
    onTestFinished(() => made.forEach(({ server }) => deleteExternalMcpServer(server.id)));
    signIn(MEMBER);
    const labels = (await inFrame(() => buildRegisteredExternalMcpServerTools())).map((tool) => tool.serverLabel);
    expect(labels).toEqual([made[0], made[2]].map(({ server }) => `external-${server.id}`));
  });

  it.each([
    ["contacted directly", null], ["reached through the proxy route", ["find"]],
  ])("one unchanged registration gets the same decision in every place: a server %s", async (_how, allowedCatalogTools) => {
    const { server } = await register(true, "organization", { allowedCatalogTools });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    for (const [who, organizationId, open] of [
      [MEMBER, OWN, true], [OUTSIDER, OTHER, false], [FORMER, OWN, false], [MEMBER, null, false], [OWNER, OTHER, false],
    ] as const) {
      signIn(who, { organizationId: organizationId ?? undefined });
      expect((await callThroughProxy(server.id)).status, "the proxy route").toBe(open ? 200 : 403);
      for (const [way, offer] of OFFERS) expect((await offer(server.id)) !== null, way).toBe(open);
    }
  });

  const BRIDGE = { principalType: "ExternalA2AAgent", principalId: "bridge", organizationId: undefined, orgRole: undefined, authSource: "a2a" } as const;
  const RUN = randomUUID();
  type Caller = [name: string, frame: Partial<ActorContext>, call: Parameters<typeof buildSingleExternalMcpTool>[1], refused: string | null];
  const callers: Caller[] = [
    ["a run, for the person and the organization of the run", BRIDGE, { userId: MEMBER, organizationId: OWN, runId: RUN }, null],
    ["a run of a person of another organization", BRIDGE, { userId: OUTSIDER, organizationId: OTHER, runId: RUN }, "cross_org"],
    ["a run of a person who left", BRIDGE, { userId: FORMER, organizationId: OWN, runId: RUN }, "not_a_member"],
    ["a run without a person", BRIDGE, { userId: null, organizationId: OWN, runId: RUN }, "no_person_or_organization"],
    ["a run without an organization", BRIDGE, { userId: MEMBER, organizationId: null, runId: RUN }, "no_person_or_organization"],
    ["a run without a person in the frame of a member", {}, { userId: null, organizationId: OWN, runId: RUN }, "no_person_or_organization"],
    ["a frame that names nobody", BRIDGE, undefined, "no_person_or_organization"],
    ["a job that works for a member", { principalType: "InternalWorker", principalId: "job", runAsUserId: MEMBER, authSource: "worker" }, undefined, null],
    ["a job that works for nobody", { principalType: "InternalWorker", principalId: "job", authSource: "worker" }, undefined, "no_person_or_organization"],
  ];
  it.each(forEachOffer(callers))("a server %s is decided for the one who asks: %3$s", async (_way, offer, _name, frame, call, refused) => {
    const { server, recordId, key } = await register(true, "organization", DIRECT);
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(MEMBER, frame);
    const tool = await offer(server.id, call);
    if (refused === null) expect(tool).toMatchObject(directly(server, key));
    else expect(tool).toBeNull();
    expect(await records(server.id, recordId)).toEqual([{ decision: refused ? "denied" : "allowed", reason: refused }]);
    const { rows } = await db.query(
      `SELECT run_id FROM "${SCHEMA}".audit_events WHERE metadata->>'registrationId' = $1 OR resource_id = $2`, [server.id, recordId]);
    expect(rows).toEqual([{ run_id: call?.runId ?? null }]);
  });

  it("does not use the server that an agent names without an actor frame, also when a member is signed in", async () => {
    const { server, recordId } = await register(true, "organization", DIRECT);
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(MEMBER);
    expect(await buildSingleExternalMcpTool(server.id)).toBeNull();
    expect(await records(server.id, recordId)).toEqual([{ decision: "denied", reason: "no_person_or_organization" }]);
  });

  it("finds the server that an agent names by its label, and records nothing for a name that no server has", async () => {
    const label = `Server ${randomUUID()}`;
    const { server, key } = await register(true, "organization", { ...DIRECT, label });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    signIn(MEMBER);
    expect(await nameServer(label)).toMatchObject(directly(server, key));
    const person = randomUUID();
    signIn(person);
    expect(await nameServer(`${label} 2`)).toBeNull();
    expect(await usesBy(person)).toEqual([]);
  });

  it.each(["deleted", "switched off", "moved", "replaced by a private one", "given a list of catalog tools"])(
    "offers the server that an agent names as it is stored, not as it is held: %s", async (event) => {
      const { server, key } = await register(true, "organization", DIRECT);
      onTestFinished(() => deleteExternalMcpServer(server.id));
      listExternalMcpServers();
      const moved = { ...server, serverUrl: `${server.serverUrl}/moved`, allowedTools: ["find"] };
      await inAnotherProcess(async () => {
        if (event === "deleted") deleteExternalMcpServer(server.id);
        if (event === "switched off") upsertExternalMcpServer({ ...server, enabled: false });
        if (event === "moved") upsertExternalMcpServer(moved);
        if (event === "replaced by a private one") await register(true, "owner", { ...DIRECT, id: server.id });
        if (event === "given a list of catalog tools") upsertExternalMcpServer({ ...server, allowedCatalogTools: ["find"] });
      });
      signIn(MEMBER);
      const tool = await nameServer(server.id);
      if (event === "moved") expect(tool).toMatchObject({ ...directly(moved, key), allowedTools: ["find"] });
      else if (event === "given a list of catalog tools") {
        expect(tool).toMatchObject({ serverUrl: `https://app.example.test/api/external-mcp/proxy/${server.id}`, headers: undefined });
      } else expect(tool).toBeNull();
    });

  it.each(["refused by its connection", "refused before its connection is read"])("records the refusal of each run: %s", async (kind) => {
    const { server } = await register(true, "owner", { ...DIRECT, enabled: kind === "refused by its connection" });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const person = randomUUID();
    await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [person, `${person}@example.test`]);
    await db.query(
      `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), 'member')`,
      [randomUUID(), OWN, person],
    );
    signIn(person);
    const [first, second] = [randomUUID(), randomUUID()];
    for (const runId of [first, first, second, undefined]) {
      expect(await nameServer(server.id, { userId: person, organizationId: OWN, runId })).toBeNull();
    }
    // The same refusal of one run is recorded once within a minute.
    expect(await usesBy(person)).toEqual([["denied", first], ["denied", second], ["denied", null]]);
  });

  it("does not offer a renamed registration, with another address and connection, for its old label", async () => {
    const [label, renamed] = [`Old ${randomUUID()}`, `New ${randomUUID()}`];
    const { server: old } = await register(true, "organization", { ...DIRECT, label });
    onTestFinished(() => deleteExternalMcpServer(old.id));
    listExternalMcpServers();
    let other!: Awaited<ReturnType<typeof register>>;
    await inAnotherProcess(async () => {
      other = await register(true, "organization", { ...DIRECT, id: old.id, label: renamed });
    });
    signIn(MEMBER);
    expect(await nameServer(label)).toBeNull();
    // Its id still names it, and so does its new label once the list was read again.
    expect(await nameServer(old.id)).toMatchObject(directly(other.server, other.key));
    upsertExternalMcpServer(other.server); // this process reads the list again
    expect(await nameServer(renamed)).toMatchObject(directly(other.server, other.key));
    expect(await nameServer(label)).toBeNull();
  });

  it("gives a server with a list of catalog tools the address of the proxy route, without its key", async () => {
    const { server, recordId } = await register(true, "organization");
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const read = vi.spyOn(h.keys, "get");
    onTestFinished(() => read.mockRestore());
    signIn(MEMBER);
    expect(await nameServer(server.id)).toMatchObject({
      serverLabel: `external-${server.id}`, serverUrl: `https://app.example.test/api/external-mcp/proxy/${server.id}`, headers: undefined,
    });
    expect(read).not.toHaveBeenCalled();
    expect(await records(server.id, recordId)).toEqual([{ decision: "allowed", reason: null }]);
    signIn(OUTSIDER);
    expect(await nameServer(server.id)).toBeNull();
  });

  it.each(OFFERS)("the saved key stays with the proxy route: %s", async (_way, offer) => {
    const id = randomUUID();
    const serverUrl = `https://app.example.test/api/external-mcp/proxy/${id}`;
    await register(true, "organization", { id, serverUrl });
    onTestFinished(() => deleteExternalMcpServer(id));
    const read = vi.spyOn(h.keys, "get");
    onTestFinished(() => read.mockRestore());
    signIn(MEMBER);
    const tool = await offer(id);
    expect(tool).toMatchObject({ serverUrl, headers: undefined });
    expect(read).not.toHaveBeenCalled();
  });

  it("does not offer the server that an agent names when its connection was disconnected before its key arrived", async () => {
    const { server, recordId } = await register(true, "organization", DIRECT);
    onTestFinished(() => deleteExternalMcpServer(server.id));
    h.beforeKey = () => identities.softDeleteNangoConnection(recordId!).then(() => undefined);
    signIn(MEMBER);
    expect(await nameServer(server.id)).toBeNull();
    expect(h.beforeKey).toBeUndefined();
    expect(await records(server.id, recordId)).toEqual([
      { decision: "allowed", reason: null }, { decision: "denied", reason: "connection_changed" },
    ]);
  });

  it("says in the log which server is left out and who can give access", async () => {
    const { server } = await register(true, "owner", DIRECT);
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    signIn(MEMBER);
    expect(await nameServer(server.id)).toBeNull();
    expect(warn.mock.calls).toEqual([[expect.stringContaining(server.id), expect.stringContaining("can give access")]]);
  });

  // The last one: it reads the modules anew.
  it("keeps the rule about connected sites: the first call of a process switches such a registration off", async () => {
    const { server } = await register(true, "organization");
    onTestFinished(() => {
      h.sites = [];
      deleteExternalMcpServer(server.id);
      vi.resetModules();
    });
    h.sites = [server.serverUrl];
    (globalThis as unknown as Record<string, unknown>).__cinatraExternalMcpServerCache = undefined;
    vi.resetModules();
    const fresh = await import("@/lib/external-mcp-server-use");
    await expect(fresh.decideExternalMcpServerUse(server.id, { userId: MEMBER, organizationId: OWN }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await records(server.id)).toEqual([{ decision: "denied", reason: "switched_off" }]);
  });
});
