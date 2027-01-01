import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The project page and `projects_get`, for the same people and projects of one
// organization, on a real database. bea and ada are in a second one as well.
const page = vi.hoisted(() => ({ session: null as null | object }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => page.session } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_8250_${randomUUID().replaceAll("-", "")}`;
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
  INSERT INTO public."user" VALUES ('bea', 'user'), ('dan', 'user'), ('eve', 'user'), ('ada', 'admin'), ('cy', 'user');
  INSERT INTO public.member SELECT p, p, 'studio', CASE p WHEN 'eve' THEN 'admin' ELSE 'member' END FROM unnest(ARRAY['bea', 'dan', 'eve', 'ada', 'cy']) p;
  INSERT INTO public.member VALUES ('b2', 'bea', 'office', 'member'), ('a2', 'ada', 'office', 'member');
  INSERT INTO public.team VALUES ('art', 'A', 'studio');
  INSERT INTO public."teamMember" VALUES ('art', 'bea', 'member');
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id, visibility) VALUES
    ('of-organization', 'P', 'p', 'organization', 'studio', 'studio', 'private'),
    ('of-team', 'P', 'p', 'team', 'art', 'studio', 'private'),
    ('shared-person', 'P', 'p', 'user', 'cy', 'studio', 'private'),
    ('shared-team', 'P', 'p', 'user', 'cy', 'studio', 'private'),
    ('shared-organization', 'P', 'p', 'user', 'cy', 'studio', 'private'),
    ('co-owned', 'P', 'p', 'user', 'cy', 'studio', 'private'),
    ('discoverable', 'P', 'p', 'user', 'cy', 'studio', 'discoverable'),
    ('of-cy', 'P', 'p', 'user', 'cy', 'studio', 'private'),
    ('of-office', 'P', 'p', 'organization', 'office', 'office', 'private'),
    ('of-bea', 'P', 'p', 'user', 'bea', 'office', 'private'),
    ('of-ada', 'P', 'p', 'user', 'ada', 'office', 'private');
  INSERT INTO cinatra.project_access VALUES
    ('shared-person', 'read', 'user', 'bea', 'bea', NULL, NULL),
    ('shared-team', 'read', 'team', 'art', NULL, 'art', NULL),
    ('shared-organization', 'read', 'organization', 'studio', NULL, NULL, 'studio');
  INSERT INTO cinatra.project_co_owners VALUES ('co-owned', 'bea', 'cy');
`;
const all = ["of-organization", "of-team", "shared-person", "shared-team", "shared-organization", "co-owned", "discoverable", "of-cy"];
const everybody = ["of-organization", "shared-organization"];
const people: Record<string, { shown: string[]; platformRole: "member" | "platform_admin"; orgRole: "member" | "org_admin" }> = {
  bea: { shown: all.slice(0, 6), platformRole: "member", orgRole: "member" },
  dan: { shown: everybody, platformRole: "member", orgRole: "member" },
  eve: { shown: everybody, platformRole: "member", orgRole: "org_admin" },
  ada: { shown: everybody, platformRole: "platform_admin", orgRole: "member" },
  cy: { shown: all.filter((id) => id !== "of-team"), platformRole: "member", orgRole: "member" },
};
type Tool = (input: unknown) => Promise<{ structuredContent: { project: { id: string } } }>;
const tools: Record<string, Tool> = {};
let db: Client;

describe.skipIf(!enabled)("the project page and the project tool", () => {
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
  }, 120_000);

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

  /** The check of the page: the signed-in person holds a grant on the project. */
  async function onPage(id: string) {
    page.session = { user: { id, role: people[id]!.platformRole === "platform_admin" ? "admin" : "user", image: "a" }, session: { activeOrganizationId: "studio" } };
    const { requireActorContext } = await import("@/lib/auth-session");
    const { actorHoldsProjectGrant } = await import("@/lib/authz/project-read-gate");
    const actor = await requireActorContext();
    page.session = null;
    return all.filter((project) => actorHoldsProjectGrant(actor, project));
  }
  async function throughTool(userId: string, frame: Partial<McpRequestContext> = {}, asked = all) {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { platformRole, orgRole } = people[userId]!;
    const shown: string[] = [];
    for (const projectId of asked) {
      try {
        const answer = await mcpRequestContextStorage.run({ userId, orgId: "studio", orgRole, platformRole, ...frame } as McpRequestContext, () =>
          tools.projects_get!({ projectId }));
        shown.push(answer.structuredContent.project.id);
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 404 });
      }
    }
    return shown;
  }
  const delegated = (userId: string, delegation: "chat" | "agent_run", oboCeiling?: McpRequestContext["oboCeiling"]) => ({
    ...(oboCeiling && { runId: "run", oboCeiling }),
    delegatedActor: { userId, orgId: "studio", platformRole: people[userId]!.platformRole, delegation, ...(oboCeiling && { runId: "run", oboCeiling }) },
  }) as Partial<McpRequestContext>;
  const studio: McpRequestContext["oboCeiling"] = [{ tier: "organization", id: "studio" }];

  it.each(Object.keys(people))("show %s the same projects, in a chat and in a run as well", async (person) => {
    const { shown } = people[person]!;
    expect(await onPage(person)).toEqual(shown);
    expect(await throughTool(person)).toEqual(shown);
    expect(await throughTool(person, delegated(person, "chat"))).toEqual(shown);
    expect(await throughTool(person, delegated(person, "agent_run", studio))).toEqual(shown);
  });

  it.each(["bea", "ada"])("the tool shows %s a project of the other organization only in a call made there", async (person) => {
    const projects = ["of-office", `of-${person}`];
    expect(await throughTool(person, {}, projects)).toEqual([]);
    expect(await throughTool(person, { orgId: "office" }, projects)).toEqual(projects);
  });

  it.each(["bea", "cy"])("a caller recorded under %s, but not that person, is shown the project of the organization", async (person) => {
    expect(await throughTool(person, { userIsCaller: false })).toEqual(["of-organization"]);
  });

  it.each(["dan", "ada"])("a run of %s limited to one project reads that project only", async (person) => {
    const limit = [...studio!, { tier: "project" as const, id: "of-cy" }];
    expect(await throughTool(person, delegated(person, "agent_run", limit))).toEqual(["of-cy"]);
  });
});
