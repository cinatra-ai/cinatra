/**
 * cinatra#7965: messages that wait for an assistant from outside, on a real Postgres with the
 * whole schema of the product and the tables of the persons.
 *
 * Such an assistant asks for the messages that name it and writes its reply into the
 * conversation, both over MCP. Those two roads, the list of the assistants, the rights, the
 * look and the hand-over are the real ones. The assistant is made up, and Cinatra itself is a
 * stand-in that writes down what it is asked.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import Module from "node:module";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const cinatra = vi.hoisted(() => ({
  asked: [] as string[][], unavailable: null as string | null, meanwhile: async (): Promise<unknown> => undefined,
}));
vi.mock("@/app/api/chat/runner", () => ({
  describeLlmRuntimeUnavailability: async () => cinatra.unavailable,
  runChatTurn: async (turn: { messages: { content: string }[]; send: (event: string, data: unknown) => void }) => {
    cinatra.asked.push(turn.messages.map(({ content }) => content));
    await cinatra.meanwhile();
    turn.send("text", { content: "Cinatra" });
    turn.send("done", {});
  },
}));

/** The save of a reply loads these with `require`, and Node does not know the "@/" in their names. */
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const loadByNode = loader._load;

const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_outside_${process.pid}`;
const PLACE = "conversation";
const TURNS = `cinatra."assistant_turns"`;

const ROWS = `
  INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "userType", role) VALUES
    ('u-1', 'A', 'a@example.test', true, now(), now(), 'human', 'user'),
    ('a-1', 'Helper', 'h@example.test', true, now(), now(), 'assistant', 'user');
  INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org-1', 'O', 'o', now());
  INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ('m-1', 'org-1', 'u-1', 'member', now());
  INSERT INTO cinatra.assistant_handles (assistant_user_id, handle, origin, package_name)
    VALUES ('a-1', 'helper', 'extension', '@example/helper');
  INSERT INTO cinatra.agent_templates
    (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_kind, assistant_user_id, assistant_config)
    VALUES ('tpl-1', 'Helper', '', '{}', '{}', '{}', '@example/helper', 'assistant', 'a-1', '{}');
  INSERT INTO cinatra.installed_extension
    (id, package_name, owner_level, owner_id, organization_id, kind, version, source, assistant_declaration)
    VALUES ('ext-1', '@example/helper', 'organization', 'org-1', 'org-1', 'agent', '1.0.0', '{}', '{}');`;
/** What a test may change. Each test begins with it. */
const HELPER = `
  UPDATE cinatra.installed_extension SET assistant_declaration = '{"formatVersion":1,"block":{"delivery":{"kind":"mcp-poll"}}}';
  DELETE FROM cinatra.assistant_audience;
  INSERT INTO cinatra.assistant_audience (package_name, subject_kind, subject_id) VALUES ('@example/helper', 'organization', 'org-1');`;

let admin: Client;
let db: Client;
let store: typeof import("@/lib/assistant-waiting-store");
let answers: typeof import("@/lib/assistant-answer-store");
let server: typeof import("@/lib/assistant-runtime/waiting-messages");
let read: typeof import("@/lib/assistant-thread-store").reconstructThreadPayload;
let mcp: Record<string, (request: unknown) => Promise<unknown>>;

async function conversation(): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO cinatra."assistant_threads" (id, owner_user_id, origin) VALUES ($1, 'u-1', 'legacy-chat')`, [id]);
  return id;
}
/** A message that waits. `to`: the assistant that the person chose; null is Cinatra. */
const add = (threadId: string, id: string, to: string | null = "helper", content: object = {}) =>
  store.addWaitingMessage({
    threadId, place: PLACE, id, content: { id, role: "user", content: `text of ${id}`, createdAt: "2026-01-01T00:00:00.000Z", ...content },
    askedByUserId: "u-1", askedInOrgId: "org-1", assistant: to, behind: null, knownCards: [],
  });
