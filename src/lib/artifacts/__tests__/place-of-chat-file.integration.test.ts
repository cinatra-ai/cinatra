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
import { CLASSIFIER_SIGNALS_CAPS } from "@cinatra-ai/objects/classifier-signals";
import { LAST_CHAT_MESSAGES } from "@/lib/chat-thread-access";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/** What the session says of the person at the start of the request. */
let sessionRole = "user";
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: "ada", role: sessionRole }, session: { activeOrganizationId: "org" } }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
// The type of the file is not under test.
const TYPE = "@cinatra-ai/test-fixture-artifact:doc";
vi.mock("@/lib/artifacts/upload-artifact-type-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../upload-artifact-type-map")>()),
  resolveUploadArtifactType: () => ({ ok: true, objectTypeId: TYPE }),
}));
const placeAsked = vi.fn();
vi.mock("@/lib/artifacts/place-of-chat-file", async (importOriginal) => {
  const { placeOfChatFile } = await importOriginal<typeof import("../place-of-chat-file")>();
  return {
    placeOfChatFile: async (input: Parameters<typeof placeOfChatFile>[0]) => {
      placeAsked();
      return placeOfChatFile(input);
    },
  };
});
/** Called after each trip to the database that touches a chat, with the number of statements and all they returned. */
const chatRead = vi.fn<(trip: { statements: number; returned: string }) => void | Promise<void>>();
const readsChat = (text: string) => /"assistant_(threads|turns)"/.test(text);
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      const results = real.runPostgresQueriesSync(input);
      if (input.queries.some(({ text }) => readsChat(text))) {
        chatRead({ statements: input.queries.length, returned: JSON.stringify(results) });
      }
      return results;
    },
  };
});
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: async () => {} }));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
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
    ('tm-ada', 'team', 'ada', now()), ('tm-ada2', 'in-second', 'ada', now()), ('tm-bob', 'other', 'bob', now());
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
    ('personal, without an organization', 'ada', NULL, NULL, NULL), ('hers, of a team she is not in', 'ada', 'org', 'other', NULL),
    ('bob, of her team', 'bob', 'org', 'team', NULL), ('bob, without an organization', 'bob', NULL, NULL, NULL),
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
    // The reader for a file without a place loads this at run time, by a name that only the build resolves.
    const loaded: Record<string, unknown> = {
      "@cinatra-ai/objects/classifier-signals": await import("@cinatra-ai/objects/classifier-signals"),
    };
    const loader = Module as unknown as { _load: (name: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    vi.spyOn(loader, "_load").mockImplementation((name, ...rest) => loaded[name] ?? load(name, ...rest));
    const query = Client.prototype.query as (this: Client, ...input: unknown[]) => Promise<{ rows: unknown[] }>;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...input: unknown[]) {
      const answer = query.apply(this, input);
      const text = (input[0] as { text?: string } | undefined)?.text ?? String(input[0]);
      if (this === db || !readsChat(text)) return answer;
      return answer.then(async (result) => {
        await chatRead({ statements: 1, returned: JSON.stringify(result.rows) });
        return result;
      });
    } as never);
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
    sessionRole = "user";
    placeAsked.mockReset();
    chatRead.mockReset();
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
    "bob, of her team",
    "bob, without an organization",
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

  const isStaged = (file: string) => file.includes(`${path.sep}.staging${path.sep}`);
  const staged = () => filesInStore().filter(isStaged);
  const published = () => filesInStore().filter((file) => !isStaged(file));

  /** One file is new in the store with these bytes, and none is left waiting. */
  function expectPublished(before: string[], bytes: string) {
    const added = published().filter((file) => !before.includes(file));
    expect(added.map((file) => readFileSync(file, "utf8"))).toEqual([bytes]);
    expect(staged()).toEqual([]);
  }

  it("a stored file is in the store", async () => {
    const before = published();
    const bytes = randomUUID();
    expect(await send("personal", bytes)).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expectPublished(before, bytes);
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
    const before = published();
    let keptWhenAsked: string[] | undefined;
    placeAsked.mockImplementation(() => {
      keptWhenAsked = published();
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
    expectPublished(before, "bytesbytes");
  });

  /** The first half of the file arrives, then the statement runs, then the rest arrives. */
  async function uploadWhile(statement: string, threadId: string) {
    let bytes!: ReadableStreamDefaultController<Uint8Array>;
    const half = () => bytes.enqueue(new TextEncoder().encode(randomUUID()));
    expect(staged()).toEqual([]);
    const answer = send(encodeURIComponent(threadId), new ReadableStream<Uint8Array>({ start: (controller) => void (bytes = controller) }));
    half();
    await vi.waitFor(() => expect(staged()).toHaveLength(1));
    expect(placeAsked).not.toHaveBeenCalled();
    await db.query(statement);
    half();
    bytes.close();
    return answer;
  }

  it.each([
    ["team", `DELETE FROM public."teamMember" WHERE id = 'tm-ada'`],
    ["project granted", `DELETE FROM cinatra.project_access WHERE project_id = 'granted'`],
    ["project via-team", `DELETE FROM public."teamMember" WHERE id = 'tm-ada'`],
    ["project co-owned", `DELETE FROM cinatra.project_co_owners WHERE project_id = 'co-owned'`],
    ["project granted", `DELETE FROM public."member" WHERE id = 'm-ada'`],
    ["project own", `UPDATE cinatra.projects SET archived_at = now() WHERE id = 'own'`],
  ])("%s: the right is gone when the last byte is in, so the file is refused (%s)", async (threadId, statement) => {
    const before = filesInStore();
    expect(await uploadWhile(statement, threadId)).toEqual({ status: 403, body: { ok: false, error: "Forbidden" }, files: [] });
    expect((await db.query("SELECT 1 FROM cinatra.resource")).rows).toEqual([]);
    expect(filesInStore()).toEqual(before);
  });

  it("an administrator of the organization who loses that role while the file arrives may not write in its project", async () => {
    const roleIs = (role: string) => `UPDATE public."member" SET role = '${role}' WHERE id = 'm-ada'`;
    await db.query(`UPDATE cinatra.projects SET owner_level = 'organization', owner_id = 'org' WHERE id = 'closed'`);
    await db.query(roleIs("admin"));
    expect(await upload("project closed")).toMatchObject({ status: 201, files: [inProject("closed")] });
    await db.query("TRUNCATE cinatra.objects, cinatra.representation, cinatra.resource CASCADE");
    placeAsked.mockClear();
    expect(await uploadWhile(roleIs("member"), "project closed")).toMatchObject({ status: 403, files: [] });
  });

  it("who leaves the organization while the file arrives does not see the team's chat any more", async () => {
    const statement = `DELETE FROM public."member" WHERE id = 'm-ada'`;
    expect(await uploadWhile(statement, "team")).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(await chatOfFile()).toBeUndefined();
  });

  it("does not take the word of the session for the role", async () => {
    sessionRole = "admin";
    await expectRefusal("team she is not in");
  });

  it("reads the chat and the grants of its project in one state of the database", async () => {
    chatRead.mockImplementationOnce(async () => {
      await db.query("DELETE FROM cinatra.project_access WHERE project_id = 'granted'");
    });
    expect(await upload("project granted")).toMatchObject({ status: 201, files: [inProject("granted")] });
    expect(chatRead).toHaveBeenCalledOnce();
    await db.query("TRUNCATE cinatra.objects, cinatra.representation, cinatra.resource CASCADE");
    await expectRefusal("project granted");
  });

  const returned = () => chatRead.mock.calls.map(([trip]) => trip.returned).join("\n");

  /** The messages of a chat for a file that does not take the place of the chat. */
  async function readForClassifier(threadId: string) {
    const { readChatThreadForClassifier } = await import("@/lib/database");
    return readChatThreadForClassifier({ threadId, actorUserId: "ada", activeOrgId: "org" });
  }

  const createdAt = async (id: string) =>
    (await db.query("SELECT created_at::text AS at FROM cinatra.assistant_threads WHERE id = $1", [id])).rows[0].at as string;

  /**
   * As soon as the chat was read, it is deleted and another one is stored under the
   * same id and with the same time of creation.
   */
  async function replaceOnceRead(id: string, next: { owner?: string; org?: string; team?: string }) {
    const real = await vi.importActual<typeof import("@/lib/postgres-sync")>("@/lib/postgres-sync");
    const { getPostgresConnectionString } = await import("@/lib/postgres-config");
    const created = await createdAt(id);
    chatRead.mockImplementationOnce(() => {
      real.runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(),
        transaction: true,
        queries: [
          { text: "DELETE FROM cinatra.assistant_threads WHERE id = $1", values: [id] },
          {
            text: `INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id, team_id, created_at)
              VALUES ($1, $2, $3, $4, $5::timestamptz)`,
            values: [id, next.owner ?? null, next.org ?? null, next.team ?? null, created],
          },
          {
            text: `INSERT INTO cinatra.assistant_turns (id, thread_id, role, status, ordinal, content)
              VALUES ('legacy:new', $1, 'user', 'completed', 0, '{"id": "new", "role": "user", "content": "said in the new chat"}')`,
            values: [id],
          },
        ],
      });
    });
  }

  const replacements: Array<[string, string, { owner?: string; org?: string; team?: string }]> = [
    ["personal", "the same person in another organization", { owner: "ada", org: "second" }],
    ["personal", "another person", { owner: "bob", org: "org" }],
    ["team", "a team she is not in", { team: "other" }],
    ["team", "the person herself", { owner: "ada", org: "org" }],
  ];

  it.each(replacements)("%s, replaced by a chat of %s: the file keeps to the chat that was read", async (id, _of, next) => {
    const before = await createdAt(id);
    await replaceOnceRead(id, next);
    expect(await upload(id)).toMatchObject({ status: 201, files: [id === "team" ? inTeam("team") : ofPerson("ada")] });
    expect(await chatOfFile()).toEqual(saidIn(id));
    expect(chatRead.mock.calls.map(([trip]) => trip.statements)).toEqual([1]);
    expect(await createdAt(id)).toBe(before);
  });

  it.each(replacements)("without a place: %s, replaced by a chat of %s, gives no word of the new one", async (id, _of, next) => {
    const before = await createdAt(id);
    await replaceOnceRead(id, next);
    expect(await readForClassifier(id)).toEqual(saidIn(id));
    expect(chatRead.mock.calls.map(([trip]) => trip.statements)).toEqual([1]);
    expect(await createdAt(id)).toBe(before);
  });

  it.each([
    ["bob", 201],
    ["bob, of her team", 201],
    ["bob, without an organization", 201],
    ["bob, in her project", 201],
    ["team she is not in", 403],
    ["team of her second organization", 403],
    ["team of a foreign organization", 201],
    ["personal, second organization", 201],
    ["personal, without an organization", 201],
    ["without a place", 201],
    ["project own", 201],
  ])("%s: the messages do not leave the database (%i)", async (threadId, status) => {
    expect((await upload(threadId)).status).toBe(status);
    expect(chatRead).toHaveBeenCalled();
    expect(returned()).not.toContain("said in");
  });

  it("a member of the team who is not in its organization does not see the chat", async () => {
    await db.query(`DELETE FROM public."member" WHERE id = 'm-ada'`);
    expect(await upload("team")).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(returned()).not.toContain("said in");
  });

  it.each(["personal", "team", "project own", "team, moved into a project"])(
    "without a place: %s gives its messages",
    async (threadId) => {
      expect(await readForClassifier(threadId)).toEqual(saidIn(threadId));
    },
  );

  it.each([
    "not stored",
    "without a place",
    "bob",
    "bob, of her team",
    "bob, without an organization",
    "bob, in her project",
    "personal, second organization",
    "personal, without an organization",
    "hers, of a team she is not in",
    "team she is not in",
    "team of her second organization",
    "team of a foreign organization",
  ])("without a place: %s gives nothing, and no message leaves the database", async (threadId) => {
    expect(await readForClassifier(threadId)).toBeNull();
    expect(chatRead).toHaveBeenCalledOnce();
    expect(returned()).not.toContain("said in");
  });

  it("reads as many messages, and as much of each, as a file may carry", () => {
    expect(LAST_CHAT_MESSAGES).toEqual({
      count: CLASSIFIER_SIGNALS_CAPS.maxChatMessages, chars: CLASSIFIER_SIGNALS_CAPS.maxChatMessageContentChars,
      threadIdChars: CLASSIFIER_SIGNALS_CAPS.maxThreadIdChars,
    });
  });

  it("reads only the last messages that were said, in their order and cut to length", async () => {
    await db.query("DELETE FROM cinatra.assistant_turns");
    await db.query(
      `INSERT INTO cinatra.assistant_turns (id, thread_id, role, status, ordinal, content)
        SELECT 'legacy:' || (9 - n), 'team', role, 'completed', n, jsonb_build_object('role', role, 'content', said, 'thinking', 'a thought')
          FROM (VALUES (0, 'user', '"too old"'::jsonb), (1, 'user', '"first"'), (2, 'assistant', to_jsonb($1::text)),
            (3, 'assistant', '""'), (4, 'assistant', '["no text"]'), (5, 'user', '"last"')) AS m (n, role, said)`,
      ["x".repeat(1001)],
    );
    await db.query(`INSERT INTO cinatra.assistant_turns (id, thread_id, run_id, role, status, content)
      SELECT id, 'team', run, 'user', 'completed', '{"role": "user", "content": "not a saved message"}'
        FROM (VALUES ('other', NULL), ('legacy:of a run', 'run')) AS t (id, run)`);
    const last = [
      { role: "user", content: "first" },
      { role: "assistant", content: "x".repeat(1000) },
      { role: "user", content: "last" },
    ];
    expect((await upload("team")).status).toBe(201);
    expect(await chatOfFile()).toEqual({ threadId: "team", messages: last });
    expect(await readForClassifier("team")).toEqual({ threadId: "team", messages: last });
    for (const unread of ["too old", "x".repeat(1001), "no text", "not a saved message", "a thought"]) {
      expect(returned()).not.toContain(unread);
    }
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

  /** Answers the client of the chat page with the routes themselves, the id in the address matched as the server does. */
  async function serveTheClient() {
    const { getRouteRegex } = await import("next/dist/shared/lib/router/utils/route-regex");
    const { getRouteMatcher } = await import("next/dist/shared/lib/router/utils/route-matcher");
    const { GET } = await import("@/app/api/assistants/threads/[threadId]/route");
    const { POST } = await import("@/app/api/artifacts/upload/route");
    const chat = getRouteMatcher(getRouteRegex("/api/assistants/threads/[threadId]"));
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (address, init) => {
      const request = new Request(new URL(String(address), "http://localhost:3000"), init);
      const { pathname } = new URL(request.url);
      if (pathname === "/api/artifacts/upload") return POST(request);
      const params = chat(pathname) as { threadId: string } | false;
      return params ? GET(request, { params: Promise.resolve(params) }) : new Response(null, { status: 404 });
    });
  }

  // Beside each chat of the team stands a personal chat `report`, and `report%20` is an id as it stands.
  it.each(["report ", " report", "report?a", "report#a", "report/a", "report%20", "report%", "отчёт"])(
    "%j: the client shows a chat and adds a file to the same chat",
    async (threadId) => {
      await db.query("INSERT INTO cinatra.assistant_threads (id, owner_user_id, org_id) VALUES ('report', 'ada', 'org')");
      await db.query("INSERT INTO cinatra.assistant_threads (id, team_id) VALUES ($1, 'team')", [threadId]);
      await db.query("DELETE FROM cinatra.assistant_turns");
      await db.query(messages);
      const { fetchThreadById, uploadChatAttachments } = await import("@cinatra-ai/chat/ag-ui-chat-client");
      const served = await serveTheClient();
      try {
        const shown = await fetchThreadById(threadId);
        expect(shown).toMatchObject({ id: threadId, messages: [{ content: `said in ${threadId}` }] });
        const file = new File([randomUUID()], "a.txt", { type: "text/plain" });
        expect(await uploadChatAttachments([file], { threadId })).toMatchObject({ refs: [{ filename: "a.txt" }], refusals: [] });
      } finally {
        served.mockRestore();
      }
      expect((await db.query("SELECT owner_level, owner_id, visibility, project_id FROM cinatra.objects")).rows).toEqual([inTeam("team")]);
      expect(await chatOfFile()).toEqual(saidIn(threadId));
    },
  );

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

  it.each(["%E0%A4%A", "team%00"])("refuses %j, which is no chat id once decoded, and stores nothing", async (chatId) => {
    const before = filesInStore();
    expect(await send(chatId, randomUUID())).toEqual({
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
    expect(returned()).not.toContain("said in");
    await db.query("TRUNCATE cinatra.objects, cinatra.representation CASCADE");
    expect(await upload(`${prefix}-project`)).toMatchObject({ status: 201, files: [inProject("own")] });
    expect(await chatOfFile()).toBeUndefined();
    await db.query("TRUNCATE cinatra.objects, cinatra.representation CASCADE");
    expect(await upload(prefix)).toMatchObject({ status: 201, files: [ofPerson("ada")] });
    expect(await chatOfFile()).toEqual(saidIn(prefix));
  });

  it.each(["superadmin", "administrator", "user,admin-reader", "Admin"])(
    "the role %j is not that of a platform administrator, so the file is refused in a team she is not in",
    async (role) => {
      const { isPlatformAdmin } = await import("@/lib/auth-session");
      expect(isPlatformAdmin({ user: { role } } as unknown as Parameters<typeof isPlatformAdmin>[0])).toBe(false);
      await db.query(`UPDATE public."user" SET role = $1 WHERE id = 'ada'`, [role]);
      await expectRefusal("team she is not in");
    },
  );

  describe("a platform administrator", () => {
    beforeEach(async () => {
      sessionRole = "admin";
      await db.query(`UPDATE public."user" SET role = 'user, admin' WHERE id = 'ada'`);
    });

    const roleTaken = `UPDATE public."user" SET role = 'user' WHERE id = 'ada'`;

    it.each(["team she is not in", "project closed", "project to-read"])(
      "%s: who loses the role while the file arrives may not write there any more",
      async (threadId) => {
        const before = filesInStore();
        expect(await uploadWhile(roleTaken, threadId)).toEqual({ status: 403, body: { ok: false, error: "Forbidden" }, files: [] });
        expect((await db.query("SELECT 1 FROM cinatra.resource")).rows).toEqual([]);
        expect(filesInStore()).toEqual(before);
        expect(returned()).not.toContain("said in");
      },
    );

    it.each(["bob", "bob, in a closed project"])(
      "%s: who loses the role while the file arrives does not see the chat any more, so the file is their own",
      async (threadId) => {
        expect(await uploadWhile(roleTaken, threadId)).toMatchObject({ status: 201, files: [ofPerson("ada")] });
        expect(await chatOfFile()).toBeUndefined();
      },
    );

    it.each([
      ["bob, in a closed project", inProject("closed")],
      ["bob, in her project", inProject("granted")],
      ["bob", ofPerson("bob")],
      ["bob, without an organization", ofPerson("bob")],
      ["project closed", inProject("closed")],
      ["team she is not in", inTeam("other")],
    ])("%s: the file belongs to the place of the chat, not to the administrator", async (threadId, place) => {
      expect(await upload(threadId)).toMatchObject({ status: 201, files: [place] });
    });

    it.each([
      ["bob", undefined],
      ["bob, of her team", undefined],
      ["bob, without an organization", undefined],
      ["team", saidIn("team")],
    ])("%s: the personal chat of somebody else gives no messages, the chat of a team does", async (threadId, context) => {
      expect((await upload(threadId)).status).toBe(201);
      expect(await chatOfFile()).toEqual(context);
    });

    it("adds a file in the chat of a team they are not in, where an emoji stands at the length limit", async () => {
      const said = "x".repeat(LAST_CHAT_MESSAGES.chars - 1);
      await db.query(
        `UPDATE cinatra.assistant_turns SET content = jsonb_set(content, '{content}', to_jsonb($1::text)) WHERE thread_id = $2`,
        [said + "\u{1F600}", "team she is not in"],
      );
      const before = published();
      const bytes = randomUUID();
      expect(await send(encodeURIComponent("team she is not in"), bytes)).toMatchObject({ status: 201, files: [inTeam("other")] });
      expect(await chatOfFile()).toEqual({ threadId: "team she is not in", messages: [{ role: "user", content: said }] });
      expectPublished(before, bytes);
    });

    it("who is not in the organization of the team gives the file the messages of its chat too", async () => {
      await db.query(`DELETE FROM public."member" WHERE id = 'm-ada'`);
      expect(await upload("team she is not in")).toMatchObject({ status: 201, files: [inTeam("other")] });
      expect(await chatOfFile()).toEqual(saidIn("team she is not in"));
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
