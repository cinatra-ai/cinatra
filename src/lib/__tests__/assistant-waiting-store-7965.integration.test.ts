/**
 * cinatra#7965: the messages that wait in a conversation, on a real Postgres.
 *
 * What a stand-in cannot show: that changes at the same moment do not lose a message or
 * its place, and that a delete of the conversation in the middle of a change ends, and
 * leaves nothing that would keep a file for ever.
 *
 * The tables are those of the start of the application, in a database that this file makes
 * and drops. The save and the two deletes of a conversation are the real ones.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import Module from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

vi.mock("@/lib/chat-capture/enqueue", () => ({ maybeEnqueueChatCaptureForThread: () => {} }));

const SERVER = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_waiting_${process.pid}`;
const SCHEMA = "cinatra";
const own = SERVER ? Object.assign(new URL(SERVER), { pathname: `/${NAME}` }).href : "";
const t = (name: string) => `"${SCHEMA}"."${name}"`;
const PLACE = "conversation";

/** `database.ts` loads some modules by `require` with an alias that only the bundler
 *  knows. Here they are the same modules, loaded by the test. */
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const loadByNode = loader._load;

let admin: Client;
let db: Client;
let store: typeof import("@/lib/assistant-waiting-store");
let database: typeof import("@/lib/database");
let isRepresentationPinned: typeof import("@/lib/artifacts/artifact-refs-store").isRepresentationPinned;

