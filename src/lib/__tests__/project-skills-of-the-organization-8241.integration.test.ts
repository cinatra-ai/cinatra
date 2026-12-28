import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Which project skills a call works with, on a real database. bea and ada are
// members of two organizations; ada also administers the platform.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
const kinds = ["of-organization", "of-team", "own", "co-owned"];
const projects = ["studio", "office"].flatMap((organization) => kinds.map((kind) => `${organization}-${kind}`));
const skill = (project: string, more: object = {}) => ({
  id: project, name: project, slug: project, description: "", packageId: "pkg", level: "project", scope: project, content: `text of ${project}`, ...more,
});
const catalog = vi.hoisted(() => ({ skills: [] as object[], ofPackage: {} as object }));
vi.mock("../../../packages/skills/src/skill-packages", async (original) => ({
  ...(await original<object>()),
  readSkillsCatalogSnapshot: async () => ({ skills: catalog.skills, skillPackages: [{ packageId: "pkg", name: "pkg", slug: "pkg", ...catalog.ofPackage }] }),
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `verify_8241_${randomUUID().replaceAll("-", "")}`;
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
  INSERT INTO public."user" VALUES ('bea', 'user'), ('ada', 'admin'), ('cy', 'user');
  INSERT INTO public.member SELECT p || o, p, o, 'member' FROM unnest(ARRAY['bea', 'ada', 'cy']) p, unnest(ARRAY['studio', 'office']) o;
  INSERT INTO public.team VALUES ('studio-team', 'S', 'studio'), ('office-team', 'O', 'office');
  INSERT INTO public."teamMember" SELECT t, p, 'member' FROM unnest(ARRAY['studio-team', 'office-team']) t, unnest(ARRAY['bea', 'ada']) p;
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id)
    SELECT o || '-' || kind, 'P', 'p', level, CASE kind WHEN 'of-organization' THEN o WHEN 'of-team' THEN o || '-team' WHEN 'own' THEN 'bea' ELSE 'cy' END, o
    FROM unnest(ARRAY['studio', 'office']) o,
      (VALUES ('of-organization', 'organization'), ('of-team', 'team'), ('own', 'user'), ('co-owned', 'user')) k(kind, level);
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id) VALUES ('a-of-cy', 'P', 'p', 'user', 'cy', 'studio'), ('of-no-organization', 'P', 'p', 'user', 'bea', NULL);
  INSERT INTO cinatra.project_co_owners VALUES ('studio-co-owned', 'bea'), ('office-co-owned', 'bea');
`;
type Tool = (input: unknown) => Promise<{ structuredContent: { skills: { id: string; content?: string }[] } }>;
const tools: Record<string, Tool> = {};
let db: Client;

type Ceiling = NonNullable<McpRequestContext["oboCeiling"]>;
const own = (userId: string, orgId: string): McpRequestContext => ({ userId, orgId, orgRole: "member" });
const chat = (orgId: string): McpRequestContext =>
  ({ ...own("bea", orgId), delegatedActor: { userId: "bea", orgId, platformRole: "member", delegation: "chat" } });
const run = (userId: string, orgId: string, limit: Ceiling): McpRequestContext => {
  const platformRole = userId === "ada" ? "platform_admin" as const : "member" as const;
  return {
    ...own(userId, orgId), platformRole, runId: "run", oboCeiling: limit,
    delegatedActor: { userId, orgId, platformRole, delegation: "agent_run", runId: "run", oboCeiling: limit },
  };
};
const organization = (id: string): Ceiling => [{ tier: "organization", id }];

describe.skipIf(!enabled)("the project skills of a call", () => {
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

  async function skillsIn(frame: McpRequestContext, skills = projects.map((project) => skill(project))) {
    catalog.skills = skills;
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const answer = await mcpRequestContextStorage.run(frame, async () => (await tools.skills_catalog_list!({})).structuredContent);
    return answer.skills.map(({ id }) => id);
  }

  const frames: [string, (organization: string) => McpRequestContext][] = [
    ["a person's own call", (id) => own("bea", id)],
    ["a chat", chat],
    ["a run limited to the organization", (id) => run("bea", id, organization(id))],
  ];
  describe.each(frames)("%s", (_name, frame) => {
    it.each(["studio", "office"])("works with the project skills of %s when it is made there", async (id) => {
      expect(await skillsIn(frame(id))).toEqual(kinds.map((kind) => `${id}-${kind}`));
    });

    it.each(["studio", "office"])("the same for skills shared by an access policy, in %s", async (id) => {
      const shared = projects.map((project) => skill(project, {
        accessPolicy: { runListVisibility: [`project:${project}`], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false },
      }));
      expect(await skillsIn(frame(id), shared)).toEqual(kinds.map((kind) => `${id}-${kind}`));
    });
  });

  it("a skill shared with several projects is worked with through each of them", async () => {
    const accessPolicy = (...ids: string[]) => ({
      runListVisibility: ids.map((id) => `project:${id}`), runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false,
    });
    // The scope of such a skill is the first of its projects in the alphabet.
    const shared = [
      skill("a-of-cy", { accessPolicy: accessPolicy("a-of-cy", "studio-of-team") }),
      skill("office-own", { accessPolicy: accessPolicy("office-own", "studio-own") }),
      skill("office-co-owned", { accessPolicy: accessPolicy("office-co-owned", "office-of-team") }),
      skill("studio-co-owned", { accessPolicy: accessPolicy("studio-co-owned", "studio-own") }),
    ];
    const limitedTo = (id: string): Ceiling => [...organization("studio"), { tier: "project", id }];
    expect(await skillsIn(own("bea", "studio"), shared)).toEqual(["a-of-cy", "office-own", "studio-co-owned"]);
    expect(await skillsIn(run("bea", "studio", organization("studio")), shared)).toEqual(["a-of-cy", "office-own", "studio-co-owned"]);
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-of-team")), shared)).toEqual(["a-of-cy"]);
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-own")), shared)).toEqual(["office-own", "studio-co-owned"]);
    expect(await skillsIn(run("ada", "studio", organization("studio")), shared)).toEqual(["a-of-cy"]);
  });

  it("a skill shared with a project and more widely is worked with through the project too", async () => {
    const shared = (level: string, scope: string, ...runListVisibility: string[]) => skill(`${level}-and-project`, {
      level, scope, accessPolicy: { runListVisibility, runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false },
    });
    const limitedTo = (id: string): Ceiling => [...organization("studio"), { tier: "project", id }];
    const withTeam = [shared("team", "studio-team", "team:studio-team", "project:studio-co-owned")];
    // bea is in the team and in the project, cy only in the project.
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-co-owned")), withTeam)).toEqual(["team-and-project"]);
    expect(await skillsIn(run("cy", "studio", limitedTo("studio-co-owned")), withTeam)).toEqual(["team-and-project"]);
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-own")), withTeam)).toEqual([]);
    // cy is in neither.
    const notOfCy = [shared("team", "studio-team", "team:studio-team", "project:studio-own")];
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-own")), notOfCy)).toEqual(["team-and-project"]);
    expect(await skillsIn(run("cy", "studio", limitedTo("studio-own")), notOfCy)).toEqual([]);
    expect(await skillsIn(run("cy", "studio", organization("studio")), notOfCy)).toEqual([]);
    // Shared with another organization and with a project of this one.
    const withOffice = [shared("organization", "org", "org:office", "project:studio-own")];
    expect(await skillsIn(run("bea", "studio", organization("studio")), withOffice)).toEqual(["organization-and-project"]);
    expect(await skillsIn(run("bea", "studio", limitedTo("studio-own")), withOffice)).toEqual(["organization-and-project"]);
    expect(await skillsIn(run("cy", "studio", organization("studio")), withOffice)).toEqual([]);
  });

  describe("a run limited to an organization works with the skills shared there", () => {
    const shared = async (runListVisibility: string[], more: object = {}) => {
      const { projectSelectionToLevelScope } = await import("../../../packages/skills/src/skill-packages");
      const label = projectSelectionToLevelScope(runListVisibility as never, undefined);
      return [skill("shared", {
        ...label, ...more, accessPolicy: { runListVisibility, runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false },
      })];
    };
    const within = (person: string, id: string) => run(person, id, organization(id));

    it.each([
      ["the organization", "cy", ["org:studio"]],
      ["the organization and a project elsewhere", "cy", ["org:studio", "project:office-own"]],
      ["a team", "bea", ["team:studio-team"]],
      ["a team and a project elsewhere", "bea", ["team:studio-team", "project:office-own"]],
      ["a team, for a platform administrator", "ada", ["team:studio-team"]],
    ])("shared with %s", async (_name, person, policy) => {
      expect(await skillsIn(within(person, "studio"), await shared(policy))).toEqual(["shared"]);
      expect(await skillsIn(within("cy", "office"), await shared(policy))).toEqual([]);
    });

    it.each([["org:office", "org:studio"], ["team:office-team", "team:studio-team"]])("shared with two of them: %s and %s", async (...policy) => {
      for (const id of ["studio", "office"]) expect(await skillsIn(within("bea", id), await shared(policy))).toEqual(["shared"]);
      expect(await skillsIn(run("bea", "studio", [...organization("studio"), { tier: "team", id: "studio-team" }]), await shared(policy)))
        .toEqual(policy[0]!.startsWith("team:") ? ["shared"] : []);
    });

    it.each([["org:office"], ["team:office-team"], ["team:office-team", "project:office-own"], ["org:office", "project:office-own"]])(
      "not with one shared elsewhere only: %s", async (...policy) => {
        const skills = await shared(policy);
        for (const person of ["ada", "bea", "cy"]) expect(await skillsIn(within(person, "studio"), skills)).toEqual([]);
        expect(await skillsIn(within("bea", "studio"), await shared(policy, { ownerUserId: "bea" }))).toEqual([]);
        expect(await skillsIn(within("bea", "office"), skills)).toEqual(["shared"]);
      });
  });

  describe("a skill that takes the access policy of its package", () => {
    const from = async (frame: McpRequestContext, runListVisibility: string[], more: object) => {
      catalog.ofPackage = { accessPolicy: { runListVisibility, runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false } };
      try {
        return await skillsIn(frame, [skill("packaged", { scope: undefined, ...more })]);
      } finally {
        catalog.ofPackage = {};
      }
    };
    const labels = [{ level: "workspace" }, { level: "agent" }, { level: "team" }, { level: "organization", scope: "org" }];

    it.each(labels)("counts where the policy says, labelled $level", async (label) => {
      for (const policy of [["team:office-team"], ["org:office"], ["project:office-of-team"]]) {
        expect(await from(run("ada", "studio", organization("studio")), policy, label)).toEqual([]);
        expect(await from(run("ada", "office", organization("office")), policy, label)).toEqual(["packaged"]);
      }
    });

    it.each(labels)("counts everywhere when the policy names the workspace, labelled $level", async (label) => {
      expect(await from(run("cy", "studio", organization("studio")), ["workspace"], label)).toEqual(["packaged"]);
    });

    it.each([["owner"], ["admin"]])("shared with nobody (%s): only by its label", async (only) => {
      const limited = run("ada", "studio", organization("studio"));
      expect(await from(limited, [only], { level: "organization", scope: "org" })).toEqual([]);
      expect(await from(limited, [only], { level: "workspace" })).toEqual(["packaged"]);
      expect(await from(run("cy", "studio", organization("studio")), [only], { level: "workspace" })).toEqual([]);
    });

    it("stays with its person in a run limited to that person", async () => {
      const limit: Ceiling = [{ tier: "user", id: "bea" }, ...organization("studio")];
      expect(await from(run("bea", "studio", limit), ["team:studio-team"], { level: "personal", scope: "bea" })).toEqual(["packaged"]);
    });
  });

  it("a team without a policy counts in its own organization only", async () => {
    const ofTeam = [skill("labelled", { level: "team", scope: "office-team" })];
    for (const person of ["ada", "bea"]) {
      expect(await skillsIn(run(person, "studio", organization("studio")), ofTeam)).toEqual([]);
      expect(await skillsIn(run(person, "office", organization("office")), ofTeam)).toEqual(["labelled"]);
    }
  });

  it("a platform administrator sees every skill in an own call and in a chat", async () => {
    const frame: McpRequestContext = { ...own("ada", "studio"), platformRole: "platform_admin" };
    const inChat: McpRequestContext = { ...frame, delegatedActor: { userId: "ada", orgId: "studio", platformRole: "platform_admin", delegation: "chat" } };
    for (const each of [frame, inChat]) expect(await skillsIn(each)).toEqual(projects);
  });

  it("a project that belongs to no organization counts in each", async () => {
    for (const id of ["studio", "office"]) for (const [, frame] of frames) {
      expect(await skillsIn(frame(id), [skill("of-no-organization")])).toEqual(["of-no-organization"]);
    }
  });

  it("a run of a platform administrator keeps to the project skills of its organization", async () => {
    expect(await skillsIn(run("ada", "studio", organization("studio")))).toEqual(["studio-of-organization", "studio-of-team"]);
  });

  it("a run keeps to it for a skill of its own person as well", async () => {
    const skills = projects.map((project) => skill(project, { ownerUserId: "bea" }));
    expect(await skillsIn(run("bea", "studio", organization("studio")), skills)).toEqual(kinds.map((kind) => `studio-${kind}`));
  });

  it("a run limited to one project works with the skills of that project", async () => {
    const limit: Ceiling = [...organization("studio"), { tier: "project", id: "studio-co-owned" }];
    expect(await skillsIn(run("ada", "studio", limit))).toEqual(["studio-co-owned"]);
    expect(await skillsIn(run("bea", "studio", limit))).toEqual(["studio-co-owned"]);
  });
});
