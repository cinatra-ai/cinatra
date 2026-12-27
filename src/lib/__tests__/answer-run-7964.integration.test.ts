/**
 * cinatra#7964: the chat endpoint's own road, on a real Postgres and a real Redis.
 *
 * It asks what the page sees when the server owns the answer: one answer at a
 * time, the same answer for the same message, and an answer that ends although
 * its assistant does not obey. Only the assistant is a stand-in.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

type Route = typeof import("@/lib/assistant-runtime/ag-ui-stream-route");
type Producer = Parameters<Route["streamAgUiChatTurn"]>[0]["runProducer"];

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964d_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;

let db: Client;
let route: Route;

async function conversation(scalars: Record<string, unknown> = {}): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO ${THREADS} (id, owner_user_id, scalars) VALUES ($1, 'u-1', $2)`, [id, JSON.stringify(scalars)]);
  return id;
}

/** One question of the page. `messageId` undefined: a page from before this change. */
function ask(threadId: string, runProducer: Producer, messageId?: string, signal?: AbortSignal): Promise<Response> {
  return route.streamAgUiChatTurn({
    request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal }),
    threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
    container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
    runProducer,
    ...(messageId ? { answer: { messageId, promptMessageId: "p-1" } } : {}),
  } as Parameters<Route["streamAgUiChatTurn"]>[0]);
}

/** An assistant that says something, and ends when the test says so. */
function held(text: string) {
  let release = (): void => {};
  const until = new Promise<void>((resolve) => { release = resolve; });
  let asked = 0;
  const producer: Producer = async (send) => {
    asked += 1;
    send("text", { content: text });
    await until;
    send("done", {});
  };
  return { producer, release, asked: () => asked };
}

const turns = async (threadId: string) =>
  (await db.query(
    `SELECT run_id, status, end_reason, content->>'content' AS text FROM ${TURNS} WHERE thread_id = $1 ORDER BY created_at, id`,
    [threadId],
  )).rows;

describe.skipIf(!RUN)("the chat endpoint, with an answer that the server owns", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    // The settings, which the runtime reads while it loads.
    await db.query(`CREATE TABLE "${SCHEMA}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    route = await import("@/lib/assistant-runtime/ag-ui-stream-route");
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("refuses a second question while an answer runs, names that answer, and takes the next one after it", async () => {
    const threadId = await conversation();
    const first = held("The first answer");
    const second = held("The second answer");
    const one = await ask(threadId, first.producer, "m-1");
    const two = await ask(threadId, second.producer, "m-2");
    expect(two.status).toBe(409);
    expect(await two.json()).toMatchObject({ code: "answer-running", runId: (await turns(threadId))[0].run_id });
    expect(second.asked()).toBe(0);

    first.release();
    expect(await one.text()).toContain("The first answer");
    second.release();
    const three = await ask(threadId, second.producer, "m-2");
    expect(await three.text()).toContain("The second answer");
    expect(await turns(threadId)).toMatchObject([
      { status: "completed", end_reason: "done", text: "The first answer" },
      { status: "completed", end_reason: "done", text: "The second answer" },
    ]);
  });

  it("refuses the second question also for a page that does not name its messages", async () => {
    const threadId = await conversation();
    const first = held("The first answer");
    const one = await ask(threadId, first.producer);
    expect((await ask(threadId, held("no").producer)).status).toBe(409);
    first.release();
    expect(await one.text()).toContain("RUN_FINISHED");
  });

  it("gives the same message one answer, also when it is asked twice", async () => {
    const threadId = await conversation();
    const first = held("Only once");
    const one = await ask(threadId, first.producer, "m-1");
    const again = held("A second time");
    const two = ask(threadId, again.producer, "m-1");
    await delay(200);
    first.release();
    const [a, b] = await Promise.all([one.text(), (await two).text()]);
    expect(a).toContain("Only once");
    expect(b).toBe(a);
    expect(again.asked()).toBe(0);
    expect(await turns(threadId)).toHaveLength(1);
  });

  it("closes the answer of a page that went away, although its assistant does not obey", async () => {
    const threadId = await conversation();
    const page = new AbortController();
    const response = await ask(threadId, async (send) => {
      send("text", { content: "Half an answer" });
      await new Promise(() => {});
    }, "m-1", page.signal);
    const reader = response.body!.getReader();
    await reader.read();
    page.abort();

    // The same message, asked again by the page that came back, waits and is answered.
    const back = held("The whole answer");
    back.release();
    const answer = await ask(threadId, back.producer, "m-1");
    expect(await answer.text()).toContain("The whole answer");
    expect(await turns(threadId)).toMatchObject([
      { status: "error", end_reason: "left", text: "Half an answer" },
      { status: "completed", end_reason: "done", text: "The whole answer" },
    ]);
  });

  it("shows an error, and no second answer, when the server stood still and its answer was closed", async () => {
    const threadId = await conversation();
    const obeys: Producer = async (send, signal) => {
      send("text", { content: "Before the pause" });
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      send("text", { content: "Too late" });
    };
    const one = await ask(threadId, obeys, "m-1");
    // As after a pause that was longer than the lease: another message comes first.
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = now() - interval '1 second' WHERE thread_id = $1`, [threadId]);
    const second = held("The second answer");
    const two = await ask(threadId, second.producer, "m-2");
    const seen = await one.text();
    expect(seen).toContain("RUN_ERROR");
    expect(seen).not.toContain("RUN_FINISHED");
    second.release();
    expect(await two.text()).toContain("The second answer");
    expect(await turns(threadId)).toMatchObject([
      { status: "error", end_reason: "lost", text: null },
      { status: "completed", end_reason: "done", text: "The second answer" },
    ]);
  });

  it("answers 404 when the conversation was deleted while the question waited", async () => {
    const threadId = await conversation();
    const page = new AbortController();
    await ask(threadId, held("The first answer").producer, "m-1", page.signal);
    const waiting = ask(threadId, held("no").producer, "m-2");
    await delay(50);
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    expect((await waiting).status).toBe(404);
    page.abort();
  });

  it("lets several assistants answer at the same time, also for a page that does not say so", async () => {
    const threadId = await conversation({ slackMode: true });
    const one = held("From the first assistant");
    const two = held("From the second assistant");
    const answers = [await ask(threadId, one.producer), await ask(threadId, two.producer, "m-2")];
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    one.release();
    two.release();
    expect(await answers[0]!.text()).toContain("From the first assistant");
    expect(await answers[1]!.text()).toContain("From the second assistant");
  });
});
