import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// One person in two organizations, with different rights in each. Every reader a
// tool asks for the caller's rights runs its real SQL here.
const request = vi.hoisted(() => ({
  session: null as null | { user: object; session: object },
  access: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => request.session } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("@/lib/authz/enforce-resource-access", () => ({ enforceResourceAccess: request.access }));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_7009_${randomUUID().replaceAll("-", "")}`;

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
  CREATE TABLE cinatra.project_co_owners (project_id text, user_id text);
  CREATE TABLE cinatra.role_grant (id text, subject_user_id text, role text, scope_level text, scope_record_id text,
    org_id text, granted_by text, granted_at timestamptz DEFAULT now(), expires_at timestamptz);

  INSERT INTO public."user" VALUES ('bea', 'user');
  INSERT INTO public.member VALUES ('m1', 'bea', 'studio', 'member'), ('m2', 'bea', 'office', 'admin');
  INSERT INTO public.team VALUES ('studio-team', 'S', 'studio'), ('office-team', 'O', 'office');
  INSERT INTO public."teamMember" VALUES ('studio-team', 'bea', 'member'), ('office-team', 'bea', 'admin');
  INSERT INTO cinatra.role_grant (id, subject_user_id, role, scope_level, scope_record_id, org_id, granted_by) VALUES
    ('r1', 'bea', 'developer', 'organization', 'studio', 'studio', 'ada'),
    ('r2', 'bea', 'release_manager', 'organization', 'office', 'office', 'ada');
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id) VALUES
    ('own', 'P', 'p', 'user', 'bea', NULL),
    ('studio-without-organization', 'P', 'p', 'organization', 'studio', NULL),
    ('office-without-organization', 'P', 'p', 'organization', 'office', NULL),
    ('office-team-without-organization', 'P', 'p', 'team', 'office-team', NULL),
    ('of-the-workspace', 'P', 'p', 'workspace', '__workspace__', NULL),
    ('stranger', 'P', 'p', 'user', 'cy', 'studio');
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id)
    SELECT o || '-' || k.kind, 'P', 'p', k.level, CASE k.kind
      WHEN 'personal' THEN 'bea' WHEN 'of-team' THEN o || '-team' WHEN 'of-organization' THEN o ELSE 'cy' END, o
    FROM unnest(ARRAY['studio', 'office']) o, (VALUES ('personal', 'user'), ('of-team', 'team'),
      ('of-organization', 'organization'), ('shared-person', 'user'), ('shared-team', 'user'),
      ('shared-organization', 'user'), ('co-owned', 'user')) k(kind, level);
  INSERT INTO cinatra.project_access
    SELECT o || '-shared-person', 'write', 'user', 'bea', 'bea', NULL, NULL FROM unnest(ARRAY['studio', 'office']) o
    UNION ALL SELECT o || '-shared-team', 'write', 'team', o || '-team', NULL, o || '-team', NULL FROM unnest(ARRAY['studio', 'office']) o
    UNION ALL SELECT o || '-shared-organization', 'write', 'organization', o, NULL, NULL, o FROM unnest(ARRAY['studio', 'office']) o;
  INSERT INTO cinatra.project_access VALUES ('of-the-workspace', 'read', 'workspace', '__workspace__', NULL, NULL, NULL);
  INSERT INTO cinatra.project_co_owners VALUES ('studio-co-owned', 'bea'), ('office-co-owned', 'bea');
`;
const kinds = ["personal", "of-team", "of-organization", "shared-person", "shared-team", "shared-organization", "co-owned"];

type Tool = (input: unknown) => Promise<{ structuredContent: { items: { id: string }[] } }>;
const tools: Record<string, Tool> = {};
let db: Client;

describe.skipIf(!enabled)("the rights of a caller with two organizations", () => {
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
    try {
      await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  beforeEach(() => {
    request.session = null;
    request.access.mockReset().mockRejectedValue(new Error("stop"));
  });

  async function rights(frame: McpRequestContext) {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    return mcpRequestContextStorage.run(frame, async () => {
      const listed = (await tools.projects_list!({ limit: 100 })).structuredContent.items.map((item) => item.id).sort();
      await expect(tools.projects_create!({ name: "P", ownerLevel: "user", ownerId: "bea" })).rejects.toThrow("stop");
      return { listed, actor: request.access.mock.lastCall![1] as Record<string, unknown> };
    });
  }
  const projectsOf = (organization: string) =>
    ["own", "of-the-workspace", `${organization}-without-organization`, ...kinds.map((kind) => `${organization}-${kind}`),
      ...(organization === "office" ? ["office-team-without-organization"] : [])].sort();

  describe.each([
    ["studio", "office", "developer", "member"],
    ["office", "studio", "release_manager", "org_admin"],
  ])("in %s", (organization, other, roleName, orgRole) => {
    it.each(["stated by the request", "active in the session"])("%s: no right of the other one", async (source) => {
      const stated = source === "stated by the request";
      request.session = {
        user: { id: "bea", role: "user", image: "/a" },
        session: { activeOrganizationId: stated ? other : organization },
      };
      const { listed, actor } = await rights({ userId: "bea", orgId: stated ? organization : null });
      expect(listed).toEqual(projectsOf(organization));
      expect(actor.projectIds).toEqual(projectsOf(organization));
      expect(actor).toMatchObject({ organizationId: organization, teamIds: [`${organization}-team`], roles: [roleName] });
      expect(JSON.stringify(actor)).not.toContain(other);
    });

    it("the role in the organization is read for that organization", async () => {
      const { resolveOrgRoleFromMembership } = await import("../../../packages/mcp-server/src/actor-identity");
      const { betterAuthPool } = await import("@/lib/better-auth-db");
      expect(await resolveOrgRoleFromMembership({ orgId: organization, userId: "bea", pool: betterAuthPool })).toBe(orgRole);
    });
  });

  it("a session in an organization the person has left gives no organization, though they belong to another", async () => {
    await db.query("DELETE FROM public.member WHERE id = 'm2'");
    try {
      request.session = { user: { id: "bea", role: "user", image: "/a" }, session: { activeOrganizationId: "office" } };
      const { listed, actor } = await rights({ userId: "bea", orgId: null });
      expect(listed).toEqual([]);
      for (const key of ["organizationId", "teamIds", "projectIds", "roles"]) expect(actor).not.toHaveProperty(key);
    } finally {
      await db.query("INSERT INTO public.member VALUES ('m2', 'bea', 'office', 'admin')");
    }
  });
});
