import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as identities from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import {
  deleteExternalMcpServer,
  externalMcpKeylessConnectionId,
  importExternalMcpApiKeyConnection,
  listExternalMcpServers,
  registerExternalMcpKeylessConnectionIdentity,
  upsertExternalMcpServer,
} from "@/lib/external-mcp-registry";
import { decideExternalMcpServerUse } from "@/lib/external-mcp-server-use";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { POST } from "@/app/api/external-mcp/proxy/[serverId]/route";

/**
 * cinatra#7169: who may use a registered outside server through the proxy
 * route. Registrations, records of connections, memberships, sharing settings
 * and audit records are real rows; the session, the key store and the outside
 * server are supplied. The database is the suite's own (7169.global-setup.ts).
 */
const h = vi.hoisted(() => ({
  session: undefined as ActorContext | undefined,
  keys: new Map<string, string>(),
  contacts: [] as Array<{ url: string; authorization: string | null }>,
  sites: [] as string[],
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

  it("refuses an unknown server and keeps a long id short in the record", async () => {
    const id = randomUUID() + "x".repeat(200);
    signIn(MEMBER);
    expect(await callThroughProxy(id)).toMatchObject({ status: 403, contacts: [] });
    expect(await records(id.slice(0, 200))).toEqual([{ decision: "denied", reason: "not_registered" }]);
  });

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
