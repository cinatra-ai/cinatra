/**
 * cinatra#7964: the chat endpoint's own road, on a real Postgres and a real Redis.
 *
 * It asks what the page sees when the server owns the answer: one answer at a
 * time, the same answer for the same message, and an answer that ends although
 * its assistant does not obey. Only the assistant is a stand-in.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Redis } from "ioredis";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

type Route = typeof import("@/lib/assistant-runtime/ag-ui-stream-route");
type Producer = Parameters<Route["streamAgUiChatTurn"]>[0]["runProducer"];

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964d_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;

/** Set `keepsTheEnd` and a page reads all events but the last one, as when its connection
 *  to Redis breaks. */
const log = vi.hoisted(() => ({ keepsTheEnd: false }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (original) => {
  const real = await original<typeof import("@cinatra-ai/agent-ui-protocol/server")>();
  return {
    ...real,
    async *subscribeToAgUiEventsWithId(...[runId, options]: Parameters<typeof real.subscribeToAgUiEventsWithId>) {
      for await (const entry of real.subscribeToAgUiEventsWithId(runId, options)) {
        if (log.keepsTheEnd && entry.event.type === "RUN_FINISHED") {
          await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }));
          return;
        }
        yield entry;
      }
    },
  };
});

let db: Client;
let route: Route;
/** The same code, loaded a second time: it knows nothing of what the first one runs. */
let otherServer: Route;

