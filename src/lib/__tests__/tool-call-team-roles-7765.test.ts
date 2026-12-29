/**
 * cinatra#7765: a tool call knows the same teams, team roles and project access of
 * its caller as a page does, and a read that fails stops it.
 *
 * Real: the page road (`requireActorContext`), the tool road
 * (`actorContextFromMcpRequest`) and the readers under both. Doubles: the database
 * driver and the signed-in person. All people are made up.
 *
 * Which organization role a tool call takes is not part of this file.
 */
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
};

const PROJECTS = [
  { id: "p-art", level: "team", owner: "art" },
  { id: "p-studio", level: "organization", owner: "studio" },
];

const { getSession, db } = vi.hoisted(() => ({ getSession: vi.fn(), db: { failing: "" } }));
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
    return PROJECTS.filter((p) => has(p.owner)).map((p) => ({ projectId: p.id, ownerLevel: p.level, ownerId: p.owner }));
  }
  const bound = text.includes("organizationid = $");
  if (text.includes("select tm.teamid")) {
    return (person?.teams ?? []).filter((t) => !bound || has(t.org)).map((t) => ({ teamId: t.id }));
  }
  if (text.includes("teammember") && text.includes("join")) {
    named("teams");
    return (person?.teams ?? []).filter((t) => has(t.org)).map((t) => ({ id: t.id, name: t.id, role: t.role }));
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
  getSession.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const rightsOf = ({ organizationId, teamIds, teamRoles, projectGrants, projectIds }: ActorContext) => ({
  organizationId, teamIds, teamRoles, projectGrants, projectIds,
});

async function onPage(id: string) {
  getSession.mockResolvedValue({
    user: { id, role: "member", image: "avatar" },
    session: { activeOrganizationId: "studio" },
  });
  const { requireActorContext } = await import("@/lib/auth-session");
  return rightsOf(await requireActorContext());
}

const RAN: McpRequestContext = { userId: "ada", orgId: "studio", orgRole: "member" };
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

const grant = (projectId: string, effectiveRole: string, accessSource: string) => ({ projectId, effectiveRole, accessSource });

describe("a person's own call", () => {
  it.each([
    ["ada", { art: "team_admin" }, [grant("p-art", "admin", "team"), grant("p-studio", "read", "organization")]],
    ["dan", { board: "team_admin" }, [grant("p-studio", "read", "organization")]],
    ["eve", undefined, [grant("p-studio", "admin", "organization")]],
    ["bea", { art: "member" }, [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")]],
  ])("%s has the same rights on a page and through a tool", async (id, teamRoles, projectGrants) => {
    const page = await onPage(id);
    expect(page).toEqual({
      organizationId: "studio",
      teamIds: Object.keys(teamRoles ?? {}),
      teamRoles,
      projectGrants,
      projectIds: projectGrants.map((one) => one.projectId),
    });
    expect(rightsOf(await throughTool(id))).toEqual(page);
    expect(rightsOf(await throughTool(id, { frame: { delegatedActor: inChat(id) } }))).toEqual(page);
  });

  it("a former administrator has the rights of a member from the next call on", async () => {
    PEOPLE.cem = { orgs: { studio: "admin" }, teams: [{ id: "art", org: "studio", role: "admin" }] };
    expect(await throughTool("cem")).toMatchObject({ teamRoles: { art: "team_admin" } });
    PEOPLE.cem = PEOPLE.bea!;
    const now = rightsOf(await throughTool("cem"));
    expect(now).toMatchObject({
      teamRoles: { art: "member" },
      projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")],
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

  it("a chat gets no team role in an organization it does not act in", async () => {
    const chat = { ...inChat("ada"), orgId: "office" } as McpRequestContext["delegatedActor"];
    const caller = await throughTool("ada", { frame: { delegatedActor: chat } });
    expect(caller).toMatchObject({ teamIds: ["art"], projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")] });
    expect(caller.teamRoles).toBeUndefined();
  });

  it.each<[string, McpRequestContext]>([
    ["their own request", { userId: "bea" }],
    ["their chat", { userId: "bea", delegatedActor: inChat("bea") }],
  ])("a person named in the request of another person has no team role: %s", async (_label, frame) => {
    const ada = await throughTool("ada", { frame });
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

describe("a read that fails", () => {
  const AGENT = {
    packageName: "@studio/note-agent",
    installedVersion: "1.0.0",
    template: {
      id: "t-note",
      orgId: "studio",
      ownerLevel: "organization",
      ownerId: "studio",
      agentAuthPolicy: {
        runListVisibility: ["org"], runDataVisibility: ["org"], runExecuteVisibility: ["org"], allowRunSharing: false,
      },
    },
  };
  const mayUpdate = async (id: string) => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { mayEditInstalledAgent } = await import("../../../packages/agents/src/mcp/agent-creation-update");
    return mcpRequestContextStorage.run({ userId: id, orgId: "studio", userIsCaller: true }, () =>
      mayEditInstalledAgent({ userId: id } as never, "studio", AGENT as never));
  };

  it.each(["organization role", "teams", "projects"])("stops the call and is not read as no roles: %s", async (failing) => {
    db.failing = failing;
    await expect(throughTool("eve", { frame: { orgRole: "org_admin" } })).rejects.toThrow();
  });

  // The update check asks for the organization role by itself, so an empty
  // answer in place of the failure would let the administrator through.
  it.each(["teams", "projects"])("never answers yes to an update of an installed agent: %s", async (failing) => {
    expect(await mayUpdate("eve")).toBe(true);
    expect(await mayUpdate("bea")).toBe(false);
    db.failing = failing;
    await expect(mayUpdate("eve")).rejects.toThrow();
  });
});

describe("a call made for a person", () => {
  it.each<[string, { frame?: McpRequestContext; actor?: Partial<PrimitiveActorContext> }]>([
    ["an agent run", { frame: { ...RAN, runId: "run-1", oboCeiling: CEILING } }],
    ["the job of a run", { frame: { ...RAN, runAttempt: { runId: "run-1", resetGeneration: 0 } } }],
    ["a token of a run", {
      frame: { ...RAN, delegatedActor: { delegation: "agent_run", userId: "ada", orgId: "studio", runId: "run-1", platformRole: "member", oboCeiling: CEILING } },
    }],
    ["a site widget", {
      frame: { ...RAN, delegatedActor: { delegation: "public_site_widget", userId: "ada", orgId: "studio" } as McpRequestContext["delegatedActor"] },
    }],
    ["another agent", { frame: RAN, actor: { actorType: "a2a", source: "a2a" } }],
    ["a token with bounded scopes", { frame: RAN, actor: { tokenScopes: ["agent.read"] } }],
    ["a borrowed user id", { frame: { ...RAN, userIsCaller: false } }],
  ])("%s keeps its limits", async (_label, call) => {
    expect(rightsOf(await throughTool("ada", call))).toEqual({
      organizationId: "studio",
      teamIds: ["art"],
      teamRoles: undefined,
      projectGrants: [grant("p-art", "read", "team"), grant("p-studio", "read", "organization")],
      projectIds: ["p-art", "p-studio"],
    });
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
