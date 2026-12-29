import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Which skills shared with an organization a run limited to one organization
// works with, on a real database. bea and ada are members of both
// organizations; ada also administers the platform.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
const catalog = vi.hoisted(() => ({ skills: [] as object[], ofPackage: {} as object }));
vi.mock("../../../packages/skills/src/skill-packages", async (original) => ({
  ...(await original<object>()),
  readSkillsCatalogSnapshot: async () => ({ skills: catalog.skills, skillPackages: [{ packageId: "pkg", name: "pkg", slug: "pkg", ...catalog.ofPackage }] }),
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_8305_${randomUUID().replaceAll("-", "")}`;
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
  INSERT INTO public."user" VALUES ('bea', 'user'), ('ada', 'admin');
  INSERT INTO public.member SELECT p || o, p, o, 'member' FROM unnest(ARRAY['bea', 'ada']) p, unnest(ARRAY['studio', 'office']) o;
`;
type Tool = (input: unknown) => Promise<{ structuredContent: { skills: { id: string }[] } }>;
const tools: Record<string, Tool> = {};
let db: Client;

const platformRole = (userId: string) => (userId === "ada" ? "platform_admin" as const : "member" as const);
const own = (userId: string, orgId: string): McpRequestContext => ({ userId, orgId, orgRole: "member", platformRole: platformRole(userId) });
const chat = (userId: string, orgId: string): McpRequestContext =>
  ({ ...own(userId, orgId), delegatedActor: { userId, orgId, platformRole: platformRole(userId), delegation: "chat" } });
const run = (userId: string, orgId: string): McpRequestContext => {
  const oboCeiling: NonNullable<McpRequestContext["oboCeiling"]> = [{ tier: "organization", id: orgId }];
  return {
    ...own(userId, orgId), runId: "run", oboCeiling,
    delegatedActor: { userId, orgId, platformRole: platformRole(userId), delegation: "agent_run", runId: "run", oboCeiling },
  };
};

const access = (runListVisibility: string[]) =>
  ({ runListVisibility, runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false });

describe.skipIf(!enabled)("the organization skills of a limited run", () => {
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
    const { registerSkillsPrimitives } = await import("../../../packages/skills/src/mcp/registry");
    registerSkillsPrimitives({
      registerTool: (name: string, _meta: unknown, handler: Tool) => void (tools[name] = handler),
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

  /** A skill as a save of this access policy leaves it: the policy, and the label that goes with it. */
  async function shared(runListVisibility: string[], more: object = {}) {
    const { projectSelectionToLevelScope } = await import("../../../packages/skills/src/skill-packages");
    const label = projectSelectionToLevelScope(runListVisibility as never, undefined);
    return { id: "shared", name: "shared", slug: "shared", description: "", packageId: "pkg", content: "text", ...label, accessPolicy: access(runListVisibility), ...more };
  }

  async function skillsIn(frame: McpRequestContext, skill: object) {
    catalog.skills = [skill];
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const answer = await mcpRequestContextStorage.run(frame, async () => (await tools.skills_catalog_list!({})).structuredContent);
    return answer.skills.map(({ id }) => id);
  }

  it.each(["bea", "ada"])("lists a skill whose policy names its organization, for %s", async (person) => {
    expect(await skillsIn(run(person, "studio"), await shared(["org:studio"]))).toEqual(["shared"]);
    expect(await skillsIn(run(person, "office"), await shared(["org:office"]))).toEqual(["shared"]);
  });

  it.each(["studio", "office"])("lists a skill shared with two organizations in a run of %s", async (organization) => {
    expect(await skillsIn(run("bea", organization), await shared(["org:office", "org:studio"]))).toEqual(["shared"]);
  });

  it.each(["bea", "ada"])("does not list a skill whose policy names another organization only, for %s", async (person) => {
    expect(await skillsIn(run(person, "studio"), await shared(["org:office"]))).toEqual([]);
    expect(await skillsIn(run(person, "studio"), await shared(["org:office"], { ownerUserId: person }))).toEqual([]);
  });

  it("reads the policy of the package for a skill without one of its own", async () => {
    catalog.ofPackage = { accessPolicy: access(["org:studio"]) };
    try {
      const skill = await shared(["org:studio"], { accessPolicy: undefined });
      expect(await skillsIn(run("bea", "studio"), skill)).toEqual(["shared"]);
      expect(await skillsIn(run("bea", "office"), skill)).toEqual([]);
    } finally {
      catalog.ofPackage = {};
    }
  });

  // A skill whose own policy was cleared can keep the label "system" and take
  // the organization of its package: the policy in effect decides first.
  it("reads the policy of the package for a skill that keeps the label system", async () => {
    catalog.ofPackage = { accessPolicy: access(["org:studio"]) };
    try {
      const skill = await shared(["admin"], { accessPolicy: undefined });
      expect(skill).toMatchObject({ level: "system" });
      expect(await skillsIn(run("ada", "studio"), skill)).toEqual(["shared"]);
      expect(await skillsIn(run("ada", "office"), skill)).toEqual([]);
      // As in the person's own call, only an administrator sees such a skill.
      expect(await skillsIn(own("bea", "studio"), skill)).toEqual([]);
      expect(await skillsIn(run("bea", "studio"), skill)).toEqual([]);
    } finally {
      catalog.ofPackage = {};
    }
  });

  it.each([
    ["no policy", { accessPolicy: undefined }],
    ["a policy for administrators only", {}],
  ])("leaves a system skill with %s outside a limited run", async (_what, more) => {
    const skill = await shared(["admin"], more);
    expect(await skillsIn(run("ada", "studio"), skill)).toEqual([]);
    expect(await skillsIn(own("ada", "studio"), skill)).toEqual(["shared"]);
    expect(await skillsIn(own("bea", "studio"), skill)).toEqual([]);
  });

  it.each([["a person's own call", own], ["a chat", chat]])("leaves %s as before", async (_what, frame) => {
    expect(await skillsIn(frame("bea", "studio"), await shared(["org:studio"]))).toEqual(["shared"]);
    expect(await skillsIn(frame("bea", "studio"), await shared(["org:office"]))).toEqual([]);
    expect(await skillsIn(frame("ada", "studio"), await shared(["org:office"]))).toEqual(["shared"]);
  });
});