async function conversation(scalars: Record<string, unknown> = {}): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO ${THREADS} (id, owner_user_id, scalars) VALUES ($1, 'u-1', $2)`, [id, JSON.stringify(scalars)]);
  return id;
}

/** Each answer has a question of its own: "p-1" for "m-1". */
const questionOf = (messageId: string) => messageId.replace("m-", "p-");

/** One question of the page. `messageId` undefined: a request that names no message. */
function ask(threadId: string, runProducer: Producer, messageId?: string, signal?: AbortSignal, window = false, at = route): Promise<Response> {
  return at.streamAgUiChatTurn({
    request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal }),
    threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
    container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
    runProducer,
    ...(messageId ? { answer: { messageId, promptMessageId: questionOf(messageId) } } : {}),
    ...(window ? { cannotJoin: true } : {}),
  } as Parameters<Route["streamAgUiChatTurn"]>[0]);
}

/** An answer that gave up its place when its page closed, as that of the window. */
async function leftAnswer(threadId: string, messageId: string, produce: Producer): Promise<string> {
  const { startAnswer } = await import("@/lib/assistant-runtime/answer-run");
  const answer = await startAnswer({ threadId, assistantUserId: null, messageId, promptMessageId: questionOf(messageId), produce });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  await delay(50);
  answer.leave();
  await expect.poll(async () => (await turns(threadId)).find((turn) => turn.run_id === answer.runId)?.end_reason).toBe("left");
  return answer.runId;
}

/**
 * Stop this whole process with a signal, for longer than the lease of its answer.
 * Meanwhile another process does what the claim of another server does.
 */
function standStill(threadId: string): void {
  const other = spawnSync(process.execPath, ["-e", `
    const [dsn, turns, threadId, stopped] = process.argv.slice(1);
    const { Client } = require("pg");
    (async () => {
      const db = new Client({ connectionString: dsn });
      await db.connect();
      process.kill(Number(stopped), "SIGSTOP");
      try {
        await new Promise((resolve) => setTimeout(resolve, 900));
        const lost = await db.query("UPDATE " + turns + " SET status = 'error', end_reason = 'lost'"
          + " WHERE thread_id = $1 AND status = 'running' AND lease_expires_at < now()", [threadId]);
        await db.query("INSERT INTO " + turns + " (id, thread_id, run_id, status, answer_slot, lease_expires_at)"
          + " VALUES ('other', $1, 'other', 'running', 'conversation', now() + interval '1 hour')", [threadId]);
        console.log("closed " + lost.rowCount);
      } finally {
        process.kill(Number(stopped), "SIGCONT");
        await db.end();
      }
    })();
  `, DB_URL, TURNS, threadId, String(process.pid)], { encoding: "utf8" });
  expect(other.stdout.trim(), other.stderr).toBe("closed 1");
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
    vi.resetModules();
    otherServer = await import("@/lib/assistant-runtime/ag-ui-stream-route");
    expect(otherServer.streamAgUiChatTurn).not.toBe(route.streamAgUiChatTurn);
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

  it("lets an answer go on after its page went away, and keeps its place, its text and its card", async () => {
    const threadId = await conversation();
    // The page stored its question, as it does before it asks.
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal) VALUES ($1, $2, 'user', 'completed', $3, 0)`,
      [`legacy:${threadId}:p-1`, threadId, JSON.stringify({ id: "p-1", role: "user", content: "Start the agent" })],
    );
    let agentStarts = (): void => {};
    const until = new Promise<void>((resolve) => { agentStarts = resolve; });
    let told = false;
    const response = await ask(threadId, async (send, signal) => {
      signal.addEventListener("abort", () => { told = true; });
      send("text", { content: "I start the agent." });
      await until;
      send("tool_call", { id: "c-1", name: "agent_run", args: {} });
      send("tool_result", { id: "c-1", name: "agent_run", result: JSON.stringify({ runId: "agent-run-1" }) });
      send("text", { content: " It runs." });
      send("done", {});
    }, "m-1");
    const reader = response.body!.getReader();
    await reader.read();
    // The page goes away without the request being aborted.
    await reader.cancel();

    // Still one answer at a time, and still one answer to this message.
    const next = held("The next answer");
    next.release();
    expect((await ask(threadId, next.producer, "m-2")).status).toBe(409);
    const again = held("Once more");
    const joined = await ask(threadId, again.producer, "m-1");
    agentStarts();
    expect(await joined.text()).toContain(" It runs.");
    expect([told, again.asked()]).toEqual([false, 0]);
    expect(await (await ask(threadId, next.producer, "m-2")).text()).toContain("The next answer");
    expect((await turns(threadId)).filter((turn) => turn.run_id !== null)).toMatchObject([
      { status: "completed", end_reason: "done", text: "I start the agent. It runs." },
      { status: "completed", end_reason: "done", text: "The next answer" },
    ]);
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    expect(JSON.stringify(reconstructThreadPayload(threadId))).toContain("agent-run-1");
  });

  it("gives up the place of an answer whose page is the window on a public site, and lets it go on", async () => {
    const threadId = await conversation();
    const page = new AbortController();
    const first = held("The first answer");
    await (await ask(threadId, first.producer, "m-1", page.signal, true)).body!.getReader().read();
    page.abort();
    await expect.poll(async () => (await turns(threadId))[0].end_reason).toBe("left");
    const from = Date.now();
    const next = held("The next answer");
    next.release();
    expect(await (await ask(threadId, next.producer, "m-2", undefined, true)).text()).toContain("The next answer");
    expect(Date.now() - from).toBeLessThan(2_000);
    first.release();
    await expect.poll(async () => turns(threadId)).toMatchObject([
      { status: "completed", end_reason: "left", text: "The first answer" },
      { status: "completed", end_reason: "done", text: "The next answer" },
    ]);
  });

  it("ends the request of the window that goes away while its question waits, and asks no assistant", async () => {
    const threadId = await conversation();
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, answer_slot, lease_expires_at)
       VALUES ('silent-' || $1, $1, 'silent-' || $1, 'running', 'conversation', now() + interval '1 second')`, [threadId]);
    const page = new AbortController();
    const next = held("no");
    const waiting = ask(threadId, next.producer, "m-1", page.signal, true);
    await delay(300);
    page.abort();
    expect((await waiting).status).toBe(499);
    await delay(1_200);
    expect([next.asked(), (await turns(threadId)).length]).toEqual([0, 1]);
  });

  it("keeps the answer for the second request when the first one of the same message breaks", async () => {
    const threadId = await conversation();
    const page = new AbortController();
    let release = (): void => {};
    let heard = 0;
    // This assistant listens: with the signal it would end here.
    const obeys: Producer = async (send, signal) => {
      send("text", { content: "One answer" });
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => { heard += 1; reject(signal.reason); }, { once: true });
      });
      send("done", {});
    };
    const one = await ask(threadId, obeys, "m-1", page.signal);
    const again = held("A second answer");
    const two = await ask(threadId, again.producer, "m-1");
    page.abort();
    await one.text().catch(() => {});
    await delay(100);
    expect(heard).toBe(0);
    release();
    expect(await two.text()).toContain("RUN_FINISHED");
    expect(again.asked()).toBe(0);
    // The second page only reads the log, and its last word comes before the row is closed.
    await expect.poll(() => turns(threadId)).toMatchObject([{ status: "completed", end_reason: "done", text: "One answer" }]);
  });

  it.each([
    ["before the first request breaks", false],
    ["after it, as a page does that lost its connection", true],
  ])("keeps the place of an answer that the window reads on another server, asked again %s", async (_when, late) => {
    const threadId = await conversation();
    const [first, second] = [new AbortController(), new AbortController()];
    const answer = held("One answer");
    const no = held("no");
    await ask(threadId, answer.producer, "m-1", first.signal, true);
    if (late) {
      first.abort();
      await expect.poll(async () => (await db.query(`SELECT answer_slot FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows).toEqual([{ answer_slot: null }]);
    }
    const again = await ask(threadId, no.producer, "m-1", second.signal, true, otherServer);
    first.abort();
    // Longer than the time in which its server says that the first page is gone.
    await delay(3_500);
    expect((await ask(threadId, no.producer, "m-2")).status).toBe(409);

    // Now nobody reads it, and the next question is answered beside it.
    second.abort();
    await again.text().catch(() => {});
    const next = held("The next answer");
    next.release();
    const from = Date.now();
    expect(await (await ask(threadId, next.producer, "m-2")).text()).toContain("The next answer");
    expect(Date.now() - from).toBeLessThan(4_500);
    answer.release();
    await expect.poll(() => turns(threadId)).toMatchObject([
      { status: "completed", end_reason: "left", text: "One answer" },
      { status: "completed", end_reason: "done", text: "The next answer" },
    ]);
    expect(no.asked()).toBe(0);
  }, 20_000);

  it("shows an error when another server closed the answer and its assistant came to the end before anybody noticed", async () => {
    const threadId = await conversation();
    const response = await ask(threadId, async (send) => {
      send("text", { content: "All of it" });
      await db.query(`UPDATE ${TURNS} SET status = 'error', end_reason = 'lost' WHERE thread_id = $1`, [threadId]);
      send("done", {});
    }, "m-1");
    const seen = await response.text();
    expect(seen).toContain("RUN_ERROR");
    expect(seen).not.toContain("RUN_FINISHED");
    expect(await turns(threadId)).toMatchObject([{ status: "error", end_reason: "lost", text: null }]);
  });

  it("tells a second reader that the answer was closed when its log has no end", async () => {
    const threadId = await conversation();
    // Another server gives this answer, and then it is gone.
    const runId = `other-${randomUUID()}`;
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, message_id, answer_slot, lease_expires_at)
       VALUES ($1, $2, $1, 'running', 'm-1', 'conversation', now() + interval '1 minute')`, [runId, threadId]);
    const waiting = ask(threadId, held("no").producer, "m-1");
    await delay(100);
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = now() + interval '2 minutes' WHERE run_id = $1`, [runId]);
    const response = await waiting;
    expect(response.status).toBe(200);
    await db.query(`UPDATE ${TURNS} SET status = 'error', end_reason = 'lost' WHERE run_id = $1`, [runId]);
    expect(await response.text()).toContain("RUN_ERROR");
  });

  it("ends the page soon after its answer is stored, also when the last event got lost on the way", async () => {
    const threadId = await conversation();
    const answer = held("All of it");
    const page = (await ask(threadId, answer.producer, "m-1")).text();
    await expect.poll(async () => (await turns(threadId)).length).toBe(1);
    await delay(200);
    // The connection on which the page hears of new events breaks for a moment.
    const redis = new Redis(process.env.REDIS_URL!);
    await redis.client("KILL", "TYPE", "pubsub");
    answer.release();
    await expect.poll(async () => (await turns(threadId))[0].end_reason).toBe("done");
    const stored = performance.now();
    expect(await page).not.toContain("RUN_FINISHED");
    expect(performance.now() - stored).toBeLessThan(7_000);
    redis.disconnect();
  }, 20_000);

  it("stops at once, keeps the text so far, and takes the next question, although its assistant does not obey", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    let say: Parameters<Producer>[0] = () => {};
    const one = await ask(threadId, async (send) => {
      say = send;
      send("text", { content: "Half an answer" });
      await new Promise(() => {});
    }, "m-1");
    const from = Date.now();
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    say("text", { content: " and more" });
    const seen = await one.text();
    expect(Date.now() - from).toBeLessThan(900);
    expect(seen).toContain("RUN_FINISHED");
    expect(seen).not.toContain("and more");
    const second = held("The second answer");
    second.release();
    expect(await (await ask(threadId, second.producer, "m-2")).text()).toContain("The second answer");
    // A second "Stop" for the first answer does not reach the second one.
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    expect(await turns(threadId)).toMatchObject([
      { status: "completed", end_reason: "stopped", text: "Half an answer" },
      { status: "completed", end_reason: "done", text: "The second answer" },
    ]);
  });

  it("stops an answer whose page has closed its connection first", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const page = new AbortController();
    await (await ask(threadId, held("Half an answer").producer, "m-1", page.signal)).body!.getReader().read();
    page.abort();
    await delay(50);
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    await expect.poll(async () => turns(threadId)).toMatchObject([{ status: "completed", end_reason: "stopped", text: "Half an answer" }]);
  });

  it("ends without an error when the window closes its reading first and then asks for the stop, over HTTP", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const server = createServer((request, response) => void (async () => {
      const messageId = request.url!.slice(-3);
      if (request.url!.startsWith("/stop")) return void response.end(String(await stopAnswer({ threadId, answer: messageId })));
      const gone = new AbortController();
      response.on("close", () => gone.abort());
      const answer = await ask(threadId, held("Half an answer").producer, messageId, gone.signal, true);
      for await (const part of answer.body!) response.write(part);
      response.end();
    })());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      for (const messageId of ["m-1", "m-2", "m-3"]) {
        const page = new AbortController();
        await (await fetch(`${address}/ask/${messageId}`, { method: "POST", signal: page.signal })).body!.getReader().read();
        page.abort();
        expect(await (await fetch(`${address}/stop/${messageId}`, { method: "POST" })).text()).toBe("true");
      }
      const found = async () =>
        (await db.query(`SELECT status, content->>'content' AS text, content->'error' AS error FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows;
      await expect.poll(async () => (await found()).filter(({ status }) => status === "running"), { timeout: 4_000 }).toEqual([]);
      const stopped = { status: "completed", text: "Half an answer", error: null };
      expect(await found()).toEqual([stopped, stopped, stopped]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("ends for its page 5 s after the answer when the page does not get the end of the log", async () => {
    const threadId = await conversation();
    log.keepsTheEnd = true;
    try {
      const answer = held("The whole answer");
      const page = (await ask(threadId, answer.producer, "m-1")).text();
      await delay(200);
      const from = Date.now();
      answer.release();
      const got = await Promise.race([page, delay(8_000, "still open")]);
      expect(got).toContain("The whole answer");
      expect(got).toContain("The assistant stream failed. Please try again.");
      expect(Date.now() - from).toBeGreaterThan(4_500);
      expect(await turns(threadId)).toMatchObject([{ status: "completed", end_reason: "done", text: "The whole answer" }]);
    } finally {
      log.keepsTheEnd = false;
    }
  });

  it("lets three answers run that nobody sees, and asks the oldest one to stop for the next question", async () => {
    const [threadId, elsewhere] = [await conversation(), await conversation()];
    const hangs = (messageId: string) => held(`Half of ${messageId}`).producer;
    await leftAnswer(elsewhere, "m-1", hangs("m-1"));
    for (const messageId of ["m-1", "m-2", "m-3"]) await leftAnswer(threadId, messageId, hangs(messageId));
    const states = async (id: string) => (await turns(id)).map((turn) => [turn.status, turn.text]);
    await delay(1_500);
    expect(await states(threadId)).toEqual([["running", null], ["running", null], ["running", null]]);

    await leftAnswer(threadId, "m-4", hangs("m-4"));
    await expect.poll(() => states(threadId), { timeout: 5_000 })
      .toEqual([["error", "Half of m-1"], ["running", null], ["running", null], ["running", null]]);
    // It does not look complete to the person who comes back.
    const { rows } = await db.query(`SELECT content->'error'->>'message' AS why FROM ${TURNS} WHERE thread_id = $1 AND status = 'error'`, [threadId]);
    expect(rows).toEqual([{ why: "This answer was ended before it was complete." }]);
    expect(await states(elsewhere)).toEqual([["running", null]]);

    // A question that gets no answer of its own stops nothing.
    const five = held("The fifth answer");
    const open = await ask(threadId, five.producer, "m-5");
    await expect.poll(async () => (await states(threadId)).filter(([status]) => status === "running").length, { timeout: 5_000 }).toBe(3);
    expect((await ask(threadId, hangs("m-6"), "m-6")).status).toBe(409);
    await delay(1_500);
    expect((await states(threadId)).filter(([status]) => status === "running")).toHaveLength(3);
    five.release();
    await open.text();
  });

  it("never stops an answer that somebody reads for the sake of a newer question", async () => {
    const threadId = await conversation({ slackMode: true });
    const read = await Promise.all(["m-1", "m-2"].map((messageId) => ask(threadId, held(`Half of ${messageId}`).producer, messageId, undefined, true)));
    for (const messageId of ["m-3", "m-4", "m-5", "m-6"]) await leftAnswer(threadId, messageId, held(`Half of ${messageId}`).producer);
    const running = async () => (await db.query(
      `SELECT message_id FROM ${TURNS} WHERE thread_id = $1 AND status = 'running' ORDER BY message_id`, [threadId],
    )).rows.map((row) => row.message_id);
    await expect.poll(running, { timeout: 5_000 }).toEqual(["m-1", "m-2", "m-4", "m-5", "m-6"]);
    await delay(1_500);
    expect(await running()).toEqual(["m-1", "m-2", "m-4", "m-5", "m-6"]);
    await Promise.all(read.map((response) => response.body!.cancel()));
  });

  it("ends an answer whose provider says nothing, tells its page why, and takes the next question", async () => {
    const threadId = await conversation();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
    try {
      const one = await ask(threadId, held("Half an answer").producer, "m-1");
      await expect.poll(async () => (await turns(threadId)).length).toBe(1);
      // A tool of the application, which the provider called on another server, works.
      await db.query(`UPDATE ${TURNS} SET updated_at = now() - interval '100 seconds' WHERE thread_id = $1`, [threadId]);
      await vi.advanceTimersByTimeAsync(305_000);
      await delay(500);
      expect(await turns(threadId)).toMatchObject([{ status: "running" }]);
      // It has ended, and nothing more is heard.
      await db.query(`UPDATE ${TURNS} SET updated_at = now() - interval '6 minutes' WHERE thread_id = $1`, [threadId]);
      await vi.advanceTimersByTimeAsync(205_000);
      const page = await one.text();
      expect(page).toContain("Half an answer");
      expect(page).toContain("The assistant said nothing for 5 minutes.");
      expect(await turns(threadId)).toMatchObject([{ status: "error", end_reason: "error", text: "Half an answer" }]);
      const next = held("The second answer");
      next.release();
      expect(await (await ask(threadId, next.producer, "m-2")).text()).toContain("The second answer");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an answer that runs on another server than the request", async () => {
    const threadId = await conversation();
    const one = await ask(threadId, held("Half an answer").producer, "m-1");
    // What the request does on a server without this answer: it writes the row only.
    const { requestAnswerStop } = await import("@/lib/assistant-answer-store");
    const from = Date.now();
    await requestAnswerStop({ threadId, answer: "m-1" });
    expect(await one.text()).toContain("RUN_FINISHED");
    expect(Date.now() - from).toBeLessThan(2_500);
    expect(await turns(threadId)).toMatchObject([{ status: "completed", end_reason: "stopped", text: "Half an answer" }]);
  });

  it("lets a running tool end after Stop, and starts no further one", async () => {
    const { startAnswer, stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const did: string[] = [];
    let release = (): void => {};
    const working = new Promise<void>((resolve) => { release = resolve; });
    let worked = Promise.resolve();
    const answer = await startAnswer({
      threadId, assistantUserId: null, messageId: "m-1", promptMessageId: "p-1",
      produce: (_send, _signal, _identity, beforeTool) => {
        worked = (async () => {
          await beforeTool();
          await working;
          did.push("the running tool");
          await beforeTool().then(() => did.push("a further tool"), () => {});
        })();
        return worked;
      },
    });
    if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
    await delay(100);
    await stopAnswer({ threadId, answer: answer.runId });
    await answer.ended;
    expect(did).toEqual([]);
    release();
    await worked;
    expect(did).toEqual(["the running tool"]);
  });

  it("stops an answer that starts only after the request, also when the page is closed by then", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    // The person pressed "Stop" while the question was still on its way.
    const stopping = stopAnswer({ threadId, answer: "m-1" });
    await delay(700);
    const one = await ask(threadId, held("Half an answer").producer, "m-1");
    expect(await stopping).toBe(true);
    expect(await one.text()).toContain("RUN_FINISHED");
    expect(await turns(threadId)).toMatchObject([{ status: "completed", end_reason: "stopped" }]);
  });

  it("does not stop another answer because of a request that waits, and forgets the request after its wait", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const stopping = stopAnswer({ threadId, answer: "m-1", waitMs: 1_500 });
    // The person tried again: that is a message of its own.
    for (const messageId of ["m-2", "m-1"]) {
      const answer = held("The whole answer");
      const reading = await ask(threadId, answer.producer, messageId);
      if (messageId === "m-2") expect(await stopping).toBe(false);
      else await delay(1_300);
      answer.release();
      expect(await reading.text()).toContain("The whole answer");
    }
    expect(await turns(threadId)).toMatchObject([{ end_reason: "done" }, { end_reason: "done" }]);
  });

  it("tells a second reader that the server of the answer is gone, before anybody asks something else", async () => {
    const threadId = await conversation();
    const runId = `other-${randomUUID()}`;
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, message_id, answer_slot, lease_expires_at)
       VALUES ($1, $2, $1, 'running', 'm-1', 'conversation', now() + interval '1 minute')`, [runId, threadId]);
    const waiting = ask(threadId, held("no").producer, "m-1");
    await delay(100);
    // It renews once more, and that is its last sign of life.
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = now() + interval '1 second' WHERE run_id = $1`, [runId]);
    expect(await (await waiting).text()).toContain("RUN_ERROR");
  }, 20_000);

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

  it("starts no tool when the process stood still and another answer has the place", async () => {
    const threadId = await conversation();
    const { startAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const ran: string[] = [];
    const told: boolean[] = [];
    const tool = async (name: string, beforeTool: () => Promise<() => void>) => {
      await beforeTool();
      ran.push(name);
    };
    const answer = await startAnswer({
      threadId, assistantUserId: null, messageId: "m-1", promptMessageId: "p-1",
      produce: async (send, signal, _identity, beforeTool) => {
        send("text", { content: "Before the pause" });
        await tool("before the pause", beforeTool);
        // The question before a tool renewed the answer. Its time runs out during the pause.
        await db.query(`UPDATE ${TURNS} SET lease_expires_at = now() + interval '500 milliseconds' WHERE thread_id = $1`, [threadId]);
        standStill(threadId);
        // The process wakes up right in front of the next tool.
        await tool("after the pause", beforeTool).catch(() => {});
        told.push(signal.aborted);
      },
    });
    if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
    await answer.ended;
    expect([ran, told]).toEqual([["before the pause"], [true]]);
    expect(await turns(threadId)).toMatchObject([
      { status: "error", end_reason: "lost", text: null },
      { run_id: "other", status: "running" },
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

  it.each([
    ["directly after the first one, and the save 0.6 s later", 0, 600],
    // The first answer says that it is alive every 3 s: here 0.3 s after the second question.
    ["shortly before the first answer says that it is alive, and the save 1 s later", 2_700, 1_000],
  ])("waits for the page to save that several assistants answer: the second question comes %s", async (_when, pause, late) => {
    const threadId = await conversation();
    const one = held("From the first assistant");
    const two = held("From the second assistant");
    const first = await ask(threadId, one.producer, "m-1");
    await delay(pause);
    const second = ask(threadId, two.producer, "m-2");
    await delay(late);
    expect(two.asked()).toBe(0);
    await db.query(`UPDATE ${THREADS} SET scalars = '{"slackMode": true}' WHERE id = $1`, [threadId]);
    expect((await second).status).toBe(200);
    one.release();
    two.release();
    expect(await first.text()).toContain("From the first assistant");
    expect(await (await second).text()).toContain("From the second assistant");
  });
});
