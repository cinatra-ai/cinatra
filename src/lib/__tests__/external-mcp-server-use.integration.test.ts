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
import { ConnectionUseDeniedError } from "@/lib/connection-use-gate";
import * as postgres from "@/lib/postgres-sync";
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
  resolveExternalMcpServerBearer,
  upsertExternalMcpServer,
} from "@/lib/external-mcp-registry";
import { fetchExternalMcpToolNames } from "../../../packages/agents/src/external-mcp-caller";

type Contact = { url: string; authorization: string | null };
const h = vi.hoisted(() => ({
  session: undefined as ActorContext | undefined,
  vault: new Map<string, string>(),
  proxy: [] as Contact[],
  agents: [] as Contact[],
}));

vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getActorContext: async () => h.session,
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
const KEY = "fixture";
let db: Client;

type Sharing = "organization" | "owner" | "missing" | "removed" | "unowned"
  | "deleted-owned" | "deleted-unowned" | "replaced";

async function newServer(id: string, keyed: boolean, sharing: Sharing) {
  const connectionId = keyed ? randomUUID() : externalMcpKeylessConnectionId(id);
  const identity = { ownerUserId: OWNER, organizationId: OWN, seed: "workspace" as const };
  if (sharing === "missing") {
    h.vault.set(connectionId, KEY);
  } else if (keyed) {
    await importExternalMcpApiKeyConnection(connectionId, KEY, identity);
  } else if (["owner", "organization", "removed", "deleted-owned"].includes(sharing)) {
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
    id, label: id, serverUrl: `https://server.example.test/${id}`,
    nangoConnectionId: keyed ? connectionId : null,
    orgId: null, userId: null, enabled: true, allowedTools: null,
  };
}

