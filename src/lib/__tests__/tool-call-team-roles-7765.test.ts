/**
 * cinatra#7765: a tool call knows the same teams, team roles, project access and
 * organization role of its caller as a page does, and a read that fails stops it.
 *
 * Real: the page road (`requireActorContext`), the tool road
 * (`actorContextFromMcpRequest`) and the readers under both. Doubles: the database
 * driver and the signed-in person. All people are made up.
 *
 * red-first-pin: a person's own call a person named in the request of another person has no role: their own request
 * red-first-pin: a person's own call a person named in the request of another person has no role: their chat
 * red-first-pin: what the organization role opens an administrator of another organization changes a workspace skill: false
 * red-first-pin: the update of an installed agent keeps its own rule goes by the organization role that the request carries
 * red-first-pin: the update of an installed agent keeps its own rule goes by the stored role when the request carries no role of the person there: none
 * red-first-pin: the update of an installed agent keeps its own rule goes by the stored role when the request carries no role of the person there: one of another organization
 * red-first-pin: the update of an installed agent keeps its own rule goes by the stored role when the request carries no role of the person there: one of another person
 * red-first-pin: the update of an installed agent keeps its own rule goes by the stored role when the request carries no role of the person there: no request at all
 * red-first-pin: the update of an installed agent keeps its own rule never answers yes while a read fails: teams
 * red-first-pin: the update of an installed agent keeps its own rule never answers yes while a read fails: projects
 * red-first-pin: a read that fails leaves the project tools without any role: teams
 * red-first-pin: a read that fails leaves the project tools without any role: projects
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { McpRequestContext } from "@cinatra-ai/mcp-server";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

type Person = { orgs: Record<string, string>; teams: Array<{ id: string; org: string; role: string }> };
const PEOPLE: Record<string, Person> = {
  // Administers the team Art, and the organization Office beside it.
  ada: { orgs: { studio: "member", office: "admin" }, teams: [{ id: "art", org: "studio", role: "admin" }] },
  // An ordinary member of the team.
  bea: { orgs: { studio: "member" }, teams: [{ id: "art", org: "studio", role: "member" }] },
  // Administers another team only.
  dan: { orgs: { studio: "member" }, teams: [{ id: "board", org: "studio", role: "admin" }] },
  // Administers the organization and no team.
  eve: { orgs: { studio: "admin" }, teams: [] },
  // Administers the organization and the team.
  fay: { orgs: { studio: "admin" }, teams: [{ id: "art", org: "studio", role: "admin" }] },
};

const PROJECTS = [
  { id: "p-art", level: "team", owner: "art" },
  { id: "p-studio", level: "organization", owner: "studio" },
];

const { getSession, db } = vi.hoisted(() => ({ getSession: vi.fn(), db: { failing: "", projectReads: 0 } }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession } },
  ensureAssistantBootstrap: async () => {},
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

function answer(sql: string, values: string[]): Array<Record<string, unknown>> {
  const text = sql.replaceAll('"', "").replace(/\s+/g, " ").toLowerCase();
  const has = (value: string) => values.includes(value);
  const person = Object.entries(PEOPLE).find(([id]) => has(id))?.[1];
  const named = (name: string) => {
    if (db.failing === name) throw new Error(`no answer: ${name}`);
  };
  if (text.includes("information_schema.columns")) {
    named("team role column");
    return [{ exists: true }];
  }
  if (text.includes("project_access") || text.includes("project_co_owners")) return [];
  if (text.includes("projects")) {
    named("projects");
    db.projectReads += 1;
    // The project tools read a second time, for the organization of the call alone.
    if (db.projectReads === 2) named("the organization's projects");
    return PROJECTS.filter((p) => has(p.owner)).map((p) => ({ projectId: p.id, ownerLevel: p.level, ownerId: p.owner }));
  }
  const bound = text.includes("organizationid = $");
  if (text.includes("select tm.teamid")) {
    return (person?.teams ?? []).filter((t) => !bound || has(t.org)).map((t) => ({ teamId: t.id }));
  }
  if (text.includes("teammember") && text.includes("join")) {
    named("teams");
    return (person?.teams ?? []).filter((t) => has(t.org)).map((t) => ({ id: t.id, name: t.id, role: t.role, teamId: t.id }));
  }
  if (text.includes("teammember")) return (person?.teams ?? []).map((t) => ({ teamId: t.id }));
  if (/from (public\.)?member/.test(text)) {
    if (/^select role /.test(text)) {
      named("organization role");
      return Object.entries(person?.orgs ?? {}).filter(([org]) => has(org)).map(([, role]) => ({ role }));
    }
    return Object.keys(person?.orgs ?? {}).filter((org) => !bound || has(org)).map((organizationId) => ({ organizationId }));
  }
  if (/from (public\.)?user/.test(text)) return [{ role: "user" }];
  if (text.includes("role_grant")) return [];
  throw new Error(`unexpected SQL: ${sql}`);
}

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Pool extends EventEmitter {
    async query(query: string | { text: string; rowMode?: string; values?: unknown[] }, given?: unknown[]) {
      const { text, rowMode, values } = typeof query === "string" ? { text: query, rowMode: undefined, values: undefined } : query;
      const flat = [...(given ?? []), ...(values ?? [])].flat().map(String);
      const rows = answer(text, flat);
      return { rows: rowMode === "array" ? rows.map((row) => Object.values(row)) : rows, rowCount: rows.length };
    }
  }
  return { Pool, default: { Pool } };
});

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("__cinatraBetterAuthPool", undefined);
  vi.stubGlobal("__cinatraPooledDb", undefined);
  vi.stubEnv("SUPABASE_DB_URL", "postgres://made-up.invalid/none");
  vi.doMock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
  db.failing = "";
  db.projectReads = 0;
  getSession.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const rightsOf = ({ organizationId, orgRole, teamIds, teamRoles, projectGrants, projectIds }: ActorContext) => ({
  organizationId, orgRole, teamIds, teamRoles, projectGrants, projectIds,
});

async function onPage(id: string) {
  getSession.mockResolvedValue({
    user: { id, role: "member", image: "avatar" },
    session: { activeOrganizationId: "studio" },
  });
  const { requireActorContext } = await import("@/lib/auth-session");
  return rightsOf(await requireActorContext());
}

// The stored roles of Fay are those of an administrator; her request carries a member.
const RAN: McpRequestContext = { userId: "fay", orgId: "studio", orgRole: "member" };
const CEILING = [{ tier: "organization", id: "studio" }, { tier: "team", id: "art" }] as NonNullable<McpRequestContext["oboCeiling"]>;
const inChat = (id: string): McpRequestContext["delegatedActor"] =>
  ({ delegation: "chat", userId: id, orgId: "studio", platformRole: "member" });

async function throughTool(
  id: string,
  { orgId = "studio", frame = {}, actor = {} }: {
    orgId?: string;
    frame?: McpRequestContext;
    actor?: Partial<PrimitiveActorContext>;
  } = {},
) {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const { actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
  return mcpRequestContextStorage.run({ userId: id, orgId: "studio", userIsCaller: true, ...frame }, () =>
    actorContextFromMcpRequest({ actorType: "model", source: "agent", userId: id, ...actor } as PrimitiveActorContext, orgId));
}

/** The rights the project tools read for the caller. */
async function throughProjectTool(id: string, frame: McpRequestContext = {}) {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const { resolveCallerRights } = await import("@cinatra-ai/agents/frame-role-hints");
  const store = { userId: id, orgId: "studio", userIsCaller: true, ...frame };
  return mcpRequestContextStorage.run(store, () => resolveCallerRights(store));
}

