// A save of the page and the answer of an outside assistant (cinatra#7877), on a
// real Postgres. The assistant answers while the page writes a reply, so the copy
// that the page saves afterwards lacks the answer.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Client } from "pg";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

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

/** The server's side of the page's question "who answers?": the person, and whom they may see. */
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "u" }, session: { activeOrganizationId: "org" } }),
  isPlatformAdmin: () => false,
}));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: async () => {
    const acme = { handle: "acme", assistantUserId: "outside-assistant", packageName: "@test/acme" };
    return {
      resolver: { byPackageRef: async () => null, byHandle: async (handle: string) => (handle === "acme" ? acme : null) },
      deliveryFor: () => "mcp-poll",
      handleById: new Map([[acme.assistantUserId, acme.handle]]),
      cinatraHostId: "id-host",
    };
  },
}));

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

/** A chat whose messages have these marks already. No save writes one, so they go in by hand. */
async function saveMarked(thread: Thread): Promise<void> {
  await save(thread);
  for (const { id, mentionState } of thread.messages) {
    if (mentionState === undefined) continue;
    await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET content = content || jsonb_build_object('mentionState', $2::jsonb) WHERE id = $1`,
      [inheritance.buildLegacyMirrorTurnId(thread.id, id), JSON.stringify(mentionState)]);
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
const answerElsewhere = (threadId: string, text: string, assistantUserId = OTHER) =>
  elsewhere(() => void answerNow(threadId, text, assistantUserId));
async function elsewhere(run: () => void): Promise<boolean> {
  h.taken = [];
  run();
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
async function untilWaiting(count: number, by = admin): Promise<void> {
  await expect.poll(async () => (await by.query(
    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'", [SCHEMA],
  )).rowCount, { timeout: 20_000 }).toBe(count);
}

/** The page stored the marked message, and the outside assistant answered it. */
async function answered(id: string, before: Message[] = []): Promise<Message> {
  await saveMarked(chat(id, [...before, question("pending")]));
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
    await saveMarked(chat("reused", [{ ...reply, id: "u1" }]));
    await saveMarked(chat("reused", [question("pending")]));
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
      expect(stored(id).messages).toEqual([{ ...said, mentionState: undefined }]);
      expect(offered()).toBe(0);
      await saveMarked(chat(id, [question("pending")]));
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
      await saveMarked(chat(id, [asks("u0", content), asks("u1", "what is new?")]));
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
    expect(stored("reworded").messages).toEqual([{ ...other, mentionState: undefined }]);
    await saveMarked(chat("reworded", [other]));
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

  // Whatever a save brings as a mark, and whatever is stored as one: the stored one stays, and a save adds none.
  it.each([null, "text", [{ [OTHER]: "handled" }], { [OTHER]: ["handled"] }, { [OTHER]: "handled" }, { [OTHER]: "pending" }])(
    "stores a chat with its message, and never the mark that the save brings: %j", async (mark) => {
      const id = `mark-${JSON.stringify(mark)}`;
      const brings = { ...question("pending"), mentionState: mark };
      for (const messages of [[brings], [brings, reply], [brings]]) {
        await save(chat(id, messages));
        expect(stored(id).messages[0]).toEqual({ ...question("pending"), mentionState: undefined });
      }
      for (const has of ["pending", "handled"]) {
        await saveMarked(chat(id, [question(has)]));
        await save(chat(id, [{ ...brings }]));
        expect(stored(id).messages).toEqual([question(has)]);
      }
      await saveMarked(chat(id, [brings]));
      await save(chat(id, [question("pending")]));
      expect(stored(id).messages).toEqual([brings]);
    });

  it("a save adds no assistant to the marks of a message", async () => {
    await answered("marks");
    await save(chat("marks", [{ ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } }]));
    expect(stored("marks").messages[0].mentionState).toEqual({ [OTHER]: "handled" });
  });

  it.each(["assistant_threads", "assistant_turns"])("stores one of two answers of an assistant at the same moment, held at %s", async (table) => {
    const id = `twice-${table}`;
    await saveMarked(chat(id, [question("pending")]));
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
    await saveMarked(chat("pair", [{ ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } }], { taggedAssistantUserIds: ["first"] }));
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
    await saveMarked(chat("between", [pending]));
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

  it("stores no answer when another question takes the id at the same moment", async () => {
    await saveMarked(chat("swapped", [question("pending")]));
    const next = { ...question("pending"), content: "and what is old?" };
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("swapped", [next]), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerElsewhere("swapped", "to the first");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(false);
    // The other question is stored without a mark: it was not told yet.
    expect(stored("swapped").messages).toEqual([{ ...next, mentionState: undefined }]);
    expect(store.scanPendingMentionsForAssistant(OTHER, { limit: 100 }).filter((item) => item.threadId === "swapped")).toEqual([]);
  });

  it.each([["a list", [OTHER]], ["a state that is no state", { [OTHER]: ["handled"] }], ["a mention that still waits", { [OTHER]: "pending" }]])(
    "removes a reply whose question has %s for a mark", async (name, mentionState) => {
      const asked = { ...question("pending"), mentionState };
      await saveMarked(chat(`mark ${name}`, [asked, { ...reply, authorUserId: OTHER, answerTo: "u1" }]));
      await save(chat(`mark ${name}`, [asked]));
      expect(ids(`mark ${name}`)).toEqual(["u1"]);
    });

  it("stores no answer for a message that a save takes away at the same moment", async () => {
    await saveMarked(chat("taken", [question("pending")]));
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
    await saveMarked(chat(name, before));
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
      await saveMarked(chat(id, [marked]));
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
      await saveMarked(chat(id, said));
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
      await saveMarked(chat(id, [{ ...next, createdAt: "2026-01-01T00:00:00.000Z" }, { ...marked, createdAt: "2026-01-01T00:00:02.000Z" }]));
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
    await saveMarked(chat(id, [asked]));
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
    await saveMarked(chat("removed", [question("pending")]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, created_at, superseded_at) VALUES ('turn-removed', 'removed', 'run-3', 'assistant', 'completed', '2099-01-01T00:00:00.000Z', now())`,
    );
    expect(await answerNow("removed", "one")).toBe(true);
    const { rows } = await admin.query(`SELECT created_at FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'removed' AND content->>'content' = 'one'`);
    expect(rows[0].created_at.getTime()).toBeLessThan(Date.parse("2099-01-01T00:00:00.000Z"));
  });

  it("counts a message that was stored while the answer waited", async () => {
    await saveMarked(chat("order", [question("pending")]));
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
    await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET content = content || $2::jsonb WHERE thread_id = $1`, [name, JSON.stringify({ mentionState: { [OTHER]: "pending" } })]);
    const started = Date.now();
    expect(await store.answerWaitingMention({ threadId: name, messageId: "u1", question: "what is new?", assistantUserId: OTHER, text: "one", orgId: "org-of-the-call" })).toBe(true);
    const { rows } = await admin.query(`SELECT org_id, updated_at FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [name]);
    expect(rows[0].org_id).toBe(expected);
    expect(rows[0].updated_at.getTime()).toBeGreaterThan(started - 60_000);
  });

  it("still removes every other message that a save leaves out", async () => {
    await saveMarked(chat("rest", [question("pending"), reply, { ...reply, id: "o1", authorUserId: "assistant-of-the-chat", answerTo: "u1" }]));
    await save(chat("rest", [question("pending")]));
    expect(ids("rest")).toEqual(["u1"]);
  });

  it("shows an answer with a card once when the page saves it after a save of the stored chat", async () => {
    const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-1" };
    const call = { id: "call-1", name: "artifact_review_gate_render" };
    await saveMarked(chat("card", [question("pending")]));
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

describe.skipIf(!RUN)("an outside assistant is told by the server (real Postgres)", () => {
  const MENTION = { handle: "other", assistantUserId: OTHER, offset: 0, length: 0 };
  // An offer is looked for in every chat: only those of the test at hand are there.
  beforeEach(async () => void (await admin.query(`DELETE FROM "${SCHEMA}"."assistant_threads"`)));
  /** The message as the page stores it: without a mark. */
  const asked: Message = { id: "u1", role: "user", content: "what is new?" };
  const tell = (threadId: string, over: Record<string, unknown> = {}) =>
    store.tellOutsideAssistants({ threadId, ownerUserId: "u", teamId: null, messageId: "u1", question: "what is new?", assistantUserIds: [OTHER], mentions: [MENTION], ...over });
  const offered = (threadId: string, assistantUserId = OTHER) =>
    store.scanPendingMentionsForAssistant(assistantUserId, { limit: 200 }).filter((item) => item.threadId === threadId).length;
  const marks = (threadId: string) => stored(threadId).messages[0].mentionState;
  /** Holds the conversation while both calls go out in processes of their own, and lets them run. */
  async function together(threadId: string, first: () => void, second: () => void) {
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM "${SCHEMA}"."assistant_threads" WHERE id = $1 FOR UPDATE`, [threadId]);
    const calls = Promise.all([elsewhere(first), elsewhere(second)]);
    await untilWaiting(2);
    await other.query("COMMIT");
    return calls;
  }

  /** The chat of a team: it belongs to nobody but the team. */
  const teamChat = (id: string, messages: Message[]) => chat(id, messages, { ownerUserId: undefined, teamId: "team" });
  const TEAM = { ownerUserId: null, teamId: "team" };

  it("tells on a message in the chat of a team, and takes the answer there", async () => {
    // red-first-expect: is not a function
    await save(teamChat("of the team", [asked]));
    expect((await admin.query(`SELECT owner_user_id, team_id FROM "${SCHEMA}"."assistant_threads" WHERE id = 'of the team'`)).rows).toEqual([{ owner_user_id: null, team_id: "team" }]);
    // The chat of a person, or of another team, is not this one.
    for (const no of [{}, { ownerUserId: "u", teamId: "team" }, { ownerUserId: null, teamId: "another" }, { ownerUserId: null }]) {
      expect(tell("of the team", no)).toBe(false);
    }
    expect([marks("of the team"), offered("of the team")]).toEqual([undefined, 0]);
    expect(tell("of the team", TEAM)).toBe(true);
    for (const copy of [asked, question("handled"), { ...asked, mentionState: { second: "pending" } }]) {
      await save(teamChat("of the team", [copy]));
      expect(marks("of the team")).toEqual({ [OTHER]: "pending" });
    }
    expect([offered("of the team"), offered("of the team", "second")]).toEqual([1, 0]);
    expect(await answerNow("of the team", "one")).toBe(true);
    await save(teamChat("of the team", [asked]));
    expect(stored("of the team").messages.map((m) => m.content)).toEqual([asked.content, "one"]);
    expect(offered("of the team")).toBe(0);
  });

  it("the mark stands when the call returns, and stays while the page saves copies that lack it", async () => {
    // red-first-expect: is not a function
    await save(chat("told", [asked], { taggedAssistantUserIds: ["first"] }));
    expect(tell("told")).toBe(true);
    expect(stored("told").taggedAssistantUserIds).toEqual(["first", OTHER]);
    const marked = { ...asked, mentions: [MENTION], mentionState: { [OTHER]: "pending" } };
    for (const step of [() => undefined, () => save(chat("told", [asked])), () => save(chat("told", [asked, reply])), () => saveStored("told")]) {
      await step();
      expect(stored("told").messages[0]).toEqual(marked);
      expect(offered("told")).toBe(1);
    }
    expect(await answerNow("told", "one")).toBe(true);
    // A copy from before the answer does not ask it again.
    for (const copy of [asked, marked]) {
      await save(chat("told", [copy, reply]));
      expect(marks("told")).toEqual({ [OTHER]: "handled" });
      expect(stored("told").messages.map((m) => m.content)).toEqual([asked.content, reply.content, "one"]);
      expect(offered("told")).toBe(0);
    }
  });

  it("the same message told twice, at the same moment or later, has one mark and one entry of each", async () => {
    // red-first-expect: is not a function
    await save(chat("double", [asked]));
    expect(await together("double", () => tell("double"), () => tell("double"))).toEqual([true, true]);
    expect(tell("double")).toBe(true);
    expect(stored("double").messages).toEqual([{ ...asked, mentions: [MENTION], mentionState: { [OTHER]: "pending" } }]);
    expect(stored("double").taggedAssistantUserIds).toEqual([OTHER]);
    expect(offered("double")).toBe(1);
    // With another one beside it: that one is added, nothing is lost.
    const second = { ...MENTION, handle: "second", assistantUserId: "second" };
    expect(tell("double", { assistantUserIds: ["second", OTHER], mentions: [second, MENTION] })).toBe(true);
    expect(stored("double").messages[0]).toMatchObject({ mentions: [MENTION, second], mentionState: { [OTHER]: "pending", second: "pending" } });
    expect(stored("double").taggedAssistantUserIds).toEqual([OTHER, "second"]);
  });

  it("a message that was answered is not offered again when it is told again", async () => {
    // red-first-expect: is not a function
    await save(chat("again", [asked]));
    tell("again");
    expect(await answerNow("again", "one")).toBe(true);
    expect(tell("again")).toBe(true);
    expect(marks("again")).toEqual({ [OTHER]: "handled" });
    expect(offered("again")).toBe(0);
  });

  it.each([
    ["is not stored", { messageId: "u9" }], ["says something else", { question: "what is old?" }], ["says nothing", { question: "" }],
    ["is an assistant's", { messageId: "a1", question: reply.content }], ["is in the chat of another person", { ownerUserId: "v" }], ["is not in the chat of that team", { ownerUserId: null, teamId: "team" }],
  ])("nobody is told, and nothing changes, when the message %s", async (how, over) => {
    // red-first-expect: is not a function
    const id = `untold ${how}`;
    await save(chat(id, [asked, reply]));
    const before = stored(id);
    expect(tell(id, over)).toBe(false);
    expect(stored(id)).toEqual(before);
  });

  it("stores a late answer after Cinatra has answered, and of each assistant that was asked", async () => {
    // red-first-expect: is not a function
    await save(chat("late", [asked]));
    tell("late", { assistantUserIds: [OTHER, "second"] });
    const ofCinatra = { ...reply, content: "reply of Cinatra after the wait" };
    await save(chat("late", [asked, ofCinatra]));
    expect(marks("late")).toEqual({ [OTHER]: "pending", second: "pending" });
    expect(await answerNow("late", "one")).toBe(true);
    await save(chat("late", [asked, ofCinatra]));
    expect(await answerNow("late", "two", "second")).toBe(true);
    expect(await answerNow("late", "again")).toBe(false);
    expect(stored("late").messages.map((m) => m.content)).toEqual([asked.content, ofCinatra.content, "one", "two"]);
    expect(marks("late")).toEqual({ [OTHER]: "handled", second: "handled" });
  });

  it("the mark goes when the answer comes while the message is told once more", async () => {
    // red-first-expect: is not a function
    await save(chat("race", [asked]));
    tell("race");
    expect(await together("race", () => tell("race"), () => void answerNow("race", "one"))).toEqual([true, true]);
    expect(marks("race")).toEqual({ [OTHER]: "handled" });
    expect(stored("race").messages.map((m) => m.content)).toEqual([asked.content, "one"]);
  });

  it("the mark goes with a message that is deleted or edited, and a question about it that comes late tells nobody", async () => {
    // red-first-expect: is not a function
    await save(chat("edited", [asked]));
    tell("edited");
    const next = { id: "u2", role: "user", content: "what is new today?" };
    await save(chat("edited", [next], { removedMessageIds: ["u1"] }));
    expect(stored("edited").messages).toEqual([next]);
    expect([offered("edited"), tell("edited"), await answerNow("edited", "late")]).toEqual([0, false, false]);
    expect(tell("edited", { messageId: "u2", question: next.content })).toBe(true);
    expect(offered("edited")).toBe(1);
    // Another text under the same id is another question: its copy has no mark, and the old one does not stay.
    await save(chat("edited", [{ ...next, content: "never mind" }]));
    expect(stored("edited").messages).toEqual([{ ...next, content: "never mind" }]);
    expect(offered("edited")).toBe(0);
  });

  // A save that the page sent before it knew: it holds the list from before, or none at all.
  it("everyone who takes part stays when an older copy of the chat is saved after the tell", async () => {
    await save(chat("older", [asked], { taggedAssistantUserIds: ["first"], slackMode: true }));
    expect(tell("older")).toBe(true);
    const both = ["first", OTHER];
    for (const older of [{ taggedAssistantUserIds: ["first"] }, { taggedAssistantUserIds: [] }, {}, { taggedAssistantUserIds: [OTHER] }]) {
      await save(chat("older", [asked, reply], older));
      expect(stored("older").taggedAssistantUserIds).toEqual(both);
    }
    // The other states of the page are still the ones of the last save, and a new assistant is added.
    expect(stored("older").slackMode).toBeUndefined();
    await save(chat("older", [asked], { taggedAssistantUserIds: ["third", "first"], slackMode: false }));
    expect(stored("older")).toMatchObject({ taggedAssistantUserIds: [...both, "third"], slackMode: false });
  });

  it("everyone who takes part stays when the older copy is saved at the same moment as the tell", async () => {
    await save(chat("meet", [asked], { taggedAssistantUserIds: ["first"] }));
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("meet", [asked, reply], { taggedAssistantUserIds: ["first"] }), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = elsewhere(() => void tell("meet"));
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(true);
    await save(chat("meet", [asked, reply], { taggedAssistantUserIds: ["first"] }));
    expect(stored("meet").taggedAssistantUserIds).toEqual(["first", OTHER]);
    expect(offered("meet")).toBe(1);
  });

  it("everyone who takes part stays when the older copy waits for the tell", async () => {
    await save(chat("behind", [asked], { taggedAssistantUserIds: ["first"] }));
    const watch = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
    await watch.connect();
    onTestFinished(() => watch.end());
    h.taken = [];
    void tell("behind");
    const [call] = h.taken;
    h.taken = null;
    await other.query("BEGIN");
    for (const q of call.queries) await other.query(q.text, q.values);
    const late = save(chat("behind", [asked, reply], { taggedAssistantUserIds: ["first"] }));
    await untilWaiting(1, watch);
    await other.query("COMMIT");
    await late;
    expect(stored("behind").taggedAssistantUserIds).toEqual(["first", OTHER]);
    expect(offered("behind")).toBe(1);
  });

  // Another page of the same chat has not read the message yet and saves its own copy.
  it("a message that waits stays when an older copy of the chat that lacks it is saved", async () => {
    const [before, later]: Message[] = [{ id: "u0", role: "user", content: "hello" }, { id: "u2", role: "user", content: "and me?" }];
    await save(chat("lacks", [before, asked]));
    expect(tell("lacks", { assistantUserIds: [OTHER, "second"] })).toBe(true);
    expect(await answerNow("lacks", "one", "second")).toBe(true);
    const text = () => stored("lacks").messages.map((m) => m.content);
    await save(chat("lacks", [before, later]));
    expect(text()).toEqual([before.content, later.content, asked.content, "one"]);
    expect([offered("lacks"), offered("lacks", "second")]).toEqual([1, 0]);
    // The page that sent it saves its whole copy: the order is the one of that copy.
    await save(chat("lacks", [before, asked, later]));
    expect(text()).toEqual([before.content, asked.content, later.content, "one"]);
    expect(stored("lacks").messages[1].mentionState).toEqual({ [OTHER]: "pending", second: "handled" });
    expect(await answerNow("lacks", "two")).toBe(true);
    // Answered, it stays as well, with its answers: the next save of the page that sent it asks nobody again.
    await save(chat("lacks", [before]));
    expect(text()).toEqual([before.content, asked.content, "one", "two"]);
    await save(chat("lacks", [before, asked]));
    expect(text()).toEqual([before.content, asked.content, "one", "two"]);
    expect(stored("lacks").messages[1].mentionState).toEqual({ [OTHER]: "handled", second: "handled" });
    // A save that names it as removed takes it away, with its answers.
    await save(chat("lacks", [before], { removedMessageIds: ["u1"] }));
    expect(text()).toEqual([before.content]);
  });

  it("a message that waits goes with its answers when a save names it as removed", async () => {
    await save(chat("lifted", [asked]));
    tell("lifted", { assistantUserIds: [OTHER, "second"] });
    expect(await answerNow("lifted", "one", "second")).toBe(true);
    await save(chat("lifted", [reply], { removedMessageIds: ["u1"] }));
    expect(ids("lifted")).toEqual(["a1"]);
    expect(offered("lifted")).toBe(0);
  });

  // What is stored for an assistant that is asked, and what is there after the tell.
  //   stored                                      | after      | offered
  //   no marks at all, or marks that are no object | "pending"  | yes
  //   no mark, null, or any other value           | "pending"  | yes
  //   "pending"                                   | "pending"  | yes
  //   "handled"                                   | "handled"  | no
  // What is stored for another assistant stays as it is, whatever it is.
  const NO_MARK = [undefined, null, "", "Pending", "waiting", 0, 1, true, false, [], ["pending"], ["handled"], {}, { state: "pending" }];
  it.each([
    ...[undefined, null, "pending", 1, true, [], ["pending"], [{ [OTHER]: "handled" }]].map((marks) => ["the marks", marks, { [OTHER]: "pending" }] as const),
    ...NO_MARK.map((value) => ["its mark", { [OTHER]: value }, { [OTHER]: "pending" }] as const),
    ["its mark", { [OTHER]: "pending" }, { [OTHER]: "pending" }] as const,
    ["its mark", { [OTHER]: "handled" }, { [OTHER]: "handled" }] as const,
    ...[...NO_MARK.slice(1), "pending", "handled"].map((value) => ["the mark of another one", { else: value }, { else: value, [OTHER]: "pending" }] as const),
  ])("an assistant is asked when %s is %j: %j", async (_which, before, after) => {
    // red-first-expect: is not a function
    await saveMarked(chat("state", [{ ...asked, mentionState: before }]));
    expect(tell("state")).toBe(true);
    expect(marks("state")).toEqual(after);
    const waits = after[OTHER] === "pending";
    expect(offered("state")).toBe(waits ? 1 : 0);
    // Told again, it says the same.
    expect(tell("state")).toBe(true);
    expect(marks("state")).toEqual(after);
    expect(await answerNow("state", "one")).toBe(waits);
    expect(offered("state")).toBe(0);
  });

  it("each of several assistants that are asked has its own state", async () => {
    // red-first-expect: is not a function
    const before = { [OTHER]: "handled", second: null, third: "pending", fifth: "odd" };
    await saveMarked(chat("several", [{ ...asked, mentionState: before }]));
    expect(tell("several", { assistantUserIds: [OTHER, "second", "second", "third", "fourth"] })).toBe(true);
    expect(marks("several")).toEqual({ [OTHER]: "handled", second: "pending", third: "pending", fourth: "pending", fifth: "odd" });
    expect(["second", "third", "fourth", "fifth", OTHER].map((id) => offered("several", id))).toEqual([1, 1, 1, 0, 0]);
  });

  // Two pages have the chat open, and the second one saves its older copy, without the message.
  // The first page's saves, its question to the server and the tell are the real ones.
  //   the older copy is saved              | the first page then     | offered
  //   not at all, or after the mark        | -                       | once, at once
  //   after the answer                     | saves the chat          | not again: the answer is kept
  //   between the save and the mark        | saves the chat          | once, after that save
  //   and again before the second mark     | saves the chat twice    | once, after the second
  //   between the save and the mark        | saves without it        | never
  it.each([
    ["not at all", 0, [], 1], ["after the mark", -1, [], 1], ["after the answer", -1, [true], 0],
    ["between the save and the mark", 1, [true], 1], ["there, and before the next mark too", 2, [true, true], 1],
    ["between, and the first page edits the message away", 1, [false, false], 0],
  ] as const)("a message is offered as before when a second page saves its older copy %s", async (when, times, nextSaves, last) => {
    // red-first-expect: to be 1
    const [{ saveChatThreadInOrder }, { tellAfterNextSave }, { resolveMessageRouting }] = await Promise.all([
      import("../../../packages/chat/src/ag-ui-chat-client"), import("../../../packages/chat/src/chat-routing"), import("../../../packages/chat/src/actions"),
    ]);
    const id = `two pages ${when}`;
    const before: Message = { id: "u0", role: "user", content: "hello" };
    const message: Message = { id: "u1", role: "user", content: "@acme what is new?" };
    const olderCopy = () => save(chat(id, [before]));
    let left = times;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      await save(JSON.parse(String(init.body)) as Thread);
      if (left > 0) { left -= 1; await olderCopy(); }
      return new Response("{}");
    });
    try {
      await save(chat(id, [before]));
      await saveChatThreadInOrder(chat(id, [before, message]));
      const ask = () => resolveMessageRouting(message.content, id, undefined, { taggedAssistantUserIds: [], pausedParticipants: [] }, { messageId: message.id });
      tellAfterNextSave(message.id, await ask(), ask);
      const answered = when === "after the answer";
      if (answered) expect(await answerNow(id, "the answer", OTHER, message.content)).toBe(true);
      if (times < 0) await olderCopy();
      expect(offered(id)).toBe(times > 0 || answered ? 0 : 1);
      for (const has of nextSaves) {
        expect(offered(id)).toBe(0);
        await saveChatThreadInOrder(chat(id, has ? [before, message] : [before]));
        await new Promise((done) => setTimeout(done, 100)); // the question that follows the save
      }
      expect(offered(id)).toBe(last);
      expect(ids(id).filter((m) => m === "u1")).toHaveLength(last || answered ? 1 : 0);
      // One more save of the first page asks nothing new.
      if (last || answered) await saveChatThreadInOrder(chat(id, [before, message]));
      await new Promise((done) => setTimeout(done, 100));
      expect(offered(id)).toBe(last);
      expect(stored(id).messages.filter((m) => m.content === "the answer")).toHaveLength(answered ? 1 : 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a mark that is no mark and a list that is no list stand in nobody's way", async () => {
    // red-first-expect: is not a function
    await saveMarked(chat("oddities", [{ ...asked, mentionState: ["x"], mentions: "y" }], { taggedAssistantUserIds: ["z"] }));
    // No save stores such a list, so it goes in by hand; the tell mends it, and a save does too.
    for (const list of ['"z"', '{"z": 1}', "null"]) {
      const spoil = () => admin.query(`UPDATE "${SCHEMA}"."assistant_threads" SET scalars = jsonb_build_object('taggedAssistantUserIds', $1::jsonb) WHERE id = 'oddities'`, [list]);
      await spoil();
      await save(chat("oddities", [asked], { taggedAssistantUserIds: ["first"] }));
      expect(stored("oddities").taggedAssistantUserIds).toEqual(["first"]);
      await spoil();
      expect(tell("oddities")).toBe(true);
      expect(stored("oddities").taggedAssistantUserIds).toEqual([OTHER]);
    }
    await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET content = content || '{"mentionState": ["x"], "mentions": "y"}' WHERE thread_id = 'oddities'`);
    expect(tell("oddities")).toBe(true);
    expect(stored("oddities").messages[0]).toMatchObject({ mentions: [MENTION], mentionState: { [OTHER]: "pending" } });
    expect(stored("oddities").taggedAssistantUserIds).toEqual([OTHER]);
    expect(await answerNow("oddities", "one")).toBe(true);
  });
});
