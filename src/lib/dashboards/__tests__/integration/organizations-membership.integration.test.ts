import { randomUUID } from "node:crypto";
import { getTableColumns, type Table } from "drizzle-orm";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { createDashboardCubeMcpHandlers } from "@cinatra-ai/dashboards/cubes-mcp-module";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const http = vi.hoisted(() => ({ userId: "dual", orgId: "a" }));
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

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_orgs_${randomUUID().replaceAll("-", "")}`;

function columns(table: Table) {
  return Object.values(getTableColumns(table)).map(c => `"${c.name}" ${c.getSQLType()}`).join(", ");
}

async function seed(db: Client) {
  const { agentRuns, extensionCoOwners } = await import("@cinatra-ai/agents/schema");
  const { auditEvents } = await import("@/lib/authz/audit-schema");
  await db.query(`
    CREATE SCHEMA cinatra;
    CREATE TABLE public."user" (id text, role text);
    CREATE TABLE public.organization (id text PRIMARY KEY, name text);
    CREATE TABLE public.member ("userId" text, "organizationId" text, role text);
    CREATE TABLE public.team (id text, name text, "organizationId" text);
    CREATE TABLE public."teamMember" ("teamId" text, "userId" text, role text);
    CREATE TABLE cinatra.projects (id text, owner_level text, owner_id text, organization_id text);
    CREATE TABLE cinatra.project_access (project_id text, role text, principal_level text,
      principal_id text, principal_user_id text, principal_team_id text, principal_org_id text);
    CREATE TABLE cinatra.project_co_owners (project_id text, user_id text);
    -- The web route also lists visible artifacts from the object store.
    CREATE TABLE cinatra.objects (
      id text, type text, parent_id text, parent_type text, data jsonb,
      created_at timestamptz, updated_at timestamptz, created_by text, org_id text,
      source text, run_id text, agent_id text, package_version text, agent_spec_version text,
      version integer, deleted_at timestamptz, owner_level text, owner_id text,
      visibility text, project_id text
    );
    CREATE TABLE cinatra.agent_templates (id text, name text, agent_auth_policy text);
    CREATE TABLE cinatra.agent_runs (${columns(agentRuns)});
    CREATE TABLE cinatra.extension_co_owners (${columns(extensionCoOwners)});
    CREATE TABLE cinatra.audit_events (${columns(auditEvents)});
    INSERT INTO public.organization VALUES ('a', 'A'), ('b', 'B'), ('c', 'C');
    INSERT INTO public."user" VALUES ('dual', 'member'), ('former', 'member'), ('platform', 'admin');
    INSERT INTO public.member VALUES
      ('dual', 'a', 'admin'), ('dual', 'b', 'member'), ('platform', 'b', 'owner');
    INSERT INTO public.team VALUES ('two', 'Second', 'a'), ('one', 'First', 'a');
    INSERT INTO public."teamMember" VALUES ('one', 'dual', 'member'), ('two', 'dual', 'member');
  `);
}

const query = {
  dimensions: ["organizations.name", "organizations.role", "organizations.team_names"],
  measures: ["organizations.member_count"],
};

async function web(userId: string, method: "GET" | "POST" = "POST") {
  http.userId = userId;
  const route = await import("@/app/api/dashboards/cubejs-api/v1/[...endpoint]/route");
  const url = new URL("http://localhost/api/dashboards/cubejs-api/v1/load");
  if (method === "GET") url.searchParams.set("query", JSON.stringify(query));
  const request = new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "POST" ? JSON.stringify(query) : undefined,
  });
  return route[method](request, { params: Promise.resolve({ endpoint: ["load"] }) });
}

type Load = ReturnType<typeof createDashboardCubeMcpHandlers>["dashboards_cube_load"];

async function mcp(
  userId: string,
  agentRun = false,
  cubeQuery: { measures: string[]; dimensions?: string[] } = query,
) {
  http.userId = userId === "platform" ? "dual" : "platform";
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  const { registerDashboardCubePrimitives } = await import("@cinatra-ai/dashboards/cubes-mcp-module");
  const tools = new Map<string, Load>();
  registerDashboardCubePrimitives({
    registerTool: (name: string, _meta: unknown, run: Load) => void tools.set(name, run),
    registerResource: () => undefined,
  } as unknown as McpRuntimeToolServer);
  const load = tools.get("dashboards_cube_load")!;
  return mcpRequestContextStorage.run({
    userId, orgId: "a", userIsCaller: true,
    oboCeiling: agentRun ? [{ tier: "organization", id: "a" }] : undefined,
  }, () => load({ query: cubeQuery }));
}

function rows(data: unknown) {
  expect(Array.isArray(data)).toBe(true);
  return (data as Record<string, unknown>[]).map(row => ({
    name: row["organizations.name"],
    role: row["organizations.role"],
    teams: row["organizations.team_names"],
    members: Number(row["organizations.member_count"]),
  })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function toolRows(userId: string, agentRun = false) {
  const result = await mcp(userId, agentRun);
  expect(result.isError, result.content[0]?.text).toBe(false);
  const payload = result.structuredContent;
  return rows(payload.data ?? payload.rows ?? payload.result);
}

const a = { name: "A", role: "admin", teams: "First, Second", members: 1 };
const b = { name: "B", role: "member", teams: "", members: 2 };

describe.skipIf(!enabled)("organizations membership", () => {
  let created = false;
  beforeAll(async () => {
    if (!/^verify_orgs_[a-f0-9]{32}$/.test(lane)) throw new Error("Invalid lane");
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
      // The fixture owns the schema. Keep the object store from bootstrapping the full app.
      vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    } finally {
      await db.end();
    }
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

  it.each([
    { user: "dual", expected: [a, b] },
    { user: "former", expected: [] },
    { user: "platform", expected: [{ ...a, role: "" }, { ...b, role: "owner" }] },
  ])("shows the visible organizations for $user on the web and through MCP", async ({ user, expected }) => {
    const response = await web(user);
    expect(response.status).toBe(200);
    expect(rows((await response.json()).data)).toEqual(expected);
    expect(await toolRows(user)).toEqual(expected);
  }, 30000);

  it("limits an agent run for the dual member to organization A", async () => {
    expect(await toolRows("dual", true)).toEqual([a]);
  });

  it("shows no rows for an agent run in A when the platform administrator belongs only to B", async () => {
    expect(await toolRows("platform", true)).toEqual([]);
  });

  it("reports a failed membership read on the web and through MCP", async () => {
    // Counting runs needs membership resolution but does not join member itself.
    const runsQuery = { measures: ["agent_runs.count"] };
    const before = await mcp("dual", false, runsQuery);
    expect(before.isError, before.content[0]?.text).toBe(false);

    const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await db.connect();
    try {
      await db.query("ALTER TABLE public.member RENAME TO member_unavailable");
      try {
        for (const method of ["GET", "POST"] as const) {
          const response = await web("dual", method);
          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({
            code: "internal_error", error: "Could not determine dashboard access",
          });
        }
        const after = await mcp("dual", false, runsQuery);
        expect(after.isError).toBe(true);
        expect(after.content[0]?.text).toMatch(/\bmember\b/i);
      } finally {
        await db.query("ALTER TABLE public.member_unavailable RENAME TO member");
      }
    } finally {
      await db.end();
    }
  });
});