const grant = (projectId: string, effectiveRole: string, accessSource: string) => ({ projectId, effectiveRole, accessSource });

describe("a person's own call", () => {
  it.each([
    ["ada", "member", { art: "team_admin" }, [grant("p-art", "admin", "team"), grant("p-studio", "read", "organization")]],
    ["dan", "member", { board: "team_admin" }, [grant("p-studio", "read", "organization")]],
    ["eve", "org_admin", undefined, [grant("p-studio", "admin", "organization")]],
    ["bea", "member", { art: "member" }, [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")]],
  ])("%s has the same rights on a page and through a tool", async (id, orgRole, teamRoles, projectGrants) => {
    const page = await onPage(id);
    expect(page).toEqual({
      organizationId: "studio",
      orgRole,
      teamIds: Object.keys(teamRoles ?? {}),
      teamRoles,
      projectGrants,
      projectIds: projectGrants.map((one) => one.projectId),
    });
    expect(rightsOf(await throughTool(id))).toEqual(page);
    expect(rightsOf(await throughTool(id, { frame: { delegatedActor: inChat(id) } }))).toEqual(page);
    const { teamIds } = page;
    for (const frame of [{}, { delegatedActor: inChat(id) }]) {
      const rights = await throughProjectTool(id, frame);
      expect(rights).toEqual({ platformRole: "member", orgRole, teamIds, projectGrants, roleNames: [], ...(teamRoles && { teamRoles }) });
    }
  });

  it("a former administrator has the rights of a member from the next call on", async () => {
    PEOPLE.cem = { orgs: { studio: "admin" }, teams: [{ id: "art", org: "studio", role: "admin" }] };
    expect(await throughTool("cem")).toMatchObject({ orgRole: "org_admin", teamRoles: { art: "team_admin" } });
    PEOPLE.cem = PEOPLE.bea!;
    const now = rightsOf(await throughTool("cem", { frame: { orgRole: "org_admin" } }));
    expect(now).toMatchObject({
      orgRole: "member",
      teamRoles: { art: "member" },
      projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")],
    });
    const { orgRole, teamIds, teamRoles, projectGrants } = now;
    expect(await throughProjectTool("cem", { orgRole: "org_admin" })).toEqual({
      platformRole: "member", orgRole, teamIds, teamRoles, projectGrants, roleNames: [],
    });
    expect(now).toEqual(await onPage("cem"));
  });

  it("a page also lists the projects of the person's other organization, a tool call has those of its own", async () => {
    PROJECTS.push({ id: "p-office", level: "organization", owner: "office" });
    try {
      expect((await onPage("ada")).projectIds).toEqual(["p-art", "p-office", "p-studio"]);
      expect((await throughTool("ada")).projectIds).toEqual(["p-art", "p-studio"]);
      expect((await throughTool("ada", { frame: { delegatedActor: inChat("bea") } })).projectIds).toEqual(["p-art", "p-studio"]);
    } finally {
      PROJECTS.pop();
    }
  });

  it("has the organization role of the organization it acts in, and none in another one", async () => {
    expect((await throughTool("ada", { orgId: "office", frame: { orgId: "office", orgRole: "member" } })).orgRole).toBe("org_admin");
    expect((await throughTool("ada", { orgId: "office", frame: { orgRole: "member" } })).orgRole).toBeUndefined();
    const elsewhere = await throughTool("ada", { frame: { orgId: "office", orgRole: "org_admin" } });
    expect(elsewhere.orgRole).toBeUndefined();
    expect(elsewhere).toMatchObject({ teamIds: ["art"], teamRoles: undefined });
    expect((await throughTool("eve", { orgId: "office", frame: { orgId: "office", orgRole: "org_admin" } })).orgRole).toBeUndefined();
  });

  it.each([
    ["the same", "studio", true],
    ["another", "office", false],
    ["a null", null, false],
    ["no", undefined, false],
  ] as const)("has its roles in an organization only when the request states it: %s organization", async (_label, orgId, counts) => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { resolveCallerRights } = await import("@cinatra-ai/agents/frame-role-hints");
    const frame = { userId: "fay", orgId, orgRole: "org_admin" as const, userIsCaller: true };
    const projectTool = await mcpRequestContextStorage.run(frame, () => resolveCallerRights({ userId: "fay", orgId: "studio" }));
    for (const caller of [await throughTool("fay", { frame }), projectTool]) {
      expect(caller.orgRole).toBe(counts ? "org_admin" : undefined);
      expect(caller.teamRoles).toEqual(counts ? { art: "team_admin" } : undefined);
      expect(caller.teamIds).toEqual(["art"]);
      expect(caller.projectGrants).toContainEqual(grant("p-art", counts ? "admin" : "read", "team"));
    }
  });

  it.each(["office", undefined])("a chat gets no role in an organization it does not act in: %s", async (orgId) => {
    const chat = { ...inChat("ada"), orgId } as McpRequestContext["delegatedActor"];
    const frame = { orgRole: "org_admin" as const, delegatedActor: chat };
    const caller = await throughTool("ada", { frame });
    expect(caller.orgRole).toBeUndefined();
    const project = await throughProjectTool("ada", frame);
    expect(project).toMatchObject({ teamIds: ["art"], projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")] });
    expect(project).not.toHaveProperty("orgRole");
    expect(project).not.toHaveProperty("teamRoles");
    expect(caller).toMatchObject({ teamIds: ["art"], projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")] });
    expect(caller.teamRoles).toBeUndefined();
  });

  it.each<[string, McpRequestContext]>([
    ["their own request", { userId: "bea" }],
    ["their chat", { userId: "bea", delegatedActor: inChat("bea") }],
  ])("a person named in the request of another person has no role: %s", async (_label, frame) => {
    const ada = await throughTool("ada", { frame: { ...frame, orgRole: "org_admin" } });
    expect(ada.orgRole).toBeUndefined();
    expect(ada).toMatchObject({ teamIds: ["art"], projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")] });
    expect(ada.teamRoles).toBeUndefined();
  });

  it("is no team administrator while the team roles cannot be read", async () => {
    db.failing = "team role column";
    const caller = await throughTool("ada");
    expect(caller).toMatchObject({ teamIds: ["art"] });
    expect(caller.teamRoles).toBeUndefined();
    expect(caller.projectGrants).toContainEqual(grant("p-art", "read", "team"));
  });
});

describe("what the organization role opens", () => {
  const skill = { resourceType: "skill" as const, resourceId: "s", level: "workspace" };

  it.each<[string, boolean, string, McpRequestContext]>([
    ["an administrator", true, "eve", {}],
    ["an administrator in the chat", true, "eve", { delegatedActor: inChat("eve") }],
    ["a member", false, "bea", { orgRole: "org_admin" }],
    ["an administrator of another organization", false, "ada", { orgId: "office", orgRole: "org_admin" }],
  ])("%s changes a workspace skill: %s", async (_label, allowed, id, frame) => {
    const { requireResourceAccess } = await import("@cinatra-ai/agents/auth-policy");
    const caller = await throughTool(id, { frame });
    expect(() => requireResourceAccess(caller, skill)).not.toThrow();
    const change = () => requireResourceAccess(caller, skill, "manage");
    if (allowed) expect(change).not.toThrow();
    else expect(change).toThrow("Access denied.");
  });
});

describe("the update of an installed agent keeps its own rule", () => {
  const AGENT = {
    packageName: "@studio/note-agent",
    installedVersion: "1.0.0",
    template: {
      id: "t-note", orgId: "studio", ownerLevel: "organization", ownerId: "studio",
      agentAuthPolicy: {
        runListVisibility: ["org"], runDataVisibility: ["org"], runExecuteVisibility: ["org"], allowRunSharing: false,
      },
    },
  };
  const mayUpdate = async (id: string, frame: McpRequestContext | null = {}) => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { mayEditInstalledAgent } = await import("../../../packages/agents/src/mcp/agent-creation-update");
    const ask = () => mayEditInstalledAgent({ userId: id } as never, "studio", AGENT as never);
    return frame ? mcpRequestContextStorage.run({ userId: id, orgId: "studio", userIsCaller: true, ...frame }, ask) : ask();
  };

  it("goes by the organization role that the request carries", async () => {
    expect(await mayUpdate("eve", { orgRole: "org_admin" })).toBe(true);
    // Eve is stored as an administrator; her request carries a member.
    expect(await mayUpdate("eve", { orgRole: "member" })).toBe(false);
    expect(await mayUpdate("eve", { orgRole: "member", delegatedActor: inChat("eve") })).toBe(false);
  });

  it.each<[string, McpRequestContext | null]>([
    ["none", {}],
    ["one of another organization", { orgId: "office", orgRole: "member" }],
    ["one of another person", { userId: "dan", orgRole: "member" }],
    ["no request at all", null],
  ])("goes by the stored role when the request carries no role of the person there: %s", async (_label, frame) => {
    expect(await mayUpdate("eve", frame)).toBe(true);
    expect(await mayUpdate("bea", frame && { ...frame, ...(frame.orgRole ? { orgRole: "org_admin" } : {}) })).toBe(false);
  });

  // The check asks for the organization role by itself, so an empty answer in
  // place of the failure would let the administrator through.
  it.each(["teams", "projects"])("never answers yes while a read fails: %s", async (failing) => {
    expect(await mayUpdate("eve")).toBe(true);
    db.failing = failing;
    await expect(mayUpdate("eve")).rejects.toThrow();
  });
});

describe("a read that fails", () => {
  it.each(["organization role", "teams", "projects"])("stops the call and is not read as no roles: %s", async (failing) => {
    db.failing = failing;
    await expect(throughTool("eve", { frame: { orgRole: "org_admin" } })).rejects.toThrow();
  });

  it.each(["organization role", "teams", "projects", "the organization's projects"])("leaves the project tools without any role: %s", async (failing) => {
    db.failing = failing;
    if (failing === "the organization's projects") {
      // The first of the two reads answers.
      await expect(throughTool("eve")).resolves.toMatchObject({ orgRole: "org_admin" });
      db.projectReads = 0;
    }
    const rights = await throughProjectTool("eve", { orgRole: "org_admin" });
    for (const key of ["orgRole", "teamRoles", "teamIds", "projectGrants"]) expect(rights).not.toHaveProperty(key);
  });
});

describe("a call made for a person", () => {
  it.each<[string, { frame?: McpRequestContext; actor?: Partial<PrimitiveActorContext> }]>([
    ["an agent run", { frame: { ...RAN, runId: "run-1", oboCeiling: CEILING } }],
    ["the job of a run", { frame: { ...RAN, runAttempt: { runId: "run-1", resetGeneration: 0 } } }],
    ["a token of a run", {
      frame: { ...RAN, delegatedActor: { delegation: "agent_run", userId: "fay", orgId: "studio", runId: "run-1", platformRole: "member", oboCeiling: CEILING } },
    }],
    ["a site widget", {
      frame: { ...RAN, delegatedActor: { delegation: "public_site_widget", userId: "fay", orgId: "studio" } as McpRequestContext["delegatedActor"] },
    }],
    ["another agent", { frame: RAN, actor: { actorType: "a2a", source: "a2a" } }],
    ["a token with bounded scopes", { frame: RAN, actor: { tokenScopes: ["agent.read"] } }],
    ["a borrowed user id", { frame: { ...RAN, userIsCaller: false } }],
  ])("%s keeps its limits", async (_label, call) => {
    expect(rightsOf(await throughTool("fay", call))).toEqual({
      organizationId: "studio",
      orgRole: "member",
      teamIds: ["art"],
      teamRoles: undefined,
      projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")],
      projectIds: ["p-art", "p-studio"],
    });
  });

  it("a run keeps the organization role its request carries, in that organization only", async () => {
    const frame = { runId: "run-1", oboCeiling: CEILING, orgRole: "org_admin" as const };
    expect((await throughTool("eve", { frame })).orgRole).toBe("org_admin");
    expect((await throughTool("ada", { orgId: "office", frame })).orgRole).toBeUndefined();
    // Eve is stored as an administrator; the run carries no more than a member.
    const asMember = { ...frame, orgRole: "member" as const };
    expect((await throughTool("eve", { frame: asMember })).orgRole).toBe("member");
    expect(await throughProjectTool("eve", asMember)).toEqual({ platformRole: "member", orgRole: "member" });
  });

  it("a job that a run queued has the memberships of the person and none of the roles", async () => {
    // As the dispatcher of package jobs runs its worker: the run is named here only.
    const worker = new AsyncLocalStorage<{ jobName: string; agentRun?: object }>();
    vi.stubGlobal(Symbol.for("@cinatra-ai/host:package-job-worker-frame") as never, worker);
    const both = async () => [await throughTool("fay"), await throughProjectTool("fay")];
    for (const caller of await worker.run({ jobName: "sample", agentRun: { runId: "run-1" } }, both)) {
      expect(caller).toMatchObject({
        teamIds: ["art"],
        projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")],
      });
      expect(caller.orgRole).toBeUndefined();
      expect(caller.teamRoles).toBeUndefined();
    }
    for (const caller of await worker.run({ jobName: "sample" }, both)) {
      expect(caller).toMatchObject({ orgRole: "org_admin", teamRoles: { art: "team_admin" } });
    }
  });

  it("a run of a team administrator does not reach what is outside its ceiling", async () => {
    const { requireResourceAccess } = await import("@cinatra-ai/agents/auth-policy");
    const run = await throughTool("dan", { frame: { runId: "run-1", oboCeiling: CEILING } });
    expect(run.oboCeiling).toEqual(CEILING);
    const skillOf = (ownerId: string) => ({ resourceType: "skill" as const, resourceId: "s", level: "team", ownerId });
    expect(() => requireResourceAccess(run, skillOf("board"))).toThrow("Access denied.");
    expect(() => requireResourceAccess({ ...run, oboCeiling: undefined }, skillOf("board"))).not.toThrow();
  });
});
