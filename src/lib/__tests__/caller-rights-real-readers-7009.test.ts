import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import type { ActorContext, ProjectGrant } from "@/lib/authz/actor-context";

const caller = { userId: "bea", orgId: "studio" };
const stopped = new Error("stop before insert");
const access = vi.fn(async (_resource: unknown, _actor: Record<string, unknown>) => { throw stopped; });
const getSession = vi.fn();
const headers = vi.fn();
const joinDefault = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } }, ensureAssistantBootstrap: async () => {}, ensureDefaultOrganizationMembership: joinDefault }));
vi.mock("next/headers", () => ({ headers }));
vi.mock("@/lib/authz/enforce-resource-access", () => ({ enforceResourceAccess: access }));
vi.mock("@/lib/authz", () => import("@/lib/authz/errors"));

function tables() {
  return {
    listed: [{
      id: "a", name: "Sample", owner_level: "user", owner_id: "bea", organization_id: "studio",
      description: null, visibility: "private", slug: "sample", created_at: new Date(), archived_at: null,
    }],
    user: [{ role: "user" }],
    probe: [{ exists: true }],
    teams: [{ id: "art", name: "Art", role: "member" }],
    userTeams: [{ teamId: "art" }],
    userOrgs: [{ organizationId: "studio" }],
    owned: [{ projectId: "a", ownerLevel: "user", ownerId: "bea" }],
    currentOrgs: [{ organizationId: "studio" }],
    orgRole: [{ role: "owner" }],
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
  if (/^select role from member /.test(text)) return "orgRole";
  if (text.includes("from member ")) return "currentOrgs";
  if (text.includes("from cinatra.projects ") && text.includes("where id = any")) return "listed";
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
  getSession.mockReset().mockResolvedValue(null);
  joinDefault.mockReset().mockResolvedValue(false);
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

type Rights = Pick<ActorContext, "platformRole" | "orgRole" | "teamIds" | "teamRoles" | "projectIds" | "projectGrants"> & {
  roles?: string[];
};
const grants: ProjectGrant[] = [
  { projectId: "a", effectiveRole: "owner", accessSource: "owner" },
  { projectId: "b", effectiveRole: "write", accessSource: "user" },
  { projectId: "c", effectiveRole: "admin", accessSource: "user" },
];
const roleOnly = { platformRole: "member" } satisfies Rights;
const projects = { projectIds: ["a", "b", "c"], projectGrants: grants };
const organization = { orgRole: "org_owner" } as const;
const teams: Pick<Rights, "teamIds" | "teamRoles"> = { teamIds: ["art"], teamRoles: { art: "member" } };
const names = { roles: ["developer"] };
const member = { ...roleOnly, ...organization, ...teams, ...projects, ...names };
const admin = { ...member, platformRole: "platform_admin", roles: ["platform_admin", "developer"] } satisfies Rights;
const noGrants = { ...roleOnly, ...organization, ...teams, projectGrants: [], ...names };

/** The request carries an administrator role, which a person's own call never takes over. */
async function checkRights(expected: Rights, frame: McpRequestContext = { ...caller, orgRole: "org_admin" }) {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  await expect(mcpRequestContextStorage.run(frame, () => tools.projects_create!({
    name: "Sample", ownerLevel: "user", ownerId: caller.userId,
  }))).rejects.toBe(stopped);
  const actor = access.mock.calls[0]![1];
  const keys = ["platformRole", "orgRole", "teamIds", "teamRoles", "projectIds", "projectGrants", "roles"];
  const rights = Object.fromEntries(Object.entries(actor).filter(([key]) => keys.includes(key)));
  expect(rights, "caller rights").toStrictEqual(expected);
  if (failure) expect(seen, "caller rights").toContain(failure);
  return actor;
}

const session = (id: string, role: string) => ({
  user: { id, role, image: "avatar" }, session: { activeOrganizationId: "studio" },
});

// red-first-expect: caller rights
it.each([
  ["own admin", session("bea", "admin"), "user", admin, false],
  ["own member", session("bea", "member"), "admin", member, false],
  ["none", null, "admin", admin, true],
  ["other admin", session("ada", "admin"), "user", member, true],
  ["rejects", null, "admin", admin, true],
  ["no request", null, "admin", admin, true],
] as const)("session %s", async (name, snapshot, stored, expected, readsStoredRole) => {
  rows.user = [{ role: stored }];
  getSession.mockResolvedValue(snapshot);
  if (name === "rejects") getSession.mockRejectedValue(new Error("session"));
  if (name === "no request") headers.mockImplementation(() => { throw new Error("no request"); });
  await checkRights(expected);
  expect(seen.has("user"), "caller rights").toBe(readsStoredRole);
});

// red-first-expect: caller rights
it.each([
  ["admin", "user, admin", admin],
  ["member", "user", member],
  ["missing", null, member],
  ["rejects", "admin", member],
  ["throws", "admin", member],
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
  ["none", undefined, { ...roleOnly, ...organization, ...projects, ...names }],
  ["rejects", "teams", roleOnly],
  ["throws", "teams", roleOnly],
  // Without the role column the teams are read, and no role in them is known.
  ["probe fails", "probe", { ...roleOnly, ...organization, teamIds: teams.teamIds, ...projects, ...names }],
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
  ["organization role", "orgRole", roleOnly],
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
  ["none", { ...roleOnly, ...organization, ...teams, ...projects }],
  ["rejects", roleOnly],
  ["throws", roleOnly],
] as const)("role names %s", async (name, expected) => {
  if (name === "none") rows.names = [];
  if (name === "rejects" || name === "throws") failure = "names";
  throws = name === "throws";
  await checkRights(expected);
});

describe.each(["projects", "extensions"])("%s: the organization of a call", (group) => {
  const own = session("bea", "admin");
  const without = { ...own, session: { activeOrganizationId: null } };
  it.each([
    ["the stated one, whatever the session names", "studio", [{ ...own, session: { activeOrganizationId: "office" } }], undefined, undefined],
    ["none, beside the caller's own session with one", null, [own], undefined, undefined],
    ["none, beside the session of another person", null, [session("ada", "admin")], undefined, undefined],
    ["none, where the sign-in puts the person into the default one", null, [without, own], true, undefined],
    ["none for a chat that states none", null, [own], undefined, { delegation: "chat", userId: "bea", platformRole: "platform_admin", orgId: null }],
  ] as const)("%s", async (_, orgId, snapshots, joins, delegatedActor) => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    // A chat brings its role with the request; for a direct call the sign-in is asked.
    const frame: McpRequestContext = {
      userId: "bea", orgRole: "org_admin", orgId, delegatedActor: delegatedActor ?? null,
      ...(delegatedActor && { platformRole: delegatedActor.platformRole }),
    };
    rows.user = [{ role: "admin" }];
    getSession.mockReset();
    for (const snapshot of snapshots) getSession.mockResolvedValueOnce(snapshot);
    if (joins) joinDefault.mockResolvedValue(true);

    let actor: Record<string, unknown>;
    if (group === "projects") {
      actor = await checkRights(orgId ? admin : { platformRole: "platform_admin", roles: ["platform_admin"] }, frame);
      expect(actor.organizationId).toBe(orgId ?? undefined);
    } else {
      // Observe the actor at dispatch. Missing confirmation stops the real handler before any writes.
      const module = await import("../../../packages/extensions/src/mcp/handlers");
      const handlers = module.createExtensionsPrimitiveHandlers();
      const dispatch = vi.spyOn(handlers, "extensions_force_delete");
      vi.spyOn(module, "createExtensionsPrimitiveHandlers").mockReturnValue(handlers);
      const { registerExtensionsPrimitives } = await import("../../../packages/extensions/src/mcp/registry");
      registerExtensionsPrimitives(server);
      const reply = mcpRequestContextStorage.run(frame, () => tools.extensions_force_delete!({}));
      await expect(reply).rejects.toThrow("requires confirmDestructive");
      actor = dispatch.mock.calls[0]![1] as unknown as Record<string, unknown>;
    }
    expect(actor.orgId).toBe(orgId ?? undefined);
    // The project tools read the role that is stored for the organization of the call (cinatra#7765).
    const orgRole = group === "projects" ? "org_owner" : "org_admin";
    expect(actor.orgRole, "caller rights").toBe(orgId ? orgRole : undefined);
    // Every direct call read the sign-in for the role, twice where that changed the session.
    expect(getSession).toHaveBeenCalledTimes(delegatedActor ? 0 : snapshots.length);
    expect(joinDefault).toHaveBeenCalledTimes(joins ? 1 : 0);
  });
});
