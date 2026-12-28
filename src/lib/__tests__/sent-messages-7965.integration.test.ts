/**
 * cinatra#7965: what a reader sees of the messages that waited and were sent, on a
 * real Postgres.
 *
 * The saves are the statements that a save of the page runs, and the read is the one
 * behind the page. The sent rows and the rows of the answers are written by hand here,
 * as the server writes them.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

type Message = Record<string, unknown>;

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7965s_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;

let db: Client;
let store: typeof import("@/lib/assistant-thread-store");
let waiting: typeof import("@/lib/assistant-waiting-store");

const newConversation = () => `t-${randomUUID()}`;
const asked = (id: string, more: Message = {}): Message => ({ id, role: "user", content: `question ${id}`, ...more });
const said = (id: string, more: Message = {}): Message => ({ id, role: "assistant", content: `answer ${id}`, ...more });

/** A save of the page: all messages that it has, and the ids that the person removed. */
async function save(threadId: string, messages: Message[], more: Message = {}, actorUserId = "u-1"): Promise<void> {
  const thread = { id: threadId, title: "t", createdAt: "2026-12-28T00:00:00.000Z", ownerUserId: "u-1", ...more, messages };
  await db.query("BEGIN");
  for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org-1", actorUserId })) {
    await db.query(q.text, q.values);
  }
  await db.query("COMMIT");
}

