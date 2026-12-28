/**
 * cinatra#7964: what a page shows after a reload, on a real Postgres and a real Redis.
 *
 * The answers go the road of the chat endpoint, the saves are the statements that a
 * save of the page runs, and the read is the one behind the page. Only the assistant
 * is a stand-in.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

type Route = typeof import("@/lib/assistant-runtime/ag-ui-stream-route");
type Producer = Parameters<Route["streamAgUiChatTurn"]>[0]["runProducer"];
type Message = Record<string, unknown>;

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964r_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;

let db: Client;
let route: Route;
let store: typeof import("@/lib/assistant-thread-store");
let answers: typeof import("@/lib/assistant-answer-store");

const question = (id: string): Message => ({ id, role: "user", content: `question ${id}` });
const said = (id: string, content: string, more: Message = {}): Message => ({ id, role: "assistant", content, ...more });

/** A save of the page: all messages that it has, and the ids that the person removed. */
async function save(threadId: string, messages: Message[], more: Message = {}, actorUserId = "u-1"): Promise<void> {
  const thread = { id: threadId, title: "t", createdAt: "2026-12-28T00:00:00.000Z", ownerUserId: "u-1", ...more, messages };
  await db.query("BEGIN");
  for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: null, actorUserId })) {
    await db.query(q.text, q.values);
  }
  await db.query("COMMIT");
}

const load = (threadId: string) => (store.reconstructThreadPayload(threadId)?.messages ?? []) as Message[];

/** The messages after a reload, without the steps. */
const reload = (threadId: string): Message[] =>
  load(threadId).map((message) => Object.fromEntries(Object.entries(message).filter(([key]) => key !== "parts" && key !== "thoughtGroups")));

/** One question of the page, up to the end of its answer. */
async function ask(threadId: string, messageId: string, promptMessageId: string, runProducer: Producer): Promise<void> {
  const response = await route.streamAgUiChatTurn({
    request: new Request("https://app.test/api/assistants/chat", { method: "POST" }),
    threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
    container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
    runProducer, answer: { messageId, promptMessageId },
  } as Parameters<Route["streamAgUiChatTurn"]>[0]);
  await response.text();
}
const says = (...texts: string[]): Producer => async (send) => {
  for (const content of texts) send("text", { content });
  send("done", {});
};

