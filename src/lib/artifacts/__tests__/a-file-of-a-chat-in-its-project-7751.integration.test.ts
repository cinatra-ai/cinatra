/**
 * Whose is a file that is uploaded in a chat, through the upload route and on a real database: the
 * chats, the people, their memberships and their grants are rows, and the readers are the product's.
 * The sign-in is a stand-in.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) and creates a database
 * of its own on the server that SUPABASE_DB_URL names.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signIn = vi.hoisted(() => ({ session: null as null | { user: object; session: object }, widget: null as null | object }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => signIn.session } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("@/lib/widget-conversation-branch", () => ({ authenticateWidgetConversationRequest: async () => signIn.widget }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: async () => {} }));
// The writer reads the chat of an upload between its two transactions; a test can act at that point.
const between = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
vi.mock("@/lib/database", async (original) => {
  const actual = await original<typeof import("@/lib/database")>();
  return {
    ...actual,
    readChatThreadForClassifier: async (input: Parameters<typeof actual.readChatThreadForClassifier>[0]) => {
      await between.run?.();
      return actual.readChatThreadForClassifier(input);
    },
  };
});
// Every read of a chat row by its id, and what happens right after the first one.
const chatReads = vi.hoisted(() => ({ ids: [] as string[], afterFirst: null as null | (() => void) }));
vi.mock("@/lib/assistant-thread-store", async (original) => {
  const actual = await original<typeof import("@/lib/assistant-thread-store")>();
  return {
    ...actual,
    getAssistantThread: (id: string) => {
      const chat = actual.getAssistantThread(id);
      if (chatReads.ids.push(id) === 1) chatReads.afterFirst?.();
      return chat;
    },
  };
});
const PACKAGE = "@fixture/text-artifact";
vi.mock("@cinatra-ai/extensions/required-in-prod", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isPackageRequiredInProd: (name: string) => name === "@fixture/text-artifact",
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `chat_file_${randomUUID().replaceAll("-", "")}`;

// Ada owns the project, and Ben is a member of it. Tom is on Ada's team, and Cyd is only in the
// organization. Wes administers the workspace. Zoe is in another organization.
const rows = `
  TRUNCATE cinatra.assistant_threads, cinatra.objects, cinatra.projects, public."organization", public."user", public."member",
    public."team", public."teamMember" CASCADE;
  INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ('org', 'org', 'org', now()), ('other org', 'o', 'o', now());
  INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
    SELECT id, id, id || '@example.test', true, CASE id WHEN 'wes' THEN 'admin' ELSE 'user' END, now(), now()
      FROM unnest(ARRAY['ada', 'ben', 'tom', 'cyd', 'wes', 'zoe']) AS id;
  INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
    SELECT 'm-' || id, CASE id WHEN 'zoe' THEN 'other org' ELSE 'org' END, id, 'member', now()
      FROM unnest(ARRAY['ada', 'ben', 'tom', 'cyd', 'wes', 'zoe']) AS id;
  INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ('team', 'team', 'team', 'org', now());
  INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt")
    VALUES ('tm-ada', 'team', 'ada', now()), ('tm-tom', 'team', 'tom', now());
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id, archived_at) VALUES
    ('project', 'p', 'p', 'user', 'ada', 'org', NULL), ('archived', 'a', 'a', 'user', 'ada', 'org', now()),
    ('of another organization', 'x', 'x', 'user', 'ada', 'other org', NULL);
  INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES ('project', 'user', 'ben', 'read', 'ada');
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, project_id) VALUES
    ('personal', 'ada', 'org', NULL, 'project'), ('team', NULL, NULL, 'team', 'project'),
    ('personal-no-project', 'ada', 'org', NULL, NULL), ('team-no-project', NULL, NULL, 'team', NULL),
    ('of-nobody', NULL, NULL, NULL, 'project'), ('archived', 'ada', 'org', NULL, 'archived'), ('of-another-organization', 'ada', 'other org', NULL, 'of another organization');
`;

describe.skipIf(!enabled)("a file that is uploaded in a chat, on a real database", () => {
  let created = false;
  let db: Client;
  let root: string;

  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${lane}"`).finally(() => admin.end());
    created = true;
    const url = new URL(base);
    url.pathname = "/" + lane;
    root = mkdtempSync(join(tmpdir(), "chat-file-7751-"));
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(readFileSync("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"));
    await db.query("SET search_path TO DEFAULT");
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries("cinatra"), { additionalHeads: ["DO $$ "] });
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register({
      type: `${PACKAGE}:text`,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
      dispositions: { projection: "artifact-safe" },
    } as never, PACKAGE);
    await db.query(
      `INSERT INTO cinatra.artifact_type_claims
         (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
       VALUES ('claim', 'org:org', $1, 'dedicated', $2, '1.0.0', 'active', 1, '{"projection":"artifact-safe"}')`,
      [`${PACKAGE}:text`, PACKAGE],
    );
    // The save of a chat loads these at run time, by names that only the build resolves.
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
    rmSync(root, { recursive: true, force: true });
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`).finally(() => admin.end());
  });

  beforeEach(async () => {
    signIn.widget = null;
    between.run = null;
    chatReads.ids = [];
    chatReads.afterFirst = null;
    await db.query(rows);
  });

  function as(person: string) {
    signIn.session = {
      user: { id: person, name: person, email: `${person}@example.test`, role: person === "wes" ? "admin" : "user" },
      session: { id: "s", userId: person, activeOrganizationId: person === "zoe" ? "other org" : "org" },
    };
  }

  /** An upload as the page sends it in a chat; `headers` replaces what the page sends. */
  async function upload(person: string, chat?: string, headers: Record<string, string | undefined> = {}, body: BodyInit = `notes ${randomUUID()}`) {
    as(person);
    const { POST } = await import("@/app/api/artifacts/upload/route");
    const response = await POST(new Request("http://localhost:3000/api/artifacts/upload", {
      method: "POST",
      headers: Object.entries({
        "content-type": "text/plain", "x-artifact-filename": "notes.txt",
        ...(chat ? { "x-artifact-chat-thread-id": chat, "x-artifact-in-chat": "1" } : {}), ...headers,
      }).filter((header): header is [string, string] => header[1] !== undefined),
      body,
      duplex: "half",
    } as RequestInit));
    const { artifactId, representationRevisionId: revision } = (await response.json()) as { artifactId?: string; representationRevisionId?: string };
    const { rows: files } = await db.query(
      "SELECT owner_level, owner_id, visibility, project_id, org_id FROM cinatra.objects WHERE id = $1", [artifactId ?? null],
    );
    return { status: response.status, artifactId: artifactId ?? "", revision: revision ?? "", file: files[0] };
  }
  const privateTo = (person: string, project: string | null = null) =>
    ({ owner_level: "user", owner_id: person, visibility: "private", project_id: project, org_id: "org" });

  /** Who of these people opens the file, by the rights the product gives each of them. */
  async function readers(artifactId: string, owner?: string) {
    const { requireActorContext } = await import("@/lib/auth-session");
    const { readArtifactForDetail } = await import("@/lib/artifacts/artifact-service");
    const may: string[] = [];
    for (const person of ["ada", "ben", "tom", "cyd", ...(owner ? [owner] : [])]) {
      as(person);
      if (readArtifactForDetail({ orgId: "org", artifactId, actor: await requireActorContext() }).kind === "ok") may.push(person);
    }
    return may;
  }

  /** What the content route answers to a person. */
  async function content(person: string, artifactId: string, revision: string) {
    as(person);
    const { GET } = await import("@/app/api/artifacts/[artifactId]/versions/[versionId]/content/route");
    const response = await GET(new Request("http://localhost:3000/"), { params: Promise.resolve({ artifactId, versionId: revision }) });
    return response.status === 200 ? await response.text() : response.status;
  }

  /** Everything an upload stores: its rows and its bytes. */
  async function storedSoFar() {
    const { rows: counts } = await db.query(
      `SELECT (SELECT count(*) FROM cinatra.objects) AS objects, (SELECT count(*) FROM cinatra.representation) AS revisions,
              (SELECT count(*) FROM cinatra.resource) AS resources, (SELECT count(*) FROM cinatra.artifact_blobs) AS blobs`,
    );
    return { ...counts[0], files: readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length };
  }

  it.each([
    ["personal", "ada", ["ada", "ben"]],
    ["team", "ada", ["ada", "ben"]],
    // Who may send in the chat but is not in its project opens the file as its owner.
    ["team", "tom", ["ada", "ben", "tom"]],
    ["team", "cyd", ["ada", "ben", "cyd"]],
    ["team", "wes", ["ada", "ben", "wes"]],
    ["of-nobody", "cyd", ["ada", "ben", "cyd"]],
  ])("in the %s chat of a project, uploaded by %s: its owner and the members of the project open it", async (chat, person, may) => {
    const bytes = `notes ${randomUUID()}`;
    const { status, artifactId, revision, file } = await upload(person, chat, {}, bytes);
    expect({ status, file }).toEqual({ status: 201, file: privateTo(person, "project") });
    expect(await readers(artifactId, person === "wes" ? person : undefined)).toEqual(may);
    for (const reader of ["ada", "ben", "tom", "cyd"]) {
      expect([reader, await content(reader, artifactId, revision)]).toEqual([reader, may.includes(reader) ? bytes : 404]);
    }
  });

  it.each(["personal", "team"])("in the %s chat of a project, after an ordinary save of the chat: the same", async (chat) => {
    as("ada");
    const now = new Date().toISOString();
    const { POST } = await import("@/app/api/assistants/threads/route");
    expect((await POST(new Request("http://localhost:3000/api/assistants/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: chat, title: "Saved", messages: [{ id: "m", role: "user", content: "said" }], createdAt: now, updatedAt: now,
        activeAssistantHandle: null, taggedAssistantUserIds: [], slackMode: false, ownerUserId: "ada",
      }),
    }))).status).toBe(200);
    expect((await db.query("SELECT title FROM cinatra.assistant_threads WHERE id = $1", [chat])).rows).toEqual([{ title: "Saved" }]);
    const { artifactId, file } = await upload("ada", chat);
    expect(file).toEqual(privateTo("ada", "project"));
    expect(await readers(artifactId)).toEqual(["ada", "ben"]);
  });

  it("follows the chat to the project it is in now", async () => {
    await db.query("UPDATE cinatra.assistant_threads SET project_id = 'project' WHERE id = 'personal-no-project'");
    expect((await upload("ada", "personal-no-project")).file).toEqual(privateTo("ada", "project"));
    await db.query("UPDATE cinatra.assistant_threads SET project_id = NULL WHERE id = 'personal-no-project'");
    expect((await upload("ada", "personal-no-project")).file).toEqual(privateTo("ada"));
  });

  it.each([
    ["a personal chat without a project", "personal-no-project"],
    ["a team chat without a project", "team-no-project"],
    ["a chat that is not stored yet", "new"],
    ["a chat whose project is of another organization", "of-another-organization"],
    ["no chat", undefined],
  ])("in %s: the file is private", async (_name, chat) => {
    const { status, artifactId, file } = await upload("ada", chat);
    expect({ status, file }).toEqual({ status: 201, file: privateTo("ada") });
    expect(await readers(artifactId)).toEqual(["ada"]);
  });

  it("takes who may add the file and its place from one read of the chat", async () => {
    expect((await upload("ada", "personal")).file).toEqual(privateTo("ada", "project"));
    expect(chatReads.ids).toEqual(["personal"]);
  });

  it("another person saves a chat of a project under the id after the read: the file is private", async () => {
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    chatReads.afterFirst = () => {
      runPostgresQueriesSync({
        connectionString: process.env.SUPABASE_DB_URL!,
        queries: [{ text: "INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, project_id) VALUES ('new', 'ben', 'org', 'project')", values: [] }],
      });
    };
    const { status, artifactId, file } = await upload("ada", "new");
    expect((await db.query("SELECT owner_user_id FROM cinatra.assistant_threads WHERE id = 'new'")).rows).toEqual([{ owner_user_id: "ben" }]);
    expect({ status, file }).toEqual({ status: 201, file: privateTo("ada") });
    expect(await readers(artifactId)).toEqual(["ada"]);
  });

  it("the client names no project", async () => {
    const named = { "x-artifact-project-id": "project", "x-project-id": "project" };
    expect((await upload("ada", "personal-no-project", named)).file).toEqual(privateTo("ada"));
  });

  it("the longest id is read whole, and the start of an id names no chat", async () => {
    const id = "c".repeat(256);
    await db.query("INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, project_id) VALUES ($1, 'ada', 'org', 'project')", [id]);
    expect((await upload("ada", id)).file).toEqual(privateTo("ada", "project"));
    expect((await upload("ada", id.slice(1))).file).toEqual(privateTo("ada"));
  });

  // The page never marks these, and the route does not trust the page for it.
  it.each(["%70ersonal", "a?b", "a/b", "a b", "..", ".", "c".repeat(257)])(
    "marked, in a chat with the id %j: the chat is not read, and the file is private",
    async (id) => {
      await db.query("INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, project_id) VALUES ($1, 'ada', 'org', 'project')", [id]);
      const { status, file } = await upload("ada", id);
      expect({ status, file, read: chatReads.ids }).toEqual({ status: 201, file: privateTo("ada"), read: [] });
    },
  );

  it.each([
    ["the id of a chat of a project", "ada", "personal", undefined],
    ["the same id with a blank before it", "ada", " personal", undefined],
    ["the same id with a blank after it", "ada", "personal ", undefined],
    ["the chat of another person", "ben", "personal", undefined],
    ["a chat in an archived project", "ada", "archived", undefined],
    ["no id", "ada", undefined, undefined],
    ["another value of the marker", "ada", "personal", "true"],
    ["the marker without an id", "ada", undefined, "1"],
  ])("not marked, or without an id (%s): the chat is not read, and the file is private", async (_name, person, id, marker) => {
    const { status, artifactId, file } = await upload(person, id, { "x-artifact-in-chat": marker });
    expect({ status, file, read: chatReads.ids }).toEqual({ status: 201, file: privateTo(person), read: [] });
    expect(await readers(artifactId)).toEqual([person]);
  });

  // The page itself sends the file; each of these is a chat of its own beside "personal".
  it.each([["personal", "project"], [" personal", null], ["personal ", null]])(
    "sent by the page in the chat %j: the project is %j",
    async (id, project) => {
      await db.query("INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id) VALUES ($1, 'ada', 'org') ON CONFLICT DO NOTHING", [id]);
      as("ada");
      const { POST } = await import("@/app/api/artifacts/upload/route");
      const { uploadChatAttachments } = await import("../../../../packages/chat/src/ag-ui-chat-client");
      vi.stubGlobal("fetch", (path: string, init: RequestInit) =>
        POST(new Request(`http://localhost:3000${path}`, { ...init, duplex: "half" } as RequestInit)));
      const { refs, refusals } = await uploadChatAttachments([new File([`notes ${randomUUID()}`], "notes.txt", { type: "text/plain" })], { threadId: id });
      expect(refusals).toEqual([]);
      const { rows: files } = await db.query("SELECT project_id FROM cinatra.objects WHERE id = $1", [refs[0]!.artifactId]);
      expect(files).toEqual([{ project_id: project }]);
    },
  );

  const archive = () => db.query("UPDATE cinatra.projects SET archived_at = now() WHERE id = 'project'");
  /** The rows alone: bytes that arrived before a refusal go with the clean-up of the file store. */
  const rowsSoFar = async () => ({ ...(await storedSoFar()), files: null });

  it("a project that is archived while the file is sent: refused, and no row is stored", async () => {
    const before = await rowsSoFar();
    let sent = false;
    let firstCommitted = false;
    between.run = async () => void (firstCommitted = true);
    const body = new ReadableStream({
      async pull(stream) {
        sent = true;
        await archive();
        stream.enqueue(new TextEncoder().encode(`notes ${randomUUID()}`));
        stream.close();
      },
    }, { highWaterMark: 0 });
    expect((await upload("ada", "personal", {}, body)).status).toBe(403);
    expect({ sent, firstCommitted }).toEqual({ sent: true, firstCommitted: false });
    expect(await rowsSoFar()).toEqual(before);
  });

  it("a project that is archived between the two transactions of the write: refused, and no row is stored", async () => {
    const before = await rowsSoFar();
    let first: unknown;
    between.run = async () => {
      first = await rowsSoFar();
      await archive();
    };
    expect((await upload("ada", "personal")).status).toBe(403);
    expect(first).toEqual({ ...before, resources: `${Number(before.resources) + 1}`, blobs: `${Number(before.blobs) + 1}` });
    expect(await rowsSoFar()).toEqual(before);
  });

  it("the same, when the rows cannot be removed: still refused as archived", async () => {
    await db.query(`CREATE FUNCTION cinatra.keep_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$;
      CREATE TRIGGER keep_it BEFORE DELETE ON cinatra.resource FOR EACH ROW EXECUTE FUNCTION cinatra.keep_it()`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      between.run = async () => void (await archive());
      expect((await upload("ada", "personal")).status).toBe(403);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("were not removed"), "kept");
    } finally {
      logged.mockRestore();
      await db.query("DROP TRIGGER keep_it ON cinatra.resource; DROP FUNCTION cinatra.keep_it()");
    }
  });

  it("each of the two transactions of the write locks the project until its commit", async () => {
    // At the commit of each: does the transaction lock the row of the project?
    await db.query(`CREATE TABLE cinatra.locked (by_table text, held boolean);
      CREATE FUNCTION cinatra.note_lock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO cinatra.locked SELECT TG_TABLE_NAME, xmax::text = pg_current_xact_id()::text FROM cinatra.projects WHERE id = 'project';
        RETURN NULL; END $$;
      CREATE CONSTRAINT TRIGGER note_lock AFTER INSERT ON cinatra.artifact_blobs DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION cinatra.note_lock();
      CREATE CONSTRAINT TRIGGER note_lock AFTER INSERT ON cinatra.objects DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION cinatra.note_lock()`);
    try {
      expect((await upload("ada", "personal")).status).toBe(201);
      expect((await db.query("SELECT * FROM cinatra.locked")).rows).toEqual([
        { by_table: "artifact_blobs", held: true }, { by_table: "objects", held: true },
      ]);
    } finally {
      await db.query("DROP FUNCTION cinatra.note_lock() CASCADE; DROP TABLE cinatra.locked");
    }
  });

  it("the check inside a write keeps the project from being archived until the commit", async () => {
    const { projectWritableGuardQuery } = await import("@/lib/project-writable");
    const guard = projectWritableGuardQuery("project");
    const other = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await other.connect();
    try {
      await other.query("SET lock_timeout = '200ms'");
      const archiveNow = () => other.query("UPDATE cinatra.projects SET archived_at = now() WHERE id = 'project'");
      await db.query("BEGIN");
      await db.query(guard.text, guard.values);
      await expect(archiveNow()).rejects.toThrow(/lock timeout/);
      await db.query("COMMIT");
      await archiveNow();
      await expect(db.query(guard.text, guard.values)).rejects.toThrow(/project-not-writable/);
    } finally {
      await db.query("ROLLBACK");
      await other.end();
    }
  });

  it("the same, while another person uploads the same bytes: that file keeps its content", async () => {
    const before = await rowsSoFar();
    const bytes = `notes ${randomUUID()}`;
    let other: Awaited<ReturnType<typeof upload>> | undefined;
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    between.run = async () => {
      // Another request: it is not in the project frame of the first one.
      other = await mcpRequestContextStorage.exit(() => upload("cyd", undefined, {}, bytes));
      await archive();
    };
    expect((await upload("ada", "personal", {}, bytes)).status).toBe(403);
    expect(other).toMatchObject({ status: 201, file: privateTo("cyd") });
    const { rows: content } = await db.query<{ storage_key: string }>(
      `SELECT b.storage_key FROM cinatra.representation r JOIN cinatra.resource s ON s.id = r.resource_id
         JOIN cinatra.artifact_blobs b ON b.id = s.metadata->>'blobId' WHERE r.artifact_id = $1`, [other!.artifactId],
    );
    expect(content).toHaveLength(1);
    expect(readFileSync(join(root, content[0]!.storage_key), "utf8")).toBe(bytes);
    // Both uploads used the one resource row that the refused one had written.
    const after = await rowsSoFar();
    expect(after).toMatchObject({ resources: `${Number(before.resources) + 1}`, blobs: `${Number(before.blobs) + 1}` });
  });

  it("the same, with bytes that an older file uses: that file keeps its content", async () => {
    const bytes = `notes ${randomUUID()}`;
    const older = await upload("cyd", undefined, {}, bytes);
    const before = await rowsSoFar();
    between.run = async () => void (await archive());
    expect((await upload("ada", "personal", {}, bytes)).status).toBe(403);
    expect(await rowsSoFar()).toEqual(before);
    expect(await content("cyd", older.artifactId, older.revision)).toBe(bytes);
  });

  it("the chat window on another website gives a private file", async () => {
    signIn.widget = { claims: { orgId: "org", userId: "ada" } };
    const { status, artifactId, file } = await upload("cyd", "personal", { "x-cinatra-widget-user-token": "cwu_of_ada" });
    expect({ status, file }).toEqual({ status: 201, file: privateTo("ada") });
    expect(await readers(artifactId)).toEqual(["ada"]);
  });

  it.each([
    ["ben", "personal", "the chat of another person"],
    ["wes", "personal", "the chat of another person, asked by an administrator"],
    ["zoe", "team", "the chat of a team of another organization"],
    ["zoe", "team-no-project", "the chat of a team of another organization, outside a project"],
    ["ada", "archived", "a chat in an archived project"],
  ])("%s, in %s (%s): refused, and nothing is stored", async (person, chat) => {
    const before = await storedSoFar();
    const { status, artifactId } = await upload(person, chat);
    expect({ status, artifactId }).toEqual({ status: 403, artifactId: "" });
    expect(await storedSoFar()).toEqual(before);
  });
});
