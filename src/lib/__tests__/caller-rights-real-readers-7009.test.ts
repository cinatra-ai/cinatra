import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import type { ActorContext, ProjectGrant } from "@/lib/authz/actor-context";

const caller = { userId: "bea", orgId: "studio" };
const stopped = new Error("stop before insert");
const access = vi.fn(async (_resource: unknown, _actor: Record<string, unknown>) => { throw stopped; });
const getSession = vi.fn();
const headers = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } }, ensureAssistantBootstrap: async () => {} }));
vi.mock("next/headers", () => ({ headers }));
vi.mock("@/lib/authz/enforce-resource-access", () => ({ enforceResourceAccess: access }));
vi.mock("@/lib/authz", () => import("@/lib/authz/errors"));
vi.mock("@/lib/agents-store", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));
vi.mock("../../../packages/skills/src/skills-registry", () => ({ listInstalledSkillPackages: async () => [] }));
vi.mock("../../../packages/skills/src/skills-store", () => ({}));
vi.mock("../../../packages/skills/src/skill-packages", () => ({}));
vi.mock("../../../packages/skills/src/personal-skills", () => ({}));
vi.mock("../../../packages/skills/src/extension-skill-resolver", () => ({}));
vi.mock("../../../packages/skills/src/recommendation/recommend.server", () => ({}));
vi.mock("../../../packages/skills/src/llm-matching", () => ({}));
vi.mock("../../../packages/skills/src/llm-matching/event-hooks", () => ({}));

function tables() {
  return {
    user: [{ role: "user" }],
    probe: [{ exists: true }],
    teams: [{ id: "art", name: "Art", role: "member" }],
    userTeams: [{ teamId: "art" }],
    userOrgs: [{ organizationId: "studio" }],
    owned: [{ projectId: "a", ownerLevel: "user", ownerId: "bea" }],
    currentOrgs: [{ organizationId: "studio" }],
    explicit: [{ project_id: "b", role: "write", principal_level: "user" }],
    coOwner: [{ project_id: "c" }],
    names: [{
      subjectUserId: "bea", role: "developer", scopeLevel: "organization", scopeRecordId: "studio",
      orgId: "studio", grantedBy: "ada", grantedAt: "2025-01-01", expiresAt: null,
    }],
  };
}

type Query = keyof ReturnType<typeof tables>;
let rows: ReturnType<typeof tables>;
let failure: Query | undefined;
let throws: boolean;
const seen = new Set<Query>();
const unexpected: string[] = [];

function identify(sql: string): Query {
  const text = sql.replaceAll('"', "").replace(/\s+/g, " ").toLowerCase();
  if (text.includes("from information_schema.columns")) return "probe";
  if (text.includes("from user ")) return "user";
  if (text.includes("from teammember ") && text.includes("join team ")) return "teams";
  if (text.includes("from public.teammember ")) return "userTeams";
  if (text.includes("from public.member ")) return "userOrgs";
  if (text.includes("from member ")) return "currentOrgs";
  if (text.includes("from cinatra.projects ")) return "owned";
  if (text.includes("from cinatra.project_access ")) return "explicit";
  if (text.includes("from cinatra.project_co_owners ")) return "coOwner";
  if (text.includes("from cinatra.role_grant ")) return "names";
  unexpected.push(sql);
  throw new Error(`Unexpected SQL: ${sql}`);
}

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Pool extends EventEmitter {
    query(query: string | { text: string; rowMode?: string }) {
      const { text, rowMode } = typeof query === "string" ? { text: query, rowMode: undefined } : query;
      const name = identify(text);
      seen.add(name);
      if (name === failure) {
        const error = new Error(name);
        if (throws) throw error;
        return Promise.reject(error);
      }
      const result = name === "teams" && !text.includes('"role"')
        ? rows.teams.map(({ id, name }) => ({ id, name }))
        : rows[name];
      return Promise.resolve({
        rows: rowMode === "array" ? result.map(row => Object.values(row)) : result,
        rowCount: result.length,
      });
    }
  }
  return { Pool, default: { Pool } };
});

type Tool = (input: unknown) => Promise<unknown>;
const tools: Record<string, Tool> = {};
const server = {
  registerTool(name: string, _meta: unknown, handler: Tool) { tools[name] = handler; },
} as unknown as McpRuntimeToolServer;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("__cinatraBetterAuthPool", undefined);
  vi.stubGlobal("__cinatraPooledDb", undefined);
  vi.stubEnv("SUPABASE_DB_URL", "postgres://localhost/test");
  vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
  vi.doMock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
  rows = tables();
  failure = undefined;
  throws = false;
  seen.clear();
  unexpected.length = 0;
  access.mockClear();
  headers.mockReturnValue(new Headers());
  getSession.mockResolvedValue(null);
  const { registerProjectsPrimitives } = await import("../../../packages/projects/src/mcp/registry");
  registerProjectsPrimitives(server);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // The readers may have caught the driver's error.
  expect(unexpected).toEqual([]);
});

