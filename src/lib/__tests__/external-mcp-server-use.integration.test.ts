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

type Sharing = "organization" | "owner" | "missing" | "removed" | "unowned";

async function newServer(id: string, keyed: boolean, sharing: Sharing) {
  const connectionId = keyed ? randomUUID() : externalMcpKeylessConnectionId(id);
  const identity = { ownerUserId: OWNER, organizationId: OWN, seed: "workspace" as const };
  if (sharing === "missing") {
    h.vault.set(connectionId, KEY);
  } else if (keyed) {
    await importExternalMcpApiKeyConnection(connectionId, KEY, identity);
  } else if (sharing !== "unowned") {
    await registerExternalMcpKeylessConnectionIdentity(connectionId, identity);
  }
  if (sharing === "removed" || sharing === "owner") {
    const row = await identities.readNangoConnectionByNaturalKey("externalMcp", connectionId);
    if (!row) throw new Error("Expected a live connection for the server.");
    if (sharing === "removed") {
      await identities.softDeleteNangoConnection(row.id);
    } else {
      await writeExtensionAccessPolicy("connection", row.id, {
        ...defaultAccessPolicyForKind("connection"),
        runListVisibility: ["owner"],
        runDataVisibility: ["owner"],
        runExecuteVisibility: ["owner"],
      });
    }
  }
  return {
    id, label: id, serverUrl: `https://server.example.test/${id}`,
    nangoConnectionId: keyed ? connectionId : null,
    orgId: null, userId: null, enabled: true, allowedTools: null,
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

  it("omits only the server whose identity cannot be read", async () => {
    // red-first-expect: Expected the other servers to remain
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const failed = ids[1];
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
    const tools = await buildRegisteredExternalMcpServerTools();
    expect(tools.map((tool) => tool.serverLabel).sort(), "Expected the other servers to remain")
      .toEqual(ids.filter((id) => id !== failed).map((id) => `external-${id}`).sort());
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
  ])("%s", async (_, principalId, keyed, sharing, allowed) => {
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
    onTestFinished(() => deleteExternalMcpServer(id));
    const proxyUrl = `${BASE}/api/external-mcp/proxy/${id}`;
    const authorization = keyed ? `Bearer ${KEY}` : null;
    const contacts = allowed ? [{ url: server.serverUrl, authorization }] : [];

    await withActorContext(h.session, async () => {
      // The list and agent discovery read global rows. Named access and the
      // proxy read a workspace row visible to every signed-in person.
      for (const scope of ["global", "workspace"] as const) {
        for (const allowedCatalogTools of [null, ["find"]]) {
          upsertExternalMcpServer({ ...server, scope, allowedCatalogTools });
          const expected = {
            serverUrl: allowedCatalogTools ? proxyUrl : server.serverUrl,
            headers: allowedCatalogTools || !authorization ? undefined : { Authorization: authorization },
          };
          if (scope === "global") {
            expect(await buildRegisteredExternalMcpServerTools()).toMatchObject(allowed ? [expected] : []);
          } else {
            const tool = await buildSingleExternalMcpTool(id);
            if (allowed) expect(tool).toMatchObject(expected);
            else expect(tool).toBeNull();
          }
        }
        if (scope === "global") {
          expect(await fetchExternalMcpToolNames()).toEqual(allowed ? ["find"] : []);
          expect(h.agents).toEqual(contacts);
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
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(h.proxy).toEqual(contacts);
    });

    if (sharing === "missing" || sharing === "removed") {
      const { rows } = await db.query(
        `SELECT decision, organization_id, actor_principal_id, metadata FROM "${SCHEMA}".audit_events
         WHERE operation = 'use' AND resource_id = 'connector:externalMcp' AND actor_principal_id = $1`,
        [principalId],
      );
      expect(rows).toMatchObject([{
        decision: "denied", organization_id: OWN, actor_principal_id: principalId,
        metadata: { reason: "no_candidate", source: "external-mcp-registry" },
      }]);
    }
  });
});
