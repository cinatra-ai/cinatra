import { randomUUID } from "node:crypto";
import { getTableColumns, type Table } from "drizzle-orm";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import type { QuerySpec } from "@cinatra-ai/sdk-dashboard";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const http = vi.hoisted(() => ({ userId: "owner", orgId: "a" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => ({
    user: { id: http.userId, image: "/avatar", role: http.userId === "platform" ? "admin" : "member" },
    session: { activeOrganizationId: http.orgId },
  }) } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => undefined,
}));
// Each dashboard request also lists the person's artifacts, through the synchronous
// reader that starts a thread per read: most of this file's time. The fixture has no
// artifacts and the runs do not depend on them, so this one read is answered here.
vi.mock("@/lib/objects-store", async (original) => ({
  ...(await original<typeof import("@/lib/objects-store")>()),
  listObjectsByFilter: () => [],
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_6972_${randomUUID().replaceAll("-", "")}`;
const people = ["owner", "coowner", "team", "member", "admin", "platform", "other", "dual", "leaver", "stayer"];
function active(user: string) {
  if (user === "leaver" || user === "stayer") return "left";
  return user === "other" ? "b" : "a";
}
const runs = [
  // id, organization, agent, run setting, state, started by
  ["private", "a", "open", "owner", "failed", "owner"],
  ["team", "a", "open", "team:t", "running", "owner"],
  ["inherited", "a", "limited", null, "completed", "owner"],
  ["default", "a", "unset", null, "queued", "owner"],
  ["admins", "a", "open", "admin", "pending_input", "owner"],
  ["second", "b", "open", "admin", "pending_approval", "creator-b"],
  ["former", "left", "unset", null, "completed", "member"],
  ["leftshared", "left", "open", "workspace", "running", "creator-b"],
  ["leftown", "left", "open", "owner", "completed", "leaver"],
] as const;
const expected: Record<string, string[]> = {
  owner: ["private", "team", "inherited", "default", "admins"],
  coowner: ["private"],
  team: ["team", "inherited"],
  member: ["former"],
  admin: ["admins"],
  platform: ["private", "team", "inherited", "default", "admins"],
  other: [],
  dual: ["second"],
  leaver: ["leftown"],
  stayer: ["leftshared"],
};

function policy(token: string) {
  return JSON.stringify({
    runListVisibility: [token], runDataVisibility: [token],
    runExecuteVisibility: [token], allowRunSharing: false,
  });
}

// The list reads the whole run on its second pass. Audit inserts name every column.
function columns(table: Table) {
  return Object.values(getTableColumns(table)).map(c => `"${c.name}" ${c.getSQLType()}`).join(", ");
}

async function seed(db: Client) {
  const { agentRuns, agentRunTriggers } = await import("@cinatra-ai/agents/schema");
  const { auditEvents } = await import("@/lib/authz/audit-schema");
  await db.query(`
    CREATE SCHEMA cinatra;
    CREATE TABLE public."user" (id text, role text);
    CREATE TABLE public.member ("userId" text, "organizationId" text, role text);
    CREATE TABLE public.team (id text, name text, "organizationId" text);
    CREATE TABLE public."teamMember" ("teamId" text, "userId" text, role text);
    CREATE TABLE cinatra.projects (id text, owner_level text, owner_id text, organization_id text);
    CREATE TABLE cinatra.project_access (project_id text, role text, principal_level text,
      principal_id text, principal_user_id text, principal_team_id text, principal_org_id text);
    CREATE TABLE cinatra.project_co_owners (project_id text, user_id text);
    CREATE TABLE cinatra.agent_templates (id text, name text, agent_auth_policy text);
    CREATE TABLE cinatra.agent_runs (${columns(agentRuns)});
    CREATE TABLE cinatra.run_co_owners (run_id text, user_id text);
    CREATE TABLE cinatra.agent_run_triggers (${columns(agentRunTriggers)});
    CREATE TABLE cinatra.audit_events (${columns(auditEvents)});
    INSERT INTO public.team VALUES ('t', 'Team', 'a');
    INSERT INTO public."teamMember" VALUES ('t', 'team', 'member');
    INSERT INTO public.member VALUES ('dual', 'b', 'admin');
    INSERT INTO cinatra.run_co_owners VALUES ('private', 'coowner');
  `);
  for (const user of people) {
    await db.query('INSERT INTO public."user" VALUES ($1, $2)', [user, user === "platform" ? "admin" : "member"]);
    if (user === "leaver") continue;
    await db.query("INSERT INTO public.member VALUES ($1, $2, $3)", [
      user, active(user), user === "admin" ? "admin" : "member",
    ]);
  }
  await db.query(`INSERT INTO cinatra.agent_templates VALUES
    ('open', 'Open', $1), ('limited', 'Limited', $2), ('unset', 'Unset', NULL)`,
    [policy("workspace"), policy("team:t")]);
  for (const [id, org, template, setting, status, runBy] of runs) {
    await db.query(`INSERT INTO cinatra.agent_runs
      (id, org_id, template_id, auth_policy, status, run_by, title, created_at, input_params)
      VALUES ($1, $2, $3, $4, $5, $6, $7, now(), '{}')`, [
      id, org, template, setting && policy(setting), status, runBy, `Run ${id}`,
    ]);
  }
}

type Row = Readonly<Record<string, unknown>>;
type Load = (query: QuerySpec) => Promise<readonly Row[]>;

function wireQuery(query: QuerySpec) {
  const prefix = (name: string) => `agent_runs.${name}`;
  return {
    measures: query.measures?.map(prefix) ?? [],
    dimensions: query.dimensions?.map(prefix) ?? [],
    filters: query.filters?.map(f => ({ ...f, member: prefix(f.member) })),
  };
}

async function requestCube(userId: string, endpoint: "load" | "batch", body: unknown, orgId = active(userId)) {
  http.userId = userId;
  http.orgId = orgId;
  const { POST } = await import("@/app/api/dashboards/cubejs-api/v1/[...endpoint]/route");
  const request = new NextRequest(`http://localhost/api/dashboards/cubejs-api/v1/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await POST(request, { params: Promise.resolve({ endpoint: [endpoint] }) });
  return { status: response.status, payload: await response.json() };
}

async function postCube(userId: string, endpoint: "load" | "batch", body: unknown, orgId?: string) {
  const { status, payload } = await requestCube(userId, endpoint, body, orgId);
  expect(status, JSON.stringify(payload)).toBe(200);
  return payload;
}

async function web(userId: string): Promise<Load> {
  return async query => (await postCube(userId, "load", wireQuery(query))).data;
}

function useOtherBrowserSession(userId: string) {
  http.userId = userId === "platform" ? "member" : "platform";
  http.orgId = "a";
}

async function mcp(userId: string, tokenScopes?: string[]): Promise<Load> {
  useOtherBrowserSession(userId);
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  const frame = tokenScopes ? {
    userId: "owner", orgId: "a",
    a2aActorContext: { userId, orgId: active(userId), tokenScopes, teamIds: [], projectGrants: [] },
  } : { userId, orgId: active(userId), userIsCaller: true };
  return query => mcpRequestContextStorage.run(frame, () => loadMcpCube(query));
}

type Tool = (input: unknown) => Promise<{
  content: { text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}>;
const tools = new Map<string, Tool>();

async function registerTools() {
  const server = {
    registerTool: (name: string, _meta: unknown, run: Tool) => void tools.set(name, run),
    registerResource: () => undefined,
    registerPrompt: () => undefined,
    registerScreen: () => undefined,
  } as unknown as McpRuntimeToolServer;
  // The bridge keeps the security context callback from its first registration.
  const { registerDashboardCubePrimitives } = await import("@cinatra-ai/dashboards/cubes-mcp-module");
  registerDashboardCubePrimitives(server);
  const { registerAgentBuilderPrimitives } = await import("@cinatra-ai/agents");
  await registerAgentBuilderPrimitives(server);
}

async function loadMcpCube(query: QuerySpec) {
  const dashboards_cube_load = tools.get("dashboards_cube_load")!;
  const result = await dashboards_cube_load({ query: wireQuery(query) });
  expect(result.isError, result.content[0]?.text).toBe(false);
  const payload = result.structuredContent;
  const rows = payload.data ?? payload.rows ?? payload.result;
  expect(Array.isArray(rows), result.content[0]?.text).toBe(true);
  return rows as Row[];
}

async function listRuns() {
  const agent_run_list = tools.get("agent_run_list")!;
  const result = await agent_run_list({});
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  const items = result.structuredContent.items;
  expect(Array.isArray(items), result.content[0]?.text).toBe(true);
  return (items as { id: string }[]).map(item => item.id);
}

const detail = { dimensions: ["run_id", "run_name", "status"] };
const ids = (rows: readonly Row[]) => rows.map(row => row["agent_runs.run_id"]).sort();

describe.skipIf(!enabled)("dashboard run access", () => {
  let created = false;
  beforeAll(async () => {
    if (!/^verify_6972_[a-f0-9]{32}$/.test(lane)) throw new Error("Invalid lane");
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${lane}"`);
      created = true;
    } finally {
      await admin.end();
    }
    const url = new URL(base);
    url.pathname = "/" + lane;
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    for (const key of [
      "__cinatraAgentBuilderPool", "__cinatraBetterAuthPool", "__cinatraAuditPool",
      "__cinatraDashboardsCubePool", "__cinatraDashboardsCubePlatform",
      "__cinatraDashboardsMcpCubeTools", "__cinatraPooledDb",
    ]) vi.stubGlobal(key, undefined);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    const db = new Client({ connectionString: url.href });
    await db.connect();
    try {
      await seed(db);
    } finally {
      await db.end();
    }
    await registerTools();
  }, 30000);

  afterAll(async () => {
    if (!created) return;
    const pools = [
      globalThis.__cinatraAgentBuilderPool,
      globalThis.__cinatraBetterAuthPool,
      globalThis.__cinatraAuditPool,
      globalThis.__cinatraDashboardsCubePool,
      globalThis.__cinatraPooledDb?.get("projects-store"),
    ];
    await Promise.allSettled(pools.map(pool => pool?.end()));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  for (const transport of [web, mcp]) {
    it(`${transport.name} scopes rows, counts, distinct states and run filters to readable runs`, async () => {
      for (const user of people) {
        const load = await transport(user);
        const visible = runs.filter(([id]) => expected[user]!.includes(id));
        const rows = await load(detail);
        expect(ids(rows), user).toEqual([...expected[user]!].sort());
        for (const [id, , , , status] of visible) {
          expect(rows).toContainEqual(expect.objectContaining({
            "agent_runs.run_id": id, "agent_runs.run_name": `Run ${id}`, "agent_runs.status": status,
          }));
        }
        const count = await load({ measures: ["count"] });
        expect(Number(count[0]?.["agent_runs.count"]), user).toBe(visible.length);
        const statuses = await load({ dimensions: ["status"] });
        expect(statuses.map(row => row["agent_runs.status"]).sort(), user)
          .toEqual([...new Set(visible.map(run => run[4]))].sort());
        const filtered = await load({
          ...detail, filters: [{ member: "run_id", operator: "equals", values: ["private"] }],
        });
        expect(ids(filtered), user).toEqual(expected[user]!.filter(id => id === "private"));
      }
    }, 60000);
  }

  it("scopes both detail and count queries in a web batch", async () => {
    const { results } = await postCube("team", "batch", {
      queries: [wireQuery(detail), wireQuery({ measures: ["count"] })],
    });
    expect(results).toMatchObject([{ success: true }, { success: true }]);
    expect(ids(results[0].data)).toEqual(["inherited", "team"]);
    expect(Number(results[1].data[0]["agent_runs.count"])).toBe(2);
  });

  it("uses the delegated person's standing and read scope for MCP", async () => {
    const allowed = await mcp("coowner", ["run.read"]);
    expect(ids(await allowed(detail))).toEqual(["private"]);
    const restricted = await mcp("owner", []);
    expect(ids(await restricted(detail))).toEqual([]);
    const carried = await mcp("team", ["run.read"]);
    expect(ids(await carried(detail))).toEqual([]);
    const delegated = await mcp("platform", ["run.read"]);
    expect(ids(await delegated(detail))).toEqual([]);
  });

  it("matches agent_run_list for each person across their organizations and personal runs", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
    for (const userId of people) {
      useOtherBrowserSession(userId);
      const orgs = await listAccessibleOrgIdsForUser(userId);
      const listed = new Set<string>();
      const dashboards: unknown[][] = [];
      for (const orgId of new Set([active(userId), ...orgs])) {
        const frame = { userId, orgId, userIsCaller: true };
        const rows = await mcpRequestContextStorage.run(frame, async () => {
          if (orgs.includes(orgId)) {
            for (const id of await listRuns()) listed.add(id);
          }
          return loadMcpCube(detail);
        });
        dashboards.push(ids(rows));
      }
      // Add personal runs outside current memberships directly from the fixture.
      for (const [id, org, , , , runBy] of runs) {
        if (runBy === userId && !orgs.includes(org)) listed.add(id);
      }
      const readable = [...listed].sort();
      expect(readable, userId).toEqual([...expected[userId]!].sort());
      for (const dashboard of dashboards) expect(dashboard, userId).toEqual(readable);
      expect(ids(await (await web(userId))(detail)), userId).toEqual(readable);
    }
  }, 60000);

  it("gives a former member only their own run through agent_run_list, also when the call still names the organization", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    useOtherBrowserSession("leaver");
    await mcpRequestContextStorage.run({ userId: "leaver", orgId: "left", userIsCaller: true }, async () => {
      const result = await tools.get("agent_run_list")!({});
      expect(result.structuredContent).toMatchObject({ total: 1, items: [{ id: "leftown" }] });
    });
  });

  it("answers with an error, not as for a member, when the platform role cannot be read", async () => {
    const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await db.connect();
    try {
      await db.query('ALTER TABLE public."user" RENAME COLUMN role TO role_away');
      try {
        expect(await requestCube("platform", "load", wireQuery(detail)))
          .toMatchObject({ status: 500, payload: { error: "Could not determine dashboard access" } });
      } finally {
        await db.query('ALTER TABLE public."user" RENAME COLUMN role_away TO role');
      }
    } finally {
      await db.end();
    }
  });

  // A token of a person with no single organization names none and states no platform
  // role, also for an administrator: the boundary in front of every tool refuses it.
  it("refuses an administrator's token without an organization for the list and the dashboard tool alike", async () => {
    const { enforceMcpBoundary } = await import("@/lib/authz/mcp-boundary");
    for (const primitiveName of ["agent_run_list", "dashboards_cube_load"]) {
      expect(await enforceMcpBoundary({ primitiveName, ctx: { userId: "platform" }, delegatedRestricted: false }))
        .toMatchObject({ allowed: false, reason: "not_org_member", shouldBlock: true });
    }
  });

  it("gives a platform administrator who is no member the runs that agent_run_list gives", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    useOtherBrowserSession("platform");
    await mcpRequestContextStorage.run({ userId: "platform", orgId: "b", userIsCaller: true }, async () => {
      const listed = await listRuns();
      expect(listed).toEqual(["second"]);
      const both = [...expected.platform!, ...listed].sort();
      expect(ids(await loadMcpCube(detail))).toEqual(both);
      expect(ids((await postCube("platform", "load", wireQuery(detail), "b")).data)).toEqual(both);
    });
  });

  it("shows a former member the co-owned run that agent_run_list shows", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await db.connect();
    try {
      await db.query("INSERT INTO cinatra.run_co_owners VALUES ('leftshared', 'leaver')");
      useOtherBrowserSession("leaver");
      await mcpRequestContextStorage.run({ userId: "leaver", orgId: "left", userIsCaller: true }, async () => {
        const listed = (await listRuns()).sort();
        expect(listed).toEqual(["leftown", "leftshared"]);
        expect(ids(await loadMcpCube(detail))).toEqual(listed);
      });
    } finally {
      await db.query("DELETE FROM cinatra.run_co_owners WHERE user_id = 'leaver'");
      await db.end();
    }
  });

  it("answers with an error, not with no runs, when the run access cannot be read", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await db.connect();
    try {
      await db.query("ALTER TABLE cinatra.run_co_owners RENAME TO run_co_owners_away");
      try {
        const webAnswer = await requestCube("owner", "load", wireQuery(detail));
        expect(webAnswer).toMatchObject({ status: 500, payload: { error: "Could not determine dashboard access" } });
        useOtherBrowserSession("owner");
        const result = await mcpRequestContextStorage.run({ userId: "owner", orgId: "a", userIsCaller: true }, () =>
          tools.get("dashboards_cube_load")!({ query: wireQuery(detail) }));
        expect(result.isError, result.content[0]?.text).toBe(true);
      } finally {
        await db.query("ALTER TABLE cinatra.run_co_owners_away RENAME TO run_co_owners");
      }
    } finally {
      await db.end();
    }
  });

  it("answers the list and the dashboard alike for a run of each of the five scopes", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await db.connect();
    const scopes = { workspace: "workspace", organization: "org:left", team: "team:tl", project: "project:pl", personal: "owner" };
    const added = Object.keys(scopes).map(scope => `scope-${scope}`);
    try {
      // Another person started the runs. The former member keeps a team and a project row.
      await db.query(`
        INSERT INTO public.team VALUES ('tl', 'Left team', 'left');
        INSERT INTO public."teamMember" VALUES ('tl', 'stayer', 'member'), ('tl', 'leaver', 'member');
        INSERT INTO cinatra.projects VALUES ('pl', 'user', 'creator-b', 'left');
        INSERT INTO cinatra.project_access VALUES
          ('pl', 'read', 'user', 'stayer', 'stayer', NULL, NULL), ('pl', 'read', 'user', 'leaver', 'leaver', NULL, NULL);
      `);
      for (const [scope, token] of Object.entries(scopes)) {
        await db.query(`INSERT INTO cinatra.agent_runs
          (id, org_id, template_id, auth_policy, status, run_by, title, created_at, input_params)
          VALUES ($1, 'left', 'unset', $2, 'completed', 'creator-b', $1, now(), '{}')`, [`scope-${scope}`, policy(token)]);
      }
      const wanted = {
        stayer: ["leftshared", "scope-organization", "scope-project", "scope-team", "scope-workspace"],
        leaver: ["leftown"],
        platform: ["former", "leftown", "leftshared", ...added].sort(),
      };
      for (const [userId, runIds] of Object.entries(wanted)) {
        // The browser session is another person's, so the request frame decides.
        http.userId = "admin";
        http.orgId = "a";
        await mcpRequestContextStorage.run({ userId, orgId: "left", userIsCaller: true }, async () => {
          expect((await listRuns()).sort(), userId).toEqual(runIds);
          // The administrator is a member of another organization, whose runs the dashboard reads too.
          const dashboard = userId === "platform" ? [...expected.platform!, ...runIds].sort() : runIds;
          expect(ids(await loadMcpCube(detail)), userId).toEqual(dashboard);
          expect(ids((await postCube(userId, "load", wireQuery(detail), "left")).data), userId).toEqual(dashboard);
        });
      }
    } finally {
      await db.query("DELETE FROM cinatra.agent_runs WHERE id = ANY($1::text[])", [added]);
      await db.query(`
        DELETE FROM cinatra.project_access WHERE project_id = 'pl';
        DELETE FROM cinatra.projects WHERE id = 'pl';
        DELETE FROM public."teamMember" WHERE "teamId" = 'tl';
        DELETE FROM public.team WHERE id = 'tl';
      `);
      await db.end();
    }
  });

  it("uses member access for a service account with the platform administrator's user id", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const frame = { userId: "platform", orgId: "a", userIsCaller: false };
    useOtherBrowserSession(frame.userId);
    await mcpRequestContextStorage.run(frame, async () => {
      const listed = await listRuns();
      expect(listed).toEqual([]);
      expect(ids(await loadMcpCube(detail))).toEqual(listed);
    });
  });
});