type Rights = Pick<ActorContext, "platformRole" | "teamIds" | "projectIds" | "projectGrants"> & {
  roles?: string[];
};
const grants: ProjectGrant[] = [
  { projectId: "a", effectiveRole: "owner", accessSource: "owner" },
  { projectId: "b", effectiveRole: "write", accessSource: "user" },
  { projectId: "c", effectiveRole: "admin", accessSource: "user" },
];
const roleOnly = { platformRole: "member" } satisfies Rights;
const projects = { projectIds: ["a", "b", "c"], projectGrants: grants };
const teams = { teamIds: ["art"] };
const names = { roles: ["developer"] };
const member = { ...roleOnly, ...teams, ...projects, ...names };
const admin = { ...member, platformRole: "platform_admin", roles: ["platform_admin", "developer"] } satisfies Rights;
const noGrants = { ...roleOnly, ...teams, projectGrants: [], ...names };

async function checkRights(expected: Rights) {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  await expect(mcpRequestContextStorage.run(caller, () => tools.projects_create!({
    name: "Sample", ownerLevel: "user", ownerId: caller.userId,
  }))).rejects.toBe(stopped);
  const actor = access.mock.calls[0]![1];
  const keys = ["platformRole", "teamIds", "projectIds", "projectGrants", "roles"];
  const rights = Object.fromEntries(Object.entries(actor).filter(([key]) => keys.includes(key)));
  expect(rights, "caller rights").toStrictEqual(expected);
  if (failure) expect(seen, "caller rights").toContain(failure);
}

const session = (id: string, role: string) => ({
  user: { id, role, image: "avatar" }, session: { activeOrganizationId: "studio" },
});

// red-first-expect: caller rights
it.each([
  ["own admin", session("bea", "admin"), "user", admin, "studio"],
  ["own member", session("bea", "member"), "admin", member, "studio"],
  ["none", null, "admin", admin, undefined],
  ["other admin", session("ada", "admin"), "user", member, undefined],
  ["rejects", null, "admin", admin, undefined],
  ["no request", null, "admin", admin, undefined],
] as const)("session %s", async (name, snapshot, stored, expected, org) => {
  rows.user = [{ role: stored }];
  getSession.mockResolvedValue(snapshot);
  if (name === "rejects") getSession.mockRejectedValue(new Error("session"));
  if (name === "no request") headers.mockImplementation(() => { throw new Error("no request"); });
  await checkRights(expected);
  expect(seen.has("user"), "caller rights").toBe(org === undefined);

  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const policy = await import("@cinatra-ai/agents/auth-policy");
  const actor = vi.spyOn(policy, "actorContextFromMcpRequest");
  const { registerSkillsPrimitives } = await import("../../../packages/skills/src/mcp/registry");
  registerSkillsPrimitives(server);
  await mcpRequestContextStorage.run({ userId: caller.userId }, () => tools.skills_packages_list!({}));
  expect(actor, "caller rights").toHaveBeenCalledWith(expect.objectContaining({ userId: caller.userId }), org);
});

// red-first-expect: caller rights
it.each([
  ["admin", "user, admin", admin],
  ["member", "user", member],
  ["missing", null, member],
  ["rejects", "admin", {}],
  ["throws", "admin", {}],
] as const)("stored role %s", async (name, role, expected) => {
  rows.user = role ? [{ role }] : [];
  if (name === "rejects" || name === "throws") failure = "user";
  throws = name === "throws";
  await checkRights(expected);
  expect(seen, "caller rights").toContain("user");
});

// red-first-expect: caller rights
it.each([
  ["some", undefined, member],
  ["none", undefined, { ...roleOnly, ...projects, ...names }],
  ["rejects", "teams", roleOnly],
  ["throws", "teams", roleOnly],
  ["probe fails", "probe", member],
] as const)("teams %s", async (name, query, expected) => {
  if (name === "none") rows.teams = rows.userTeams = [];
  failure = query;
  throws = name === "throws";
  await checkRights(expected);
});

// red-first-expect: caller rights
it.each([
  ["some", undefined, member],
  ["none", undefined, noGrants],
  ["user teams", "userTeams", roleOnly],
  ["user organizations", "userOrgs", roleOnly],
  ["owned projects", "owned", roleOnly],
  ["current organizations", "currentOrgs", roleOnly],
  ["explicit access", "explicit", roleOnly],
  ["co-owner", "coOwner", roleOnly],
  ["throws", "explicit", roleOnly],
] as const)("grants %s", async (name, query, expected) => {
  if (name === "none") rows.owned = rows.explicit = rows.coOwner = [];
  failure = query;
  throws = name === "throws";
  await checkRights(expected);
});

// red-first-expect: caller rights
it.each([
  ["some", member],
  ["none", { ...roleOnly, ...teams, ...projects }],
  ["rejects", roleOnly],
  ["throws", roleOnly],
] as const)("role names %s", async (name, expected) => {
  if (name === "none") rows.names = [];
  if (name === "rejects" || name === "throws") failure = "names";
  throws = name === "throws";
  await checkRights(expected);
});
