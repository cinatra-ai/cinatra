/**
 * The place of a file added in a stored chat, through the upload route and on a
 * real database.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) and
 * creates a database of its own on the server that SUPABASE_DB_URL names.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

let role = "user";
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: "ada", role }, session: { activeOrganizationId: "org" } }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
// The type of the file is not under test.
const TYPE = "@cinatra-ai/test-fixture-artifact:doc";
vi.mock("@/lib/artifacts/upload-artifact-type-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../upload-artifact-type-map")>()),
  resolveUploadArtifactType: () => ({ ok: true, objectTypeId: TYPE }),
}));
const placeAsked = vi.fn();
const placeAnswered = vi.fn();
vi.mock("@/lib/artifacts/place-of-chat-file", async (importOriginal) => {
  const { placeOfChatFile } = await importOriginal<typeof import("../place-of-chat-file")>();
  return {
    placeOfChatFile: async (input: Parameters<typeof placeOfChatFile>[0]) => {
      placeAsked();
      const answer = await placeOfChatFile(input);
      await placeAnswered();
      return answer;
    },
  };
});
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: async () => {} }));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const beforeMessagesAreRead = vi.fn();
const lane = `chat_file_${randomUUID().replaceAll("-", "")}`;

// Ada uploads; her active organization is `org`. She is in `team`, not in `other`.
const rows = `
  TRUNCATE cinatra.representation, cinatra.assistant_turns, public."organization", public."user", public."member", public."team", public."teamMember",
    cinatra.projects, cinatra.project_access, cinatra.project_co_owners, cinatra.assistant_threads,
    cinatra.objects, cinatra.resource CASCADE;
  INSERT INTO public."organization" (id, name, slug, "createdAt")
    SELECT id, id, id, now() FROM unnest(ARRAY['org', 'second', 'third']) AS id;
  INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
    SELECT id, id, id || '@example.test', true, 'user', now(), now() FROM unnest(ARRAY['ada', 'bob']) AS id;
  INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES
    ('m-ada', 'org', 'ada', 'member', now()), ('m-bob', 'org', 'bob', 'member', now()),
    ('m-ada2', 'second', 'ada', 'member', now());
  INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt")
    SELECT id, id, id, org, now()
      FROM (VALUES ('team', 'org'), ('other', 'org'), ('in-second', 'second'), ('in-third', 'third')) AS t (id, org);
  INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES
    ('tm-ada', 'team', 'ada', now()), ('tm-ada2', 'in-second', 'ada', now());
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id, archived_at)
    SELECT id, id, id, 'user', owner, org, archived::timestamptz FROM (VALUES
      ('own', 'ada', 'org', NULL), ('granted', 'bob', 'org', NULL), ('via-team', 'bob', 'org', NULL),
      ('co-owned', 'bob', 'org', NULL), ('to-read', 'bob', 'org', NULL), ('closed', 'bob', 'org', NULL),
      ('archived', 'ada', 'org', '2026-01-01'), ('elsewhere', 'ada', 'second', NULL),
      ('without an organization', 'ada', NULL, NULL)
    ) AS p (id, owner, org, archived);
  INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES
    ('granted', 'user', 'ada', 'write', 'bob'), ('via-team', 'team', 'team', 'write', 'bob'),
    ('to-read', 'user', 'ada', 'read', 'bob');
  INSERT INTO cinatra.project_co_owners (project_id, user_id, granted_by) VALUES ('co-owned', 'ada', 'bob');
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, project_id) VALUES
    ('personal', 'ada', 'org', NULL, NULL), ('personal, second organization', 'ada', 'second', NULL, NULL),
    ('without a place', NULL, NULL, NULL, NULL),
    ('team', NULL, NULL, 'team', NULL), ('team, moved into a project', NULL, NULL, 'team', 'via-team'),
    ('team she is not in', NULL, NULL, 'other', NULL), ('team of her second organization', NULL, NULL, 'in-second', NULL),
    ('team of a foreign organization', NULL, NULL, 'in-third', NULL),
    ('foreign team, in her project', NULL, NULL, 'in-third', 'granted'),
    ('bob', 'bob', 'org', NULL, NULL), ('bob, in her project', 'bob', 'org', NULL, 'granted'),
    ('bob, in a closed project', 'bob', 'org', NULL, 'closed'), ('bob, second organization', 'bob', 'second', NULL, NULL);
  INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, project_id)
    SELECT 'project ' || id, 'ada', 'org', id FROM cinatra.projects;
`;
// Every chat holds one message, which names the chat.
const messages = `
  INSERT INTO cinatra.assistant_turns (id, thread_id, role, status, ordinal, content)
    SELECT 'legacy:' || id, id, 'user', 'completed', 0,
      jsonb_build_object('id', id, 'role', 'user', 'content', 'said in ' || id)
      FROM cinatra.assistant_threads;
`;
const inProject = (id: string) => ({ owner_level: "organization", owner_id: "org", visibility: "private", project_id: id });
const inTeam = (id: string) => ({ owner_level: "team", owner_id: id, visibility: "team", project_id: null });
const ofPerson = (id: string) => ({ owner_level: "user", owner_id: id, visibility: "private", project_id: null });

describe.skipIf(!enabled)("the place of a file added in a chat, on a real database", () => {
  let created = false;
  let root: string;
  let db: Client;

  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${lane}"`).finally(() => admin.end());
    created = true;
    const url = new URL(base);
    url.pathname = "/" + lane;
    root = mkdtempSync(path.join(tmpdir(), "chat-file-db-"));
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(readFileSync("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"));
    await db.query(`SET search_path TO DEFAULT`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries("cinatra"), { additionalHeads: ["DO $$ "] });
    // The reader of the messages loads these two at run time, by names that only the build resolves.
    const threadStore = await import("@/lib/assistant-thread-store");
    const loaded: Record<string, unknown> = {
      "@/lib/assistant-thread-store": {
        ...threadStore,
        reconstructThreadPayload: (threadId: string) => {
          beforeMessagesAreRead();
          return threadStore.reconstructThreadPayload(threadId);
        },
      },
      "@cinatra-ai/objects/classifier-signals": await import("@cinatra-ai/objects/classifier-signals"),
    };
    const loader = Module as unknown as { _load: (name: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    vi.spyOn(loader, "_load").mockImplementation((name, ...rest) => loaded[name] ?? load(name, ...rest));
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
    role = "user";
    placeAsked.mockReset();
    placeAnswered.mockReset();
    await db.query(rows + messages);
  });

  const upload = (threadId: string) => send(encodeURIComponent(threadId), randomUUID());

  async function send(chatId: string, body: BodyInit, header = "x-artifact-encoded-chat-id") {
    const { POST } = await import("@/app/api/artifacts/upload/route");
    const response = await POST(new Request("http://localhost:3000/api/artifacts/upload", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-artifact-filename": "a.txt", [header]: chatId },
      body,
      duplex: "half",
    } as RequestInit));
    const files = await db.query("SELECT owner_level, owner_id, visibility, project_id FROM cinatra.objects");
    return { status: response.status, body: await response.json(), files: files.rows };
  }

  /** What the stored file carries of a chat, to help to recognize its type. */
  async function chatOfFile() {
    const { rows: stored } = await db.query("SELECT classifier_signals AS signals FROM cinatra.representation");
    expect(stored).toHaveLength(1);
    expect(stored[0].signals.upload).toMatchObject({ filename: "a.txt" });
    return stored[0].signals.chatContext;
  }
  const saidIn = (threadId: string) => ({ threadId, messages: [{ role: "user", content: `said in ${threadId}` }] });

  it.each(["personal", "team"])("%s: the file carries the messages of its own chat", async (threadId) => {
    expect((await upload(threadId)).status).toBe(201);
    expect(await chatOfFile()).toEqual(saidIn(threadId));
  });

  it("a chat of another organization gives no messages", async () => {
    expect((await upload("personal, second organization")).status).toBe(201);
    expect(await chatOfFile()).toBeUndefined();
  });

  it.each(["project own", "project granted", "team, moved into a project"])(
    "%s: the file belongs to a project, so it carries no messages of the chat",
    async (threadId) => {
      expect((await upload(threadId)).status).toBe(201);
      expect(await chatOfFile()).toBeUndefined();
    },
  );

  it.each([
    ["personal", ofPerson("ada")],
    ["team", inTeam("team")],
    ["team, moved into a project", inProject("via-team")],
    ["personal, second organization", ofPerson("ada")],
    ["project own", inProject("own")],
    ["project without an organization", inProject("without an organization")],
    ["project granted", inProject("granted")],
    ["project co-owned", inProject("co-owned")],
    ["without a place", ofPerson("ada")],
  ])("%s: the file belongs to the place of the chat", async (threadId, place) => {
    expect(await upload(threadId)).toMatchObject({ status: 201, files: [place] });
  });

  it.each([
    "not stored",
    "bob",
    "bob, in her project",
    "bob, in a closed project",
    "team of a foreign organization",
    "foreign team, in her project",
  ])("%s: a chat she cannot see gives her own private file, like one that is not stored", async (threadId) => {
    expect(await upload(threadId)).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(await chatOfFile()).toBeUndefined();
  });

  const filesInStore = () =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort();

  it("a stored file is in the store", async () => {
    const before = filesInStore();
    await upload("personal");
    expect(filesInStore()).toHaveLength(before.length + 1);
  });

  // Every upload has bytes of its own, so a file left behind is a new one.
  async function expectRefusal(threadId: string) {
    const before = filesInStore();
    expect(await upload(threadId)).toEqual({ status: 403, body: { ok: false, error: "Forbidden" }, files: [] });
    expect((await db.query("SELECT 1 FROM cinatra.resource")).rows).toEqual([]);
    expect(filesInStore()).toEqual(before);
  }

  it.each([
    "team she is not in",
    "team of her second organization",
    "project closed",
    "project to-read",
    "project archived",
    "project elsewhere",
  ])("%s: she sees the chat but may not write there, so the file is refused", async (threadId) => {
    await expectRefusal(threadId);
  });

  it("asks for the place once, after the last byte and before the file is kept", async () => {
    const before = filesInStore();
    const staged = () => filesInStore().filter((file) => file.includes(`${path.sep}.staging${path.sep}`));
    let keptWhenAsked: string[] | undefined;
    placeAsked.mockImplementation(() => {
      const waiting = staged();
      keptWhenAsked = filesInStore().filter((file) => !waiting.includes(file));
    });
    let bytes!: ReadableStreamDefaultController<Uint8Array>;
    const answer = send("team", new ReadableStream<Uint8Array>({ start: (controller) => void (bytes = controller) }));
    for (const received of [5, 10]) {
      bytes.enqueue(new TextEncoder().encode("bytes"));
      await vi.waitFor(() => expect(staged().map((file) => statSync(file).size)).toEqual([received]));
      expect(placeAsked).not.toHaveBeenCalled();
    }
    bytes.close();
    expect(await answer).toMatchObject({ status: 201, files: [inTeam("team")] });
    expect(placeAsked).toHaveBeenCalledOnce();
    expect(keptWhenAsked).toEqual(before);
    expect(filesInStore()).toHaveLength(before.length + 1);
  });

  /** The chat is deleted and another person's or another place's chat is stored under its id. */
  const replaceChat = (id: string, owner: string) => [
    { text: "DELETE FROM cinatra.assistant_threads WHERE id = $1", values: [id] },
    { text: "INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id) VALUES ($1, $2, 'org')", values: [id, owner] },
    {
      text: `INSERT INTO cinatra.assistant_turns (id, thread_id, role, status, ordinal, content)
        VALUES ('legacy:new', $1, 'user', 'completed', 0, '{"id": "new", "role": "user", "content": "said in the new chat"}')`,
      values: [id],
    },
  ];

  it("takes the messages from the same reading of the chat as the place", async () => {
    placeAnswered.mockImplementation(async () => {
      for (const { text, values } of replaceChat("team", "ada")) await db.query(text, values);
    });
    expect(await upload("team")).toMatchObject({ status: 201, files: [inTeam("team")] });
    expect(placeAnswered).toHaveBeenCalledOnce();
    expect(await chatOfFile()).toEqual(saidIn("team"));
  });

  it.each([
    ["team", "ada"],
    ["team", "bob"],
    ["personal", "ada"],
  ])("without a place: %s, replaced by a chat of %s under the same id, gives no messages", async (threadId, owner) => {
    const { readChatThreadForClassifier } = await import("@/lib/database");
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const { getPostgresConnectionString } = await import("@/lib/postgres-config");
    const read = () => readChatThreadForClassifier({ threadId, actorUserId: "ada", activeOrgId: "org" });
    expect(read()).toEqual(saidIn(threadId));
    beforeMessagesAreRead.mockImplementationOnce(() => {
      runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(), transaction: true, queries: replaceChat(threadId, owner),
      });
    });
    expect(read()).toBeNull();
  });

  it("tells two chats apart whose ids differ only in white space at the end", async () => {
    await db.query(`INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id)
      VALUES ('report', 'ada', 'org', NULL), ('report ', NULL, NULL, 'team')`);
    await db.query("DELETE FROM cinatra.assistant_turns");
    await db.query(messages);
    expect(await upload("report ")).toMatchObject({ status: 201, files: [inTeam("team")] });
    expect(await chatOfFile()).toEqual(saidIn("report "));
    await db.query("TRUNCATE cinatra.objects, cinatra.representation CASCADE");
    expect(await upload("report")).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(await chatOfFile()).toEqual(saidIn("report"));
  });

  it("takes a chat id with letters that a header cannot carry", async () => {
    await db.query("INSERT INTO cinatra.assistant_threads (id, team_id) VALUES ('отчёт', 'team')");
    expect(await upload("отчёт")).toMatchObject({ status: 201, files: [inTeam("team")] });
  });

  it("reads the id of the chat from its own header only: without it the file is private to the person", async () => {
    expect(await send("team", randomUUID(), "x-artifact-chat-thread-id")).toMatchObject({
      status: 201, files: [ofPerson("ada")],
    });
    expect(await chatOfFile()).toBeUndefined();
    expect(placeAsked).not.toHaveBeenCalled();
  });

  it("refuses a chat id that cannot be decoded and stores nothing", async () => {
    const before = filesInStore();
    expect(await send("%E0%A4%A", randomUUID())).toEqual({
      status: 400, body: { ok: false, error: "Invalid upload scope" }, files: [],
    });
    expect(filesInStore()).toEqual(before);
  });

  it("fails and stores nothing when the chats cannot be read", async () => {
    const before = filesInStore();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.query("ALTER TABLE cinatra.assistant_threads RENAME TO chats_away");
    try {
      expect(await upload("team")).toEqual({ status: 500, body: { ok: false, error: "Upload failed" }, files: [] });
      expect(String(log.mock.calls[0]?.[1])).toContain("assistant_threads");
    } finally {
      await db.query("ALTER TABLE cinatra.chats_away RENAME TO assistant_threads");
      log.mockRestore();
    }
    for (const table of ["representation", "resource"]) {
      expect((await db.query(`SELECT 1 FROM cinatra.${table}`)).rows).toEqual([]);
    }
    expect(filesInStore()).toEqual(before);
  });

  it("tells two chats apart whose ids share the first 256 characters", async () => {
    const prefix = "c".repeat(256);
    await db.query(
      `INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, project_id) VALUES
        ($1, 'ada', 'org', NULL, NULL), ($2, NULL, NULL, 'team', NULL), ($3, 'ada', 'org', NULL, 'own')`,
      [prefix, `${prefix}-team`, `${prefix}-project`],
    );
    await db.query("DELETE FROM cinatra.assistant_turns");
    await db.query(messages);
    expect(await upload(`${prefix}-team`)).toMatchObject({ status: 201, files: [inTeam("team")] });
    expect(await chatOfFile()).toBeUndefined();
    await db.query("TRUNCATE cinatra.objects, cinatra.representation CASCADE");
    expect(await upload(`${prefix}-project`)).toMatchObject({ status: 201, files: [inProject("own")] });
    expect(await chatOfFile()).toBeUndefined();
    await db.query("TRUNCATE cinatra.objects, cinatra.representation CASCADE");
    expect(await upload(prefix)).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(await chatOfFile()).toEqual(saidIn(prefix));
  });

  describe("a platform administrator", () => {
    beforeEach(() => {
      role = "admin";
    });

    it.each([
      ["bob, in a closed project", inProject("closed")],
      ["bob, in her project", inProject("granted")],
      ["bob", ofPerson("bob")],
      ["project closed", inProject("closed")],
      ["team she is not in", inTeam("other")],
    ])("%s: the file belongs to the place of the chat, not to the administrator", async (threadId, place) => {
      expect(await upload(threadId)).toMatchObject({ status: 201, files: [place] });
    });

    it.each([
      ["bob", undefined],
      ["team", saidIn("team")],
    ])("%s: the personal chat of somebody else gives no messages, the chat of a team does", async (threadId, context) => {
      expect((await upload(threadId)).status).toBe(201);
      expect(await chatOfFile()).toEqual(context);
    });

    it.each([
      "bob, second organization",
      "team of a foreign organization",
      "project archived",
      "project elsewhere",
    ])("%s: the file is refused", async (threadId) => {
      await expectRefusal(threadId);
    });
  });
});
