// A save of the page and the answer of an outside assistant (cinatra#7877), on a
// real Postgres. The assistant answers while the page writes a reply, so the copy
// that the page saves afterwards lacks the answer.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

const CONNECTION = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && CONNECTION.length > 0;
const SCHEMA = `t7877_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

type Message = { id: string; role: string; content: string } & Record<string, unknown>;
type Thread = { id: string; messages: Message[] } & Record<string, unknown>;

let admin: Client;
let store: typeof import("@/lib/assistant-thread-store");
let inheritance: typeof import("@/lib/project-inheritance");
let mention: typeof import("@/lib/assistant-mention-answer");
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
  mention = await import("@/lib/assistant-mention-answer");
}, 60_000);

afterAll(async () => {
  if (!RUN || !admin) return;
  await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await Promise.all([admin.end(), other.end()]);
});

/** The statements that `upsertChatThreadInDatabase` runs. */
async function save(thread: Thread): Promise<void> {
  for (const q of inheritance.buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org" })) {
    await admin.query(q.text, q.values);
  }
}

const stored = (id: string) => store.reconstructThreadPayload(id) as Thread;
const ids = (id: string) => stored(id).messages.map((m) => m.id);
/** A rename rebuilds the stored chat and saves it. */
const rename = (id: string) => save({ ...stored(id), title: "Renamed" });

const OTHER = "outside-assistant";
const question = (state: string): Message => ({ id: "u1", role: "user", content: "what is new?", mentionState: { [OTHER]: state } });
const reply: Message = { id: "a1", role: "assistant", content: "reply of the chat's assistant" };

function chat(id: string, messages: Message[], over: Record<string, unknown> = {}): Thread {
  return { id, title: "T", ownerUserId: "u", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", messages, ...over };
}

const answerNow = (threadId: string, text: string, assistantUserId = OTHER) =>
  mention.answerWaitingMention({ threadId, messageId: "u1", assistantUserId, text, orgId: null });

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
  it("keeps the answer that came during a reply, once, also after a second save and a rename", async () => {
    const { id: answer } = await answered("during");
    const copy = chat("during", [question("pending"), reply]);
    for (const step of [() => save(copy), () => save(copy), () => rename("during")]) {
      await step();
      expect(ids("during")).toEqual(["u1", answer, "a1"]);
      expect(stored("during").messages.find((m) => m.id === "u1")?.mentionState).toEqual({ [OTHER]: "handled" });
    }
  });

  it("does not store it twice when the page has read it", async () => {
    const answer = await answered("read");
    await save(chat("read", [question("handled"), answer, reply]));
    expect(ids("read")).toEqual(["u1", answer.id, "a1"]);
  });

  it("keeps the answer before a message that the person sends before the page has read it", async () => {
    const { id: answer } = await answered("next");
    const next: Message = { id: "u2", role: "user", content: "and then?" };
    await save(chat("next", [question("pending"), next]));
    expect(ids("next")).toEqual(["u1", answer, "u2"]);
    for (const step of [() => save(chat("next", [question("pending"), next, reply])), () => rename("next")]) {
      await step();
      expect(ids("next")).toEqual(["u1", answer, "u2", "a1"]);
    }
  });

  it("removes it when an edit names it, or when its question is gone", async () => {
    const { id: answer } = await answered("named");
    await save(chat("named", [question("handled")], { removedMessageIds: [answer] }));
    expect(ids("named")).toEqual(["u1"]);

    await answered("gone");
    await save(chat("gone", [{ id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("gone")).toEqual(["u2"]);
  });

  it("removes it with its question while another question for the same assistant stays", async () => {
    const earlier: Message = { ...question("handled"), id: "u0" };
    await answered("two", [earlier]);
    await save(chat("two", [earlier, { id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("two")).toEqual(["u0", "u2"]);
  });

  it("still removes a reply that the marked assistant gave in the chat itself", async () => {
    await save(chat("own", [question("pending"), { ...reply, authorUserId: OTHER }]));
    await save(chat("own", [question("pending")]));
    expect(ids("own")).toEqual(["u1"]);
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
    const calls = Promise.all([answerNow(id, "one"), answerNow(id, "two")]);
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
    const calls = Promise.all([answerNow("pair", "one"), answerNow("pair", "two", "second")]);
    await untilWaiting(2);
    await other.query("COMMIT");
    expect(await calls).toEqual([true, true]);
    const { messages, taggedAssistantUserIds } = stored("pair");
    expect(messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "handled" });
    expect(messages.slice(1).map((m) => [m.authorUserId, m.content]).sort()).toEqual([[OTHER, "one"], ["second", "two"]]);
    expect([...(taggedAssistantUserIds as string[])].sort()).toEqual(["first", OTHER, "second"].sort());
  });

  it("stores no answer for a message that a save takes away at the same moment", async () => {
    await save(chat("taken", [question("pending")]));
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("taken", [{ id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerNow("taken", "late");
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
    expect(await mention.answerWaitingMention({ threadId: name, messageId, assistantUserId, text: "late", orgId: null })).toBe(false);
    expect(stored(name)).toMatchObject({ messages: before, updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(stored(name).taggedAssistantUserIds ?? []).toEqual([]);
  });

  it("keeps two answers before a message that the person sends before the page has read them", async () => {
    const marked = { ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } };
    const texts = (id: string) => stored(id).messages.map((m) => m.content);
    await save(chat("both", [marked]));
    expect(await answerNow("both", "one")).toBe(true);
    expect(await answerNow("both", "two", "second")).toBe(true);
    for (const step of [() => save(chat("both", [marked, { id: "u2", role: "user", content: "and then?" }])), () => rename("both")]) {
      await step();
      expect(texts("both")).toEqual(["what is new?", "one", "two", "and then?"]);
    }
  });

  describe("the order that is stored", () => {
    const THREE = { [OTHER]: "pending", second: "pending", third: "pending" };
    const marked: Message = { ...question("pending"), mentionState: THREE };
    const texts = (id: string) => stored(id).messages.map((m) => m.content);
    const next: Message = { id: "u2", role: "user", content: "and then?" };
    /** Two assistants answered, and the chat got another name. */
    const twoAnswers = async (id: string) => {
      await save(chat(id, [marked]));
      expect(await answerNow(id, "one")).toBe(true);
      expect(await answerNow(id, "two", "second")).toBe(true);
      await rename(id);
    };

    it("puts a third answer behind two answers that a rename has saved", async () => {
      await twoAnswers("third");
      expect(await answerNow("third", "three", "third")).toBe(true);
      const order = [marked.content, "one", "two", "three"];
      expect(texts("third")).toEqual(order);
      for (const step of [() => rename("third"), () => save(chat("third", [marked]))]) {
        await step();
        expect(texts("third")).toEqual(order);
      }
      await save(chat("third", [marked, next, reply]));
      expect(texts("third")).toEqual([...order, next.content, reply.content]);
    });

    it("puts a new message behind the answers when the page that sends it has read none, one or both", async () => {
      for (const read of [0, 1, 2]) {
        const id = `new-${read}`;
        await twoAnswers(id);
        const known = stored(id).messages.slice(1, 1 + read);
        for (const added of [[next], [next, reply]]) {
          await save(chat(id, [marked, ...known, ...added]));
          expect(texts(id)).toEqual([marked.content, "one", "two", ...added.map((m) => m.content)]);
        }
        expect(await answerNow(id, "three", "third")).toBe(true);
        await save(chat(id, [marked, ...known, next, reply]));
        expect(texts(id)).toEqual([marked.content, "one", "two", next.content, reply.content, "three"]);
      }
    });

    it("keeps an answer between two messages that are stored, whatever their times say", async () => {
      await twoAnswers("times");
      const early = { createdAt: "2026-01-01T00:00:00.000Z" };
      const late = { createdAt: "2099-01-01T00:00:00.000Z" };
      await save(chat("times", [marked, { ...next, ...late }]));
      const order = [marked.content, "one", "two", next.content];
      expect(texts("times")).toEqual(order);
      await save(chat("times", [marked, { ...next, ...early }, { ...reply, ...early }]));
      expect(texts("times")).toEqual([...order, reply.content]);
    });

    it("puts messages that are older than the answers before them when they are stored after them", async () => {
      await twoAnswers("older");
      const older = ["1", "2"].map((n) => ({ ...reply, id: `a${n}`, content: `reply ${n}`, createdAt: `2026-01-01T00:00:0${n}.000Z` }));
      await save(chat("older", [marked, ...older, next]));
      expect(texts("older")).toEqual([marked.content, "reply 1", "reply 2", "one", "two", next.content]);
    });

    it("keeps the order of two answers whose times are the other way round", async () => {
      await twoAnswers("reversed");
      for (const [text, time] of [["one", "2026-01-01T00:00:09.000Z"], ["two", "2026-01-01T00:00:05.000Z"]]) {
        await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET created_at = $2 WHERE thread_id = 'reversed' AND content->>'content' = $1`, [text, time]);
      }
      await save(chat("reversed", [marked, { ...next, createdAt: "2026-01-01T00:00:07.000Z" }]));
      expect(texts("reversed").filter((text) => text === "one" || text === "two")).toEqual(["one", "two"]);
    });

    it("puts a new message without a time behind the answers, also when their clock runs ahead", async () => {
      await twoAnswers("ahead");
      await admin.query(`UPDATE "${SCHEMA}"."assistant_turns" SET created_at = now() + interval '1 hour' WHERE thread_id = 'ahead' AND role = 'assistant'`);
      await save(chat("ahead", [marked, next]));
      expect(texts("ahead")).toEqual([marked.content, "one", "two", next.content]);
    });

    it("numbers the messages and the answers without a gap", async () => {
      await twoAnswers("numbers");
      await save(chat("numbers", [marked, next]));
      const { rows } = await admin.query(`SELECT ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'numbers' ORDER BY ordinal`);
      expect(rows.map((row) => row.ordinal)).toEqual([0, 1, 2, 3]);
    });
  });

  it("puts the answer after a reply with a card that only the server has stored", async () => {
    await save(chat("late", [{ ...question("pending"), createdAt: "2026-01-01T00:00:00.000Z" }]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, content, created_at) VALUES ('turn-2', 'late', 'run-2', 'assistant', 'completed', $1::jsonb, '2026-01-01T00:00:01.000Z')`,
      [JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "reply", parts: [], dataParts: [{ viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-2" }] })],
    );
    expect(await answerNow("late", "one")).toBe(true);
    expect(stored("late").messages.map((m) => m.content)).toEqual(["what is new?", "reply", "one"]);
  });

  it("counts a message that was stored while the answer waited", async () => {
    await save(chat("order", [question("pending")]));
    await other.query("BEGIN");
    for (const q of inheritance.buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, thread: chat("order", [question("pending"), reply]), explicitMirrorOrgId: null,
    })) await other.query(q.text, q.values);
    const call = answerNow("order", "one");
    await untilWaiting(1);
    await other.query("COMMIT");
    expect(await call).toBe(true);
    expect(stored("order").messages.map((m) => m.content)).toEqual(["what is new?", reply.content, "one"]);
    const { rows } = await admin.query(`SELECT ordinal FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = 'order' ORDER BY ordinal`);
    expect(rows.map((row) => row.ordinal)).toEqual([0, 1, 2]);
  });

  it.each([
    ["no organization and no team", null, {}, "org-of-the-call"],
    ["a team", null, { teamId: "team" }, null],
    ["an organization", "org", {}, "org"],
  ])("gives the organization of the call to a chat with %s only as the save did", async (name, explicitMirrorOrgId, over, expected) => {
    for (const q of inheritance.buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread: chat(name, [question("pending")], over), explicitMirrorOrgId })) {
      await admin.query(q.text, q.values);
    }
    const started = Date.now();
    expect(await mention.answerWaitingMention({ threadId: name, messageId: "u1", assistantUserId: OTHER, text: "one", orgId: "org-of-the-call" })).toBe(true);
    const { rows } = await admin.query(`SELECT org_id, updated_at FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [name]);
    expect(rows[0].org_id).toBe(expected);
    expect(rows[0].updated_at.getTime()).toBeGreaterThan(started - 60_000);
  });

  it("still removes every other message that a save leaves out", async () => {
    await save(chat("rest", [question("pending"), reply, { ...reply, id: "o1", authorUserId: "assistant-of-the-chat", answerTo: "u1" }]));
    await save(chat("rest", [question("pending")]));
    expect(ids("rest")).toEqual(["u1"]);
  });

  it("shows an answer with a card once when the page saves it after a rename", async () => {
    const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-1" };
    const call = { id: "call-1", name: "artifact_review_gate_render" };
    await save(chat("card", [question("pending")]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, content) VALUES ('turn-1', 'card', 'run-1', 'assistant', 'completed', $1::jsonb)`,
      [JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "answer", parts: [{ type: "tool_call", ...call, serverLabel: "cinatra" }], dataParts: [card] })],
    );
    await rename("card");
    expect(ids("card")).toEqual(["u1", "turn-1"]);
    await save(chat("card", [question("pending"), { ...reply, parts: [{ kind: "tool_call", ...call, status: "completed" }], dataParts: [card] }]));
    expect(ids("card")).toEqual(["u1", "a1"]);
  });
});
