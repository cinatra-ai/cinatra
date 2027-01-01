// cinatra#7174: the saved connections of a connector that keeps them as registered
// servers, on a real database with two organizations. The people, their roles, the
// servers, the records of the connections and their sharing are real rows; the
// session, the key store and the outside system are supplied. Everything runs
// through the host service as the connector gets it. The database is the suite's
// own (7169.global-setup.ts).
import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { listNangoConnectionsByOwner, readNangoConnectionByNaturalKey } from "@cinatra-ai/extensions/connection-identity-store";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveConnectorBadgeState } from "@/lib/connectors-registry.server";
import "@/lib/connector-readiness.server";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { connectionSharingPagePackageId, hasRequiredConnectorConnectionForUse } from "@/lib/connection-use-gate";
import { providersForCaller, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import {
  buildSingleExternalMcpTool,
  deleteExternalMcpServerGuarded,
  devReownRefusedFixtureConnection,
  disconnectConnectorServer,
  getExternalMcpServerByIdFresh,
  importExternalMcpApiKeyConnection,
  saveConnectorServer,
  saveTwentyConnection,
  setDevActorForExternalMcp,
  updateExternalMcpServerGuarded,
  upsertExternalMcpServer,
  type ExternalMcpServerRecord,
} from "@/lib/external-mcp-registry";
import { decideExternalMcpServerUse } from "@/lib/external-mcp-server-use";
import { registerHostConnectorServices } from "@/lib/register-host-connector-services";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

const h = vi.hoisted(() => ({
  /** Runs once, right before the use of a server is decided. */
  beforeDecision: null as (() => Promise<void>) | null,
  session: null as { user: { id: string; role?: string }; session: { activeOrganizationId: string | null } } | null,
  keys: new Map<string, string>(),
  /** Runs before a key is written or deleted in the key store. */
  beforeWrite: async (): Promise<void> => {},
  beforeDelete: async (_id: string): Promise<void> => {},
}));

vi.mock("next/navigation", async (original) => ({
  ...(await original<object>()),
  redirect: (address: string) => {
    throw new Error(`redirect ${new URL(address, "https://app.example.test").search}`);
  },
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  requireAuthSession: async () => h.session,
  getActorContext: async () => {
    const organizationId = h.session?.session.activeOrganizationId;
    if (!h.session || !organizationId) return undefined;
    const { resolveOrgRoleForUser } = await original<typeof import("@/lib/auth-session")>();
    return {
      principalType: "HumanUser", principalId: h.session.user.id, organizationId, authSource: "ui", policyVersion: "test",
      orgRole: await resolveOrgRoleForUser(organizationId, h.session.user.id),
      ...(h.session.user.role === "admin" ? { platformRole: "platform_admin" } : {}),
    };
  },
}));
vi.mock("@/lib/connector-client-providers", async (original) => ({
  ...(await original<object>()),
  listManagedExternalMcpEndpointUrls: () => [],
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
    await h.beforeWrite();
    h.keys.set(input.connectionId, input.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, id: string) => ({ apiKey: h.keys.get(id) }),
  deleteNangoConnectionStrict: async (_provider: string, id: string) => {
    await h.beforeDelete(id);
    h.keys.delete(id);
  },
  // As the real one: a deletion that fails says nothing.
  deleteNangoConnection: async (_provider: string, id: string) => {
    try {
      await h.beforeDelete(id);
      h.keys.delete(id);
    } catch {}
  },
}));

vi.mock("@/lib/external-mcp-server-use", async (original) => {
  const real = await original<typeof import("@/lib/external-mcp-server-use")>();
  return {
    ...real,
    decideExternalMcpServerUse: async (...given: Parameters<typeof real.decideExternalMcpServerUse>) => {
      const before = h.beforeDecision;
      h.beforeDecision = null;
      await before?.();
      return real.decideExternalMcpServerUse(...given);
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
if (!DB_URL && process.env.CINATRA_CONNECTION_USE_FOR_CALL_REALDB === "1") {
  throw new Error("SUPABASE_DB_URL is required for the connection-use real-database suite.");
}
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x7169";
// The connector whose card the host itself answers for, read from the catalog as the host reads it.
const CONNECTOR = getConnectorDescriptorBySlug("twenty-connector")!.packageId;
const OTHER_CONNECTOR = "@example/second-connector";
const ADDRESS = "https://crm.example.test";
const [FIRST, SECOND, ADMIN, COLLEAGUE, MEMBER, ADMIN_OF_SECOND, FORMER, PLATFORM] = Array.from({ length: 8 }, () => randomUUID());
let db: Client;

type Service = {
  getServerForCall(): Promise<ExternalMcpServerRecord | null>;
  resolveBearer(server: ExternalMcpServerRecord, more?: unknown): Promise<string | null>;
  getServerById(id: string): ExternalMcpServerRecord | null;
  listServers(): ExternalMcpServerRecord[];
  deleteServer(id: string): void;
  resolveViewerContext(): Promise<Record<string, unknown>>;
  saveConnectionAction(form: FormData): Promise<void>;
  disconnectConnectionAction(form: FormData): Promise<void>;
};
const CAPABILITY = HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry;
/** The service as the host gives it to this connector. */
const service = (connector = CONNECTOR) =>
  providersForCaller(CAPABILITY, resolveCapabilityProviders(CAPABILITY), connector)[0].impl as Service;

/** Opens the page of the connector as this person, with this active organization. */
function signIn(id: string, activeOrganizationId: string | null, role?: string) {
  h.session = { user: { id, ...(role ? { role } : {}) }, session: { activeOrganizationId } };
}

/** What the page of the connector answers to the form: `?saved=1`, `?deleted=1` or an error. */
async function submit(action: (form: FormData) => Promise<void>, fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return action(form).then(
    () => "no answer",
    (error: Error) => error.message.replace("redirect ", ""),
  );
}
async function connect(id: string, organizationId: string, apiKey: string, instanceUrl = ADDRESS) {
  signIn(id, organizationId);
  expect(await submit(service().saveConnectionAction, { instanceUrl, apiKey })).toBe("?saved=1");
}
async function disconnect(id: string, organizationId: string) {
  signIn(id, organizationId);
  expect(await submit(service().disconnectConnectionAction)).toBe("?deleted=1");
}

/** Runs as a call of this person in this organization, as an agent makes it. */
const asCall = <T>(principalId: string, organizationId: string | undefined, work: () => Promise<T>) =>
  withActorContext(
    { principalType: "HumanUser", principalId, organizationId, orgRole: "member", authSource: "ui", policyVersion: "test" } as ActorContext,
    work,
  );

/** What a tool of the connector works with in such a call: the address and the key. */
const inUse = (principalId: string, organizationId: string | undefined) =>
  asCall(principalId, organizationId, async () => {
    const server = await service().getServerForCall();
    return server && [server.serverUrl, await service().resolveBearer(server)];
  });

/** The state that the card shows this person in this organization. */
const shown = async (userId: string | null, organizationId: string | null) =>
  (await resolveConnectorBadgeState(CONNECTOR, { userId, organizationId })).connected;

const holder = (userId: string, organizationId = FIRST, packageName = CONNECTOR) => ({ packageName, userId, organizationId });

/** Every registration, every live record of a connection, and every key. */
async function stored() {
  const { rows: servers } = await db.query(
    `SELECT org_id, server_url, nango_connection_id FROM "${SCHEMA}".external_mcp_servers ORDER BY created_at, id`,
  );
  const { rows: records } = await db.query(
    `SELECT organization_id, owner_user_id, connector_package_id, connection_id FROM "${SCHEMA}".nango_connection WHERE deleted_at IS NULL ORDER BY created_at, id`,
  );
  return { servers, records, keys: Object.fromEntries(h.keys) };
}

/** Each connection has one registration, one live record and one key, which belong together. */
async function expectWhole() {
  const { servers, records, keys } = await stored();
  const ids = servers.map((server) => server.nango_connection_id).sort();
  expect(records.map((record) => record.connection_id).sort()).toEqual(ids);
  expect(Object.keys(keys).sort()).toEqual(ids);
}

async function setRole(userId: string, organizationId: string, role: string | null) {
  await db.query('DELETE FROM public."member" WHERE "userId" = $1 AND "organizationId" = $2', [userId, organizationId]);
  if (role) {
    await db.query(
      'INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), $4)',
      [randomUUID(), organizationId, userId, role],
    );
  }
}

/** The record of the connection that this person saved, and its sharing setting. */
async function sharing(userId: string) {
  const { rows } = await db.query(
    `SELECT c.id, p.policy->'runExecuteVisibility' AS use FROM "${SCHEMA}".nango_connection c
       JOIN "${SCHEMA}".extension_access_policy p ON p.resource_kind = 'connection' AND p.resource_id = c.id::text
      WHERE c.owner_user_id = $1 AND c.deleted_at IS NULL`,
    [userId],
  );
  return rows;
}
/** The person shares the connection with nobody, as on the Sharing tab. */
async function narrow(userId: string) {
  const [{ id }] = await sharing(userId);
  const narrowed: ["owner"] = ["owner"];
  await writeExtensionAccessPolicy("connection", id, {
    runListVisibility: narrowed, runDataVisibility: narrowed, runExecuteVisibility: narrowed, allowRunSharing: false,
  });
  return id as string;
}

describe.skipIf(!DB_URL)("the saved connections of a connector", () => {
  const logged: string[] = [];

  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query("SELECT current_database() AS name");
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    for (const organization of [FIRST, SECOND]) {
      await db.query('INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())', [organization]);
    }
    for (const user of [ADMIN, COLLEAGUE, MEMBER, ADMIN_OF_SECOND, FORMER, PLATFORM]) {
      await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [user, `${user}@example.test`]);
    }
    // Both connectors are installed, with the declaration that the sharing starts with the workspace.
    for (const name of [CONNECTOR, OTHER_CONNECTOR]) {
      await db.query(
        `INSERT INTO "${SCHEMA}".installed_extension (id, package_name, version, owner_level, owner_id, kind, status, source, access_declaration)
         VALUES ($1, $2, '1.0.0', 'platform', '__platform__', 'connector', 'active', '{"type":"bundled"}', '{"formatVersion":1,"mode":"default","scope":"workspace","source":"declared"}')`,
        [randomUUID(), name],
      );
    }
    registerHostConnectorServices();
    for (const level of ["log", "warn", "error", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.map(String).join(" ")));
    }
  });

  beforeEach(async () => {
    logged.length = 0;
    h.keys.clear();
    h.session = null;
    h.beforeDecision = null;
    h.beforeWrite = async () => {};
    h.beforeDelete = async () => {};
    await db.query(`DELETE FROM "${SCHEMA}".external_mcp_servers`);
    await db.query(`DELETE FROM "${SCHEMA}".nango_connection`);
    for (const [user, organization, role] of [
      [ADMIN, FIRST, "owner"], [COLLEAGUE, FIRST, "admin"], [MEMBER, FIRST, "member"], [PLATFORM, FIRST, "member"],
      [ADMIN_OF_SECOND, SECOND, "admin"],
    ]) await setRole(user, organization, role);
    (globalThis as Record<string, unknown>).__cinatraExternalMcpServerCache = null;
    vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await db?.end();
  });

  it.each([
    ["the same address", ADDRESS],
    ["different addresses", "https://other.example.test"],
  ])("two organizations with %s keep their own connections, and a call gets one of its organization", async (_name, second) => {
    const [one, two] = [randomUUID(), randomUUID()];
    await connect(ADMIN, FIRST, one);
    await connect(ADMIN_OF_SECOND, SECOND, two, second);

    expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    expect(await inUse(ADMIN_OF_SECOND, SECOND)).toEqual([`${second}/mcp`, two]);
    expect([await shown(MEMBER, FIRST), await shown(ADMIN_OF_SECOND, SECOND)]).toEqual([true, true]);
    await expectWhole();

    // The end of the one leaves the other as it is.
    await disconnect(ADMIN, FIRST);
    expect(await inUse(MEMBER, FIRST)).toBeNull();
    expect(await inUse(ADMIN_OF_SECOND, SECOND)).toEqual([`${second}/mcp`, two]);
    expect([await shown(MEMBER, FIRST), await shown(ADMIN_OF_SECOND, SECOND)]).toEqual([false, true]);
    await expectWhole();
    expect(logged.join("\n")).not.toMatch(new RegExp(`${one}|${two}`));
  });

  it("a person who connected in both organizations gets the server of the organization that the call is for", async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    await setRole(ADMIN, SECOND, "admin");
    await connect(ADMIN, FIRST, one);
    await connect(ADMIN, SECOND, two);
    expect(await inUse(ADMIN, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    expect(await inUse(ADMIN, SECOND)).toEqual([`${ADDRESS}/mcp`, two]);
    await setRole(ADMIN, SECOND, null);
  });

  it("several people connect side by side, each with their own address, key and sharing", async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    await connect(ADMIN, FIRST, one);
    await connect(COLLEAGUE, FIRST, two, "https://other.example.test");
    await expectWhole();
    expect(await inUse(ADMIN, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    expect(await inUse(COLLEAGUE, FIRST)).toEqual(["https://other.example.test/mcp", two]);

    // Two are shared with a member who has none: none is taken, until only one is shared.
    await expect(inUse(MEMBER, FIRST)).rejects.toMatchObject({
      severalSharedConnections: true,
      message: "More than one shared connection is available. Ask its owners to narrow the grants.",
    });
    expect([await shown(MEMBER, FIRST), await shown(ADMIN, FIRST)]).toEqual([false, true]);
    await narrow(ADMIN);
    expect(await inUse(MEMBER, FIRST)).toEqual(["https://other.example.test/mcp", two]);
    expect(await shown(MEMBER, FIRST)).toBe(true);

    // Each one ends their own.
    await disconnect(COLLEAGUE, FIRST);
    expect(await inUse(MEMBER, FIRST)).toBeNull();
    expect(await inUse(ADMIN, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    await expectWhole();
  });

  it("the server that a connector gets always names the person who saved it, for the owner and for everybody it is shared with", async () => {
    await connect(ADMIN, FIRST, randomUUID());
    // The registration row itself names nobody; the record of the connection does, and cannot be without an owner.
    expect((await db.query(`SELECT user_id FROM "${SCHEMA}".external_mcp_servers`)).rows).toEqual([{ user_id: null }]);
    for (const person of [ADMIN, COLLEAGUE, MEMBER]) {
      expect(await asCall(person, FIRST, () => service().getServerForCall())).toMatchObject({ userId: ADMIN });
    }
    await expect(db.query(`UPDATE "${SCHEMA}".nango_connection SET owner_user_id = NULL`)).rejects.toThrow(/not-null/);
  });

  it("the start of an agent goes by the same choice, and the Sharing tab of the connector shows the connection", async () => {
    const start = () =>
      hasRequiredConnectorConnectionForUse({
        packageId: CONNECTOR,
        actor: { principalType: "HumanUser", principalId: MEMBER, organizationId: FIRST, orgRole: "member", authSource: "ui", policyVersion: "test" } as ActorContext,
      });
    expect(await start()).toBe(false);
    await connect(ADMIN, FIRST, randomUUID());
    expect(await start()).toBe(true);
    const [row] = await listNangoConnectionsByOwner(ADMIN);
    expect(connectionSharingPagePackageId(row)).toBe(CONNECTOR);
    await connect(COLLEAGUE, FIRST, randomUUID());
    await expect(start()).rejects.toMatchObject({ severalSharedConnections: true });
  });

  it.each([["the package of the connector", CONNECTOR], ["its label", "Twenty CRM"]])(
    "an agent that names the server by %s gets the one that its call may use",
    async (_name, name) => {
      await connect(ADMIN, FIRST, randomUUID());
      const own = await asCall(MEMBER, FIRST, () => service().getServerForCall());
      const tool = await asCall(MEMBER, FIRST, () => buildSingleExternalMcpTool(name));
      expect(tool).toMatchObject({
        serverLabel: `external-${own!.id}`,
        serverUrl: `https://app.example.test/api/external-mcp/proxy/${own!.id}`,
      });
      expect(tool?.headers).toBeUndefined();
      // The other organization has none, and does not get this one by its row id either.
      expect(await asCall(ADMIN_OF_SECOND, SECOND, () => buildSingleExternalMcpTool(name))).toBeNull();
      expect(await asCall(ADMIN_OF_SECOND, SECOND, () => buildSingleExternalMcpTool(own!.id))).toBeNull();
      await expect(decideExternalMcpServerUse(own!.id, { userId: ADMIN_OF_SECOND, organizationId: SECOND })).rejects.toThrow(
        "This server is not open to you in this organization.",
      );
    },
  );

  it.each([
    ["a member without the right", MEMBER],
    ["a person of another organization", ADMIN_OF_SECOND],
  ])("%s cannot save or disconnect", async (_name, who) => {
    await connect(ADMIN, FIRST, randomUUID());
    const before = await stored();
    signIn(who, FIRST);
    expect(await service().resolveViewerContext()).toMatchObject({ managesConnection: false });
    expect(await submit(service().saveConnectionAction, { instanceUrl: ADDRESS, apiKey: randomUUID() })).toBe("?error=admin-only");
    expect(await submit(service().disconnectConnectionAction)).toBe("?error=admin-only");
    expect(await stored()).toEqual(before);
  });

  it("a platform administrator can connect, as for every connector", async () => {
    signIn(PLATFORM, FIRST, "admin");
    expect(await service().resolveViewerContext()).toMatchObject({ managesConnection: true });
    expect(await submit(service().saveConnectionAction, { instanceUrl: ADDRESS, apiKey: randomUUID() })).toBe("?saved=1");
    expect((await stored()).records).toMatchObject([{ owner_user_id: PLATFORM, organization_id: FIRST }]);
  });

  it("a person who loses the right while the page is open is refused at the save", async () => {
    signIn(COLLEAGUE, FIRST);
    expect(await service().resolveViewerContext()).toMatchObject({ managesConnection: true, organizationId: FIRST });
    await setRole(COLLEAGUE, FIRST, "member");
    expect(await submit(service().saveConnectionAction, { instanceUrl: ADDRESS, apiKey: randomUUID() })).toBe("?error=admin-only");
    expect(await stored()).toEqual({ servers: [], records: [], keys: {} });
  });

  it("a page without an active organization can save nothing", async () => {
    signIn(ADMIN, null);
    expect(await service().resolveViewerContext()).toMatchObject({ managesConnection: false, organizationId: null });
    expect(await submit(service().saveConnectionAction, { instanceUrl: ADDRESS, apiKey: randomUUID() })).toBe("?error=admin-only");
    expect(await stored()).toEqual({ servers: [], records: [], keys: {} });
  });

  it("a call without an organization, and one of a person who left it, get no server", async () => {
    await connect(ADMIN, FIRST, randomUUID());
    h.session = null;
    expect(await inUse(MEMBER, undefined)).toBeNull();
    expect(await inUse(FORMER, FIRST)).toBeNull();
    // Outside every frame, and in a tool call that names no organization.
    expect(await service().getServerForCall()).toBeNull();
    const frame = { userId: MEMBER, orgId: null, platformRole: "platform_admin" } as never;
    expect(await mcpRequestContextStorage.run(frame, () => service().getServerForCall())).toBeNull();
    expect(await shown(MEMBER, null)).toBe(false);
  });

  it("a connector cannot save, read or end a connection under the name of another one", async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    await connect(ADMIN, FIRST, one);
    signIn(ADMIN, FIRST);
    // The other connector names the first one in what it sends.
    const fields = { instanceUrl: "https://other.example.test", apiKey: two, packageName: CONNECTOR, connectorPackageId: CONNECTOR };
    expect(await submit(service(OTHER_CONNECTOR).saveConnectionAction, fields)).toBe("?saved=1");
    expect((await stored()).records).toMatchObject([{ connector_package_id: CONNECTOR }, { connector_package_id: OTHER_CONNECTOR }]);
    expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    const held = (await asCall(MEMBER, FIRST, () => service().getServerForCall()))!;
    expect(await asCall(MEMBER, FIRST, () => service(OTHER_CONNECTOR).resolveBearer(held))).toBeNull();
    expect(await submit(service(OTHER_CONNECTOR).disconnectConnectionAction)).toBe("?deleted=1");
    expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, one]);
    await expectWhole();
  });

  it("the key of a server is given only to a call that may use the connection, whatever the caller holds", async () => {
    await connect(ADMIN, FIRST, randomUUID());
    await connect(ADMIN_OF_SECOND, SECOND, randomUUID());
    const held = (await asCall(MEMBER, FIRST, () => service().getServerForCall()))!;
    const ask = (server: ExternalMcpServerRecord, more?: unknown) =>
      asCall(ADMIN_OF_SECOND, SECOND, () => service().resolveBearer(server, more));
    expect(await ask(held)).toBeNull();
    expect(await ask(held, FIRST)).toBeNull();
    // A record that the caller changed or made up decides nothing.
    expect(await ask({ ...held, orgId: SECOND })).toBeNull();
    expect(await ask({ ...held, scope: "global", orgId: null })).toBeNull();
    h.session = null;
    expect(await service().resolveBearer(held)).toBeNull();
    expect(await asCall(MEMBER, FIRST, () => service().resolveBearer(held))).not.toBeNull();
    // Nor can an ordinary server be registered with the same connection.
    expect(() => upsertExternalMcpServer({ ...held, id: "copied", scope: "global", orgId: null })).toThrow("was saved for a connector");
    expect(getExternalMcpServerByIdFresh("copied")).toBeNull();
    // The right is read anew: the owner shares the connection with nobody now.
    await narrow(ADMIN);
    expect(await asCall(MEMBER, FIRST, () => service().resolveBearer(held))).toBeNull();
  });

  it("a hand-over to the first administrator leaves the former person no right to the connection", async () => {
    const key = randomUUID();
    await connect(COLLEAGUE, FIRST, key);
    const id = await narrow(COLLEAGUE);
    await writeExtensionAccessPolicy("connection", id, {
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false,
    });
    setDevActorForExternalMcp({ userId: ADMIN, organizationId: FIRST });
    try {
      expect(await devReownRefusedFixtureConnection({
        packageName: CONNECTOR, refusedFixtureUserId: COLLEAGUE, checkKey: async () => "ok",
      })).toBe("reowned");
    } finally {
      setDevActorForExternalMcp(null);
    }
    expect(await narrow(ADMIN)).toBe(id);
    expect(await inUse(ADMIN, FIRST)).toEqual([`${ADDRESS}/mcp`, key]);
    expect(await inUse(COLLEAGUE, FIRST)).toBeNull();
  });

  it("a hand-over of a person who has no connection changes nothing, also when several others share theirs", async () => {
    setDevActorForExternalMcp({ userId: ADMIN, organizationId: FIRST });
    onTestFinished(() => setDevActorForExternalMcp(null));
    const handOver = () => devReownRefusedFixtureConnection({
      packageName: CONNECTOR, refusedFixtureUserId: FORMER, checkKey: async () => "ok",
    });
    expect(await handOver()).toBe("no-connection");
    await connect(COLLEAGUE, FIRST, randomUUID());
    expect(await handOver()).toBe("not-fixture-owned");
    await setRole(MEMBER, FIRST, "admin");
    await connect(MEMBER, FIRST, randomUUID());
    const before = await stored();
    expect(await handOver()).toBe("not-fixture-owned");
    expect(await stored()).toEqual(before);
  });

  it("a hand-over to an administrator who has their own connection ends the former one, and theirs stays", async () => {
    const key = randomUUID();
    await connect(COLLEAGUE, FIRST, randomUUID());
    await connect(ADMIN, FIRST, key);
    setDevActorForExternalMcp({ userId: ADMIN, organizationId: FIRST });
    try {
      expect(await devReownRefusedFixtureConnection({
        packageName: CONNECTOR, refusedFixtureUserId: COLLEAGUE, checkKey: async () => "ok",
      })).toBe("not-fixture-owned");
    } finally {
      setDevActorForExternalMcp(null);
    }
    expect((await stored()).records).toMatchObject([{ owner_user_id: ADMIN }]);
    expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, key]);
    await expectWhole();
  });

  it("a save while the key of the former address is being read gives that address no key", async () => {
    await connect(ADMIN, FIRST, randomUUID());
    const held = (await asCall(MEMBER, FIRST, () => service().getServerForCall()))!;
    h.beforeDecision = () => connect(ADMIN, FIRST, randomUUID(), "https://other.example.test");
    expect(await asCall(MEMBER, FIRST, () => service().resolveBearer(held))).toBeNull();
    expect((await inUse(MEMBER, FIRST))?.[0]).toBe("https://other.example.test/mcp");
  });

  it("the server stays out of every list and road of the page when the person who saved it is deleted", async () => {
    const person = randomUUID();
    await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [person, `${person}@example.test`]);
    await setRole(person, FIRST, "admin");
    await connect(person, FIRST, randomUUID());
    const held = (await asCall(person, FIRST, () => service().getServerForCall()))!;
    await db.query('DELETE FROM public."member" WHERE "userId" = $1', [person]);
    await db.query('DELETE FROM public."user" WHERE id = $1', [person]);
    expect((await stored()).records).toEqual([]);
    expect(service().listServers().map((one) => one.id)).not.toContain(held.id);
    expect(getExternalMcpServerByIdFresh(held.id)).toBeNull();
    expect(await asCall(MEMBER, FIRST, () => service().resolveBearer(held))).toBeNull();
  });

  it("no list shows the server of a connector, and no read or write by its row id reaches it", async () => {
    await connect(ADMIN, FIRST, randomUUID());
    const before = await stored();
    const held = (await asCall(MEMBER, FIRST, () => service().getServerForCall()))!;
    expect(service().listServers()).toEqual([]);
    expect(service().getServerById(held.id)).toBeNull();
    expect(getExternalMcpServerByIdFresh(held.id)).toBeNull();
    const changed = { ...held, serverUrl: "https://elsewhere.example.test", enabled: false };
    expect(() => upsertExternalMcpServer(changed)).toThrow("was saved for a connector");
    expect(() => upsertExternalMcpServer({ ...changed, scope: "global" })).toThrow("was saved for a connector");
    // Without a record of the host no list would show it, so it is not written either.
    expect(() => upsertExternalMcpServer({ ...changed, id: "new", nangoConnectionId: null })).toThrow("was saved for a connector");
    const witness = { scope: held.scope, userId: held.userId };
    expect(() => updateExternalMcpServerGuarded(changed, witness)).toThrow();
    expect(() => deleteExternalMcpServerGuarded(held.id, witness)).toThrow();
    service().deleteServer(held.id);
    expect(await stored()).toEqual(before);
    expect(await asCall(MEMBER, FIRST, () => service().getServerForCall())).toEqual(held);
  });

  it.each([
    ["the same address", ADDRESS],
    ["another address", "https://moved.example.test"],
  ])("a person who connects again with %s renews their own connection, and its sharing stays", async (_name, address) => {
    await connect(ADMIN, FIRST, randomUUID());
    await connect(COLLEAGUE, FIRST, randomUUID());
    const id = await narrow(ADMIN);
    const colleague = await inUse(COLLEAGUE, FIRST);
    const next = randomUUID();
    await connect(ADMIN, FIRST, next, address);
    expect(await sharing(ADMIN)).toEqual([{ id, use: ["owner"] }]);
    expect(await inUse(ADMIN, FIRST)).toEqual([`${address}/mcp`, next]);
    expect(await inUse(COLLEAGUE, FIRST)).toEqual(colleague);
    expect(await inUse(MEMBER, FIRST)).toEqual(colleague);
    await expectWhole();

    // Only a disconnect ends the sharing.
    await disconnect(ADMIN, FIRST);
    await connect(ADMIN, FIRST, randomUUID(), address);
    expect(await sharing(ADMIN)).toMatchObject([{ use: ["workspace"] }]);
  });

  it("saves at the same moment, by one person and by another, end in one whole connection for each", async () => {
    for (let round = 0; round < 10; round += 1) {
      const keys = [randomUUID(), randomUUID(), randomUUID()];
      await Promise.all([
        saveTwentyConnection({ instanceUrl: ADDRESS, apiKey: keys[0], holder: holder(ADMIN) }),
        saveTwentyConnection({ instanceUrl: "https://moved.example.test", apiKey: keys[1], holder: holder(ADMIN) }),
        saveTwentyConnection({ instanceUrl: ADDRESS, apiKey: keys[2], holder: holder(COLLEAGUE) }),
      ]);
      await expectWhole();
      expect((await stored()).records).toHaveLength(2);
      const [address, key] = (await inUse(ADMIN, FIRST))!;
      expect(key).toBe(address === `${ADDRESS}/mcp` ? keys[0] : keys[1]);
      expect(await inUse(COLLEAGUE, FIRST)).toEqual([`${ADDRESS}/mcp`, keys[2]]);
    }
  });

  it("a save and a disconnect at the same moment end in a whole connection or in none", async () => {
    for (let round = 0; round < 10; round += 1) {
      const apiKey = randomUUID();
      await Promise.all([
        saveTwentyConnection({ instanceUrl: ADDRESS, apiKey, holder: holder(ADMIN) }),
        disconnectConnectorServer(holder(ADMIN)),
      ]);
      await expectWhole();
      expect([null, apiKey]).toContain((await inUse(MEMBER, FIRST))?.[1] ?? null);
    }
  });

  it("a former key that cannot be deleted is used by nobody, and the log names its connection without the key", async () => {
    const [former, next] = [randomUUID(), randomUUID()];
    await connect(ADMIN, FIRST, former);
    const held = (await asCall(MEMBER, FIRST, () => service().getServerForCall()))!;
    h.beforeDelete = async () => {
      throw new Error(`the key store is away ${former}`);
    };
    await connect(ADMIN, FIRST, next);

    expect(h.keys.get(held.nangoConnectionId!)).toBe(former);
    expect(await readNangoConnectionByNaturalKey("externalMcp", held.nangoConnectionId!)).toBeNull();
    expect(await asCall(MEMBER, FIRST, () => service().resolveBearer(held))).toBeNull();
    expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, next]);
    expect(logged.filter((line) => line.includes("could not be deleted") && line.includes(held.nangoConnectionId!))).toHaveLength(1);
    expect(logged.join("\n")).not.toMatch(new RegExp(`${former}|${next}`));
  });

  it.each([["and deletes its key", true], ["and logs the connection when its key cannot be deleted", false]])(
    "a save that stops after its key was stored changes nothing that is in use, %s",
    async (_name, deletable) => {
      const [current, lost] = [randomUUID(), randomUUID()];
      await connect(ADMIN, FIRST, current);
      const before = await stored();
      if (!deletable) {
        h.beforeDelete = async () => {
          throw new Error("the key store is away");
        };
      }
      // Nobody has this id, so the database refuses the record of the connection.
      const save = saveConnectorServer({
        holder: holder(randomUUID()), label: "Twenty CRM",
        serverUrl: "https://moved.example.test/mcp", apiKey: lost, allowedTools: null, allowedCatalogTools: null,
      });
      await expect(save).rejects.toThrow();
      await expect(save).rejects.not.toThrow(lost);

      const { servers, records, keys } = await stored();
      expect({ servers, records }).toEqual({ servers: before.servers, records: before.records });
      expect(await inUse(MEMBER, FIRST)).toEqual([`${ADDRESS}/mcp`, current]);
      const left = Object.keys(keys).filter((id) => keys[id] === lost);
      expect(left).toHaveLength(deletable ? 0 : 1);
      for (const id of left) expect(logged.some((line) => line.includes("could not be deleted") && line.includes(id))).toBe(true);
      expect(logged.join("\n")).not.toContain(lost);
    },
  );

  it("a registration that an earlier version made for the whole installation is not used in its place", async () => {
    await importExternalMcpApiKeyConnection("earlier", randomUUID(), { ownerUserId: ADMIN, organizationId: FIRST, seed: "workspace" });
    upsertExternalMcpServer({
      id: "twenty-workspace", label: "Twenty CRM", serverUrl: `${ADDRESS}/mcp`, nangoConnectionId: "earlier",
      scope: "workspace", orgId: null, userId: null, enabled: true, allowedCatalogTools: [],
    });
    expect(await inUse(MEMBER, FIRST)).toBeNull();
    expect(await shown(MEMBER, FIRST)).toBe(false);
    expect(await asCall(MEMBER, FIRST, () => buildSingleExternalMcpTool("twenty-workspace"))).toBeNull();
  });
});