/** The server sends messages that waited: one row for each, behind the question before it. */
async function send(threadId: string, after: string | null, ...messages: Message[]): Promise<void> {
  let before = after;
  for (const message of messages) {
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, asked_by_user_id, after_message_id, created_at, updated_at)
       VALUES ($1, $2, 'user', 'completed', $3, 'u-1', $4, clock_timestamp(), clock_timestamp())`,
      [`sent:${threadId.length}:${threadId}:${message.id}`, threadId, JSON.stringify(message), before],
    );
    before = String(message.id);
  }
}

/** The row of an ended answer, as its run leaves it. Without a text it was lost. */
async function answer(threadId: string, id: string, question: string, text: string | null = `answer ${id}`, dataParts: Message[] = []): Promise<void> {
  const content = text === null ? null : JSON.stringify({
    format: "assistant-turn-v1", content: text,
    parts: [{ type: "text", text }], dataParts, dataPartSlots: dataParts.map(() => null),
  });
  await db.query(
    `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, content, message_id, prompt_message_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'assistant', $4, $5, $6, $7, clock_timestamp(), clock_timestamp())`,
    [randomUUID(), threadId, randomUUID(), text === null ? "error" : "completed", content, id, question],
  );
}

const read = (threadId: string) => store.reconstructThreadPayload(threadId);
const shown = (threadId: string): Message[] => (read(threadId)?.messages ?? []) as Message[];
const order = (threadId: string): string => shown(threadId).map((message) => message.id).join(" ");

describe.skipIf(!RUN)("the messages that waited and were sent", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE TABLE "${SCHEMA}"."artifact_refs" (id text PRIMARY KEY, org_id text, artifact_id text,
      representation_revision_id text, digest text, mime text, origin_kind text, referrer_kind text, referrer_id text,
      metadata jsonb, created_by text)`);
    await db.query(`CREATE TABLE "${SCHEMA}"."representation" (id text, org_id text, artifact_id text, resource_id text)`);
    await db.query(`CREATE TABLE "${SCHEMA}"."resource" (id text, org_id text)`);
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    store = await import("@/lib/assistant-thread-store");
    waiting = await import("@/lib/assistant-waiting-store");
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA "${SCHEMA}" CASCADE`);
    await db.end();
  });

  /** One question with its answer from the page, then two groups with theirs, and no
   *  page was open for them. The answer to a group names its last message. */
  async function twoGroups(): Promise<string> {
    const threadId = newConversation();
    await save(threadId, [asked("q1"), said("a1")]);
    await answer(threadId, "a1", "q1");
    await send(threadId, "q1", asked("s1"), asked("s2"));
    await answer(threadId, "a2", "s2");
    await send(threadId, "s2", asked("s3"));
    await answer(threadId, "a3", "s3");
    return threadId;
  }

  it("stand in the conversation with their answers, in the order of the server", async () => {
    const threadId = await twoGroups();
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2 s3 a3");
    expect(shown(threadId)[2]).toEqual(asked("s1"));
  });

  it("stand behind an answer that only the server has", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1")]);
    await answer(threadId, "a1", "q1");
    await send(threadId, "q1", asked("s1"), asked("s2"));
    await answer(threadId, "a2", "s2", "with a card", [{ viewType: "recommendation", ref: "r-1" }]);
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2");
  });

  it("stand where they stood when a page that shows them saves", async () => {
    const threadId = await twoGroups();
    await save(threadId, [...shown(threadId), asked("q4"), said("a4")]);
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2 s3 a3 q4 a4");
    // The message is stored once: in the row of the server.
    const { rows } = await db.query(`SELECT id FROM ${TURNS} WHERE thread_id = $1 AND content->>'id' = 's1'`, [threadId]);
    expect(rows).toEqual([{ id: `sent:${threadId.length}:${threadId}:s1` }]);
  });

  it("stay when a page that does not know them saves", async () => {
    const threadId = await twoGroups();
    await save(threadId, [asked("q1"), said("a1")]);
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2 s3 a3");
    // Also when another page had saved them before, and its answers are gone from the copy.
    await save(threadId, shown(threadId));
    await save(threadId, [asked("q1"), said("a1"), asked("q4")]);
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2 s3 a3 q4");
  });

  it("stand before their answers when a page has only these", async () => {
    const threadId = await twoGroups();
    await save(threadId, [asked("q1"), said("a1"), said("a2"), said("a3")]);
    expect(order(threadId)).toBe("q1 a1 s1 s2 a2 s3 a3");
  });

  it("keep their place when the answer before them was lost, and stand before the next question", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1")]);
    await answer(threadId, "a1", "q1", null);
    await send(threadId, "q1", asked("s1"));
    await save(threadId, [asked("q1"), asked("q2")]);
    await answer(threadId, "a2", "q2");
    expect(order(threadId)).toBe("q1 s1 q2 a2");
  });

  it("keep the place that the page gave them, before an answer that the server does not know", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1"), said("a1")]);
    await send(threadId, "q1", asked("s1", { mentionState: { "outside-1": "pending" } }));
    // An outside assistant answers: it marks the mention and saves the whole conversation.
    const messages = shown(threadId);
    messages[2] = { ...messages[2], mentionState: { "outside-1": "handled" } };
    await save(threadId, [...messages, said("outside", { authorUserId: "outside-1" })]);
    expect(order(threadId)).toBe("q1 a1 s1 outside");
    expect(shown(threadId)[2]).toEqual(asked("s1", { mentionState: { "outside-1": "handled" } }));
    expect(store.scanPendingMentionsForAssistant("outside-1").filter((item) => item.threadId === threadId)).toEqual([]);
  });

  it("take a new place alone and new content alone from a page, and a save without a change writes nothing", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1"), said("a1")]);
    await send(threadId, "q1", asked("s1"));
    await save(threadId, shown(threadId));
    await save(threadId, [asked("q1"), said("a1"), said("b1"), said("b2"), asked("s1")]);
    expect(order(threadId)).toBe("q1 a1 b1 b2 s1");
    const messages = shown(threadId);
    messages[4] = asked("s1", { mentionState: { "outside-1": "handled" } });
    await save(threadId, messages);
    expect(shown(threadId)[4]).toEqual(messages[4]);
    const written = async () => (await db.query(`SELECT updated_at::text FROM ${TURNS} WHERE thread_id = $1 AND id LIKE 'sent:%'`, [threadId])).rows;
    const before = await written();
    await save(threadId, messages);
    expect(await written()).toEqual(before);
  });

  it("do not mix with a message or an answer of another conversation that has the same id", async () => {
    const [threadId, other] = [newConversation(), newConversation()];
    await save(threadId, [asked("q1"), said("a1")]);
    await send(threadId, "q1", asked("s1"));
    await save(other, [asked("q1")]);
    await answer(other, "a1", "s1");
    expect(order(threadId)).toBe("q1 a1 s1");
  });

  it("are shown at the end when the message before them is gone", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1"), said("a1")]);
    await send(threadId, "q1", asked("s1"));
    await answer(threadId, "a2", "s1");
    // Another page edits the first question and does not know that something was sent.
    await save(threadId, [asked("q2"), said("a3")], { removedMessageIds: ["q1", "a1"] });
    expect(order(threadId)).toBe("q2 a3 s1 a2");
  });

  it("stand before their answers also when the message before them is gone", async () => {
    const threadId = newConversation();
    await save(threadId, [asked("q1"), said("a1")]);
    await send(threadId, "q1", asked("s1"), asked("s2"));
    await answer(threadId, "a2", "s2");
    await save(threadId, [asked("q2"), said("a3"), said("a2"), said("a4")], { removedMessageIds: ["q1", "a1"] });
    expect(order(threadId)).toBe("q2 a3 s1 s2 a2 a4");
  });

  it("stand at the start when no question was before them", async () => {
    const threadId = newConversation();
    await save(threadId, [said("hello"), asked("q1")]);
    await send(threadId, null, asked("s1"));
    expect(order(threadId)).toBe("hello s1 q1");
  });

  describe("and that a person removed", () => {
    const team = { ownerUserId: undefined, teamId: "team-1" };
    const people: [string, Message, string][] = [["in an own conversation", {}, "u-1"], ["in a conversation of a team", team, "u-2"]];

    for (const [where, owner, person] of people) {
      it(`stay away with their answers, ${where}`, async () => {
        const threadId = newConversation();
        const before = [asked("q1"), said("a1")];
        await save(threadId, before, owner);
        await send(threadId, "q1", asked("s1"), asked("s2"));
        await answer(threadId, "a2", "s2");
        const old = shown(threadId);
        expect(order(threadId)).toBe("q1 a1 s1 s2 a2");
        await save(threadId, [...before, asked("s1"), asked("q2")], { ...owner, removedMessageIds: ["s2", "a2"] }, person);
        expect(order(threadId)).toBe("q1 a1 s1 q2");
        // An old copy does not bring them back, and the words are gone.
        await save(threadId, old.filter((message) => message.id !== "a2"), owner);
        expect(order(threadId)).toBe("q1 a1 s1");
        const { rows } = await db.query(`SELECT content FROM ${TURNS} WHERE thread_id = $1 AND id LIKE 'sent:%:s2'`, [threadId]);
        expect(rows).toEqual([{ content: null }]);
      });
    }

    it("stay in every other conversation", async () => {
      const [threadId, other] = [newConversation(), newConversation()];
      for (const id of [threadId, other]) {
        await save(id, [asked("q1"), said("a1")]);
        await send(id, "q1", asked("s1"));
      }
      // The other page gave it a place that the server would not give it.
      await save(other, [asked("q1"), said("a1"), asked("q2"), asked("s1")]);
      await save(threadId, [asked("q1"), said("a1")], { removedMessageIds: ["s1"] });
      expect([order(threadId), order(other)]).toEqual(["q1 a1", "q1 a1 q2 s1"]);
    });

    it("stay when the same save still has them", async () => {
      const threadId = newConversation();
      await save(threadId, [asked("q1"), said("a1")]);
      await send(threadId, "q1", asked("s1"));
      // The window on a public site keeps the id of a question that is written anew.
      const anew = asked("s1", { content: "written anew" });
      await save(threadId, [asked("q1"), said("a1"), anew], { removedMessageIds: ["s1"] });
      expect(shown(threadId)[2]).toEqual(anew);
      const { rows } = await db.query(`SELECT id FROM ${TURNS} WHERE thread_id = $1 AND content = $2`, [threadId, JSON.stringify(anew)]);
      expect(rows).toEqual([{ id: `sent:${threadId.length}:${threadId}:s1` }]);
    });
  });

  describe("and that a page had saved before they waited", () => {
    const lane = (threadId: string) => ({ threadId, place: "" });
    const wait = (threadId: string, message: Message) =>
      waiting.addWaitingMessage({
        ...lane(threadId), id: String(message.id), content: message, askedByUserId: "u-1", askedInOrgId: "org-1", assistant: "cinatra", behind: null,
      } as Parameters<typeof waiting.addWaitingMessage>[0]);

    /** A save read "nothing waits" and wrote its copy of `s1` a moment later. */
    const leaveCopy = (threadId: string) => db.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal) VALUES ($1, $2, 'user', 'completed', $3, 2)`,
      [`legacy:${threadId.length}:${threadId}:s1`, threadId, JSON.stringify(asked("s1"))],
    );

    it("are not in the conversation while they wait, and once, in the later place, when they are sent", async () => {
      const threadId = newConversation();
      const old = [asked("q1"), asked("s2")];
      await save(threadId, old);
      expect(await wait(threadId, asked("s2"))).toBe("added");
      expect(order(threadId)).toBe("q1");
      // The page did not take it out of its list and saves again.
      await save(threadId, old);
      expect(order(threadId)).toBe("q1");
      const { rows } = await db.query(`SELECT count(*)::int AS copies FROM ${TURNS} WHERE thread_id = $1`, [threadId]);
      expect(rows).toEqual([{ copies: 1 }]);
      await answer(threadId, "a1", "q1");
      // As the statement that sends it does.
      await db.query(`DELETE FROM "${SCHEMA}"."assistant_waiting_messages" WHERE thread_id = $1`, [threadId]);
      await send(threadId, "q1", asked("s1"), asked("s2"));
      expect(order(threadId)).toBe("q1 a1 s1 s2");
    });

    it("are not in the conversation when a save crosses, also after the person deletes them", async () => {
      const threadId = newConversation();
      await save(threadId, [asked("q1"), said("a1")]);
      await wait(threadId, asked("s1"));
      await leaveCopy(threadId);
      expect(order(threadId)).toBe("q1 a1");
      await waiting.changeWaitingMessage({ ...lane(threadId), id: "s1", page: "p", change: { kind: "delete" } });
      expect(order(threadId)).toBe("q1 a1");
    });

    it("do not hide a message of another conversation that has the same id", async () => {
      const [threadId, other] = [newConversation(), newConversation()];
      await save(other, [asked("q1")]);
      await wait(other, asked("s1"));
      await save(threadId, [asked("q1"), asked("s1")]);
      expect(order(threadId)).toBe("q1 s1");
    });

    it("are deleted without a deadlock when somebody deletes the conversation", async () => {
      const threadId = newConversation();
      await save(threadId, [asked("q1")]);
      await wait(threadId, asked("s1"));
      await leaveCopy(threadId);
      const other = new Client({ connectionString: DB_URL });
      await other.connect();
      try {
        // The delete of a conversation: first its row, then its messages, then what waits.
        await other.query("BEGIN");
        await other.query(`SELECT 1 FROM "${SCHEMA}"."assistant_threads" WHERE id = $1 FOR UPDATE`, [threadId]);
        await other.query(`DELETE FROM ${TURNS} WHERE thread_id = $1`, [threadId]);
        const change = waiting.changeWaitingMessage({ ...lane(threadId), id: "s1", page: "p", change: { kind: "delete" } });
        const isHeld = async () => (await db.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [`%${SCHEMA}%`],
        )).rows.length > 0;
        for (let tries = 0; tries < 200 && !(await isHeld()); tries += 1) await new Promise((done) => setTimeout(done, 10));
        expect(await isHeld()).toBe(true);
        await other.query(`DELETE FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [threadId]);
        await other.query("COMMIT");
        expect(await change).toBe("not-waiting");
      } finally {
        await other.end();
      }
    });

    it("leave a conversation that a person still finds, also when no other message is in it", async () => {
      const threadId = newConversation();
      const listed = () => [
        store.listAssistantThreadIdsWithDurableContent().has(threadId),
        store.listAssistantThreadSummariesForOwnerInOrg("org-1", "u-1").some((thread) => thread.id === threadId),
      ];
      await save(threadId, [asked("s1")]);
      await wait(threadId, asked("s1"));
      expect(read(threadId)).toMatchObject({ id: threadId, title: "t", messages: [] });
      expect(listed()).toEqual([true, true]);
      await waiting.changeWaitingMessage({ ...lane(threadId), id: "s1", page: "p", change: { kind: "delete" } });
      expect(read(threadId)).toBeNull();
      expect(listed()).toEqual([false, false]);
      await send(threadId, null, asked("s2"));
      expect(order(threadId)).toBe("s2");
      expect(listed()).toEqual([true, true]);
    });
  });
});
