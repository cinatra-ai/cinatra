/**
 * The place of a file added in a stored chat, on a real database: every change
 * that decides about the place comes over a second connection while the file is
 * being written.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) and
 * creates a database of its own on the server that SUPABASE_DB_URL names.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/database", async () => {
  const config = await import("@/lib/postgres-config");
  return {
    ...config,
    ensurePostgresSchema: () => {},
    readChatThreadForClassifier: () => null,
    readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
    writeMetadataValueToDatabase: () => {},
  };
});
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

// Runs after the place is decided and the bytes are kept, before the file's rows are written.
let beforeRows = async () => {};
vi.mock("../producer-assertions", () => ({
  resolveProducerAssertionPlan: async () => {
    await beforeRows();
    return { produces: [], validatedRunId: null };
  },
}));

// Runs between the locks and the reading of the person's grants.
let beforeGrants = async () => {};
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-session")>();
  return {
    ...actual,
    resolveActorGrantsForUserInOrg: async (...args: Parameters<typeof actual.resolveActorGrantsForUserInOrg>) => {
      await beforeGrants();
      return actual.resolveActorGrantsForUserInOrg(...args);
    },
  };
});

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `chat_upload_${randomUUID().replaceAll("-", "")}`;
const TYPE = "@cinatra-ai/test-fixture-artifact:doc";

const rows = `
  TRUNCATE public."organization", public."user", public."member", public."team", public."teamMember",
    cinatra.projects, cinatra.project_access, cinatra.project_co_owners, cinatra.assistant_threads,
    cinatra.objects CASCADE;
  INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ('org', 'Org', 'org', now()), ('org2', 'Org 2', 'org2', now());
  INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
    SELECT id, id, id || '@example.test', true, 'user', now(), now() FROM unnest(ARRAY['ada', 'bob']) AS id;
  INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
    VALUES ('m-ada', 'org', 'ada', 'member', now()), ('m-bob', 'org', 'bob', 'member', now()),
      ('m-bob2', 'org2', 'bob', 'member', now());
  INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt")
    VALUES ('team', 'Team', 'team', 'org', now()), ('other', 'Other', 'other', 'org', now()),
      ('foreign', 'Foreign', 'foreign', 'org2', now());
  INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt")
    VALUES ('tm-ada', 'team', 'ada', now()), ('tm-bob', 'team', 'bob', now()),
      ('tm-foreign', 'foreign', 'ada', now());
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id) VALUES
    ('granted', 'Granted', 'granted', 'user', 'bob', 'org'), ('via-team', 'Via team', 'via-team', 'user', 'bob', 'org'),
    ('shared', 'Shared', 'shared', 'user', 'bob', 'org'), ('closed', 'Closed', 'closed', 'user', 'bob', 'org'),
    ('own', 'Own', 'own', 'user', 'ada', 'org'), ('of-org', 'Of org', 'of-org', 'organization', 'org', 'org'),
    ('without-org', 'Without org', 'without-org', 'user', 'ada', NULL), ('elsewhere', 'Elsewhere', 'elsewhere', 'user', 'ada', 'org2');
  INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES
    ('granted', 'user', 'ada', 'write', 'bob'), ('via-team', 'team', 'team', 'write', 'bob');
  INSERT INTO cinatra.project_co_owners (project_id, user_id, granted_by) VALUES ('shared', 'ada', 'bob');
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, project_id) VALUES
    ('personal', 'ada', 'org', NULL, NULL), ('of-team', NULL, NULL, 'team', NULL), ('of-other', NULL, NULL, 'other', NULL),
    ('of-granted', 'ada', 'org', NULL, 'granted'), ('of-via-team', NULL, NULL, 'team', 'via-team'),
    ('of-shared', 'ada', 'org', NULL, 'shared'), ('of-closed', 'ada', 'org', NULL, 'closed'), ('of-own', 'ada', 'org', NULL, 'own'),
    ('of-org', 'ada', 'org', NULL, 'of-org'), ('of-without-org', 'ada', 'org', NULL, 'without-org'), ('of-elsewhere', 'ada', 'org', NULL, 'elsewhere'),
    ('of-bob', 'bob', 'org', NULL, 'granted'), ('in-org2', 'ada', 'org2', NULL, 'granted'),
    ('of-foreign', NULL, NULL, 'foreign', NULL), ('of-foreign-granted', NULL, NULL, 'foreign', 'granted');
`;
const inProject = (id: string) => ({ owner_level: "organization", owner_id: "org", visibility: "private", project_id: id });
const inTeam = { owner_level: "team", owner_id: "team", visibility: "team", project_id: null };
const personal = { owner_level: "user", owner_id: "ada", visibility: "private", project_id: null };

describe.skipIf(!enabled)("the place of a file added in a chat, on a real database", () => {
  let created = false;
  let root: string;
  let db: Client; // reads and prepares
  let other: Client; // makes the change
  let createSemanticArtifact: typeof import("../artifact-creation").createSemanticArtifact;
  let touchAssistantThread: typeof import("@/lib/assistant-thread-store").touchAssistantThread;

  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${lane}"`).finally(() => admin.end());
    created = true;
    const url = new URL(base);
    url.pathname = "/" + lane;
    root = mkdtempSync(path.join(tmpdir(), "chat-upload-db-"));
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    [db, other] = [new Client({ connectionString: url.href }), new Client({ connectionString: url.href })];
    await Promise.all([db.connect(), other.connect()]);
    await db.query(readFileSync("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"));
    await db.query(`SET search_path TO DEFAULT`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries("cinatra"), { additionalHeads: ["DO $$ "] });
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const { z } = await import("zod");
    objectTypeRegistry.register({
      type: TYPE,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["user"], mutableBy: ["user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
      dispositions: { projection: "artifact-safe" },
    });
    ({ createSemanticArtifact } = await import("../artifact-creation"));
    ({ touchAssistantThread } = await import("@/lib/assistant-thread-store"));
  }, 120_000);

  afterAll(async () => {
    if (!created) return;
    await Promise.all([db?.end(), other?.end()]);
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { getPostgresAsyncPool } = await import("@/lib/db/pooled");
    const { getPostgresConnectionString } = await import("@/lib/postgres-config");
    await Promise.all([betterAuthPool.end(), getPostgresAsyncPool(getPostgresConnectionString()).end()]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`).finally(() => admin.end());
  });

  beforeEach(async () => {
    beforeRows = beforeGrants = async () => {};
    // A test that failed half way leaves its change open.
    await other.query("ROLLBACK");
    await db.query(rows);
  });

  function upload(threadId: string) {
    return createSemanticArtifact({
      orgId: "org", createdBy: "ada", ownerLevel: "user", ownerId: "ada", objectType: TYPE,
      declaredMime: "text/plain", skipFallbackClassification: true, chatContextSource: { threadId },
      stream: (async function* () { yield new TextEncoder().encode(randomUUID()); })(),
    });
  }
  const stored = async () =>
    (await db.query("SELECT owner_level, owner_id, visibility, project_id FROM cinatra.objects")).rows;
  const kept = () => readdirSync(root, { recursive: true }).filter((file) => String(file).endsWith(".bin")).length;

  async function until(what: () => Promise<boolean>) {
    for (let tries = 0; !(await what()); tries++) {
      if (tries > 400) throw new Error("the expected state was not reached");
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  const waiting = async (text: string) =>
    (await db.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`%${text}%`],
    )).rows.length > 0;

  it.each([
    ["personal", personal],
    ["of-team", inTeam],
    ["of-granted", inProject("granted")],
    ["of-via-team", inProject("via-team")],
    ["of-shared", inProject("shared")],
    ["of-own", inProject("own")],
    ["of-without-org", inProject("without-org")],
    ["absent", personal],
    // The person cannot see these, so they are answered like the absent one.
    ["of-bob", personal],
    ["in-org2", personal],
    ["of-foreign", personal],
    ["of-foreign-granted", personal],
  ])("stores a file of the chat %s in its place", async (threadId, place) => {
    await upload(threadId);
    expect(await stored()).toEqual([place]);
  });

  it.each(["of-other", "of-closed", "of-org", "of-elsewhere"])("refuses a file in %s, where the person may not write", async (threadId) => {
    const before = kept();
    await expect(upload(threadId)).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual([]);
    expect(kept()).toBe(before);
  });

  it("stores the file of a platform administrator in a project without a grant", async () => {
    await db.query(`UPDATE public."user" SET role = 'admin' WHERE id = 'ada'`);
    await upload("of-closed");
    expect(await stored()).toEqual([inProject("closed")]);
  });

  // Each change takes away what the decision rests on.
  const changes: [string, string, object, string, string][] = [
    ["the project is archived", "of-granted", inProject("granted"), "projects",
      `UPDATE cinatra.projects SET archived_at = now() WHERE id = 'granted'`],
    ["the grant is taken back", "of-granted", inProject("granted"), "project_access",
      `DELETE FROM cinatra.project_access WHERE project_id = 'granted'`],
    ["the grant is lowered to reading", "of-granted", inProject("granted"), "project_access",
      `UPDATE cinatra.project_access SET role = 'read' WHERE project_id = 'granted'`],
    ["the grant of the team is taken back", "of-via-team", inProject("via-team"), "project_access",
      `DELETE FROM cinatra.project_access WHERE project_id = 'via-team'`],
    ["the person leaves the team that has the grant", "of-via-team", inProject("via-team"), "teamMember",
      `DELETE FROM public."teamMember" WHERE id = 'tm-ada'`],
    ["the person is no longer a co-owner", "of-shared", inProject("shared"), "project_co_owners",
      `DELETE FROM cinatra.project_co_owners WHERE user_id = 'ada'`],
    ["the person leaves the organization", "of-granted", inProject("granted"), "member",
      `DELETE FROM public."member" WHERE id = 'm-ada'`],
    ["the person is no administrator of the organization any more", "of-org", inProject("of-org"), "member",
      `UPDATE public."member" SET role = 'member' WHERE id = 'm-ada'`],
    ["the team of the chat goes to another organization", "of-team", inTeam, "team",
      `UPDATE public."team" SET "organizationId" = 'org2' WHERE id = 'team'`],
    ["the person leaves the team of the chat", "of-team", inTeam, "teamMember",
      `DELETE FROM public."teamMember" WHERE id = 'tm-ada'`],
    ["the administrator is one no more", "of-closed", inProject("closed"), "user",
      `UPDATE public."user" SET role = 'user' WHERE id = 'ada'`],
  ];

  async function prepare(threadId: string) {
    if (threadId === "of-closed") await db.query(`UPDATE public."user" SET role = 'admin' WHERE id = 'ada'`);
    if (threadId === "of-org") await db.query(`UPDATE public."member" SET role = 'admin' WHERE id = 'm-ada'`);
  }

  it.each(changes)("%s: a change after the decision waits for the file", async (_name, threadId, place, _table, change) => {
    await prepare(threadId);
    let changed: Promise<unknown> | undefined;
    beforeRows = async () => {
      changed = other.query(change);
      await until(() => waiting(change));
    };
    await upload(threadId);
    expect(await stored()).toEqual([place]);
    expect((await changed as { rowCount: number }).rowCount).toBe(1);
  });

  it.each(changes)("%s: a change before the decision is seen", async (_name, threadId, _place, table, change) => {
    await prepare(threadId);
    const before = kept();
    await other.query("BEGIN");
    await other.query(change);
    const result = upload(threadId).then(() => "stored", (error) => error.statusCode);
    await until(() => waiting(`${table}"%FOR SHARE`));
    await other.query("COMMIT");
    if (table === "team") {
      // The chat went away with its team: the person cannot see it any more.
      expect(await result).toBe("stored");
      expect(await stored()).toEqual([personal]);
      return;
    }
    expect(await result).toBe(403);
    expect(await stored()).toEqual([]);
    expect(kept()).toBe(before);
  });

  it("does not use a grant that came after the locks", async () => {
    beforeGrants = async () => void (await other.query(
      `INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by)
        VALUES ('closed', 'user', 'ada', 'write', 'bob')`));
    await expect(upload("of-closed")).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual([]);
  });

  it.each([
    ["personal", `UPDATE cinatra.assistant_threads SET project_id = 'granted' WHERE id = 'personal'`],
    ["of-team", `UPDATE cinatra.assistant_threads SET project_id = 'granted' WHERE id = 'of-team'`],
    ["of-granted", `UPDATE cinatra.assistant_threads SET project_id = NULL WHERE id = 'of-granted'`],
    ["of-team", `DELETE FROM cinatra.assistant_threads WHERE id = 'of-team'`],
    ["of-granted", `DELETE FROM cinatra.assistant_threads WHERE id = 'of-granted'`],
  ])("writes no file of %s after the chat has moved", async (threadId, move) => {
    beforeRows = async () => void (await other.query(move));
    await expect(upload(threadId)).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual([]);
  });

  it("waits for a move of the chat that is not committed yet, and sees it", async () => {
    let moved: Promise<unknown> | undefined;
    beforeRows = async () => {
      // One message: the server ends the move while this process waits for the file's rows.
      moved = other.query(`BEGIN; UPDATE cinatra.assistant_threads SET project_id = NULL WHERE id = 'of-granted';
        SELECT pg_sleep(2); COMMIT`);
      await until(async () => (await db.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`)).rows.length > 0);
    };
    await expect(upload("of-granted")).rejects.toMatchObject({ statusCode: 403 });
    await moved;
    expect(await stored()).toEqual([]);
  });

  it("neither stops nor waits for changes to rows that do not decide about the place", async () => {
    await other.query("BEGIN");
    await other.query(`UPDATE cinatra.projects SET name = 'New' WHERE id = 'own'`);
    await other.query(`INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by)
      VALUES ('granted', 'user', 'bob', 'read', 'bob')`);
    await other.query(`UPDATE public."teamMember" SET "createdAt" = now() WHERE id = 'tm-bob'`);
    await upload("of-granted");
    await other.query("COMMIT");
    expect(await stored()).toEqual([inProject("granted")]);
    await db.query("DELETE FROM cinatra.objects");
    beforeRows = async () => {
      const start = Date.now();
      touchAssistantThread("of-granted");
      await other.query(`INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by)
        VALUES ('granted', 'team', 'other', 'read', 'bob')`);
      await other.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ('new', 'other', 'ada', now())`);
      await other.query(`UPDATE cinatra.assistant_threads SET title = 'New' WHERE id = 'of-granted'`);
      expect(Date.now() - start).toBeLessThan(5_000);
    };
    await upload("of-granted");
    expect(await stored()).toEqual([inProject("granted")]);
  });

  it("gives its connection back after a stored and after a refused file", async () => {
    for (let count = 0; count < 12; count++) {
      await upload("of-granted");
      await expect(upload("of-closed")).rejects.toMatchObject({ statusCode: 403 });
    }
    const { rows: open } = await db.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
    expect(open).toEqual([]);
  });
});
