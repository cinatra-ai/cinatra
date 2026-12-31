/**
 * Which person the MCP transport states as the maker of a call (cinatra#7169). A tool
 * reads it from the request context while the call runs, behind the real mount and the
 * real decision on whether the call may run.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const db = vi.hoisted(() => ({ memberships: ["org-token"] as string[], isMember: true }));
vi.mock("@/lib/better-auth-db", async (original) => ({
  ...(await original<typeof import("@/lib/better-auth-db")>()),
  betterAuthPool: {
    query: async (sql: string) => {
      if (sql.includes(`role = 'admin'`)) return { rows: [{ id: "person-admin", userId: "person-admin", orgId: "org-admin" }] };
      if (sql.includes("FROM public.organization")) return { rows: [{ id: "org-oldest" }] };
      if (sql.includes(`SELECT "organizationId" FROM public."member"`)) return { rows: db.memberships.map((organizationId) => ({ organizationId })) };
      if (sql.includes(`FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2`)) return { rows: db.isMember ? [{ one: 1 }] : [] };
      return { rows: [{ one: 1 }] };
    },
  },
}));
const verifyAccessToken = vi.hoisted(() => vi.fn(async (..._asked: unknown[]) => ({})));
// The check of a token is stood in for. By their place: the package can hold another copy of them than the root.
vi.mock("../../../../../packages/mcp-server/node_modules/better-auth/dist/client/index.mjs", async (original) => ({
  ...(await original<object>()),
  createAuthClient: () => ({ verifyAccessToken }),
}));
vi.mock("../../../../../packages/mcp-server/src/service-accounts", async (original) => ({
  ...(await original<object>()),
  readServiceAccountByClientId: async (clientId: string) => (clientId === "machine" ? { userId: "person-creator", organizationId: "org-machine" } : null),
}));
const bypass = vi.hoisted(() => ({ active: false }));
vi.mock("../../../../../packages/mcp-server/src/dev-admin-bypass", async (original) => ({
  ...(await original<object>()),
  grantDevAdminBypassThroughPort: () => bypass.active,
}));
vi.mock("../../../../../packages/mcp-server/src/llm-credentials", async (original) => ({
  ...(await original<object>()),
  getTrustedTokenOrigins: () => ["http://localhost"],
}));
vi.mock("../../../../../packages/mcp-server/node_modules/@better-auth/oauth-provider/dist/client-resource.mjs", () => ({ oauthProviderResourceClient: () => ({}) }));
vi.mock("../../../../../packages/mcp-server/src/delegated-chat-admission", async (original) => ({
  ...(await original<object>()),
  evaluateDelegatedChatAdmission: () => ({ allowed: true, admittedClass: "read" }),
}));
vi.mock("@/lib/extension-host-context", () => ({ prepareDeclaredRunToolArguments: async (_name: string, args: unknown) => args }));
// What the host has registered: the tool that a nested call reaches.
const host = vi.hoisted(() => ({ tools: new Map<string, unknown>() }));
vi.mock("@/lib/mcp-server", () => ({ buildHostSelfPrimitiveHandlers: async () => host.tools }));
vi.mock("@/lib/mcp-logging", () => ({ writeMcpServerLogFile: async () => undefined }));

import { createMcpServerMount } from "../../../../../packages/mcp-server/src/index";
import { mcpRequestContextStorage, type DelegatedMcpActor } from "../../../../../packages/mcp-server/src/request-context";
import { personWhoCalls } from "../../../../../packages/agents/src/frame-role-hints";
import { buildReplayedExtensionToolConfig, createSelfPrimitiveRecordingServer } from "@/lib/extension-mcp-registry";
import { __resetHostSelfPrimitiveHandlers, callHostPrimitive } from "@/lib/extension-self-mcp";

const token = (claims: object) => ["{}", JSON.stringify(claims), "s"].map((part) => Buffer.from(part).toString("base64url")).join(".");
const PERSON_TOKEN = token({ sub: "person-1", azp: "client-1" });
const MACHINE_TOKEN = token({ azp: "machine" });

/** A tool of the host that answers with the person its caller is, under a name the authorization inventory classifies. */
const compile = (server: { registerTool: (...args: never[]) => unknown }, seen: unknown[]) =>
  (server.registerTool as (...args: unknown[]) => unknown)("agent_update", { title: "Who", description: "who", inputSchema: z.object({}) }, async () => {
    const store = mcpRequestContextStorage.getStore();
    seen.push(personWhoCalls({ actorType: "model", userId: store?.userId }));
    return { content: [{ type: "text", text: "ok" }] };
  });

async function callTool(input: Call) {
  const seen: unknown[] = [];
  const { text } = await postTo("agent_update", input, (srv) => {
    srv.registerTool("agent_update", { title: "Who", description: "who", inputSchema: z.object({}) }, async () => {
      const store = mcpRequestContextStorage.getStore();
      seen.push({ personOfCall: store?.personOfCall, orgId: store?.orgId });
      return { content: [{ type: "text", text: "ok" }] };
    });
  });
  return { seen, text };
}