/** A message that a page has written down, to the assistant from outside, so many seconds ago. */
const saved = (threadId: string, id: string, ago = 0) =>
  db.query(
    `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal, created_at)
     VALUES ($1, $2, 'user', 'completed', $3, 0, now() - $4 * interval '1 second')`,
    [`legacy:${threadId.length}:${threadId}:${id}`, threadId, JSON.stringify({ id, role: "user", content: `text of ${id}`, mentionState: { "a-1": "pending" } }), ago],
  );
/** Cinatra has answered this question. */
const answered = (threadId: string, question: string) =>
  db.query(
    `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, end_reason, message_id, prompt_message_id, answer_slot, content)
     VALUES ($1, $2, $1, 'assistant', 'completed', 'done', 'a-1', $3, 'conversation', '{"format":"assistant-turn-v1","content":"Yes","parts":[]}')`,
    [randomUUID(), threadId, question],
  );
const later = (threadId: string, seconds: number) =>
  db.query(`UPDATE ${TURNS} SET created_at = created_at - $2 * interval '1 second' WHERE thread_id = $1`, [threadId, seconds]);

/** The server looks, and every answer of Cinatra ends. Then: what still waits. */
async function after(threadId: string): Promise<string> {
  await server.lookAtWaiting({ threadId, place: PLACE });
  await vi.waitFor(async () =>
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1 AND status = 'running'`, [threadId])).rows).toEqual([]), { timeout: 10_000 });
  const lane = (await store.readLane({ threadId, place: PLACE }))!;
  return [lane.hold ?? "free", ...lane.messages.map((message) => (message.refused ? `${message.id} refused` : message.id))].join(" ");
}

/** The two calls of the assistant. */
const helper = { actorType: "model", source: "agent", userId: "a-1", userType: "assistant" };
async function finds(threadId: string, since?: string): Promise<string[]> {
  const { items } = (await mcp.chat_mentions_poll!({ actor: helper, input: { since, limit: 100 } })) as { items: { threadId: string; messageId: string }[] };
  return items.filter((item) => item.threadId === threadId).map((item) => item.messageId);
}
const replies = (threadId: string, messageId: string) =>
  mcp.chat_mention_reply!({ actor: helper, input: { threadId, messageId, message: `Helper on ${messageId}` } });
const shown = (threadId: string) => ((read(threadId)?.messages ?? []) as { content: string }[]).map(({ content }) => content);

describe.skipIf(!RUN)("messages that wait for an assistant from outside", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    // Far from the time that a message names.
    await admin.query(`ALTER DATABASE "${NAME}" SET timezone = 'Asia/Tokyo'`);
    const own = new URL(process.env.SUPABASE_DB_URL!);
    own.pathname = `/${NAME}`;
    vi.stubEnv("SUPABASE_DB_URL", own.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    // The whole schema in one call needs longer than one question of the tests.
    vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "120000");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], { env: process.env, stdio: "pipe" });
    (await import("@/lib/outside-requests")).keepStartOfServer();
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    db = new Client({ connectionString: own.href });
    await db.connect();
    await db.query(ROWS);
    store = await import("@/lib/assistant-waiting-store");
    answers = await import("@/lib/assistant-answer-store");
    server = await import("@/lib/assistant-runtime/waiting-messages");
    read = (await import("@/lib/assistant-thread-store")).reconstructThreadPayload;
    const lazy: Record<string, unknown> = {
      "@/lib/artifacts/artifact-refs-store": await import("@/lib/artifacts/artifact-refs-store"),
      "@/lib/project-inheritance": await import("@/lib/project-inheritance"),
    };
    loader._load = (request, ...rest) => lazy[request] ?? loadByNode(request, ...rest);
    mcp = (await import("@cinatra-ai/chat/mcp-handlers")).createChatPrimitiveHandlers();
  }, 240_000);
  afterAll(async () => {
    loader._load = loadByNode;
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    [cinatra.asked, cinatra.unavailable, cinatra.meanwhile] = [[], null, async () => undefined];
    await db.query(HELPER);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["mcp-poll", "webhook"])("hands them over to it, and it replies on its own road: %s", async (kind) => {
    await db.query(`UPDATE cinatra.installed_extension SET assistant_declaration = jsonb_set(assistant_declaration, '{block,delivery,kind}', to_jsonb($1::text))`, [kind]);
    const thread = await conversation();
    await add(thread, "m-1");
    await add(thread, "m-2");
    // It answers without a provider of ours.
    cinatra.unavailable = "No provider is there.";
    expect(await after(thread)).toBe("free");
    expect(await finds(thread)).toEqual(["m-1", "m-2"]);
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1 AND run_id IS NOT NULL`, [thread])).rows).toEqual([]);

    await replies(thread, "m-1");
    expect(await finds(thread)).toEqual(["m-2"]);
    await replies(thread, "m-2");
    expect(await finds(thread)).toEqual([]);
    expect(shown(thread)).toEqual(["text of m-1", "text of m-2", "Helper on m-1", "Helper on m-2"]);
    expect(cinatra.asked).toEqual([]);
  });

  it("goes on when it has replied to each of them, also to another assistant", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await add(thread, "m-2");
    await add(thread, "m-3", null);
    expect(await after(thread)).toBe("free m-3");
    await replies(thread, "m-1");
    expect(await after(thread)).toBe("free m-3");
    await replies(thread, "m-2");
    expect(await after(thread)).toBe("free");
    expect(cinatra.asked).toEqual([["text of m-1", "text of m-2", "Helper on m-1", "Helper on m-2", "text of m-3"]]);
  });

  it("goes on when its time has ended, and it can still reply then", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await after(thread);
    await add(thread, "m-2");
    await later(thread, 24);
    expect(await after(thread)).toBe("free m-2");
    await later(thread, 2);
    expect(await after(thread)).toBe("free");
    expect(await finds(thread)).toEqual(["m-1", "m-2"]);
  });

  it("hides no answer of ours when it replies late to the message before, and the next question has both", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await add(thread, "m-2", null);
    expect(await after(thread)).toBe("free m-2");
    await later(thread, 26);
    // The reply comes while Cinatra answers the next message, so it is written down first.
    cinatra.meanwhile = () => replies(thread, "m-1");
    expect(await after(thread)).toBe("free");
    const both = ["Cinatra", "Helper on m-1", "text of m-1", "text of m-2"];
    expect(shown(thread).toSorted()).toEqual(both);
    cinatra.meanwhile = async () => undefined;
    await add(thread, "m-3", null);
    expect(await after(thread)).toBe("free");
    expect(cinatra.asked.at(-1)?.toSorted()).toEqual([...both, "text of m-3"]);
  });

  it("waits in the same way for the reply to a message that a page sent", async () => {
    const thread = await conversation();
    await answered(thread, "q-0");
    // The clock of its page is ahead by three seconds.
    await saved(thread, "q-1", -3);
    await add(thread, "m-1", null);
    expect(await after(thread)).toBe("free m-1");
    await later(thread, 27);
    expect(await after(thread)).toBe("free m-1");
    await later(thread, 2);
    expect(await after(thread)).toBe("free");
    expect(cinatra.asked.map((words) => words.at(-1))).toEqual(["text of m-1"]);
  });

  it.each([
    ["Cinatra answered it, too", (thread: string) => answered(thread, "q-1")],
    ["the person has removed it", (thread: string) => db.query(`UPDATE ${TURNS} SET superseded_at = now() WHERE thread_id = $1`, [thread])],
    ["the clock of its page is ahead by 20 seconds", (thread: string) => later(thread, -20)],
  ])("does not wait for a reply when %s", async (_why, given) => {
    const thread = await conversation();
    await saved(thread, "q-1");
    await given(thread);
    await add(thread, "m-1", null);
    expect(await after(thread)).toBe("free");
    expect(cinatra.asked).toHaveLength(1);
  });

  it("does not go before the reply with \"Send now\": nothing of ours runs that could be stopped", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await after(thread);
    for (const id of ["m-2", "m-3"]) await add(thread, id, null);
    await store.changeWaitingMessage({ threadId: thread, place: PLACE, id: "m-3", page: "page-a", change: { kind: "send-now" } });
    expect(await after(thread)).toBe("free m-2 m-3");
    await replies(thread, "m-1");
    expect(await after(thread)).toBe("free m-2");
    expect(cinatra.asked.map((words) => words.at(-1))).toEqual(["text of m-3"]);
  });

  it("is found by an assistant that has seen everything up to now, however long the message waited", async () => {
    const thread = await conversation();
    for (const id of ["m-1", "m-2"]) await add(thread, id);
    const since = new Date(Date.now() - 1000).toISOString();
    await after(thread);
    expect(await finds(thread, since)).toEqual(["m-1", "m-2"]);
    const { messages } = read(thread) as { messages: { createdAt: string; mentions: unknown[] }[] };
    // It can stop after the first one and ask again from there.
    expect(await finds(thread, messages[0]!.createdAt)).toEqual(["m-2"]);
    const [first] = messages.map(({ createdAt }) => new Date(createdAt));
    expect(first!.toISOString()).toBe(messages[0]!.createdAt);
    // The moment of the hand-over, and not one that is still to come.
    const { rows } = await db.query(`SELECT max(updated_at) AS moment FROM ${TURNS} WHERE thread_id = $1`, [thread]);
    expect(Math.abs(first!.getTime() - rows[0].moment.getTime())).toBeLessThanOrEqual(1);
    expect(Math.abs(first!.getTime() - Date.now())).toBeLessThan(10_000);
    expect(messages[0]!.mentions).toEqual([{ handle: "helper", assistantUserId: "a-1", offset: 0, length: 0 }]);
  });

  it("refuses them when the person may not see it any more", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await db.query(`DELETE FROM cinatra.assistant_audience`);
    expect(await after(thread)).toBe("free m-1 refused");
    expect(await finds(thread)).toEqual([]);
  });

  it("refuses nobody and hands over nothing when the list of the assistants cannot be read", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const thread = await conversation();
    await add(thread, "m-1");
    await db.query(`ALTER TABLE cinatra.assistant_audience RENAME TO gone`);
    try {
      expect(await after(thread)).toBe("free m-1");
    } finally {
      await db.query(`ALTER TABLE cinatra.gone RENAME TO assistant_audience`);
    }
    expect(said).toHaveBeenCalled();
    expect(await after(thread)).toBe("free");
    expect(await finds(thread)).toEqual(["m-1"]);
  });

  it("hands them over once when twenty looks come at the same moment", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    const before = (await store.readLane({ threadId: thread, place: PLACE }))!;
    await Promise.all(Array.from({ length: 20 }, () => server.lookAtWaiting({ threadId: thread, place: PLACE })));
    const { version, messages } = (await store.readLane({ threadId: thread, place: PLACE }))!;
    expect([BigInt(version) - BigInt(before.version), messages]).toEqual([BigInt(1), []]);
    expect(await finds(thread)).toEqual(["m-1"]);
  });

  it("does not hand over when an answer came since the look", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    const { version, answers: seen, newestAnswer } = (await store.readLane({ threadId: thread, place: PLACE }))!;
    const claim = { threadId: thread, assistantUserId: null, messageId: "a-9", promptMessageId: "q-9", slot: PLACE };
    expect(await answers.claimAnswer(claim)).toMatchObject({ kind: "started" });
    expect(answers.handOverWaitingMessages, "messages can be handed over").toBeTypeOf("function");
    expect(await answers.handOverWaitingMessages({
      threadId: thread, slot: PLACE, version, answers: seen, newestAnswer, messageIds: ["m-1"], after: null, to: { assistantUserId: "a-1", handle: "helper" },
    })).toBe(false);
    expect((await store.readWaiting({ threadId: thread, place: PLACE })).messages.map(({ id }) => id)).toEqual(["m-1"]);
  });
});
