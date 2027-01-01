/**
 * What a save of a chat does with the project of that chat, through the save
 * route and on a real database.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) and
 * creates a database of its own on the server that SUPABASE_DB_URL names.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: "ada", role: "user" }, session: { activeOrganizationId: "org" } }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `chat_save_${randomUUID().replaceAll("-", "")}`;

const rows = `
  TRUNCATE cinatra.assistant_threads, cinatra.projects, public."organization", public."user", public."member",
    public."team", public."teamMember" CASCADE;
  INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ('org', 'org', 'org', now());
  INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
    VALUES ('ada', 'ada', 'ada@example.test', true, 'user', now(), now());
  INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ('m-ada', 'org', 'ada', 'member', now());
  INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ('team', 'team', 'team', 'org', now());
  INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ('tm-ada', 'team', 'ada', now());
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id)
    SELECT id, id, id, 'user', 'ada', 'org' FROM unnest(ARRAY['first', 'second']) AS id;
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, project_id) VALUES
    ('personal', 'ada', 'org', NULL, 'first'), ('team', NULL, NULL, 'team', 'first'), ('without a project', 'ada', 'org', NULL, NULL);
`;

describe.skipIf(!enabled)("the project of a chat that is saved, on a real database", () => {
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
    // The save loads these at run time, by names that only the build resolves.
    const loaded: Record<string, unknown> = {
      "@/lib/artifacts/artifact-refs-store": await import("@/lib/artifacts/artifact-refs-store"),
      "@/lib/project-inheritance": await import("@/lib/project-inheritance"),
    };
    const loader = Module as unknown as { _load: (name: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    vi.spyOn(loader, "_load").mockImplementation((name, ...rest) => loaded[name] ?? load(name, ...rest));
  }, 120_000);

  afterAll(async () => {
    if (!created) return;
    await db?.end();
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { getPostgresAsyncPool } = await import("@/lib/db/pooled");
    const { getPostgresConnectionString } = await import("@/lib/postgres-config");
    await Promise.all([betterAuthPool.end(), getPostgresAsyncPool(getPostgresConnectionString()).end()]);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`).finally(() => admin.end());
  });

  beforeEach(async () => {
    await db.query(rows);
  });

  const byThePage = async (request: Request) => (await import("@/app/api/assistants/threads/route")).POST(request);
  const byTheWebsiteWindow = async (request: Request) =>
    (await import("@/lib/assistant-thread-http")).handleSaveAssistantThreadForWidget(request, { userId: "ada", orgId: "org" });

  /** Saves the chat with the fields the chat page sends, and with `more`. */
  async function save(id: string, more: Record<string, unknown> = {}, by = byThePage) {
    const now = new Date().toISOString();
    const response = await by(new Request("http://localhost:3000/api/assistants/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id, title: "Saved", messages: [{ id: "m", role: "user", content: "said" }], createdAt: now, updatedAt: now,
        activeAssistantHandle: null, taggedAssistantUserIds: [], slackMode: false, ownerUserId: "ada", ...more,
      }),
    }));
    const { rows: chats } = await db.query(
      `SELECT t.title, t.owner_user_id, t.team_id, t.project_id,
              (SELECT count(*)::int FROM cinatra.assistant_turns WHERE thread_id = t.id) AS messages
         FROM cinatra.assistant_threads t WHERE t.id = $1`,
      [id],
    );
    return { status: response.status, chat: chats[0] };
  }
  const saved = { title: "Saved", messages: 1 };

  it.each([
    ["personal", { owner_user_id: "ada", team_id: null }],
    ["team", { owner_user_id: null, team_id: "team" }],
  ])("%s: a save that names no project leaves the chat in its project", async (id, place) => {
    const kept = { status: 200, chat: { ...saved, ...place, project_id: "first" } };
    expect(await save(id)).toEqual(kept);
    expect(await save(id)).toEqual(kept);
  });

  it.each([
    ["the page", byThePage],
    ["the website's chat window", byTheWebsiteWindow],
  ])("a chat that was moved into a project stays there when %s saves it", async (_name, by) => {
    expect(await save("without a project", {}, by)).toMatchObject({ status: 200, chat: { ...saved, project_id: null } });
    await db.query("UPDATE cinatra.assistant_threads SET project_id = 'second' WHERE id = 'without a project'");
    expect(await save("without a project", {}, by)).toMatchObject({ status: 200, chat: { ...saved, project_id: "second" } });
  });

  it("the website's chat window moves no chat", async () => {
    expect(await save("personal", { projectId: "second" }, byTheWebsiteWindow)).toMatchObject({
      status: 200, chat: { ...saved, project_id: "first" },
    });
  });

  it.each([null, "", " "])("a save whose project is %j names none", async (projectId) => {
    expect(await save("personal", { projectId })).toMatchObject({ status: 200, chat: { ...saved, project_id: "first" } });
  });

  it("a save that names another project moves the chat there", async () => {
    expect(await save("personal", { projectId: "second" })).toMatchObject({ status: 200, chat: { ...saved, project_id: "second" } });
  });

  it.each(["without a project", "a new chat"])("%s: stays without one until a save names it", async (id) => {
    expect(await save(id)).toMatchObject({ status: 200, chat: { ...saved, project_id: null } });
    expect(await save(id, { projectId: "first" })).toMatchObject({ status: 200, chat: { ...saved, project_id: "first" } });
  });
});
