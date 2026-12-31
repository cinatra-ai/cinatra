/**
 * The skills that are resolved for a turn from the project a chat was opened in,
 * on a real database: the stored chat, the assignments and the person's rights.
 * No turn runs here.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) and
 * creates a database of its own on the server that SUPABASE_DB_URL names.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
// The verdict of the skill catalog is not under test: every skill may be offered.
vi.mock("@cinatra-ai/skills/agent-skill-assignability", () => ({
  readCatalogSnapshotSource: async () => [],
  resolveSkillAssignability: async (ids: readonly string[]) =>
    new Map(ids.map((skillId) => [skillId, {
      skillId, assignable: true, reason: null, ownerPackageName: "@grove/skills", role: "injectable",
      skill: { id: skillId, name: skillId, description: "", level: null },
    }])),
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `project_skills_${randomUUID().replaceAll("-", "")}`;
const assistant = "@grove/assistant";

const rows = `
  TRUNCATE cinatra.assistant_threads, cinatra.projects, cinatra.agent_assigned_skills, public."organization",
    public."user", public."member", public."team", public."teamMember" CASCADE;
  INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ('org', 'org', 'org', now());
  INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
    SELECT id, id, id || '@example.test', true, 'user', now(), now() FROM unnest(ARRAY['ada', 'bea', 'cy']) id;
  INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
    SELECT 'm-' || id, 'org', id, 'member', now() FROM unnest(ARRAY['ada', 'bea', 'cy']) id;
  INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ('team', 'team', 'team', 'org', now());
  INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES
    ('tm-ada', 'team', 'ada', now()), ('tm-bea', 'team', 'bea', now());
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id)
    SELECT id, id, id, 'user', 'cy', 'org' FROM unnest(ARRAY['garden', 'pond']) id;
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, assignment_scope_snapshot) VALUES
    ('in the garden', 'ada', 'org', '{"v":1,"orgId":"org","projectId":"garden","teamIds":["team"],"originatingHumanUserId":"ada"}'),
    ('without a project', 'ada', 'org', '{"v":1,"orgId":"org","teamIds":["team"],"originatingHumanUserId":"ada"}');
  INSERT INTO cinatra.assistant_threads (id, team_id, org_id, assignment_scope_snapshot) VALUES
    ('of the team', 'team', 'org', '{"v":1,"orgId":"org","projectId":"garden","teamIds":["team"]}');
  INSERT INTO cinatra.agent_assigned_skills (agent_package_name, skill_id, scope_kind, scope_id, source, position, created_by) VALUES
    ('${assistant}', 'of the garden', 'project', 'garden', 'manual', 1, 'cy'),
    ('${assistant}', 'of ada', 'user', 'ada', 'manual', 1, 'ada'),
    ('${assistant}', 'of the team', 'team', 'team', 'manual', 1, 'cy'),
    ('${assistant}', 'of the organization', 'organization', 'org', 'manual', 1, 'cy'),
    ('${assistant}', 'of the workspace', 'workspace', '__workspace__', 'manual', 1, 'cy');
`;
const others = ["of ada", "of the team", "of the organization", "of the workspace"];
const all = ["of the garden", ...others];
const give = (level: string, id: string, project = "garden") =>
  `INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES ('${project}', '${level}', '${id}', 'read', 'cy')`;

describe.skipIf(!enabled)("the skills of a chat's project, on a real database", () => {
  let created = false;
  let db: Client;

  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${lane}"`).finally(() => admin.end());
    created = true;
    const url = new URL(base);
    url.pathname = "/" + lane;
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(readFileSync("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"));
    await db.query("SET search_path TO DEFAULT");
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries("cinatra"), { additionalHeads: ["DO $$ "] });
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
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`).finally(() => admin.end());
  });

  beforeEach(async () => {
    await db.query(rows);
  });

  /** The skills that are resolved for a turn of this person in this chat. */
  async function offered(userId: string, sessionId = "in the garden", platformRole: "member" | "platform_admin" = "member") {
    const { resolveAssistantAssignedSkillIds } = await import("@/lib/assistant-assigned-skills-delivery");
    return resolveAssistantAssignedSkillIds({ agentId: assistant, sessionId, userId, platformRole });
  }

  it.each([["user", "ada"], ["team", "team"], ["organization", "org"]])(
    "follows a right that the person has as a %s: given, taken away, given back",
    async (level, id) => {
      expect(await offered("ada")).toEqual(others);
      await db.query(give(level, id));
      expect(await offered("ada")).toEqual(all);
      await db.query("DELETE FROM cinatra.project_access");
      expect(await offered("ada")).toEqual(others);
      await db.query(give(level, id));
      expect(await offered("ada")).toEqual(all);
    },
  );

  it("ends when the person leaves the team that has the right", async () => {
    await db.query(give("team", "team"));
    expect(await offered("ada")).toEqual(all);
    await db.query(`DELETE FROM public."teamMember"`);
    expect(await offered("ada")).toEqual(others);
  });

  it("asks for the project of the chat, not for another one the person can read", async () => {
    await db.query(give("user", "ada", "pond"));
    expect(await offered("ada")).toEqual(others);
  });

  it("asks for the person whose turn it is, not for the one who opened the chat", async () => {
    await db.query(give("user", "ada"));
    expect(await offered("bea")).toEqual(others);
    expect(await offered("cy")).toEqual(all);
  });

  it("in a team's chat, ends for the member who lost the right and stays for the one who has it", async () => {
    const ofTheTeam = others.filter((skill) => skill !== "of ada");
    await db.query(give("user", "ada"));
    await db.query(give("user", "bea"));
    expect(await offered("ada", "of the team")).toEqual(["of the garden", ...ofTheTeam]);
    await db.query("DELETE FROM cinatra.project_access WHERE principal_id = 'ada'");
    expect(await offered("ada", "of the team")).toEqual(ofTheTeam);
    expect(await offered("bea", "of the team")).toEqual(["of the garden", ...ofTheTeam]);
  });

  it("leaves them out, without an error, when the rights cannot be read", async () => {
    await db.query(give("user", "ada"));
    await db.query("ALTER TABLE cinatra.project_access RENAME TO project_access_away");
    try {
      expect(await offered("ada")).toEqual(others);
    } finally {
      await db.query("ALTER TABLE cinatra.project_access_away RENAME TO project_access");
    }
    expect(await offered("ada")).toEqual(all);
  });

  it("offers them to an administrator of the platform, who can read every project", async () => {
    expect(await offered("bea", "in the garden", "platform_admin")).toEqual(all);
  });

  it("a chat without a project is offered none of them", async () => {
    await db.query(give("user", "ada"));
    expect(await offered("ada", "without a project")).toEqual(others);
  });
});
