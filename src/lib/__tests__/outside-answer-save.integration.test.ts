// A save of the page and the answer of an outside assistant (cinatra#7877), on a
// real Postgres. The assistant answers while the page writes a reply, so the copy
// that the page saves afterwards lacks the answer.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Client } from "pg";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { attachRoutingMentionsToMessage } from "../../../packages/chat/src/chat-routing";

const CONNECTION = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && CONNECTION.length > 0;
const SCHEMA = `t7877_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

type Message = { id: string; role: string; content: string } & Record<string, unknown>;
type Thread = { id: string; messages: Message[] } & Record<string, unknown>;

/** While set: the statements are taken down here and not run. */
const h = vi.hoisted(() => ({ taken: null as Array<{ transaction?: boolean; queries: Array<{ text: string; values?: unknown[] }> }> | null }));
vi.mock("@/lib/postgres-sync", async (original) => {
  const real = await original<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      if (!h.taken) return real.runPostgresQueriesSync(input);
      h.taken.push(input);
      return input.queries.map(() => ({ rows: [], rowCount: 0 }));
    },
  };
});

/** Whom the person of the chat page may see, and how each is told. */
const SEEN = [
  { assistantUserId: "poll", delivery: "mcp-poll" }, { assistantUserId: "webhook", delivery: "webhook" },
  { assistantUserId: "in the chat", delivery: "host-runtime" }, { assistantUserId: null, delivery: "mcp-poll" },
];
const registry = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assistant-registry-reader", () => ({
  readNamedAssistantsForActor: async (caller: unknown, named: ReadonlySet<unknown>) => ({
    assistants: (await registry(caller)).filter((entry: { assistantUserId: unknown }) => named.has(entry.assistantUserId)), stands: { text: "true", values: [] },
  }),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u" }, session: { activeOrganizationId: "org" } }),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));
vi.mock("@/lib/chat-thread-store", () => ({
  isActorTeamMemberForChat: () => false,
  readChatThreadOwnershipById: () => ({ ownerUserId: "u", teamId: null }),
}));
/** What the route hands to the upsert; the suite runs the statements of it (`save`). */
const handed = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/database", () => ({ upsertChatThreadInDatabase: (thread: unknown) => void handed.push(thread) }));

let admin: Client;
let store: typeof import("@/lib/assistant-thread-store");
let inheritance: typeof import("@/lib/project-inheritance");
let other: Client;

beforeAll(async () => {
  if (!RUN) return;
  admin = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
  other = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
  await Promise.all([admin.connect(), other.connect()]);
  await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
  for (const q of assistantThreadSchemaQueries(SCHEMA)) await admin.query(q.text);
  // The store reads its schema when it is loaded.
  process.env.SUPABASE_SCHEMA = SCHEMA;
  process.env.SUPABASE_DB_URL = CONNECTION;
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  store = await import("@/lib/assistant-thread-store");
  inheritance = await import("@/lib/project-inheritance");
}, 60_000);

afterAll(async () => {
  if (!RUN || !admin) return;
  await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await Promise.all([admin.end(), other.end()]);
});

/** The statements that `upsertChatThreadInDatabase` runs, in one transaction as there. */
async function save(thread: Thread): Promise<void> {
  const statements = inheritance.buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org" });
  await admin.query("BEGIN");
  try {
    for (const q of statements) await admin.query(q.text, q.values);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

const stored = (id: string) => store.reconstructThreadPayload(id) as Thread;
const ids = (id: string) => stored(id).messages.map((m) => m.id);
/** A save of the whole chat as it is stored. */
const saveStored = (id: string) => save(stored(id));
/** The rename of the page: it writes the title alone. */
function rename(id: string): void {
  store.renameAssistantThread(id, "Renamed", { ownerUserId: "u", teamId: null });
  expect(stored(id).title).toBe("Renamed");
}

const OTHER = "outside-assistant";
const question = (state: string): Message => ({ id: "u1", role: "user", content: "what is new?", mentionState: { [OTHER]: state } });
const reply: Message = { id: "a1", role: "assistant", content: "reply of the chat's assistant" };

function chat(id: string, messages: Message[], over: Record<string, unknown> = {}): Thread {
  return { id, title: "T", ownerUserId: "u", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", messages, ...over };
}

const answerNow = async (threadId: string, text: string, assistantUserId = OTHER, asked = "what is new?") =>
  store.answerWaitingMention({ threadId, messageId: "u1", question: asked, assistantUserId, text, orgId: null });

/** The same call in another process: its statements, on a connection of their own. */
async function answerElsewhere(threadId: string, text: string, assistantUserId = OTHER): Promise<boolean> {
  h.taken = [];
  void answerNow(threadId, text, assistantUserId);
  const [call, ...more] = h.taken;
  h.taken = null;
  expect(more).toEqual([]);
  expect(call.transaction).toBe(true);
  const client = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query("BEGIN");
    let stored: number | null = 0;
    for (const q of call.queries) stored = (await client.query(q.text, q.values)).rowCount;
    await client.query("COMMIT");
    return stored === 1;
  } finally {
    await client.end();
  }
}

/** Waits until this many calls wait for a lock in the schema of the suite. */
async function untilWaiting(count: number): Promise<void> {
  await expect.poll(async () => (await admin.query(
    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'", [SCHEMA],
  )).rowCount, { timeout: 20_000 }).toBe(count);
}

/** The page stored the marked message, and the outside assistant answered it. */
async function answered(id: string, before: Message[] = []): Promise<Message> {
  await save(chat(id, [...before, question("pending")]));
  expect(await answerNow(id, "answer from outside")).toBe(true);
  return stored(id).messages.at(-1)!;
}

describe.skipIf(!RUN)("a save and the answer of an outside assistant (real Postgres)", () => {
  it("keeps the answer that came during a reply, once, also after a second save, a save of the stored chat and a rename", async () => {
    const { id: answer } = await answered("during");
    const copy = chat("during", [question("pending"), reply]);
    for (const step of [() => save(copy), () => save(copy), () => saveStored("during"), () => rename("during")]) {
      await step();
      expect(ids("during")).toEqual(["u1", "a1", answer]);
      expect(stored("during").messages.find((m) => m.id === "u1")?.mentionState).toEqual({ [OTHER]: "handled" });
    }
  });

  it("does not store it twice when the page has read it", async () => {
    const answer = await answered("read");
    await save(chat("read", [question("handled"), answer, reply]));
    expect(ids("read")).toEqual(["u1", answer.id, "a1"]);
  });

  // A save that writes another message under an id changes what the message says, its role
  // and its author included; the columns of the row keep what was stored first.
  it("goes by what the message says: a mention is offered, answered and its answer kept after an assistant's message had its id", async () => {
    await save(chat("reused", [{ ...reply, id: "u1" }]));
    await save(chat("reused", [question("pending")]));
    const offered = () => store.scanPendingMentionsForAssistant(OTHER, { limit: 100 }).filter((item) => item.threadId === "reused").length;
    expect(offered()).toBe(1);
    expect(await answerNow("reused", "one")).toBe(true);
    expect(offered()).toBe(0);
    const answer = ids("reused")[1];
    await save(chat("reused", [question("pending"), reply]));
    expect(ids("reused")).toEqual(["u1", "a1", answer]);
    // The question becomes an assistant's message: its answer goes with it, at once.
    await save(chat("reused", [{ ...reply, id: "u1" }]));
    expect(ids("reused")).toEqual(["u1"]);
    expect(await answerNow("reused", "two")).toBe(false);
  });

  // The whole way round under one id: question, assistant's message, question, all with the same words.
  it.each([["without a mark", {}], ["with a mark of its own", { mentionState: { [OTHER]: "handled" } }]])(
    "offers a new question after an assistant's message had the id of an answered one: %s", async (name, mark) => {
      const id = `round ${name}`;
      const offered = () => store.scanPendingMentionsForAssistant(OTHER, { limit: 100 }).filter((item) => item.threadId === id).length;
      await answered(id);
      const said = { ...question("pending"), role: "assistant", mentionState: undefined, ...mark };
      await save(chat(id, [said]));
      expect(stored(id).messages).toEqual([said]);
      expect(offered()).toBe(0);
      await save(chat(id, [question("pending")]));
      expect(offered()).toBe(1);
      expect(await answerNow(id, "the new answer")).toBe(true);
      expect(stored(id).messages.map((m) => m.content)).toEqual(["what is new?", "the new answer"]);
    });

  // Offered means that it can be answered. Without that rule one such message would stand in the way of all others.
  it.each([["no text", undefined], ["an empty text", ""], ["a text that is none", ["what is new?"]], ["null", null]])(
    "neither offers nor answers a message with %s, and offers the next one", async (name, content) => {
      const id = `nothing ${name}`;
      const mine = `asked-${name}`;
      const asks = (messageId: string, text: unknown) => ({ id: messageId, role: "user", content: text, mentionState: { [mine]: "pending" } }) as Message;
      await save(chat(id, [asks("u0", content), asks("u1", "what is new?")]));
      expect(store.scanPendingMentionsForAssistant(mine, { limit: 1 }).map((item) => [item.messageId, item.content])).toEqual([["u1", "what is new?"]]);
      expect(await answerNow(id, "an answer", mine)).toBe(true);
      expect(store.scanPendingMentionsForAssistant(mine, { limit: 1 })).toEqual([]);
      const [first] = stored(id).messages;
      expect(store.questionOf(first)).toBeNull();
      expect(store.answerWaitingMention({ threadId: id, messageId: "u0", question: "", assistantUserId: mine, text: "no", orgId: null })).toBe(false);
      expect(first.mentionState).toEqual({ [mine]: "pending" });
    });

  it("takes another text under the id of an answered question as another question", async () => {
    await answered("reworded");
    const other = { ...question("pending"), content: "and what is old?" };
    await save(chat("reworded", [other]));
    expect(stored("reworded").messages).toEqual([other]);
    expect(await answerNow("reworded", "again", OTHER, other.content)).toBe(true);
    await save(chat("reworded", [other]));
    expect(stored("reworded").messages.map((m) => m.content)).toEqual([other.content, "again"]);
  });

  it.each([
    ["another author", { authorUserId: "someone-else" }], ["a user", { role: "user" }],
  ])("keeps an answer only while the message says that it is one: rewritten for %s", async (name, over) => {
    const answer = await answered(name);
    await save(chat(name, [question("handled"), { ...answer, ...over }]));
    await save(chat(name, [question("handled")]));
    expect(ids(name)).toEqual(["u1"]);
  });

  it("removes it when a save names it and does not hold it, or when its question is gone", async () => {
    const { id: answer } = await answered("named");
    await save(chat("named", [question("handled")], { removedMessageIds: [answer] }));
    expect(ids("named")).toEqual(["u1"]);

    await answered("gone");
    await save(chat("gone", [{ id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("gone")).toEqual(["u2"]);
  });

  // An edit names every reply that still runs, also one that it keeps because it came meanwhile.
  it("keeps what the save holds, also when the save names it as removed", async () => {
    const answer = await answered("both");
    for (const holds of [[question("handled"), answer, reply], [question("handled"), reply, answer]]) {
      await save(chat("both", holds, { removedMessageIds: [answer.id, "a1"] }));
      expect(stored("both").messages).toEqual(holds);
    }
  });

  it("removes it with its question while another question for the same assistant stays", async () => {
    const earlier: Message = { ...question("handled"), id: "u0" };
    await answered("two", [earlier]);
    await save(chat("two", [earlier, { id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("two")).toEqual(["u0", "u2"]);
  });

  it("still removes a reply that the marked assistant gave in the chat itself", async () => {
    const { id: answer } = await answered("own");
    await save(chat("own", [question("handled"), { ...reply, authorUserId: OTHER }]));
    expect(ids("own")).toEqual(["u1", "a1", answer]);
    await save(chat("own", [question("handled")]));
    expect(ids("own")).toEqual(["u1", answer]);
  });

  it.each([null, "text", [{ [OTHER]: "handled" }]])("stores a chat whose mark is no mark: %j", async (mark) => {
    const id = `odd-${JSON.stringify(mark).length}`;
    await save(chat(id, [{ ...question("pending"), mentionState: mark }]));
    await save(chat(id, [question("handled")]));
    await save(chat(id, [{ ...question("pending"), mentionState: mark }]));
    expect(stored(id).messages[0].mentionState).toEqual({ [OTHER]: "handled" });
    await save(chat(`${id}-b`, [{ ...question("pending"), mentionState: mark }]));
    await save(chat(`${id}-b`, [{ ...question("pending"), mentionState: mark }]));
    expect(stored(`${id}-b`).messages[0].mentionState).toEqual(mark);
  });

  it.each([[["handled"]], [{ state: "handled" }], [null], ["other"], [["handled", "pending"]]])(
    "keeps the message when the stored state of one assistant is no state: %j", async (state) => {
      const id = `value-${JSON.stringify(state)}`;
      await save(chat(id, [{ ...question("pending"), mentionState: { a: state } }]));
      await save(chat(id, [question("pending")]));
      expect(stored(id).messages).toEqual([question("pending")]);
      await save(chat(id, [{ ...question("pending"), mentionState: { a: state, [OTHER]: "handled" } }]));
      await save(chat(id, [question("pending")]));
      expect(stored(id).messages).toEqual([question("handled")]);
    });

  it("keeps a new mark, and the other marks of a message", async () => {
    await answered("marks");
    await save(chat("marks", [{ ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } }]));
    expect(stored("marks").messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "pending" });
  });

  it.each(["assistant_threads", "assistant_turns"])("stores one of two answers of an assistant at the same moment, held at %s", async (table) => {
    const id = `twice-${table}`;
    await save(chat(id, [question("pending")]));
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM "${SCHEMA}"."${table}" WHERE ${table === "assistant_turns" ? "thread_id" : "id"} = $1 FOR UPDATE`, [id]);
    const calls = Promise.all([answerElsewhere(id, "one"), answerElsewhere(id, "two")]);
    await untilWaiting(2);
    await other.query("COMMIT");
    expect((await calls).sort()).toEqual([false, true]);
    expect(stored(id).messages).toEqual([
      question("handled"),
      expect.objectContaining({ role: "assistant", authorUserId: OTHER, answerTo: "u1", content: expect.stringMatching(/^(one|two)$/) }),
    ]);
    expect(await answerNow(id, "three")).toBe(false);
    expect(ids(id)).toHaveLength(2);
  });

  it("stores the answers of two assistants at the same moment, and both take part", async () => {
    await save(chat("pair", [{ ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } }], { taggedAssistantUserIds: ["first"] }));
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM "${SCHEMA}"."assistant_threads" WHERE id = 'pair' FOR UPDATE`);
    const calls = Promise.all([answerElsewhere("pair", "one"), answerElsewhere("pair", "two", "second")]);
    await untilWaiting(2);
    await other.query("COMMIT");
    expect(await calls).toEqual([true, true]);
    const { messages, taggedAssistantUserIds } = stored("pair");
    expect(messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "handled" });
    expect(messages.slice(1).map((m) => [m.authorUserId, m.content]).sort()).toEqual([[OTHER, "one"], ["second", "two"]]);
    expect([...(taggedAssistantUserIds as string[])].sort()).toEqual(["first", OTHER, "second"].sort());
    // The page has read neither of them, or the first alone.
    const pending = { ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } };
    const answers = ids("pair").slice(1);
    for (const known of [[], [messages[1]]]) {
      await save(chat("pair", [pending, reply, ...known]));
      expect(ids("pair")).toEqual(["u1", "a1", ...answers]);
      expect(stored("pair").messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "handled" });
    }
  });

  it("stores the answer of the second assistant that waits while a save lacks the one of the first", async () => {
    const pending = { ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } };
    await save(chat("between", [pending]));
    expect(await answerNow("between", "one")).toBe(true);
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("between", [pending, reply]), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerElsewhere("between", "two", "second");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(true);
    expect(stored("between").messages.map((m) => m.content)).toEqual([pending.content, reply.content, "one", "two"]);
    expect(stored("between").messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "handled" });
  });

  it("stores no answer when another question takes the id at the same moment, and offers that one", async () => {
    await save(chat("swapped", [question("pending")]));
    const next = { ...question("pending"), content: "and what is old?" };
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("swapped", [next]), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerElsewhere("swapped", "to the first");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(false);
    expect(stored("swapped").messages).toEqual([next]);
    expect(store.scanPendingMentionsForAssistant(OTHER, { limit: 100 }).filter((item) => item.threadId === "swapped")).toHaveLength(1);
  });

  it.each([["a list", [OTHER]], ["a state that is no state", { [OTHER]: ["handled"] }], ["a mention that still waits", { [OTHER]: "pending" }]])(
    "removes a reply whose question has %s for a mark", async (name, mentionState) => {
      const asked = { ...question("pending"), mentionState };
      await save(chat(`mark ${name}`, [asked, { ...reply, authorUserId: OTHER, answerTo: "u1" }]));
      await save(chat(`mark ${name}`, [asked]));
      expect(ids(`mark ${name}`)).toEqual(["u1"]);
    });

  it("stores no answer for a message that a save takes away at the same moment", async () => {
    await save(chat("taken", [question("pending")]));
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("taken", [{ id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerElsewhere("taken", "late");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(false);
    expect(ids("taken")).toEqual(["u2"]);
  });

  it.each([["another assistant", "u1", "second", { [OTHER]: "pending" }], ["a message without a mark", "u1", OTHER, undefined],
    ["an answered one", "u1", OTHER, { [OTHER]: "handled" }], ["a mark that is no mark", "u1", OTHER, [OTHER]],
    ["a state that is no state", "u1", OTHER, { [OTHER]: ["pending"] }], ["another message", "u9", OTHER, { [OTHER]: "pending" }],
  ])("stores no answer for %s", async (name, messageId, assistantUserId, mentionState) => {
    const before = [{ id: "u1", role: "user", content: "what is new?", ...(mentionState ? { mentionState } : {}) }];
    await save(chat(name, before));
    expect(await store.answerWaitingMention({ threadId: name, messageId, question: "what is new?", assistantUserId, text: "late", orgId: null })).toBe(false);
    expect(stored(name)).toMatchObject({ messages: before, updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(stored(name).taggedAssistantUserIds ?? []).toEqual([]);
  });

  describe("the order that is stored", () => {
    const THREE = { [OTHER]: "pending", second: "pending", third: "pending" };
    const marked: Message = { ...question("pending"), mentionState: THREE };
    const texts = (id: string) => stored(id).messages.map((m) => m.content);
    const next: Message = { id: "u2", role: "user", content: "and then?" };
    /** Two assistants answered, and the stored chat was saved. */
    const twoAnswers = async (id: string) => {
      await save(chat(id, [marked]));
      expect(await answerNow(id, "one")).toBe(true);
      expect(await answerNow(id, "two", "second")).toBe(true);
      await saveStored(id);
    };

    it("puts a third answer behind two answers that a save of the stored chat has numbered", async () => {
      await twoAnswers("third");
      expect(await answerNow("third", "three", "third")).toBe(true);
      const order = [marked.content, "one", "two", "three"];
      expect(texts("third")).toEqual(order);
      for (const step of [() => rename("third"), () => saveStored("third"), () => save(chat("third", [marked]))]) {
        await step();
        expect(texts("third")).toEqual(order);
      }
      await save(chat("third", [marked, next, reply]));
      const behind = [marked.content, next.content, reply.content, "one", "two", "three"];
      expect(texts("third")).toEqual(behind);
      for (const step of [() => rename("third"), () => saveStored("third")]) {
        await step();
        expect(texts("third")).toEqual(behind);
      }
    });

    it("puts the answers that the page has not read behind its messages, and leaves the others in their place", async () => {
      for (const read of [0, 1, 2]) {
        const id = `new-${read}`;
        await twoAnswers(id);
        const known = stored(id).messages.slice(1, 1 + read);
        const unread = ["one", "two"].slice(read);
        const order = (added: Message[]) => [marked, ...known, ...added].map((m) => m.content).concat(unread);
        for (const added of [[next], [next, reply]]) {
          await save(chat(id, [marked, ...known, ...added]));
          expect(texts(id)).toEqual(order(added));
        }
        expect(await answerNow(id, "three", "third")).toBe(true);
        for (const step of [() => save(chat(id, [marked, ...known, next, reply])), () => saveStored(id), () => rename(id)]) {
          await step();
          expect(texts(id)).toEqual([...order([next, reply]), "three"]);
        }
      }
    });

    it("keeps the order of two answers whatever their times say", async () => {
      await twoAnswers("reversed");
      for (const [text, time] of [["one", "2099-01-01T00:00:00.000Z"], ["two", "2026-01-01T00:00:00.000Z"]]) {
        await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET created_at = $2 WHERE thread_id = 'reversed' AND content->>'content' = $1`, [text, time]);
      }
      await save(chat("reversed", [marked, { ...next, createdAt: "2026-01-01T00:00:07.000Z" }]));
      expect(texts("reversed")).toEqual([marked.content, next.content, "one", "two"]);
    });

    it.each([
      ["no message has a number, the answers have one time", 0, ["2026-01-01T00:00:09.000Z", "2026-01-01T00:00:09.000Z"]],
      ["no message has a number, the times are reversed", 0, ["2026-01-01T00:00:09.000Z", "2026-01-01T00:00:08.000Z"]],
      ["no message has a number, the answers are older than the messages", 0, ["2025-01-01T00:00:01.000Z", "2025-01-01T00:00:00.000Z"]],
      ["only the first message has a number", 1, ["2025-01-01T00:00:01.000Z", "2025-01-01T00:00:00.000Z"]],
    ])("numbers the messages of a chat before an answer is added: %s", async (id, numbered, [first, second]) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => void vi.useRealTimers());
      const said: Message[] = [
        { ...next, createdAt: `2026-01-01T00:00:0${numbered ? 5 : 0}.000Z` },
        { ...reply, createdAt: "2026-01-01T00:00:01.000Z" },
        { ...marked, createdAt: "2026-01-01T00:00:02.000Z" },
      ];
      await save(chat(id, said));
      await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET ordinal = NULL WHERE thread_id = $1 AND ordinal >= $2`, [id, numbered]);
      const numbers = async () => (await admin.query(
        `SELECT content->>'content' AS text, ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = $1 ORDER BY ordinal, id`, [id],
      )).rows.map((row) => [row.text, row.ordinal]);
      const before = said.map((message, at) => [message.content, at]);
      vi.setSystemTime(first);
      expect(await answerNow(id, "one")).toBe(true);
      expect(await numbers()).toEqual([...before, ["one", 3]]);
      vi.setSystemTime(second);
      expect(await answerNow(id, "two", "second")).toBe(true);
      expect(await numbers()).toEqual([...before, ["one", 3], ["two", 4]]);
      expect(texts(id)).toEqual([...said.map((message) => message.content), "one", "two"]);
      await save(chat(id, said));
      expect(await numbers()).toEqual([...before, ["one", 3], ["two", 4]]);
    });

    it.each([true, false])("gives no number to a turn that the chat does not show, when its messages have numbers: %s", async (numbered) => {
      const id = `mixed-${numbered}`;
      await save(chat(id, [{ ...next, createdAt: "2026-01-01T00:00:00.000Z" }, { ...marked, createdAt: "2026-01-01T00:00:02.000Z" }]));
      if (!numbered) await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET ordinal = NULL WHERE thread_id = $1`, [id]);
      // A message that came in over the assistant tools: its turn has no content and no run.
      const { id: hidden } = store.appendAssistantTurn({ threadId: id, role: "user", status: "completed" });
      await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET created_at = '2026-01-01T00:00:01.000Z' WHERE id = $1`, [hidden]);
      expect(await answerNow(id, "one")).toBe(true);
      expect(await answerNow(id, "two", "second")).toBe(true);
      const { rows } = await admin.query(
        `SELECT content->>'content' AS text, ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = $1 ORDER BY ordinal NULLS LAST`, [id],
      );
      const order = [next.content, marked.content, "one", "two"];
      expect(rows.map((row) => [row.text, row.ordinal])).toEqual([...order.map((text, at) => [text, at]), [null, null]]);
      expect(texts(id)).toEqual(order);
    });

    it("numbers the messages and the answers without a gap", async () => {
      await twoAnswers("numbers");
      await save(chat("numbers", [marked, next]));
      const { rows } = await admin.query(`SELECT ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'numbers' ORDER BY ordinal`);
      expect(rows.map((row) => row.ordinal)).toEqual([0, 1, 2, 3]);
    });
  });

  it.each([
    ["a second older than the answer", "2026-01-01T00:00:02.000Z"],
    ["as old as the answer", "2026-01-01T00:00:01.000Z"],
    ["a second younger than the answer", "2026-01-01T00:00:00.000Z"],
    ["younger by less than the time shows", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.000900Z"],
  ])("puts the answer after a reply with a card that only the server has stored: %s", async (_age, now, cardAt = "2026-01-01T00:00:01.000Z") => {
    const id = `late-${now}-${cardAt}`;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    onTestFinished(() => void vi.useRealTimers());
    const asked = { ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" }, createdAt: "2026-01-01T00:00:00.000Z" };
    await save(chat(id, [asked]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, content, created_at) VALUES ($2, $3, 'run-2', 'assistant', 'completed', $1::jsonb, $4)`,
      [JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "reply", parts: [], dataParts: [{ viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-2" }] }), `turn-${id}`, id, cardAt],
    );
    const texts = () => stored(id).messages.map((m) => m.content);
    expect(await answerNow(id, "one")).toBe(true);
    expect(texts()).toEqual(["what is new?", "reply", "one"]);
    expect(await answerNow(id, "two", "second")).toBe(true);
    expect(texts()).toEqual(["what is new?", "reply", "one", "two"]);
    await save(chat(id, [asked]));
    expect(texts()).toEqual(["what is new?", "reply", "one", "two"]);
  });

  it("takes no time from a reply that was removed", async () => {
    await save(chat("removed", [question("pending")]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, created_at, superseded_at) VALUES ('turn-removed', 'removed', 'run-3', 'assistant', 'completed', '2099-01-01T00:00:00.000Z', now())`,
    );
    expect(await answerNow("removed", "one")).toBe(true);
    const { rows } = await admin.query(`SELECT created_at FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'removed' AND content->>'content' = 'one'`);
    expect(rows[0].created_at.getTime()).toBeLessThan(Date.parse("2099-01-01T00:00:00.000Z"));
  });

  it("counts a message that was stored while the answer waited", async () => {
    await save(chat("order", [question("pending")]));
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("order", [question("pending"), reply]), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerElsewhere("order", "one");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(true);
    expect(stored("order").messages.map((m) => m.content)).toEqual(["what is new?", reply.content, "one"]);
    const { rows } = await admin.query(`SELECT ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'order' ORDER BY ordinal`);
    expect(rows.map((row) => row.ordinal)).toEqual([0, 1, 2]);
  });

  it.each([
    ["neither", null, {}, "org-of-the-call"],
    ["a team", null, { teamId: "team" }, null],
    ["an organization", "org", {}, "org"],
  ])("stores the organization of the call only for a chat that has none and no team: %s", async (name, explicitMirrorOrgId, over, expected) => {
    for (const q of inheritance.buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread: chat(name, [question("pending")], over), explicitMirrorOrgId })) {
      await admin.query(q.text, q.values);
    }
    const started = Date.now();
    expect(await store.answerWaitingMention({ threadId: name, messageId: "u1", question: "what is new?", assistantUserId: OTHER, text: "one", orgId: "org-of-the-call" })).toBe(true);
    const { rows } = await admin.query(`SELECT org_id, updated_at FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [name]);
    expect(rows[0].org_id).toBe(expected);
    expect(rows[0].updated_at.getTime()).toBeGreaterThan(started - 60_000);
  });

  it("still removes every other message that a save leaves out", async () => {
    await save(chat("rest", [question("pending"), reply, { ...reply, id: "o1", authorUserId: "assistant-of-the-chat", answerTo: "u1" }]));
    await save(chat("rest", [question("pending")]));
    expect(ids("rest")).toEqual(["u1"]);
  });

  it("shows an answer with a card once when the page saves it after a save of the stored chat", async () => {
    const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-1" };
    const call = { id: "call-1", name: "artifact_review_gate_render" };
    await save(chat("card", [question("pending")]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, content) VALUES ('turn-1', 'card', 'run-1', 'assistant', 'completed', $1::jsonb)`,
      [JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "answer", parts: [{ type: "tool_call", ...call, serverLabel: "cinatra" }], dataParts: [card] })],
    );
    await saveStored("card");
    expect(ids("card")).toEqual(["u1", "turn-1"]);
    await save(chat("card", [question("pending"), { ...reply, parts: [{ kind: "tool_call", ...call, status: "completed" }], dataParts: [card] }]));
    expect(ids("card")).toEqual(["u1", "a1"]);
  });
});

// Every save that can carry names, for each kind of assistant and each stored mark (cinatra#7877).
describe.skipIf(!RUN)("the mark that a save of the chat page leaves (real Postgres)", () => {
  const HELLO: Message = { id: "u0", role: "user", content: "hello" };
  const ASKED: Message = { id: "u1", role: "user", content: "what is new?" };
  /** The message as the page has it once it is known who answers. */
  const named = (id: string): Message => attachRoutingMentionsToMessage([ASKED as never], "u1", { shouldCallLlm: false, externalMentions: [{ handle: "acme", assistantUserId: id, offset: 0, length: 0 }], askedBy: "u" })[0] as never;
  /** A copy that was read from the server when the message had this mark. */
  const read = (id: string, mark: string): Message => ({ ...named(id), mentionState: { [id]: mark } });

  /** A save of the page, through its route. */
  async function pageSaves(id: string, messages: Message[], over: Record<string, unknown> = {}): Promise<void> {
    const { handleSaveAssistantThread } = await import("@/lib/assistant-thread-http");
    const response = await handleSaveAssistantThread(new Request("http://localhost/api/assistants/threads", { method: "POST", body: JSON.stringify(chat(id, messages, over)) }));
    expect(response.status).toBe(200);
    await save(handed.pop() as Thread);
  }
  const markOf = (id: string, assistant: string) => {
    const message = stored(id).messages.find((m) => m.id === "u1");
    return message ? ((message.mentionState as Record<string, unknown> | undefined)?.[assistant] ?? "none") : "gone";
  };
  beforeEach(async () => {
    registry.mockReset().mockResolvedValue(SEEN);
    // The poll reads every chat: the ones of the tests before are not needed.
    await admin.query(`DELETE FROM "${SCHEMA}"."assistant_threads"`);
  });

  type Saves = { saves: (id: string, assistant: string) => Promise<void>; expected: Record<"told" | "not told", Record<"none" | "pending" | "handled", string>> };
  const KEPT = { none: "none", pending: "pending", handled: "handled" };
  const GONE = { none: "gone", pending: "gone", handled: "gone" };
  const NONE = { none: "none", pending: "none", handled: "none" };
  const ANSWERED = { none: "handled", pending: "handled", handled: "handled" };
  const ASKED_AGAIN = { none: "pending", pending: "pending", handled: "pending" };
  const SAVES: Record<string, Saves> = {
    "the second save of a new message": {
      saves: (id, a) => pageSaves(id, [HELLO, named(a)]),
      expected: { told: { ...KEPT, none: "pending" }, "not told": KEPT },
    },
    "a later save": {
      saves: (id, a) => pageSaves(id, [HELLO, named(a), reply]),
      expected: { told: { ...KEPT, none: "pending" }, "not told": KEPT },
    },
    "a save from another tab whose copy has the message without the names": {
      saves: (id) => pageSaves(id, [HELLO, ASKED]),
      expected: { told: KEPT, "not told": KEPT },
    },
    "a save from another tab whose copy lacks the message": {
      saves: (id) => pageSaves(id, [HELLO]),
      expected: { told: GONE, "not told": GONE },
    },
    "that save, and then the next one of the page": {
      saves: async (id, a) => { await pageSaves(id, [HELLO]); await pageSaves(id, [HELLO, named(a)]); },
      expected: { told: ASKED_AGAIN, "not told": NONE },
    },
    "the save of an edit that removed the message": {
      saves: (id) => pageSaves(id, [HELLO, { ...ASKED, id: "u2", content: "edited" }], { removedMessageIds: ["u1"] }),
      expected: { told: GONE, "not told": GONE },
    },
    "a save from another tab that still has the message after an edit removed it": {
      saves: async (id, a) => { await pageSaves(id, [HELLO], { removedMessageIds: ["u1"] }); await pageSaves(id, [HELLO, read(a, "pending")]); },
      expected: { told: ASKED_AGAIN, "not told": NONE },
    },
    "that save, and then the next one of the page that edited": {
      saves: async (id, a) => {
        await pageSaves(id, [HELLO], { removedMessageIds: ["u1"] });
        await pageSaves(id, [HELLO, read(a, "pending")]);
        await pageSaves(id, [HELLO]);
      },
      expected: { told: GONE, "not told": GONE },
    },
    "a save whose copy says handled": {
      saves: (id, a) => pageSaves(id, [HELLO, read(a, "handled")]),
      expected: { told: ANSWERED, "not told": ANSWERED },
    },
    "a save whose copy says handled, after an edit removed the message": {
      saves: async (id, a) => { await pageSaves(id, [HELLO], { removedMessageIds: ["u1"] }); await pageSaves(id, [HELLO, read(a, "handled")]); },
      expected: { told: ANSWERED, "not told": ANSWERED },
    },
  };
  const WHO = [["poll", "told"], ["webhook", "told"], ["in the chat", "not told"], ["not to be seen", "not told"]] as const;
  const ROWS = Object.keys(SAVES).flatMap((what) => WHO.flatMap(([who, kind]) =>
    (["none", "pending", "handled"] as const).map((before) => [what, who, before, SAVES[what].expected[kind][before]] as const)));

  it.each(ROWS)("%s, for an assistant of the kind %s, with the stored mark %s: %s", async (what, who, before, after) => {
    // red-first-expect: to be
    const id = `row ${ROWS.findIndex((row) => row[0] === what && row[1] === who && row[2] === before)}`;
    // The first save of the message has no names; a stored mark goes in by hand.
    await pageSaves(id, [HELLO, ASKED]);
    expect(markOf(id, who)).toBe("none");
    if (before !== "none") {
      await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET content = content || $2::jsonb WHERE id = $1`,
        [inheritance.buildLegacyMirrorTurnId(id, "u1"), JSON.stringify({ mentions: named(who).mentions, mentionState: { [who]: before } })]);
    }
    await SAVES[what].saves(id, who);
    expect(markOf(id, who)).toBe(after);
    const offered = store.scanPendingMentionsForAssistant(who, { limit: 100 }).filter((item) => item.threadId === id);
    expect(offered).toHaveLength(after === "pending" ? 1 : 0);
    // Whom the marks are for stays with them.
    if (after === "pending" || after === "handled") expect(stored(id).messages.find((m) => m.id === "u1")?.mentions).toEqual(named(who).mentions);
  });

  // Another tab has the same question with other names: what is stored for whom stays whole.
  const NAME = (id: string) => (named(id).mentions as object[])[0];
  const LISTS: ReadonlyArray<readonly [string, unknown, (id: string) => unknown[]]> = [
    ["no names", undefined, (id) => [NAME(id)]],
    ["an empty list", [], (id) => [NAME(id)]],
    ["null", null, (id) => [NAME(id)]],
    ["no list", "poll", (id) => [NAME(id)]],
    ["a list without an assistant", [{ handle: "x" }], (id) => [{ handle: "x" }, NAME(id)]],
    ["the name of another", [NAME("another")], (id) => [NAME("another"), NAME(id)]],
  ];
  it.each(LISTS.flatMap(([what, list, names]) => (["none", "pending", "handled"] as const).map((before) => [what, before, list, names] as const)))(
    "keeps the names of a message for a copy with %s, with the stored mark %s", async (what, before, list, names) => {
      // red-first-expect: to deeply equal
      const id = `names ${what} ${before}`;
      const who = before === "none" ? "in the chat" : "poll";
      await pageSaves(id, [HELLO, named(who)]);
      if (before === "handled") expect(await answerNow(id, "one", "poll")).toBe(true);
      for (let time = 0; time < 2; time++) await pageSaves(id, [HELLO, { ...ASKED, mentions: list }]);
      expect(markOf(id, who)).toBe(before);
      expect(stored(id).messages.find((m) => m.id === "u1")?.mentions).toEqual(names(who));
      expect(store.scanPendingMentionsForAssistant(who).map((item) => item.mentions)).toEqual(before === "pending" ? [names(who)] : []);
    });

  it.each([["is null", null], ["is empty", {}], ["names a number", { assistantUserId: 1 }], ["has an empty name", { assistantUserId: "" }]])("a stored entry that %s goes with the next list", async (what, entry) => {
    // red-first-expect: to deeply equal
    const id = `entry ${what}`;
    await pageSaves(id, [{ ...ASKED, mentions: [entry, NAME("another")] }]);
    await pageSaves(id, [named("poll")]);
    expect(stored(id).messages[0].mentions).toEqual([NAME("poll"), NAME("another")]);
  });

  it("a copy that names the assistant at another place has its own place", async () => {
    // red-first-pin: at another place has its own place
    await pageSaves("place", [named("poll")]);
    const moved = [{ handle: "acme", assistantUserId: "poll", offset: 5, length: 5 }];
    await pageSaves("place", [{ ...ASKED, mentions: moved }]);
    expect(stored("place").messages[0].mentions).toEqual(moved);
  });

  it("another question under the same id has its own names", async () => {
    // red-first-pin: has its own names
    await pageSaves("own", [named("poll")]);
    await pageSaves("own", [{ ...ASKED, content: "and then?", mentions: [] }]);
    expect(stored("own").messages[0].mentions).toEqual([]);
  });

  it("marks each of several assistants for itself", async () => {
    // red-first-expect: to deeply equal
    const mentions = ["poll", "webhook", "webhook", "in the chat", "not to be seen"].map((assistantUserId) => ({ handle: "x", assistantUserId, offset: 0, length: 0 }));
    await pageSaves("several", [{ ...ASKED, mentions, askedBy: Object.fromEntries(mentions.map((name) => [name.assistantUserId, "u"])), mentionState: { webhook: "handled", "not to be seen": "pending", "not named": "pending" } }]);
    expect(stored("several").messages[0].mentionState).toEqual({ poll: "pending", webhook: "handled" });
  });

  it.each([
    ["an assistant's message", { role: "assistant" }], ["a message without a text", { content: "" }], ["names that are no list", { mentions: "poll" }],
    ["a name that is none", { mentions: [null, {}, { assistantUserId: 1 }] }],
  ])("marks nobody on %s", async (what, over) => {
    // red-first-expect: to be undefined
    await pageSaves(what, [{ ...read("poll", "pending"), ...over }]);
    expect(stored(what).messages[0].mentionState).toBeUndefined();
  });

  it.each([["a list", ["handled"]], ["a text", "handled"], ["null", null]])("a mark that is %s is none", async (what, mentionState) => {
    // red-first-expect: to be undefined
    await pageSaves(`mark ${what}`, [{ ...ASKED, mentionState }]);
    expect(stored(`mark ${what}`).messages[0].mentionState).toBeUndefined();
  });

  it("saves the chat and marks nobody when it cannot be read whom the person may see, and the next save marks", async () => {
    // red-first-expect: to be
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    registry.mockRejectedValueOnce(new Error("no connection"));
    await pageSaves("unread", [HELLO, named("poll")]);
    expect([ids("unread"), markOf("unread", "poll")]).toEqual([["u0", "u1"], "none"]);
    await pageSaves("unread", [HELLO, named("poll")]);
    expect(markOf("unread", "poll")).toBe("pending");
    logged.mockRestore();
  });

  it("another question under the same id is marked anew", async () => {
    // red-first-pin: another question under the same id is marked anew
    await pageSaves("anew", [named("poll")]);
    expect(await answerNow("anew", "one", "poll")).toBe(true);
    await pageSaves("anew", [{ ...named("poll"), content: "and then?" }]);
    expect(markOf("anew", "poll")).toBe("pending");
  });

  it("who takes part only grows, by those that the person may see", async () => {
    // red-first-expect: to deeply equal
    const saves = (taggedAssistantUserIds: string[]) => pageSaves("part", [HELLO], { taggedAssistantUserIds });
    await saves(["poll"]);
    await saves(["not to be seen", "webhook"]);
    await saves([]);
    expect(stored("part").taggedAssistantUserIds).toEqual(["poll", "webhook"]);
  });
});
