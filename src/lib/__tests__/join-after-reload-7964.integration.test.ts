/**
 * cinatra#7964: a page that opens while an answer runs, on a real Postgres and a real Redis.
 *
 * The answer goes the road of the chat endpoint. The page reads the conversation and
 * the log of the run through the handlers behind their addresses. Only the assistant
 * and the sign-in are stand-ins.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Redis from "ioredis";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

let reader = "u-1";
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: reader }, session: {} }),
  isPlatformAdmin: () => false,
}));

type Route = typeof import("@/lib/assistant-runtime/ag-ui-stream-route");
type Producer = Parameters<Route["streamAgUiChatTurn"]>[0]["runProducer"];
type Thread = { messages: Array<{ id: string; content: string }>; runningAnswers?: unknown[] };

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964j_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;

let db: Client;
let redis: Redis;
let route: Route;
let conversations: typeof import("@/lib/assistant-thread-http");
let runs: typeof import("@/app/api/assistants/runs/[runId]/stream/route");

/** A conversation with one stored question. */
async function asked(): Promise<string> {
  const threadId = `t-${randomUUID()}`;
  const thread = {
    id: threadId, title: "t", createdAt: "2026-12-28T00:00:00.000Z", ownerUserId: "u-1",
    messages: [{ id: "q1", role: "user", content: "question q1" }],
  };
  for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: null, actorUserId: "u-1" })) {
    await db.query(q.text, q.values);
  }
  return threadId;
}

/** A page asks, sees the first piece of the answer, and goes away. */
async function askAndLeave(threadId: string, runProducer: Producer, messageId = "a1"): Promise<void> {
  const page = new AbortController();
  const response = await route.streamAgUiChatTurn({
    request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal: page.signal }),
    threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
    container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
    runProducer, answer: { messageId, promptMessageId: "q1" },
  } as Parameters<Route["streamAgUiChatTurn"]>[0]);
  await response.body!.getReader().read();
  page.abort();
}

/** An assistant that says something, and goes on when the test says so. */
function held(first: string, then: string) {
  let release = (): void => {};
  const until = new Promise<void>((resolve) => { release = resolve; });
  const producer: Producer = async (send) => {
    send("text", { content: first });
    await until;
    send("text", { content: then });
    send("done", {});
  };
  return { producer, release };
}