describe.skipIf(!RUN)("a reload of the conversation", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE TABLE "${SCHEMA}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    route = await import("@/lib/assistant-runtime/ag-ui-stream-route");
    store = await import("@/lib/assistant-thread-store");
    answers = await import("@/lib/assistant-answer-store");
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("shows an answer in plain text that ended while no page was open", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1"), said("a1", "one"), question("q2")]);
    // The page closed: nobody reads the answer to its end, and nobody saves it.
    const left = new AbortController();
    let goOn = (): void => {};
    const closed = new Promise<void>((resolve) => { goOn = resolve; });
    const response = await route.streamAgUiChatTurn({
      request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal: left.signal }),
      threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
      container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
      runProducer: async (send) => {
        send("text", { content: "The first " });
        await closed;
        send("text", { content: "and the second." });
        send("done", {});
      },
      answer: { messageId: "a2", promptMessageId: "q2" },
    } as Parameters<Route["streamAgUiChatTurn"]>[0]);
    const reader = response.body!.getReader();
    await reader.read();
    left.abort();
    await reader.cancel().catch(() => {});
    expect(reload(threadId)).toEqual([question("q1"), said("a1", "one"), question("q2")]);
    goOn();
    await vi.waitFor(() => expect(reload(threadId)).toHaveLength(4), 5_000);
    expect(reload(threadId)).toEqual([question("q1"), said("a1", "one"), question("q2"), said("a2", "The first and the second.")]);

    // The next page that saves writes it down with the others: it is there once.
    await save(threadId, load(threadId));
    expect(reload(threadId).map((message) => message.id)).toEqual(["q1", "a1", "q2", "a2"]);
  });

  it("gives a page that lost its connection the rest of the answer", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1")]);
    await ask(threadId, "a1", "q1", says("The first ", "and the second."));
    for (const seen of ["The first ", "The first and the second."]) {
      await save(threadId, [question("q1"), said("a1", seen, { error: "The connection was lost." })]);
      expect(reload(threadId)).toEqual([question("q1"), said("a1", "The first and the second.")]);
    }
  });

  it("puts a card that the page did not get into the same answer", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1")]);
    await ask(threadId, "a1", "q1", async (send) => {
      send("text", { content: "Here is the review." });
      send("tool_call", { id: "call-1", name: "artifact_review_gate_render", serverLabel: "cinatra" });
      send("tool_result", {
        id: "call-1", name: "artifact_review_gate_render", serverLabel: "cinatra",
        result: JSON.stringify({ $cinatraLifecycleView: 1, viewType: "artifact_review_gate", ref: "gate-1" }),
      });
      send("done", {});
    });
    expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1"]);
    for (const seen of ["Here is", "Here is the review.", "Other words"]) {
      await save(threadId, [question("q1"), said("a1", seen)]);
      expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1"]);
      expect(JSON.stringify(load(threadId)[1])).toContain("gate-1");
    }
  });

  it("puts an answer with a card behind its question, also when the question was saved after it had begun", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1"), said("a1", "one")]);
    await ask(threadId, "a2", "q2", async (send) => {
      send("tool_call", { id: "call-1", name: "agent_run", serverLabel: "cinatra" });
      send("tool_result", { id: "call-1", name: "agent_run", serverLabel: "cinatra", result: JSON.stringify({ runId: "agent-1" }) });
      send("done", {});
    });
    await save(threadId, [question("q1"), said("a1", "one"), question("q2"), question("q3")]);
    expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1", "q2", "a2", "q3"]);
    expect(JSON.stringify(load(threadId)[3])).toContain("agent-1");
  });

  it("where several assistants answer, puts an answer with a card behind the answers of the others", async () => {
    const threadId = `t-${randomUUID()}`;
    const messages = [question("q1"), said("b1", "from the other one", { authorUserId: "other" }), question("q2")];
    await save(threadId, messages, { slackMode: true });
    await ask(threadId, "a1", "q1", async (send) => {
      send("tool_call", { id: "call-1", name: "agent_run", serverLabel: "cinatra" });
      send("tool_result", { id: "call-1", name: "agent_run", serverLabel: "cinatra", result: JSON.stringify({ runId: "agent-1" }) });
      send("done", {});
    });
    expect(load(threadId).map((message) => message.id)).toEqual(["q1", "b1", "a1", "q2"]);
  });

  it("shows why an answer broke off", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1")]);
    await ask(threadId, "a1", "q1", async (send) => { send("error", { message: "The provider refused." }); });
    expect(reload(threadId)).toEqual([question("q1"), said("a1", "", { error: "The provider refused." })]);
  });

  it("keeps what the person saw after Stop", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1")]);
    await ask(threadId, "a1", "q1", async (send) => {
      send("text", { content: "The first and the second." });
      await answers.requestAnswerStop({ threadId, answer: "a1" });
      send("done", {});
    });
    await save(threadId, [question("q1"), said("a1", "The first")]);
    expect(reload(threadId)).toEqual([question("q1"), said("a1", "The first")]);
  });

  it.each([
    ["a conversation of one person", {}, true],
    // There a save can come from several people, so none of them marks a row: as before.
    ["a conversation of a team", { ownerUserId: null, teamId: "team-1" }, false],
  ])("does not bring back an answer that a person removed: %s", async (_name, owner, marked) => {
    const threadId = `t-${randomUUID()}`;
    const kept = [question("q1"), said("a1", "one")];
    await save(threadId, [...kept, question("q2")], owner);
    await ask(threadId, "a1", "q1", says("one"));
    await ask(threadId, "a2", "q2", says("two"));
    // A save that still has the answer cannot remove it.
    await save(threadId, [...kept, question("q2"), said("a2", "tw")], { ...owner, removedMessageIds: ["a2"] });
    expect(reload(threadId).at(-1)).toEqual(said("a2", "two"));
    // The edit of the second question.
    await save(threadId, [...kept, question("q2-new")], { ...owner, removedMessageIds: ["q2", "a2"] });
    expect(reload(threadId)).toEqual([...kept, question("q2-new")]);
    const { rows } = await db.query(
      `SELECT message_id, superseded_at IS NOT NULL AS removed FROM ${TURNS} WHERE thread_id = $1 AND message_id IS NOT NULL ORDER BY message_id`,
      [threadId],
    );
    expect(rows).toEqual([{ message_id: "a1", removed: false }, { message_id: "a2", removed: marked }]);
  });

  it("does not bring back an answer that was removed while it still ran, and lets nobody else remove one", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1"), question("q2")]);
    const marked = async () => (await db.query(
      `SELECT message_id, superseded_at IS NOT NULL AS removed FROM ${TURNS} WHERE thread_id = $1 AND message_id IS NOT NULL ORDER BY message_id`,
      [threadId],
    )).rows.filter((row) => row.removed).map((row) => row.message_id);
    await ask(threadId, "a1", "q1", async (send) => {
      send("text", { content: "one" });
      await save(threadId, [question("q1"), question("q2")], { removedMessageIds: ["a1"] }, "u-2");
      expect(await marked()).toEqual([]);
      await save(threadId, [question("q1"), question("q2")], { removedMessageIds: ["a1"] });
      expect(await marked()).toEqual(["a1"]);
      send("done", {});
    });
    expect(reload(threadId)).toEqual([question("q1"), question("q2")]);
  });

  describe("of a message that was asked again", () => {
    const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-1" };
    let second = 0;
    const insert = (threadId: string, id: string, status: string, endReason: string, content: Message | null) => db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, end_reason, content, message_id, prompt_message_id, created_at)
       VALUES ($1, $2, $1, 'assistant', $3, $4, $5, 'a1', 'q1', now() + $6 * interval '1 second')`,
      [
        `${threadId}-${id}`, threadId, status, endReason,
        content && JSON.stringify({ format: "assistant-turn-v1", role: "assistant", parts: [], ...content }), (second += 1),
      ],
    );

    it("shows the complete answer once, and keeps the card of the other one", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")]);
      // The pages of two answers went away.
      await insert(threadId, "first", "completed", "left", { content: "one", parts: [{ type: "tool_call", id: "call-1", name: "show" }], dataParts: [card] });
      await insert(threadId, "second", "completed", "done", { content: "two" });
      await insert(threadId, "broken", "error", "left", { content: "thr", error: { message: "It broke." } });
      const shown = [question("q1"), said(`${threadId}-first`, "one", { dataParts: [card] }), said("a1", "two")];
      expect(reload(threadId)).toEqual(shown);
      await save(threadId, load(threadId));
      expect(reload(threadId)).toEqual(shown);
    });

    it("shows the broken answer when the only other one was lost with its server", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")]);
      await insert(threadId, "broken", "error", "left", { content: "Half", error: { message: "It broke." } });
      await insert(threadId, "lost", "error", "lost", null);
      expect(reload(threadId)).toEqual([question("q1"), said("a1", "Half", { error: "It broke." })]);
    });
  });

  describe("of a question that was written anew and kept its id, as in the window", () => {
    const starts = (agentId: string): Producer => async (send) => {
      send("text", { content: `I start ${agentId}.` });
      send("tool_call", { id: `call-${agentId}`, name: "agent_run", serverLabel: "cinatra" });
      send("tool_result", { id: `call-${agentId}`, name: "agent_run", serverLabel: "cinatra", result: JSON.stringify({ runId: agentId }) });
      send("done", {});
    };
    const breaks: Producer = async (send) => { send("error", { message: "It broke." }); };

    it.each([
      ["a text", says("Answer about A")],
      ["a card", starts("agent-a")],
      ["an error", breaks],
    ])("shows the answer to the new text, and never the one to the old text: %s", async (_name, first) => {
      const threadId = `t-${randomUUID()}`;
      const asked = { ...question("q1"), content: "Price of A?" };
      const anew = { ...question("q1"), content: "Price of B?" };
      await save(threadId, [asked]);
      await ask(threadId, "a1", "q1", first);
      await save(threadId, [anew]);
      await ask(threadId, "a2", "q1", async (send) => {
        // No page read either of them. The first answer has ended, the second one runs.
        expect(reload(threadId)).toEqual([anew]);
        send("text", { content: "Answer about B" });
        send("done", {});
      });
      expect(reload(threadId)).toEqual([anew, said("a2", "Answer about B")]);
      await save(threadId, load(threadId));
      expect(reload(threadId)).toEqual([anew, said("a2", "Answer about B")]);
    });

    it("keeps an answer that the page saved, with the agent that it did not hear of", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")]);
      await ask(threadId, "a1", "q1", starts("agent-a"));
      await save(threadId, [question("q1"), said("a1", "I start agent-a.")]);
      await ask(threadId, "a2", "q1", says("Once more"));
      expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1"]);
      expect(load(threadId)[1]).toMatchObject({ content: "I start agent-a.", parts: expect.arrayContaining([expect.objectContaining({ kind: "tool_call", runId: "agent-a" })]) });
    });

    it("shows the answer of each assistant to one question, when no page saved any of them", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")], { slackMode: true });
      for (const [id, who, seconds] of [["a1", "writer", 0], ["a2", "reader", 1], ["a3", "writer", 2]] as const) {
        await db.query(
          `INSERT INTO ${TURNS} (id, thread_id, run_id, assistant_user_id, role, status, end_reason, content, message_id, prompt_message_id, created_at)
           VALUES ($1, $2, $1, $3, 'assistant', 'completed', 'done', $4, $5, 'q1', now() + $6 * interval '1 second')`,
          [`${threadId}-${id}`, threadId, who, JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: `${who} ${id}`, parts: [] }), id, seconds],
        );
      }
      expect(reload(threadId).map((message) => message.content)).toEqual(["question q1", "reader a2", "writer a3"]);
    });

    it("keeps the card of an answer from before this change, which names no question", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")]);
      const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-1" };
      await db.query(
        `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, content) VALUES ($1, $2, $1, 'assistant', 'completed', $3)`,
        [`${threadId}-old`, threadId, JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "one", parts: [], dataParts: [card] })],
      );
      expect(reload(threadId)).toEqual([question("q1"), said(`${threadId}-old`, "one", { dataParts: [card] })]);
    });
  });

  describe("after an edit by a page that never saw the answer", () => {
    const withCard: Producer = async (send) => {
      send("tool_call", { id: "call-1", name: "agent_run", serverLabel: "cinatra" });
      send("tool_result", { id: "call-1", name: "agent_run", serverLabel: "cinatra", result: JSON.stringify({ runId: "agent-1" }) });
      send("done", {});
    };

    it("does not bring back the card of the removed question, also when it was removed during its answer", async () => {
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")]);
      await ask(threadId, "a1", "q1", withCard);
      await save(threadId, [question("q1"), question("q2")]);
      await ask(threadId, "a2", "q2", async (...how) => {
        // The page names only the question: it does not know that there is an answer.
        await save(threadId, [question("q1"), question("q2-new")], { removedMessageIds: ["q2"] });
        await withCard(...how);
      });
      expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1", "q2-new"]);
      // A save that still has the question removes nothing.
      await save(threadId, [question("q1"), question("q2-new")], { removedMessageIds: ["q1"] });
      expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1", "q2-new"]);
    });

    it("shows the answer of the question before it, also where the card comes back: in a team", async () => {
      const team = { ownerUserId: null, teamId: "team-1" };
      const threadId = `t-${randomUUID()}`;
      await save(threadId, [question("q1")], team);
      await ask(threadId, "a1", "q1", says("one"));
      await save(threadId, [question("q1"), question("q2")], team);
      await ask(threadId, "a2", "q2", withCard);
      await save(threadId, [question("q1"), question("q2-new")], { ...team, removedMessageIds: ["q2"] });
      expect(load(threadId).map((message) => message.id)).toEqual(["q1", "a1", "a2", "q2-new"]);
    });
  });

  it("reads each row of a long conversation a few times, and not once for each other row", async () => {
    const threadId = `t-${randomUUID()}`;
    const COUNT = 3_000;
    await save(threadId, [question("q0")]);
    // Every third answer has no copy of a page, and every fifth lost its server.
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, end_reason, content, message_id, prompt_message_id)
       SELECT $1 || n, $1, $1 || n, 'assistant', 'completed', CASE WHEN n % 5 = 0 THEN 'lost' ELSE 'done' END, $2, 'a' || n, 'q' || n
         FROM generate_series(1, ${COUNT}) n`,
      [threadId, JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "x", parts: [] })],
    );
    const { newestAnswerSql, storedAnswerColumns, storedAnswerRowsSql, pageCopyPrefix } = await import("@/lib/assistant-answer-read");
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal)
       SELECT $2 || 'a' || n, $1, 'assistant', 'completed', '{"content":"x"}', n FROM generate_series(1, ${COUNT}) n WHERE n % 3 > 0`,
      [threadId, pageCopyPrefix(threadId)],
    );
    await db.query(`ANALYZE ${TURNS}`);
    const { rows } = await db.query(
      `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT ${storedAnswerColumns(TURNS)} FROM ${TURNS}
        WHERE thread_id = $1 AND run_id IS NOT NULL AND ${newestAnswerSql(TURNS)} AND ${storedAnswerRowsSql(TURNS)}`,
      [threadId, pageCopyPrefix(threadId)],
    );
    type Node = Record<string, unknown> & { Plans?: Node[] };
    const seen = (node: Node): number =>
      (Number(node["Actual Rows"]) + Number(node["Rows Removed by Filter"] ?? 0) + Number(node["Rows Removed by Join Filter"] ?? 0))
        * Number(node["Actual Loops"]) + (node.Plans ?? []).reduce((sum, plan) => sum + seen(plan), 0);
    expect(seen(rows[0]["QUERY PLAN"][0].Plan)).toBeLessThan(30 * COUNT);
  });

  it("reads from the database only the answers that the page does not have", async () => {
    const threadId = `t-${randomUUID()}`;
    await save(threadId, [question("q1")]);
    await ask(threadId, "a1", "q1", says("one"));
    const { storedAnswerRowsSql, pageCopyPrefix } = await import("@/lib/assistant-answer-read");
    const read = async () => (await db.query(
      `SELECT message_id FROM ${TURNS} WHERE thread_id = $1 AND ${storedAnswerRowsSql(TURNS)}`, [threadId, pageCopyPrefix(threadId)],
    )).rows.map((row) => row.message_id);
    expect(await read()).toEqual(["a1"]);
    await save(threadId, [question("q1"), said("a1", "one")]);
    expect(await read()).toEqual([]);
  });
});