async function registrationDenials(principalId: string) {
  const result = await db.query(
    `SELECT 1 FROM "${SCHEMA}".audit_events
     WHERE operation = 'use' AND resource_id = 'connector:externalMcp' AND decision = 'denied'
       AND actor_principal_id = $1 AND organization_id = $2
       AND metadata->>'reason' = 'no_candidate' AND metadata->>'source' = 'external-mcp-registry'`,
    [principalId, OWN],
  );
  return result.rows.length;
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
    for (const user of [OWNER, MEMBER, OUTSIDER]) {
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

  it("reads the key of the connection being decided when the row changes", async () => {
    // red-first-expect: Expected the original key
    const server = await newServer(randomUUID(), true, "organization");
    upsertExternalMcpServer({ ...server, scope: "workspace", allowedCatalogTools: null });
    onTestFinished(() => deleteExternalMcpServer(server.id));
    const row = getExternalMcpServerByIdFresh(server.id)!;
    const other = randomUUID();
    h.vault.set(other, "other-key");
    const read = identities.readNangoConnectionByNaturalKey;
    const spy = vi.spyOn(identities, "readNangoConnectionByNaturalKey").mockImplementationOnce(async (...args) => {
      const identity = await read(...args);
      row.nangoConnectionId = other;
      return identity;
    });
    onTestFinished(() => spy.mockRestore());
    const bearer = await resolveExternalMcpServerBearer(row, { userId: MEMBER, organizationId: OWN });
    expect(bearer, "Expected the original key").toBe(KEY);
    expect(row.nangoConnectionId).toBe(other);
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
    const query = postgres.runPostgresQueriesSync;
    const fault = vi.spyOn(postgres, "runPostgresQueriesSync").mockImplementation((input) => {
      if (input.queries.some((q) =>
        q.text.startsWith("SELECT") && q.text.includes('"external_mcp_servers"') && q.values?.[0] === unavailable
      )) {
        throw new Error("Registration unavailable");
      }
      return query(input);
    });
    onTestFinished(() => fault.mockRestore());
    const tools = await buildRegisteredExternalMcpServerTools();
    expect(tools.map((tool) => tool.serverLabel).sort(), "Expected only readable registrations")
      .toEqual([ids[0], ids[3]].map((id) => `external-${id}`).sort());
    await expect(resolveExternalMcpServerBearer(cached, { userId: OWNER, organizationId: OWN }),
      "Expected only readable registrations").rejects.toThrow("Registration unavailable");
  });

  it.each<[string, string, boolean, Sharing, boolean]>([
    ["a member uses an organization key", MEMBER, true, "organization", true],
    ["another organization cannot use the key", OUTSIDER, true, "organization", false],
    ["a colleague cannot use a private key", MEMBER, true, "owner", false],
    ["the owner uses a private key", OWNER, true, "owner", true],
    ["a missing identity blocks the key", MEMBER, true, "missing", false],
    ["a removed identity blocks even the former owner", OWNER, true, "removed", false],
    ["an unowned keyless server is open", OUTSIDER, false, "unowned", true],
    ["a member uses a shared keyless server", MEMBER, false, "organization", true],
    ["a colleague cannot use a private keyless server", MEMBER, false, "owner", false],
    ["the owner uses a private keyless server", OWNER, false, "owner", true],
    ["a retired identity closes a stored keyless server", OWNER, false, "removed", false],
    ["a deleted shared keyless server stays closed", MEMBER, false, "deleted-owned", false],
    ["a deleted unowned keyless server stays closed", OWNER, false, "deleted-unowned", false],
    ["a replacement does not authorize the cached keyless server", OWNER, false, "replaced", false],
    // red-first-pin: a deleted keyed server with a retired identity stays closed
    ["a deleted keyed server with a retired identity stays closed", OWNER, true, "deleted-owned", false],
  ])("%s", async (_, principalId, keyed, sharing, allowed) => {
    // red-first-expect: Expected the call to respect the current registration
    const message = "Expected the call to respect the current registration";
    const organizationId = principalId === OUTSIDER ? OTHER : OWN;
    h.session = {
      principalType: "HumanUser",
      principalId,
      organizationId,
      orgRole: "member",
      authSource: "ui",
      policyVersion: "test",
    };
    h.agents.length = h.proxy.length = 0;
    const id = randomUUID();
    const server = await newServer(id, keyed, sharing);
    const reads = vi.spyOn(h.vault, "get");
    onTestFinished(() => reads.mockRestore());
    onTestFinished(() => deleteExternalMcpServer(id));
    const proxyUrl = `${BASE}/api/external-mcp/proxy/${id}`;
    const authorization = keyed ? `Bearer ${KEY}` : null;
    const contacts = allowed ? [{ url: server.serverUrl, authorization }] : [];
    const deleted = sharing === "deleted-owned" || sharing === "deleted-unowned" || sharing === "replaced";
    const auditRefusal = sharing === "missing" || sharing === "removed" || deleted;
    const before = auditRefusal ? await registrationDenials(principalId) : 0;
    let retire = sharing === "removed" || sharing === "deleted-owned";

    async function cacheServer(scope: "global" | "workspace", allowedCatalogTools: string[] | null) {
      upsertExternalMcpServer({ ...server, scope, allowedCatalogTools });
      const cached = listExternalMcpServers().find((row) => row.id === id)!;
      if (deleted) {
        await db.query(`DELETE FROM "${SCHEMA}".external_mcp_servers WHERE id = $1`, [id]);
      }
      if (sharing === "replaced") {
        await db.query(
          `INSERT INTO "${SCHEMA}".external_mcp_servers
           (id, label, server_url, scope, allowed_catalog_tools, created_at)
           VALUES ($1, $1, $2, $3, $4, $5::timestamptz + interval '1 second')`,
          [id, server.serverUrl, scope, allowedCatalogTools, cached.createdAt],
        );
      }
      if (retire) {
        const connectionId = server.nangoConnectionId ?? externalMcpKeylessConnectionId(id);
        const identity = await identities.readNangoConnectionByNaturalKey("externalMcp", connectionId);
        await identities.softDeleteNangoConnection(identity!.id);
        retire = false;
      }
      return cached;
    }

    await withActorContext(h.session, async () => {
      // The list and agent discovery read global rows. Named access and the
      // proxy read a workspace row visible to every signed-in person.
      for (const scope of ["global", "workspace"] as const) {
        for (const allowedCatalogTools of [null, ["find"]]) {
          const cached = await cacheServer(scope, allowedCatalogTools);
          const expected = {
            serverUrl: allowedCatalogTools ? proxyUrl : server.serverUrl,
            headers: allowedCatalogTools || !authorization ? undefined : { Authorization: authorization },
          };
          if (scope === "global") {
            expect(await buildRegisteredExternalMcpServerTools(), message).toMatchObject(allowed ? [expected] : []);
            if (!allowedCatalogTools) {
              const bearer = resolveExternalMcpServerBearer(cached, { userId: principalId, organizationId });
              if (allowed) await expect(bearer, message).resolves.toBe(keyed ? KEY : null);
              else await expect(bearer, message).rejects.toBeInstanceOf(ConnectionUseDeniedError);
            }
          } else {
            const tool = await buildSingleExternalMcpTool(id);
            if (allowed) expect(tool).toMatchObject(expected);
            else expect(tool, message).toBeNull();
          }
        }
        if (scope === "global") {
          expect(await fetchExternalMcpToolNames(), message).toEqual(allowed ? ["find"] : []);
          expect(h.agents, message).toEqual(contacts);
        }
      }
      const request = new NextRequest(proxyUrl, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "execute_tool", arguments: { toolName: "find" } },
        }),
      });
      const response = await POST(request, { params: Promise.resolve({ serverId: id }) });
      if (!allowed && response.status === 200) {
        expect((await response.json()).error?.message, message).toContain("unknown server");
      } else {
        expect(response.status, message).toBe(allowed ? 200 : 403);
      }
      expect(h.proxy, message).toEqual(contacts);
      if (!allowed) expect(reads, message).not.toHaveBeenCalled();
    });

    if (auditRefusal) {
      expect(await registrationDenials(principalId), message).toBe(before + 1);
    }
  });
});