const open = async (threadId: string): Promise<Thread> => (await conversations.handleGetAssistantThreadById(threadId)).json();
const running = async (threadId: string) => (await open(threadId)).runningAnswers ?? [];
const runOf = async (threadId: string): Promise<string> =>
  (await db.query(`SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [threadId])).rows[0].run_id;
const join = (runId: string): Promise<Response> =>
  runs.GET(new Request(`https://app.test/api/assistants/runs/${runId}/stream`), { params: Promise.resolve({ runId }) });
const events = (body: string): Array<{ type: string; delta?: string }> =>
  body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
const text = (body: string): string => events(body).map((event) => event.delta ?? "").join("");

describe.skipIf(!RUN)("a page that opens while an answer runs", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    redis = new Redis(process.env.REDIS_URL!);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE TABLE "${SCHEMA}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    route = await import("@/lib/assistant-runtime/ag-ui-stream-route");
    conversations = await import("@/lib/assistant-thread-http");
    runs = await import("@/app/api/assistants/runs/[runId]/stream/route");
  });
  beforeEach(() => { reader = "u-1"; });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await redis.quit();
    await db.query(`DROP SCHEMA "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("finds the answer, reads it from its first word to its end, and then sees it stored", async () => {
    const threadId = await asked();
    const answer = held("The first ", "and the second.");
    await askAndLeave(threadId, answer.producer);
    const runId = await runOf(threadId);
    expect(await running(threadId)).toEqual([{ runId, messageId: "a1", promptMessageId: "q1", authorUserId: null }]);

    const joined = await join(runId);
    expect(joined.status).toBe(200);
    answer.release();
    const seen = await joined.text();
    expect(text(seen)).toBe("The first and the second.");
    expect(events(seen).at(-1)?.type).toBe("RUN_FINISHED");
    await expect.poll(() => running(threadId)).toEqual([]);
    expect((await open(threadId)).messages.map((message) => message.content)).toEqual(["question q1", "The first and the second."]);
  });

  it("shows neither the answer nor its run to a person who may not read the conversation", async () => {
    const threadId = await asked();
    const answer = held("Not for everybody", "");
    await askAndLeave(threadId, answer.producer);
    const runId = await runOf(threadId);
    reader = "u-2";
    expect((await conversations.handleGetAssistantThreadById(threadId)).status).toBe(404);
    expect((await join(runId)).status).toBe(404);
    answer.release();
  });

  it("does not find an answer that was stopped, removed, or lost its server", async () => {
    for (const change of [
      "stop_requested_at = now()",
      "superseded_at = now()",
      "lease_expires_at = now() - interval '1 second'",
      // Its page went away, and then its server ended half a minute ago.
      "end_reason = 'left', answer_slot = NULL, lease_expires_at = now() + interval '9 minutes 30 seconds'",
      "status = 'completed', end_reason = 'done'",
    ]) {
      const threadId = await asked();
      // Another server gives this answer.
      await db.query(
        `INSERT INTO ${TURNS} (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at)
         VALUES ($1, $2, $1, 'running', 'a1', 'q1', 'conversation', now() + interval '1 minute')`, [`r-${randomUUID()}`, threadId]);
      expect(await running(threadId), change).toHaveLength(1);
      await db.query(`UPDATE ${TURNS} SET ${change} WHERE thread_id = $1 AND run_id IS NOT NULL`, [threadId]);
      expect(await running(threadId), change).toEqual([]);
    }
  });

  it.each([
    ["the page that asked", "closes its connection", false, false],
    ["the page that asked", "is dropped without a signal", false, true],
    ["a page that joined", "closes its connection", true, false],
    ["a page that joined", "is dropped without a signal", true, true],
  ])("gives back the connection of %s when it %s, and the answer goes on", async (_page, _how, joins, dropped) => {
    // Each reader of a log has one connection to Redis, and waits there for the next event.
    const readers = async () => {
      const [channel] = (await redis.pubsub("CHANNELS", `*${runId}*`)) as string[];
      return channel ? Number((await redis.pubsub("NUMSUB", channel))[1]) : 0;
    };
    const threadId = await asked();
    const answer = held("The first ", "and the second.");
    const page = new AbortController();
    const request = (url: string, method = "GET") => new Request(url, { method, signal: page.signal });
    let response = await route.streamAgUiChatTurn({
      request: joins ? new Request("https://app.test/api/assistants/chat", { method: "POST" }) : request("https://app.test/api/assistants/chat", "POST"),
      threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
      container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
      runProducer: answer.producer, answer: { messageId: "a1", promptMessageId: "q1" },
    } as Parameters<Route["streamAgUiChatTurn"]>[0]);
    const runId = await runOf(threadId);
    if (joins) {
      await response.body!.cancel();
      response = await runs.GET(request(`https://app.test/api/assistants/runs/${runId}/stream`), { params: Promise.resolve({ runId }) });
    }
    const reader = response.body!.getReader();
    // Everything that was said is read, so no further event can wake this reader up.
    for (let seen = ""; !seen.includes("The first "); ) seen += new TextDecoder().decode((await reader.read()).value);
    await delay(100);
    await expect.poll(readers).toBe(1);
    if (dropped) await reader.cancel();
    else page.abort();
    await expect.poll(readers, { timeout: 3_000 }).toBe(0);
    expect(await running(threadId)).toHaveLength(1);
    answer.release();
    await expect.poll(() => running(threadId)).toEqual([]);
  });

  it("finds only the newest answer to a message", async () => {
    const threadId = await asked();
    // The first answer to this message was left on an older server, and still runs.
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, end_reason, message_id, prompt_message_id, lease_expires_at, created_at)
       VALUES ('older', $1, 'older', 'running', 'left', 'a1', 'q1', now() + interval '10 minutes', now() - interval '1 minute')`, [threadId]);
    expect(await running(threadId)).toMatchObject([{ runId: "older" }]);
    const newer = held("The newer answer", "");
    await askAndLeave(threadId, newer.producer);
    expect(await running(threadId)).toMatchObject([{ runId: await runOf(threadId), messageId: "a1" }]);
    expect(await runOf(threadId)).not.toBe("older");
    newer.release();
  });

  it("reads a long answer from its first event, and its log has an end time while it runs", async () => {
    const threadId = await asked();
    let release = (): void => {};
    const until = new Promise<void>((resolve) => { release = resolve; });
    const pieces = Array.from({ length: 2_500 }, (_, at) => `${at} `);
    await askAndLeave(threadId, async (send) => {
      for (const content of pieces) send("text", { content });
      await until;
      send("done", {});
    });
    const runId = await runOf(threadId);
    const [log] = await redis.keys(`*${runId}*`);
    expect(log, "the log of the run").toBeTypeOf("string");
    await expect.poll(() => redis.xlen(log!), { timeout: 20_000 }).toBeGreaterThan(2_500);
    const left = await redis.ttl(log!);
    expect(left).toBeGreaterThan(3_000);
    expect(left).toBeLessThanOrEqual(3_600);
    const joined = await join(runId);
    release();
    expect(text(await joined.text())).toBe(pieces.join(""));
  });

  it("finds an answer whose page went away for as long as its server lives", async () => {
    const threadId = await asked();
    const said = held("The first ", "and the second.");
    // It gave up its place, as on a server from before.
    const { readAnswer, startAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const answer = await startAnswer({
      threadId, assistantUserId: null, messageId: "a1", promptMessageId: "q1", several: false, produce: said.producer,
    });
    if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
    const { runId } = answer;
    readAnswer(runId)();
    const state = async () => (await db.query(`SELECT end_reason, status FROM ${TURNS} WHERE run_id = $1`, [runId])).rows[0];
    await expect.poll(state).toEqual({ end_reason: "left", status: "running" });
    // Longer than the time between two renewals.
    await delay(4_000);
    expect(await running(threadId)).toMatchObject([{ runId }]);
    said.release();
  });

  it.each([
    ["with its page", "'conversation', now() + interval '1 second', NULL"],
    ["without its page", "NULL, now() + interval '9 minutes 41 seconds', 'left'"],
  ])("stops to wait for an answer whose server is gone, %s", async (_, state) => {
    const threadId = await asked();
    const runId = `r-${randomUUID()}`;
    const { xaddRunEvent } = await import("@cinatra-ai/a2a");
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at, end_reason)
       VALUES ($1, $2, $1, 'running', 'a1', 'q1', ${state})`, [runId, threadId]);
    await xaddRunEvent(runId, { channel: "ag-ui", type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "Half an answer" });
    const from = Date.now();
    const seen = await (await join(runId)).text();
    expect(text(seen)).toBe("Half an answer");
    expect(events(seen).map((event) => event.type)).toEqual(["TEXT_MESSAGE_CONTENT"]);
    expect(Date.now() - from).toBeLessThan(12_000);
  });
});