async function conversation(owner = "u-1"): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO ${t("assistant_threads")} (id, owner_user_id, origin) VALUES ($1, $2, 'legacy-chat')`, [id, owner]);
  return id;
}

/** A file as a message carries it. Its rows are there, so it can be pinned. */
async function file() {
  const id = randomUUID();
  await db.query(
    `INSERT INTO ${t("resource")} (id, org_id, kind, substance_key, mime, metadata)
     VALUES ($1, 'org-1', 'blob', $1, 'text/plain', '{"storageKey": "not-on-this-disk", "blobId": "none"}')`, [`res-${id}`],
  );
  await db.query(
    `INSERT INTO ${t("representation")} (id, org_id, artifact_id, resource_id, revision, form) VALUES ($1, 'org-1', $2, $3, 1, 'file')`,
    [`rep-${id}`, `art-${id}`, `res-${id}`],
  );
  return { artifactId: `art-${id}`, representationRevisionId: `rep-${id}`, digest: "d", mime: "text/plain", originKind: "upload" };
}
type File = Awaited<ReturnType<typeof file>>;
const pinned = (f: File) => isRepresentationPinned("org-1", f.artifactId, f.representationRevisionId);

const message = (id: string, text: string, attachments: File[] = []) =>
  ({ id, role: "user", content: text, createdAt: "2026-12-28T10:00:00.000Z", attachments });

const add = (threadId: string, id: string, over: { text?: string; files?: File[]; user?: string; org?: string | null } = {}) =>
  store.addWaitingMessage({
    threadId, place: PLACE, id, content: message(id, over.text ?? `text of ${id}`, over.files),
    askedByUserId: over.user ?? "u-1", askedInOrgId: over.org === undefined ? "org-1" : over.org, assistant: null, behind: null,
    knownCards: [],
  });
type Change = Parameters<typeof store.changeWaitingMessage>[0]["change"];
const change = (threadId: string, id: string, page: string, wanted: Change) =>
  store.changeWaitingMessage({ threadId, place: PLACE, id, page, change: wanted });
const save = (text: string, userId = "u-1", orgId: string | null = "org-1"): Change => ({ kind: "save", text, userId, orgId });
const waiting = async (threadId: string) => (await store.readWaiting({ threadId, place: PLACE })).messages;
const texts = async (threadId: string) => (await waiting(threadId)).map((m) => m.content.content);
/** The time of the page that changes the message is over. */
const letEditRunOut = (threadId: string) =>
  db.query(`UPDATE ${t("assistant_waiting_messages")} SET editing_until = now() - interval '1 s' WHERE thread_id = $1`, [threadId]);

describe.skipIf(!RUN)("the messages that wait in a conversation", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: SERVER });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    vi.stubEnv("SUPABASE_DB_URL", own);
    vi.stubEnv("SUPABASE_SCHEMA", SCHEMA);
    vi.stubEnv("BETTER_AUTH_SECRET", "only-for-this-test-only-for-this-test");
    // The whole schema in one call needs longer than one question of the tests.
    vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "120000");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], { env: process.env, stdio: "pipe" });
    db = new Client({ connectionString: own });
    await db.connect();
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    store = await import("@/lib/assistant-waiting-store");
    database = await import("@/lib/database");
    const refs = await import("@/lib/artifacts/artifact-refs-store");
    isRepresentationPinned = refs.isRepresentationPinned;
    const lazy: Record<string, unknown> = {
      "@/lib/artifacts/artifact-refs-store": refs,
      "@/lib/project-inheritance": await import("@/lib/project-inheritance"),
    };
    loader._load = (request, ...rest) => lazy[request] ?? loadByNode(request, ...rest);
  }, 240_000);
  afterAll(async () => {
    loader._load = loadByNode;
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    vi.unstubAllEnvs();
  });

  it("keeps them in order, each one whole, and stores the same message once", async () => {
    const thread = await conversation();
    const f = await file();
    expect(await waiting(thread)).toEqual([]);
    expect(await add(thread, "m-1")).toBe("added");
    expect(await add(thread, "m-2", { files: [f] })).toBe("added");
    expect(await add(thread, "m-3", { user: "u-2", org: null })).toBe("added");
    expect(await add(thread, "m-2", { text: "sent again" })).toBe("waits-already");
    expect(await waiting(thread)).toEqual([
      expect.objectContaining({ id: "m-1", askedByUserId: "u-1", askedInOrgId: "org-1", assistant: null, beingEdited: false, refused: false }),
      expect.objectContaining({ id: "m-2", content: message("m-2", "text of m-2", [f]) }),
      expect.objectContaining({ id: "m-3", askedByUserId: "u-2", askedInOrgId: null }),
    ]);
    // A place of its own in the same conversation has its own order.
    expect(await store.readWaiting({ threadId: thread, place: "another" })).toEqual({ messages: [], hold: null, sendNext: null });
  });

  it("stores text that Postgres cannot hold without the signs that it refuses", async () => {
    const thread = await conversation();
    expect(await add(thread, "m-1", { text: "a\0b\ud800" })).toBe("added");
    await change(thread, "m-1", "page-a", { kind: "edit" });
    expect(await texts(thread)).toEqual(["ab\ufffd"]);
    expect(await change(thread, "m-1", "page-a", save("c\0d"))).toBe("done");
    expect(await texts(thread)).toEqual(["cd"]);
  });

  it("takes no message for a conversation that is not there, and no more than the limit", async () => {
    expect(await add("t-never", "m-1")).toBe("gone");
    expect(await change("t-never", "m-1", "page-a", { kind: "delete" })).toBe("not-waiting");
    const thread = await conversation();
    for (let n = 1; n <= store.MAX_WAITING_MESSAGES; n++) expect(await add(thread, `m-${n}`)).toBe("added");
    expect(await add(thread, "one-more")).toBe("too-many");
    expect(await change(thread, "m-1", "page-a", { kind: "delete" })).toBe("done");
    expect(await add(thread, "one-more")).toBe("added");
    expect((await waiting(thread)).at(-1)?.id).toBe("one-more");
  });

  it("changes only the text: the place and the files stay, and the words belong to the one who saved", async () => {
    const thread = await conversation();
    const files = [await file(), await file()];
    for (const id of ["m-1", "m-2", "m-3"]) await add(thread, id, id === "m-2" ? { files } : {});
    await change(thread, "m-2", "page-a", { kind: "edit" });
    expect(await change(thread, "m-2", "page-a", save("new", "u-1", "org-9"))).toBe("done");
    expect((await waiting(thread)).map((m) => m.id)).toEqual(["m-1", "m-2", "m-3"]);
    // The own message keeps the organization in which its files can be read.
    expect((await waiting(thread))[1]).toMatchObject({
      content: message("m-2", "new", files), askedByUserId: "u-1", askedInOrgId: "org-1", editingBy: null,
    });
    await change(thread, "m-2", "page-b", { kind: "edit" });
    expect(await change(thread, "m-2", "page-b", save("of another person", "u-2", "org-2"))).toBe("done");
    expect((await waiting(thread))[1]).toMatchObject({ askedByUserId: "u-2", askedInOrgId: "org-2" });
    expect(files.map(pinned)).toEqual([true, true]);
  });

  it("asks again for the right of the person when a refused message gets a new text", async () => {
    const thread = await conversation();
    for (const id of ["m-1", "m-2"]) await add(thread, id);
    await db.query(`UPDATE ${t("assistant_waiting_messages")} SET refused_at = now() WHERE thread_id = $1`, [thread]);
    await change(thread, "m-1", "page-a", { kind: "edit" });
    expect((await waiting(thread)).map((m) => m.refused)).toEqual([true, true]);
    await change(thread, "m-1", "page-a", save("new", "u-2"));
    expect((await waiting(thread)).map((m) => m.refused)).toEqual([false, true]);
  });

  it("lets one page change a message at a time", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    expect(await change(thread, "m-1", "page-a", { kind: "edit" })).toBe("done");
    expect(await waiting(thread)).toMatchObject([{ editingBy: "page-a", beingEdited: true }]);
    for (const wanted of [{ kind: "edit" }, save("b"), { kind: "delete" }, { kind: "leave" }] as Change[]) {
      expect(await change(thread, "m-1", "page-b", wanted), wanted.kind).toBe("being-edited");
    }
    // The page renews while the person types.
    await letEditRunOut(thread);
    expect(await waiting(thread)).toMatchObject([{ beingEdited: false }]);
    expect(await change(thread, "m-1", "page-a", { kind: "edit" })).toBe("done");
    expect(await waiting(thread)).toMatchObject([{ beingEdited: true }]);
    expect(await change(thread, "m-1", "page-a", { kind: "leave" })).toBe("done");
    expect(await waiting(thread)).toMatchObject([{ editingBy: null, beingEdited: false }]);
    expect(await texts(thread)).toEqual(["text of m-1"]);
  });

  it("does not let a page that slept write over the change of another page", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await change(thread, "m-1", "page-a", { kind: "edit" });
    await letEditRunOut(thread);
    // Nobody else changed it: what the person typed still counts.
    expect(await change(thread, "m-1", "page-b", { kind: "leave" })).toBe("done");
    expect(await change(thread, "m-1", "page-a", save("late, but the only one"))).toBe("done");

    await change(thread, "m-1", "page-a", { kind: "edit" });
    await letEditRunOut(thread);
    expect(await change(thread, "m-1", "page-b", { kind: "edit" })).toBe("done");
    expect(await change(thread, "m-1", "page-b", save("of page b"))).toBe("done");
    expect(await change(thread, "m-1", "page-a", save("of page a"))).toBe("edit-lost");
    expect(await texts(thread)).toEqual(["of page b"]);
    expect(await change(thread, "m-1", "page-b", { kind: "delete" })).toBe("done");
    expect(await change(thread, "m-1", "page-a", save("of page a"))).toBe("not-waiting");
  });

  it("loses nothing when many tabs write at the same moment", async () => {
    const thread = await conversation();
    await add(thread, "first");
    const ids = Array.from({ length: 20 }, (_, n) => `m-${n}`);
    const answers = await Promise.all([
      ...ids.map((id) => add(thread, id)),
      change(thread, "first", "page-a", { kind: "delete" }),
      ...ids.map((id) => add(thread, id)),
    ]);
    expect(answers.filter((a) => a === "added")).toHaveLength(20);
    expect(answers.filter((a) => a === "waits-already")).toHaveLength(20);
    expect((await waiting(thread)).map((m) => m.id).sort()).toEqual([...ids].sort());
    // Each has a place of its own: the next one stands behind all of them.
    await add(thread, "last");
    expect((await waiting(thread)).at(-1)?.id).toBe("last");
  });

  it("keeps a file as long as a message has it, also when a page saves the conversation", async () => {
    const thread = await conversation();
    const [f, onlyInPage] = [await file(), await file()];
    await add(thread, "m-1", { files: [f] });
    await add(thread, "m-2", { files: [f] });
    const saved = { id: thread, ownerUserId: "u-1", messages: [message("old", "x", [onlyInPage])] };
    database.upsertChatThreadInDatabase(saved, { orgId: "org-1", actorUserId: "u-1" });
    // A save rewrites the pins of the page from the messages that the page knows.
    database.upsertChatThreadInDatabase({ ...saved, messages: [message("old", "x")] }, { orgId: "org-1", actorUserId: "u-1" });
    expect([pinned(f), pinned(onlyInPage)]).toEqual([true, false]);
    expect((await waiting(thread)).map((m) => m.id)).toEqual(["m-1", "m-2"]);

    // A file belongs to an organization, so without one there is nothing to keep.
    expect(await add(thread, "m-3", { files: [onlyInPage], org: null })).toBe("added");
    expect(pinned(onlyInPage)).toBe(false);

    await change(thread, "m-1", "page-a", { kind: "delete" });
    expect(pinned(f)).toBe(true);
    // The clean-up may take a file that nobody keeps in the library any more (none of
    // the files here is there), but not from a message that waits.
    const cleanUp = async () => {
      const { runResourceBlobGc } = await import("@/lib/artifacts/artifact-retention");
      await runResourceBlobGc({ orgId: "org-1", limit: 1_000 });
      const { rows } = await db.query(`SELECT id FROM ${t("resource")} WHERE id = ANY($1)`, [[f, onlyInPage].map((x) => x.artifactId.replace("art-", "res-"))]);
      return rows.map((row) => row.id);
    };
    expect(await cleanUp()).toEqual([f.artifactId.replace("art-", "res-")]);
    await change(thread, "m-2", "page-a", { kind: "delete" });
    expect(pinned(f)).toBe(false);
    expect(await cleanUp()).toEqual([]);
  });

  it("goes with its conversation, and no other one loses a file", async () => {
    const owner = `u-${randomUUID()}`;
    const [one, two, foreign] = [await conversation(owner), await conversation(owner), await conversation()];
    const [f1, f2, f3] = [await file(), await file(), await file()];
    // The same message id in two conversations: each has a pin of its own.
    await add(one, "m-1", { files: [f1] });
    await add(two, "m-1", { files: [f1, f2] });
    await add(foreign, "m-1", { files: [f3] });
    database.deleteChatThreadFromDatabase(one);
    expect([f1, f2, f3].map(pinned)).toEqual([true, true, true]);
    database.deleteAllChatThreadsFromDatabase(owner);
    expect([f1, f2, f3].map(pinned)).toEqual([false, false, true]);
    expect(await waiting(one)).toEqual([]);
    expect(await waiting(foreign)).toHaveLength(1);
    expect(await add(two, "m-2")).toBe("gone");
  });

  it.each([
    ["one conversation", (thread: string) => database.deleteChatThreadFromDatabase(thread)],
    ["all conversations of a person", (_thread: string, owner: string) => database.deleteAllChatThreadsFromDatabase(owner)],
  ])("ends, and leaves no pin, when a delete of %s comes in the middle of a change", async (_what, remove) => {
    const owner = `u-${randomUUID()}`;
    const thread = await conversation(owner);
    const f = await file();
    await add(thread, "m-1", { files: [f] });
    // Another connection holds the lane, so the change stands still in its middle.
    const other = new Client({ connectionString: own });
    await other.connect();
    try {
      const held = other.query(
        `BEGIN; SELECT 1 FROM ${t("assistant_waiting_lanes")} WHERE thread_id = '${thread}' FOR UPDATE; SELECT pg_sleep(1.5); COMMIT`,
      );
      await delay(150);
      const adding = add(thread, "m-2", { files: [f] });
      await vi.waitFor(async () => {
        const { rows } = await db.query(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = '${NAME}' AND query LIKE '%UPDATE%assistant_waiting_lanes%'`,
        );
        expect(rows).toHaveLength(1);
      }, 1_000);
      remove(thread, owner);
      await held;
      expect(await adding).toBe("added");
    } finally {
      await other.end();
    }
    expect(await waiting(thread)).toEqual([]);
    expect(pinned(f)).toBe(false);
  });

  it("is made again at each start of the application without a change", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    const all = async () => (await db.query(`SELECT * FROM ${t("assistant_waiting_messages")} WHERE thread_id = $1`, [thread])).rows;
    const before = await all();
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    expect(await all()).toEqual(before);
    expect(before).toHaveLength(1);
    // The answer of a page has neither of the two new values.
    await db.query(`INSERT INTO ${t("assistant_turns")} (id, thread_id) VALUES ($1, $2)`, [`turn-${thread}`, thread]);
    const { rows } = await db.query(`SELECT asked_by_user_id, after_message_id FROM ${t("assistant_turns")} WHERE thread_id = $1`, [thread]);
    expect(rows).toEqual([{ asked_by_user_id: null, after_message_id: null }]);
    await expect(db.query(`UPDATE ${t("assistant_waiting_lanes")} SET hold = 'later' WHERE thread_id = $1`, [thread])).rejects.toThrow("hold");
  });
});
