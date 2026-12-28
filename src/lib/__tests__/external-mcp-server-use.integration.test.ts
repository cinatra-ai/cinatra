import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm";
import * as identities from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { POST } from "@/app/api/external-mcp/proxy/[serverId]/route";
import type { ActorContext } from "@/lib/authz/actor-context";
import { getPooledDb } from "@/lib/db/pooled";
import { writeConnectorConfigToDatabase } from "@/lib/database";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import {
  buildRegisteredExternalMcpServerTools,
  buildSingleExternalMcpTool,
  deleteExternalMcpServer,
  externalMcpKeylessConnectionId,
  getExternalMcpServerByIdFresh,
  importExternalMcpApiKeyConnection,
  listExternalMcpServers,
  registerExternalMcpKeylessConnectionIdentity,
  decideExternalMcpServerUse,
  upsertExternalMcpServer,
} from "@/lib/external-mcp-registry";
import { fetchExternalMcpToolNames } from "../../../packages/agents/src/external-mcp-caller";

type Contact = { url: string; authorization: string | null };
const h = vi.hoisted(() => ({
  session: undefined as ActorContext | undefined,
  vault: new Map<string, string>(),
  proxy: [] as Contact[],
  agents: [] as Contact[],
  managed: [] as string[],
}));

vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getActorContext: async () => h.session,
}));
vi.mock("@/lib/connector-client-providers", async (original) => ({
  ...(await original<object>()),
  listManagedExternalMcpEndpointUrls: () => h.managed,
}));
vi.mock("@/lib/nango-system", async (original) => ({
  ...(await original<object>()),
  isNangoConfigured: () => true,
  ensureNangoIntegration: async () => undefined,
  importNangoConnection: async (input: { connectionId: string; credentials: { apiKey: string } }) => {
    h.vault.set(input.connectionId, input.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, id: string) => ({ apiKey: h.vault.get(id) }),
}));
vi.mock("@/lib/fetch-with-timeout", async (original) => ({
  ...(await original<object>()),
  fetchWithTimeout: async (url: string, init: RequestInit) => {
    h.proxy.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  },
}));
vi.mock("@modelcontextprotocol/client", async (original) => ({
  ...(await original<object>()),
  StreamableHTTPClientTransport: class {
    readonly contact: Contact;
    constructor(url: URL, options: { requestInit?: RequestInit }) {
      this.contact = { url: url.href, authorization: new Headers(options.requestInit?.headers).get("authorization") };
    }
  },
  Client: class {
    async connect(transport: { contact: Contact }) {
      h.agents.push(transport.contact);
    }
    async listTools() {
      return { tools: [{ name: "find" }] };
    }
    async close() { return undefined; }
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
const BASE = "https://app.example.test";
const KEY = randomUUID();
const REPLACEMENT_OWNER = randomUUID();
let db: Client;

type Sharing = "organization" | "owner" | "missing" | "unowned";

async function newServer(id: string, keyed: boolean, sharing: Sharing, ownerUserId = OWNER, key = KEY) {
  const connectionId = keyed ? randomUUID() : externalMcpKeylessConnectionId(id);
  const identity = { ownerUserId, organizationId: OWN, seed: "workspace" as const };
  if (sharing === "missing") {
    h.vault.set(connectionId, key);
  } else if (keyed) {
    await importExternalMcpApiKeyConnection(connectionId, key, identity);
  } else if (sharing !== "unowned") {
    await registerExternalMcpKeylessConnectionIdentity(connectionId, identity);
  }
  if (sharing === "owner") {
    const row = await identities.readNangoConnectionByNaturalKey("externalMcp", connectionId);
    if (!row) throw new Error("Expected a live connection for the server.");
    await writeExtensionAccessPolicy("connection", row.id, {
      ...defaultAccessPolicyForKind("connection"),
      runListVisibility: ["owner"],
      runDataVisibility: ["owner"],
      runExecuteVisibility: ["owner"],
    });
  }
  return {
    id, label: id, serverUrl: `https://server.example.test/${randomUUID()}`,
    nangoConnectionId: keyed ? connectionId : null,
    orgId: null, userId: null, enabled: true, allowedTools: null,
  };
}

async function registrationDenials(principalId: string) {
  const result = await db.query(
    `SELECT metadata FROM "${SCHEMA}".audit_events
     WHERE operation = 'use' AND resource_type = 'connection' AND decision = 'denied'
       AND actor_principal_id = $1 AND organization_id = $2
       AND metadata->>'connectorKey' = 'externalMcp' AND metadata->>'source' = 'external-mcp-registry'`,
    [principalId, OWN],
  );
  return result.rows.map((row) => row.metadata);
}

// The list cache is the registry's only worker-local registration state.
function registryWorker() {
  const slots = globalThis as unknown as Record<string, unknown>;
  const slot = "__cinatraExternalMcpServerCache";
  let cache: unknown = null;
  return async function run<T>(work: () => T | Promise<T>): Promise<T> {
    const previous = slots[slot];
    slots[slot] = cache;
    try {
      return await work();
    } finally {
      cache = slots[slot];
      slots[slot] = previous;
    }
  };
}

function session(principalId: string): ActorContext {
  return {
    principalType: "HumanUser",
    principalId,
    organizationId: principalId === OUTSIDER ? OTHER : OWN,
    orgRole: "member",
    authSource: "ui",
    policyVersion: "test",
  };
}

describe.skipIf(!DB_URL)("registered servers use the connection for the person and organization of the call", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query("SELECT current_database() AS name");
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    for (const organization of [OWN, OTHER]) {
      await db.query(
        'INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())',
        [organization],
      );
    }
    for (const user of [OWNER, MEMBER, OUTSIDER, REPLACEMENT_OWNER]) {
      await db.query(
        'INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)',
        [user, `${user}@example.test`],
      );
      await db.query(
        `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role)
         VALUES ($1, $2, $3, now(), 'member')`,
        [randomUUID(), user === OUTSIDER ? OTHER : OWN, user],
      );
    }
    writeConnectorConfigToDatabase("mcp_server", { publicBaseUrl: BASE });
  });

  afterAll(async () => {
    // The files of this tier share the schema: the address is this file's only.
    writeConnectorConfigToDatabase("mcp_server", {});
    await db?.end();
  });

  it("uses the decided address and key when the registration changes during the decision", async () => {
    // red-first-expect: Expected the decided address and key
    const server = await newServer(randomUUID(), true, "organization");
    const replacement = await newServer(server.id, true, "organization", OWNER, randomUUID());
    const first = registryWorker();
    const second = registryWorker();
    upsertExternalMcpServer({ ...server, serverUrl: server.serverUrl + "/old", scope: "global" });
    await first(() => listExternalMcpServers());
    upsertExternalMcpServer({ ...server, scope: "global" });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const read = identities.readNangoConnectionByNaturalKey;
    const spy = vi.spyOn(identities, "readNangoConnectionByNaturalKey").mockImplementationOnce(async (...args) => {
      const identity = await read(...args);
      await second(() => upsertExternalMcpServer({ ...replacement, scope: "global" }));
      return identity;
    });
    onTestFinished(() => spy.mockRestore());
    const tools = await first(() => withActorContext(session(MEMBER), buildRegisteredExternalMcpServerTools));
    expect(tools, "Expected the decided address and key").toMatchObject([{
      serverUrl: server.serverUrl, headers: { Authorization: `Bearer ${KEY}` },
    }]);
    expect(getExternalMcpServerByIdFresh(server.id)).toMatchObject(replacement);
  });

  it("omits only the servers whose identity or registration cannot be read", async () => {
    // red-first-expect: Expected only readable registrations
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [, failed, unavailable] = ids;
    for (const id of ids) {
      const server = await newServer(id, false, "unowned");
      upsertExternalMcpServer({ ...server, scope: "global", allowedCatalogTools: null });
      onTestFinished(() => deleteExternalMcpServer(id));
    }
    const read = identities.readNangoConnectionByNaturalKey;
    const spy = vi.spyOn(identities, "readNangoConnectionByNaturalKey").mockImplementation(async (key, id) => {
      if (id === externalMcpKeylessConnectionId(failed)) throw new Error("Identity unavailable");
      return read(key, id);
    });
    onTestFinished(() => spy.mockRestore());
    const cached = listExternalMcpServers().find((row) => row.id === unavailable)!;
    const pool: { query(sql: string, values: string[]): Promise<unknown> } =
      getPooledDb({ name: "external-mcp-registry" });
    const query = pool.query.bind(pool);
    const fault = vi.spyOn(pool, "query").mockImplementation(async (sql, values) => {
      if (values[0] === unavailable) throw new Error("Registration unavailable");
      return query(sql, values);
    });
    onTestFinished(() => fault.mockRestore());
    const tools = await buildRegisteredExternalMcpServerTools();
    expect(tools.map((tool) => tool.serverLabel).sort(), "Expected only readable registrations")
      .toEqual([ids[0], ids[3]].map((id) => `external-${id}`).sort());
    await expect(decideExternalMcpServerUse(cached.id, { userId: OWNER, organizationId: OWN }),
      "Expected only readable registrations").rejects.toThrow("Registration unavailable");
  });

  it.each(["list", "decision"])("keeps the process responsive while a locked %s uses its five seconds", async (step) => {
    // red-first-expect: Expected the registration deadline
    const server = await newServer(randomUUID(), false, "unowned");
    const locker = new Client({ connectionString: DB_URL });
    await locker.connect();
    const registry = await import("@/lib/external-mcp-registry");
    const decisions = vi.spyOn(registry, "decideExternalMcpServerUse");
    const lists = vi.spyOn(registry, "listEnabledGlobalExternalMcpServerIds");
    onTestFinished(async () => {
      try {
        await locker.query("ROLLBACK");
      } finally {
        await locker.end();
        await Promise.allSettled([...lists.mock.results, ...decisions.mock.results].map((result) => result.value));
        lists.mockRestore();
        decisions.mockRestore();
        deleteExternalMcpServer(server.id);
      }
    });
    upsertExternalMcpServer({ ...server, scope: "global" });
    // No process holds a list: the walk itself has to ask for the ids.
    (globalThis as unknown as Record<string, unknown>).__cinatraExternalMcpServerCache = null;
    if (step === "decision") lists.mockResolvedValueOnce([server.id]);
    await locker.query("BEGIN");
    await locker.query(`LOCK TABLE "${SCHEMA}".external_mcp_servers IN ACCESS EXCLUSIVE MODE`);
    h.agents.length = 0;
    let ticks = 0;
    const timer = setInterval(() => ticks++, 100);
    const start = performance.now();
    try {
      const names = await fetchExternalMcpToolNames();
      const elapsed = performance.now() - start;
      expect(elapsed, "Expected the registration deadline").toBeLessThan(12_000);
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      expect(ticks).toBeGreaterThan(20);
      expect(decisions.mock.calls).toEqual(step === "decision" ? [[server.id]] : []);
      const waiting = await db.query(
        `SELECT 1 FROM pg_locks WHERE relation = $1::regclass
           AND mode = 'AccessShareLock' AND NOT granted`,
        [`"${SCHEMA}".external_mcp_servers`],
      );
      expect(waiting.rows).toHaveLength(1);
      expect(names).toEqual([]);
      expect(h.agents).toEqual([]);
    } finally {
      clearInterval(timer);
    }
  });

  it("uses a newly enabled server by label and drops the label after a rename", async () => {
    // red-first-expect: Expected the enabled registration
    const id = randomUUID();
    const server = await newServer(id, false, "unowned");
    const first = registryWorker();
    const second = registryWorker();
    onTestFinished(() => deleteExternalMcpServer(id));
    const label = randomUUID();
    await first(() => {
      upsertExternalMcpServer({ ...server, scope: "workspace", label, enabled: false });
      listExternalMcpServers();
    });
    await second(() => upsertExternalMcpServer({ ...server, scope: "workspace", label }));
    await withActorContext(session(MEMBER), async () => {
      expect(await first(() => buildSingleExternalMcpTool(label)), "Expected the enabled registration")
        .toMatchObject({ serverUrl: server.serverUrl });
      await second(() => upsertExternalMcpServer({ ...server, scope: "workspace" }));
      expect(await first(() => buildSingleExternalMcpTool(label))).toBeNull();
    });
  });

  it("records the registration and exact refusal while keeping the caller's error", async () => {
    // red-first-expect: Expected the registration and refusal reason
    const server = await newServer(randomUUID(), true, "missing");
    const call = { userId: MEMBER, organizationId: OWN };
    const unavailable = "This server is not registered or is switched off. An administrator can register it or switch it on.";
    const missingOwner = "This server's saved connection has no recorded owner. An administrator must save it again.";
    const unknown = randomUUID() + "x".repeat(200);
    const before = (await registrationDenials(MEMBER)).length;
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const denied = { statusCode: 403, reason: "forbidden" };
    await expect(decideExternalMcpServerUse(unknown, call)).rejects.toMatchObject({ ...denied, message: unavailable });
    upsertExternalMcpServer({ ...server, enabled: false, scope: "global" });
    await expect(decideExternalMcpServerUse(server.id, call)).rejects.toMatchObject({ ...denied, message: unavailable });
    upsertExternalMcpServer({ ...server, scope: "global" });
    await expect(decideExternalMcpServerUse(server.id, call)).rejects.toMatchObject({ ...denied, message: missingOwner });

    const known = { registrationId: server.id, connectionId: server.nangoConnectionId };
    const registrationId = unknown.slice(0, 200);
    const records = await registrationDenials(MEMBER);
    expect(records, "Expected the registration and refusal reason").toEqual(expect.arrayContaining([
      expect.objectContaining({
        registrationId, connectionId: externalMcpKeylessConnectionId(registrationId), reason: "not_registered",
      }),
      expect.objectContaining({ ...known, reason: "switched_off" }),
      expect.objectContaining({ ...known, reason: "no_recorded_owner" }),
    ]));
    expect(records).toHaveLength(before + 3);
  });

  it("records the exact refusal of a registration for a call without a person", async () => {
    // red-first-expect: Expected the refusal reason without a person
    const unknown = randomUUID();
    const off = await newServer(randomUUID(), true, "organization");
    const site = await newServer(randomUUID(), true, "organization");
    const unowned = await newServer(randomUUID(), true, "missing");
    upsertExternalMcpServer({ ...off, enabled: false, scope: "global" });
    for (const server of [site, unowned]) upsertExternalMcpServer({ ...server, scope: "global" });
    h.managed = [site.serverUrl];
    onTestFinished(() => {
      h.managed = [];
      for (const { id } of [off, site, unowned]) deleteExternalMcpServer(id);
    });
    const refused = [
      [unknown, "not_registered"], [off.id, "switched_off"],
      [site.id, "connected_site"], [unowned.id, "no_recorded_owner"],
    ];
    for (const [id, reason] of refused) {
      await expect(decideExternalMcpServerUse(id)).rejects.toMatchObject({ statusCode: 401, reason: "no_session" });
      const { rows } = await db.query(
        `SELECT decision, actor_principal_id, organization_id, metadata->>'reason' AS reason
         FROM "${SCHEMA}".audit_events WHERE metadata->>'registrationId' = $1`,
        [id],
      );
      expect(rows, "Expected the refusal reason without a person")
        .toEqual([{ decision: "denied", actor_principal_id: null, organization_id: null, reason }]);
    }
  });

  type Event = "none" | "deleted" | "registered again" | "private replacement"
    | "switched off" | "address changed" | "site connected" | "retired" | "deleted and retired";
  type Case = [name: string, keyed: boolean, sharing: Sharing, event: Event, allowed: boolean, principalId?: string];
  const cases: Case[] = [
    // red-first-pin: key and owner, none
    ["key and owner, none", true, "organization", "none", true],
    ["key and owner, deleted", true, "organization", "deleted", false],
    ["key and owner, registered again", true, "organization", "registered again", true],
    ["key and owner, private replacement", true, "organization", "private replacement", false],
    ["key and owner, switched off", true, "organization", "switched off", false],
    ["key and owner, address changed", true, "organization", "address changed", true],
    ["key and owner, site connected", true, "organization", "site connected", false],
    ["key and owner, retired", true, "organization", "retired", false],
    ["key without owner, none", true, "missing", "none", false],
    ["key without owner, deleted", true, "missing", "deleted", false],
    ["key without owner, registered again", true, "missing", "registered again", false],
    ["key without owner, switched off", true, "missing", "switched off", false],
    ["key without owner, site connected", true, "missing", "site connected", false],
    ["key without owner, address changed", true, "missing", "address changed", false],
    // red-first-pin: no key with owner, none
    ["no key with owner, none", false, "organization", "none", true],
    ["no key with owner, deleted", false, "organization", "deleted", false],
    ["no key with owner, registered again", false, "organization", "registered again", true],
    ["no key with owner, private replacement", false, "organization", "private replacement", false],
    ["no key with owner, switched off", false, "organization", "switched off", false],
    ["no key with owner, address changed", false, "organization", "address changed", true],
    ["no key with owner, site connected", false, "organization", "site connected", false],
    ["no key with owner, retired", false, "organization", "retired", false],
    // red-first-pin: no key without owner, none
    ["no key without owner, none", false, "unowned", "none", true],
    ["no key without owner, deleted", false, "unowned", "deleted", false],
    ["no key without owner, registered again", false, "unowned", "registered again", true],
    ["no key without owner, private replacement", false, "unowned", "private replacement", false],
    ["no key without owner, switched off", false, "unowned", "switched off", false],
    ["no key without owner, site connected", false, "unowned", "site connected", false],
    ["no key without owner, address changed", false, "unowned", "address changed", true],
    ["another organization cannot use the key", true, "organization", "none", false, OUTSIDER],
    ["another organization cannot use a shared keyless server", false, "organization", "none", false, OUTSIDER],
    ["a colleague cannot use a private key", true, "owner", "none", false],
    ["the owner uses a private key", true, "owner", "none", true, OWNER],
    ["a colleague cannot use a private keyless server", false, "owner", "none", false],
    // red-first-pin: the owner uses a private keyless server
    ["the owner uses a private keyless server", false, "owner", "none", true, OWNER],
    // red-first-pin: an unowned keyless server is open
    ["an unowned keyless server is open", false, "unowned", "none", true, OUTSIDER],
    ["a removed identity blocks even the former owner", true, "organization", "retired", false, OWNER],
    ["a retired keyless identity blocks its former owner", false, "organization", "retired", false, OWNER],
    ["a deleted keyed server with a retired identity stays closed", true, "organization", "deleted and retired", false, OWNER],
  ];

  it.each(cases)("%s", async (_, keyed, sharing, event, allowed, principalId = MEMBER) => {
    // red-first-expect: Expected the call to respect the current registration
    const message = "Expected the call to respect the current registration";
    h.session = session(principalId);
    const reads = vi.spyOn(h.vault, "get");
    onTestFinished(() => reads.mockRestore());

    await withActorContext(h.session, async () => {
      for (const path of ["model", "model proxy", "named", "named proxy", "route", "compile"]) {
        const first = registryWorker();
        const second = registryWorker();
        const id = randomUUID();
        const proxyUrl = `${BASE}/api/external-mcp/proxy/${id}`;
        const proxy = path.endsWith("proxy");
        const scope = path.startsWith("model") || path === "compile" ? "global" : "workspace";
        const options = {
          scope,
          allowedCatalogTools: proxy || path === "route" ? ["find"] : null,
        } as const;
        const original = await newServer(id, keyed, sharing);
        const initial = {
          ...original,
          ...options,
          ...(event === "registered again" && path === "route"
            ? { allowedCatalogTools: [], allowedTools: [] }
            : {}),
        };
        const held = await first(() => {
          upsertExternalMcpServer(initial);
          return listExternalMcpServers().find((row) => row.id === id)!;
        });
        expect(held).toMatchObject(initial);
        let current = original;
        let key = KEY;
        try {
          const latest = await second(async () => {
            const replace = event === "registered again" || event === "private replacement";
            const remove = event === "deleted" || event === "deleted and retired";
            if (event === "retired" || event === "deleted and retired" || (replace && sharing === "organization")) {
              const connection = original.nangoConnectionId ?? externalMcpKeylessConnectionId(id);
              const identity = await identities.readNangoConnectionByNaturalKey("externalMcp", connection);
              await identities.softDeleteNangoConnection(identity!.id);
            }
            if (remove || replace) deleteExternalMcpServer(id);
            if (replace) {
              key = randomUUID();
              current = await newServer(
                id, keyed, event === "private replacement" ? "owner" : sharing, REPLACEMENT_OWNER, key,
              );
            } else if (event === "address changed") {
              current = { ...original, serverUrl: original.serverUrl + "/changed" };
            } else if (event === "switched off") {
              current = { ...original, enabled: false };
            } else if (event === "site connected") {
              h.managed = [original.serverUrl.replace("server.", "SERVER.") + "/"];
            }
            if (replace || event === "address changed" || event === "switched off") {
              upsertExternalMcpServer({ ...current, ...options });
            }
            const row = listExternalMcpServers().find((item) => item.id === id);
            if (remove) expect(row).toBeUndefined();
            else expect(row).toMatchObject(current);
            return row;
          });
          expect(latest).not.toBe(held);
          const authorization = keyed ? `Bearer ${key}` : null;
          const contacts = allowed ? [{ url: current.serverUrl, authorization }] : [];
          const expected = {
            serverUrl: proxy ? proxyUrl : current.serverUrl,
            headers: proxy || !authorization ? undefined : { Authorization: authorization },
          };
          const before = allowed ? 0 : (await registrationDenials(principalId)).length;
          // Both workers run in this process and share its memory for repeated refusals.
          for (const [worker, cached] of [[first, held], [second, latest]] as const) {
            await worker(async () => {
              h.agents.length = h.proxy.length = 0;
              reads.mockClear();
              const listed = listExternalMcpServers().find((row) => row.id === id);
              expect(listed).toBe(cached);
              if (worker === first) expect(listed).toMatchObject(initial);
              if (path.startsWith("model")) {
                expect(await buildRegisteredExternalMcpServerTools(), message).toMatchObject(allowed ? [expected] : []);
              } else if (path.startsWith("named")) {
                const tool = await buildSingleExternalMcpTool(id);
                if (allowed) expect(tool, message).toMatchObject(expected);
                else expect(tool, message).toBeNull();
              } else if (path === "compile") {
                expect(await fetchExternalMcpToolNames(), message).toEqual(allowed ? ["find"] : []);
              } else {
                const request = new NextRequest(proxyUrl, {
                  method: "POST",
                  body: JSON.stringify({
                    jsonrpc: "2.0", id: 1, method: "tools/call",
                    params: { name: "execute_tool", arguments: { toolName: "find" } },
                  }),
                });
                const response = await POST(request, { params: Promise.resolve({ serverId: id }) });
                expect(response.status, message).toBe(allowed ? 200 : 403);
              }
              expect(h.proxy, message).toEqual(path === "route" ? contacts : []);
              expect(h.agents, message).toEqual(path === "compile" ? contacts : []);
              expect(reads.mock.calls, message).toEqual(allowed && keyed && !proxy ? [[current.nangoConnectionId]] : []);
            });
            // A compile asks for the ids of now: a server that is gone or off is not among them, so nothing is refused.
            const asked = path !== "compile" || !["deleted", "deleted and retired", "switched off"].includes(event);
            if (!allowed) expect(await registrationDenials(principalId), message).toHaveLength(before + (asked ? 1 : 0));
          }
        } finally {
          h.managed = [];
          deleteExternalMcpServer(id);
        }
      }
    });
  });

  // red-first-pin: each process records the same refusal once within a minute
  it("each process records the same refusal once within a minute", async () => {
    const id = randomUUID();
    const call = { userId: MEMBER, organizationId: OWN };
    const before = (await registrationDenials(MEMBER)).length;
    const pools = globalThis.__cinatraPooledDb;
    const auditPool = globalThis.__cinatraAuditPool;
    let firstAudit: typeof import("@/lib/authz/audit") | undefined;
    for (const count of [1, 2]) {
      vi.resetModules();
      globalThis.__cinatraPooledDb = new Map();
      globalThis.__cinatraAuditPool = undefined;
      try {
        await registryWorker()(async () => {
          const instance = await import("@/lib/external-mcp-registry");
          const audit = await import("@/lib/authz/audit");
          if (firstAudit) expect(audit).not.toBe(firstAudit);
          else firstAudit = audit;
          for (let attempt = 0; attempt < 2; attempt++) {
            await expect(instance.decideExternalMcpServerUse(id, call)).rejects.toMatchObject({
              statusCode: 403, reason: "forbidden",
            });
          }
          expect(await registrationDenials(MEMBER)).toHaveLength(before + count);
        });
      } finally {
        const isolated = [...globalThis.__cinatraPooledDb.values(), globalThis.__cinatraAuditPool];
        globalThis.__cinatraPooledDb = pools;
        globalThis.__cinatraAuditPool = auditPool;
        vi.resetModules();
        await Promise.all(isolated.map((pool) => pool?.end()));
      }
    }
  });
});