type Call = { bearer?: string; session?: object | null; delegated?: Partial<DelegatedMcpActor> };
async function postTo(tool: string, input: Call, registerCapabilities: Parameters<typeof createMcpServerMount>[0]["registerCapabilities"]) {
  const mount = createMcpServerMount({
    auth: {} as never,
    getSession: async () => (input.session ?? null) as never,
    verifyDelegatedActorToken: async () => (input.delegated ?? null) as never,
    registerCapabilities,
  });
  const response = await mount.TransportHandlers.POST(new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...(input.bearer ? { authorization: `Bearer ${input.bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: {} } }),
  }));
  expect(response.status, await response.clone().text()).toBe(200);
  return { text: await response.text() };
}

async function contextOfCall(input: Parameters<typeof callTool>[0]) {
  const { seen, text } = await callTool(input);
  expect(seen, text).toHaveLength(1);
  return seen[0] as { personOfCall: unknown; orgId: unknown };
}

beforeEach(() => {
  bypass.active = false;
  db.memberships = ["org-token"];
  db.isMember = true;
  vi.stubEnv("A2A_DEV_BYPASS", "true");
  return () => vi.unstubAllEnvs();
});

describe("the person of a call", () => {
  const session = (activeOrganizationId?: string) => ({ user: { id: "person-2" }, session: { activeOrganizationId } });

  it("is the person of a session, with the organization of that session", async () => {
    // red-first-expect: to deeply equal
    expect((await contextOfCall({ bearer: PERSON_TOKEN, session: session("org-session") })).personOfCall)
      .toEqual({ userId: "person-2", organizationId: "org-session" });
  });

  it("gives the request the organization of the session too, so the call may run without a development fallback", async () => {
    vi.stubEnv("A2A_DEV_BYPASS", "");
    // red-first-expect: to have a length of 1
    expect(await contextOfCall({ bearer: PERSON_TOKEN, session: session("org-session") }))
      .toEqual({ personOfCall: { userId: "person-2", organizationId: "org-session" }, orgId: "org-session" });
  });

  it("does not take an organization of the session that the person has left", async () => {
    db.isMember = false;
    // red-first-expect: to deeply equal
    expect(await contextOfCall({ bearer: PERSON_TOKEN, session: session("org-session") }))
      .toEqual({ personOfCall: { userId: "person-2", organizationId: null }, orgId: "org-oldest" });
    vi.stubEnv("A2A_DEV_BYPASS", "");
    const refused = await callTool({ bearer: PERSON_TOKEN, session: session("org-session") });
    expect(refused.seen).toEqual([]);
    expect(refused.text).toContain("not_org_member");
  });

  it("is the subject of a verified token, with their only organization", async () => {
    // red-first-expect: to deeply equal
    expect((await contextOfCall({ bearer: PERSON_TOKEN })).personOfCall).toEqual({ userId: "person-1", organizationId: "org-token" });
  });

  it("has no organization where a development installation fills one in", async () => {
    db.memberships = ["org-token", "org-other"];
    // red-first-expect: to deeply equal
    expect(await contextOfCall({ bearer: PERSON_TOKEN }))
      .toEqual({ personOfCall: { userId: "person-1", organizationId: null }, orgId: "org-oldest" });
    expect(await contextOfCall({ bearer: PERSON_TOKEN, session: session() }))
      .toEqual({ personOfCall: { userId: "person-2", organizationId: null }, orgId: "org-oldest" });
  });

  const delegated = { userId: "person-1", orgId: "org-1", platformRole: "member" as const };
  it.each<[string, Parameters<typeof contextOfCall>[0], boolean]>([
    ["a service account", { bearer: MACHINE_TOKEN }, false],
    ["the local operator without a credential of a person", {}, true],
    ["a token that was not verified, also when it names the first administrator", { bearer: token({ sub: "person-admin", azp: "client-1" }) }, true],
    ["a delegated chat", { bearer: "delegated", delegated: { ...delegated, delegation: "chat" } }, false],
    ["a delegated run, also beside a session", {
      bearer: "delegated", session: session("org-session"),
      delegated: { ...delegated, delegation: "agent_run", runId: "run-1", oboCeiling: [] as never },
    }, false],
  ])("is nobody for %s", async (_who, call, bypassActive) => {
    bypass.active = bypassActive;
    // red-first-expect: to be null
    expect((await contextOfCall(call)).personOfCall).toBeNull();
  });

  it.each([["host", false], ["extension", true]] as const)(
    "is nobody for a call that a tool of the %s makes inside the request of a person", async (_owner, isOfExtension) => {
      const nested: unknown[] = [];
      const own: unknown[] = [];
      host.tools = new Map();
      __resetHostSelfPrimitiveHandlers();
      compile(createSelfPrimitiveRecordingServer(host.tools as never), nested);
      const config = { title: "Outer", description: "outer", inputSchema: z.object({}) };
      const provenance = {
        ownerPackage: "@acme/outer", resolvedVersion: "1.0.0",
        dispatchTarget: { kind: "extension-default" as const, packageName: "@acme/outer", version: "1.0.0", name: "agent_list" },
      };
      const { text } = await postTo("agent_list", { bearer: PERSON_TOKEN, session: session("org-session") }, (srv) => {
        srv.registerTool("agent_list", (isOfExtension ? buildReplayedExtensionToolConfig("agent_list", { delegatedChat: undefined } as never, provenance) : config) as typeof config, async () => {
          own.push(mcpRequestContextStorage.getStore()?.personOfCall);
          await callHostPrimitive("agent_update", {});
          return { content: [{ type: "text", text: "ok" }] };
        });
      });
      expect(own, text).toEqual([{ userId: "person-2", organizationId: "org-session" }]);
      // red-first-expect: to deeply equal
      expect(nested, text).toEqual([null]);
    });
});
