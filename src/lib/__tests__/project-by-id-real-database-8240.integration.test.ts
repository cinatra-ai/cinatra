import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The project tools on a real database: bea is a member of two organizations and
// a co-owner of one project of cy in each.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_8240_${randomUUID().replaceAll("-", "")}`;
const seed = `
  CREATE SCHEMA cinatra;
  CREATE TABLE public."user" (id text, role text);
  CREATE TABLE public.member (id text, "userId" text, "organizationId" text, role text);
  CREATE TABLE public.team (id text, name text, "organizationId" text);
  CREATE TABLE public."teamMember" ("teamId" text, "userId" text, role text);
  CREATE TABLE cinatra.projects (id text, name text, description text, owner_level text, owner_id text,
    organization_id text, visibility text DEFAULT 'private', slug text, created_at timestamptz DEFAULT now(), archived_at timestamptz);
  CREATE TABLE cinatra.project_access (project_id text, role text, principal_level text,
    principal_id text, principal_user_id text, principal_team_id text, principal_org_id text);
  CREATE TABLE cinatra.project_co_owners (project_id text, user_id text, granted_by text, granted_at timestamptz DEFAULT now());
  CREATE TABLE cinatra.role_grant (subject_user_id text, role text, scope_level text, scope_record_id text, org_id text,
    granted_by text, granted_at timestamptz DEFAULT now(), expires_at timestamptz);
  INSERT INTO public."user" VALUES ('bea', 'user'), ('cy', 'user');
`;
const rows = `
  TRUNCATE public.member, cinatra.projects, cinatra.project_co_owners;
  INSERT INTO public.member VALUES ('m1', 'bea', 'studio', 'member'), ('m2', 'bea', 'office', 'member'),
    ('m3', 'cy', 'studio', 'member'), ('m4', 'cy', 'office', 'member');
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id) VALUES
    ('of-studio', 'P', 's', 'user', 'cy', 'studio'), ('of-office', 'P', 'o', 'user', 'cy', 'office');
  INSERT INTO cinatra.project_co_owners VALUES ('of-studio', 'bea', 'cy'), ('of-office', 'bea', 'cy');
`;
type Tool = (input: unknown) => Promise<{ structuredContent: { project?: { id: string } } }>;
const tools: Record<string, Tool> = {};
let db: Client;

describe.skipIf(!enabled)("a project by its id, on a real database", () => {
  let created = false;
  beforeAll(async () => {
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
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(seed);
    const { registerProjectsPrimitives } = await import("../../../packages/projects/src/mcp/registry");
    registerProjectsPrimitives({
      registerTool: (name: string, _meta: unknown, run: Tool) => void (tools[name] = run),
    } as unknown as McpRuntimeToolServer);
  }, 60_000);

  afterAll(async () => {
    if (!created) return;
    await db?.end();
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
    await betterAuthPool.end();
    await __resetPooledDbForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => void (await db.query(rows)));

  async function call(orgId: string, tool: string, input: { projectId: string; name?: string }) {
    // The transport states the role that the membership gives, or none.
    const orgRole = (await db.query(`SELECT role FROM public.member WHERE "userId" = 'bea' AND "organizationId" = $1`, [orgId])).rows[0]?.role;
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    return mcpRequestContextStorage.run({ userId: "bea", orgId, orgRole } as McpRequestContext, async () => (await tools[tool]!(input)).structuredContent);
  }
  const nameOf = async (id: string) => (await db.query("SELECT name FROM cinatra.projects WHERE id = $1", [id])).rows[0].name;

  it.each(["studio", "office"])("lets a co-owner read and change the project of %s in a call made there", async (organization) => {
    const projectId = `of-${organization}`;
    expect((await call(organization, "projects_get", { projectId })).project?.id).toBe(projectId);
    await call(organization, "projects_update", { projectId, name: "N" });
    expect(await nameOf(projectId)).toBe("N");
  });

  it.each([
    ["in a call made in another organization", "of-office", ""],
    ["without a membership in its organization", "of-studio", `DELETE FROM public.member WHERE "userId" = 'bea' AND "organizationId" = 'studio'`],
  ])("neither reads nor changes the project %s", async (_case, projectId, before) => {
    if (before) await db.query(before);
    await expect(call("studio", "projects_get", { projectId })).rejects.toMatchObject({ statusCode: 404 });
    await expect(call("studio", "projects_update", { projectId, name: "N" })).rejects.toMatchObject({ statusCode: 403 });
    expect(await nameOf(projectId)).toBe("P");
  });
});
