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

let db: Client;
let route: Route;
/** The same code, loaded a second time: it knows nothing of what the first one runs. */
let otherServer: Route;

/** The owner that the endpoint checked before. */
const MINE = { ownerUserId: "u-1", teamId: null };

async function conversation(scalars: Record<string, unknown> = {}): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO ${THREADS} (id, owner_user_id, scalars) VALUES ($1, 'u-1', $2)`, [id, JSON.stringify(scalars)]);
  return id;
}

/** One question of the page: `m-1` answers `p-1`. `messageId` undefined: a request that names no message. */
function ask(threadId: string, runProducer: Producer, messageId?: string, signal?: AbortSignal, at = route): Promise<Response> {
  return at.streamAgUiChatTurn({
    request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal }),
    threadId, mirrorOrgId: null, needsStructuredRow: false, checked: MINE, userId: "u-1", isAdmin: false,
    container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
    runProducer,
    ...(messageId ? { answer: { messageId, promptMessageId: messageId.replace("m", "p") } } : {}),
  } as Parameters<Route["streamAgUiChatTurn"]>[0]);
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

/** The events that a page got, in their order. */
const typesOf = (body: string) => [...body.matchAll(/"type":"([A-Z_]+)"/g)].map(([, type]) => type);
/** Those of an answer with one text that came to a good end, or was stopped. */
const WHOLE = ["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"];

/** The same as the runtime starts it: it asks for its place directly before its model. */
const asking = (model: Producer): Producer => async (...given) => {
  await given[4]();
  await model(...given);
};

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

  it("does not call a long answer complete for a page that comes after its beginning was dropped from the log", async () => {
    const threadId = await conversation();
    const speaks: Producer = async (send) => {
      for (let word = 0; word < 1_300; word += 1) {
        send("text", { content: `${word} ` });
        // The first page reads along, also on a slow machine.
        if (word % 100 === 99) await delay(20);
      }
      send("done", {});
    };
    // The page that read from the beginning has all of it, and a good end.
    const first = await (await ask(threadId, speaks, "m-1")).text();
    expect([first.match(/TEXT_MESSAGE_CONTENT/g)?.length, first.includes("RUN_FINISHED")]).toEqual([1_300, true]);
    const second = await (await ask(threadId, held("no").producer, "m-1")).text();
    expect(second.match(/TEXT_MESSAGE_CONTENT/g)!.length).toBeLessThan(1_300);
    expect([second.includes("RUN_FINISHED"), second.includes("RUN_ERROR")]).toEqual([false, true]);

    // A page that has a part of it gets the good end only when the log still keeps all that follows.
    const { readAnswerLog } = await import("@/lib/assistant-runtime/answer-log");
    const ids = [...first.matchAll(/^id: (.+)$/gm)].map(([, id]) => id!);
    const goesOnAfter = async (fromId: string) => {
      const [turn] = await turns(threadId);
      const got: Array<{ id: string; event: { type: string } }> = [];
      for await (const item of readAnswerLog(turn!.run_id!, { fromId, signal: AbortSignal.timeout(5_000) })) got.push(item);
      return { end: got.some(({ event }) => event.type === "RUN_FINISHED"), ids: got.map(({ id }) => id) };
    };
    expect(await goesOnAfter(ids.at(-10)!)).toEqual({ end: true, ids: ids.slice(-9) });
    // No event behind the gap names a place to go on from, where nobody could see the gap any more.
    const behind = await goesOnAfter(ids[1]!);
    expect([behind.end, behind.ids.length > 900, new Set(behind.ids)]).toEqual([false, true, new Set([""])]);
    expect(second.match(/^id: /gm)).toBe(null);
  });

  it("lets an answer go on after its page went away, keeps its card, and answers the next question at once", async () => {
    const threadId = await conversation();
    // The page stored its question, as it does before it asks.
    await db.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal) VALUES ($1, $2, 'user', 'completed', $3, 0)`,
      [`legacy:${threadId}:p-1`, threadId, JSON.stringify({ id: "p-1", role: "user", content: "Start the agent" })],
    );
    let agentStarts = (): void => {};
    const until = new Promise<void>((resolve) => { agentStarts = resolve; });
    // Like most assistants, it does not listen to the signal.
    const response = await ask(threadId, async (send) => {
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

    const from = Date.now();
    const next = held("The next answer");
    next.release();
    expect(await (await ask(threadId, next.producer, "m-2")).text()).toContain("The next answer");
    expect(Date.now() - from).toBeLessThan(2_000);

    // The page lost only its connection, and asks the same message again.
    const again = held("A second answer");
    const same = ask(threadId, again.producer, "m-1");
    await delay(100);
    agentStarts();
    const seen = await (await same).text();
    expect([seen.includes("It runs."), seen.includes("RUN_FINISHED"), again.asked()]).toEqual([true, true, 0]);
    await expect.poll(async () => (await turns(threadId)).filter((turn) => turn.run_id !== null)).toMatchObject([
      // The second request read it to its end.
      { status: "completed", end_reason: "done", text: "I start the agent. It runs." },
      { status: "completed", end_reason: "done", text: "The next answer" },
    ]);
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    expect(JSON.stringify(reconstructThreadPayload(threadId))).toContain("agent-run-1");
  });

  it("ends the page at once when its reading breaks, and lets the answer go on beside the next one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const threadId = await conversation();
    const first = held("The first answer");
    const reader = (await ask(threadId, first.producer, "m-1")).body!.getReader();
    let seen = "";
    const read = async (until: string) => {
      while (!seen.includes(until)) {
        const { done, value } = await reader.read();
        if (done) return;
        seen += new TextDecoder().decode(value);
      }
    };
    await read("The first answer");
    // The log cannot be read for a moment, just when the page looks again.
    const [{ run_id: runId }] = await turns(threadId);
    const redis = new Redis(process.env.REDIS_URL!);
    await redis.set(`cinatra:a2a:events:${runId}`, "not a log");
    await redis.publish(`cinatra:a2a:notify:${runId}`, "0-0");
    await Promise.race([read("RUN_ERROR"), delay(3_000)]);
    await redis.del(`cinatra:a2a:events:${runId}`);
    redis.disconnect();
    expect(seen).toContain("RUN_ERROR");

    // The answer has not ended, and it does not hold up the next question.
    const next = held("The next answer");
    next.release();
    expect(await (await ask(threadId, next.producer, "m-2")).text()).toContain("The next answer");
    expect((await turns(threadId))[0]).toMatchObject({ run_id: runId, status: "running" });
    first.release();
    await expect.poll(() => turns(threadId)).toMatchObject([
      { status: "completed", end_reason: "left", text: "The first answer" },
      { status: "completed", end_reason: "done", text: "The next answer" },
    ]);
    vi.mocked(console.error).mockRestore();
  }, 20_000);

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
  ])("keeps the place of an answer that a page reads on another server, asked again %s", async (_when, late) => {
    const threadId = await conversation();
    const [first, second] = [new AbortController(), new AbortController()];
    const answer = held("One answer");
    const no = held("no");
    await ask(threadId, answer.producer, "m-1", first.signal);
    if (late) {
      first.abort();
      await expect.poll(async () => (await db.query(`SELECT answer_slot FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows).toEqual([{ answer_slot: null }]);
    }
    const again = await ask(threadId, no.producer, "m-1", second.signal, otherServer);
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

  // The page asks the same message again after its connection broke, on this server or on another one.
  it.each([
    ["in the same moment", false, false],
    ["in the same moment, on another server", false, true],
    ["after its answer has ended", true, false],
    ["after its answer has ended, on another server", true, true],
  ])("gives a page that lost only its connection the whole of the same answer, and does nothing twice: asked again %s", async (_when, late, elsewhere) => {
    const threadId = await conversation();
    const page = new AbortController();
    const did: string[] = [];
    let release = (): void => {};
    const until = new Promise<void>((resolve) => { release = resolve; });
    const works = (which: string): Producer => async (send, _signal, _identity, beforeTool) => {
      send("text", { content: "Half an answer" });
      await until;
      await beforeTool();
      did.push(`the tool of the ${which} question`);
      send("text", { content: " and the rest" });
      send("done", {});
    };
    await ask(threadId, works("first"), "m-1", page.signal);
    await expect.poll(() => turns(threadId), { interval: 10 }).toHaveLength(1);
    page.abort();
    if (late) {
      release();
      await expect.poll(async () => (await turns(threadId)).map((turn) => turn.status)).toEqual(["completed"]);
    }
    const again = await ask(threadId, works("second"), "m-1", undefined, elsewhere ? otherServer : route);
    release();
    const seen = await again.text();
    expect([again.status, seen.includes("Half an answer"), seen.includes(" and the rest"), seen.includes("RUN_FINISHED")]).toEqual([200, true, true, true]);
    expect(did).toEqual(["the tool of the first question"]);
    expect(await turns(threadId)).toEqual([
      { run_id: expect.any(String), status: "completed", end_reason: late ? "left" : "done", text: "Half an answer and the rest" },
    ]);
  });

  it("frees the place when the page goes away and its second request was cancelled while it waited", async () => {
    const threadId = await conversation();
    const [first, second] = [new AbortController(), new AbortController()];
    const answer = held("One answer");
    const no = held("no");
    await ask(threadId, answer.producer, "m-1", first.signal);
    const again = ask(threadId, no.producer, "m-1", second.signal, otherServer);
    const readers = async () =>
      (await db.query(`SELECT (SELECT count(*)::int FROM jsonb_object_keys(COALESCE(read_by, '{}'))) AS n FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows;
    await expect.poll(readers, { interval: 20 }).toEqual([{ n: 1 }]);
    second.abort();
    first.abort();
    expect((await again).status).toBe(499);
    await expect.poll(readers).toEqual([{ n: 0 }]);
    const next = held("The next answer");
    next.release();
    const reply = await ask(threadId, next.producer, "m-2");
    expect([reply.status, (await reply.text()).includes("The next answer")]).toEqual([200, true]);
    answer.release();
    await expect.poll(() => turns(threadId)).toEqual([
      { run_id: expect.any(String), status: "completed", end_reason: "left", text: "One answer" },
      { run_id: expect.any(String), status: "completed", end_reason: "done", text: "The next answer" },
    ]);
    expect(no.asked()).toBe(0);
  });

  it("asks no model when its claim got no reply until another server had closed it and answered", async () => {
    const threadId = await conversation();
    const [late, answer] = [held("Late"), held("The answer")];
    // The answer is stored. The server that wrote it hears of that only after its lease.
    const query = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => Promise<unknown>;
    let second: Promise<Response> | null = null;
    const slow = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      const reply = await query.apply(this, args);
      if (second || !String(args[0]).trimStart().startsWith(`INSERT INTO ${TURNS}`)) return reply;
      await query.call(db, `UPDATE ${TURNS} SET lease_expires_at = now() - interval '1 second' WHERE thread_id = $1`, [threadId]);
      second = ask(threadId, answer.producer, "m-1", undefined, otherServer);
      await expect.poll(answer.asked).toBe(1);
      return reply;
    } as never);
    const first = await ask(threadId, asking(late.producer), "m-1").finally(() => slow.mockRestore());
    expect((await first.text()).match(/"type":"[A-Z_]+"/g)).toEqual(['"type":"RUN_STARTED"', '"type":"RUN_ERROR"']);
    answer.release();
    expect(await (await second!).text()).toContain("RUN_FINISHED");
    expect([late.asked(), answer.asked()]).toEqual([0, 1]);
    expect(await turns(threadId)).toEqual([
      { run_id: expect.any(String), status: "error", end_reason: "lost", text: null },
      { run_id: expect.any(String), status: "completed", end_reason: "done", text: "The answer" },
    ]);
  });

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

  it("ends an answer like every stopped one when it was stopped while its end was written again", async () => {
    const { requestAnswerStop } = await import("@/lib/assistant-answer-store");
    const threadId = await conversation();
    // The database refuses the first try to write the end, and "Stop" comes before the next one.
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''not now''; END'`);
    await db.query(`CREATE TRIGGER refuse BEFORE UPDATE ON ${TURNS} FOR EACH ROW WHEN (NEW.status <> OLD.status) EXECUTE FUNCTION "${SCHEMA}".refuse()`);
    const told = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = held("All of it");
    answer.release();
    const page = (await ask(threadId, answer.producer, "m-1")).text();
    await vi.waitFor(() => expect(told).toHaveBeenCalledWith(expect.stringMatching(/was not written/), "not now"), { timeout: 5_000 });
    const [{ run_id: runId }] = await turns(threadId);
    expect(await requestAnswerStop({ threadId, answer: "m-1" })).toEqual({ runId, running: true });
    await db.query(`DROP TRIGGER refuse ON ${TURNS}`);
    told.mockRestore();
    expect(typesOf(await page)).toEqual(WHOLE);
    expect(await turns(threadId)).toEqual([{ run_id: runId, status: "completed", end_reason: "stopped", text: "All of it" }]);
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

  it("stops at once, keeps the text so far, and takes the next question, although its assistant does not obey", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    let say: Parameters<Producer>[0] | null = null;
    const one = await ask(threadId, async (send) => {
      send("text", { content: "Half an answer" });
      say = send;
      await new Promise(() => {});
    }, "m-1");
    await expect.poll(() => say, { interval: 10 }).not.toBe(null);
    const from = Date.now();
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    say!("text", { content: " and more" });
    const seen = await one.text();
    expect(Date.now() - from).toBeLessThan(900);
    expect(typesOf(seen)).toEqual(WHOLE);
    expect([...seen.matchAll(/"delta":"([^"]*)"/g)].map(([, delta]) => delta)).toEqual(["Half an answer"]);
    const second = held("The second answer");
    second.release();
    expect(typesOf(await (await ask(threadId, second.producer, "m-2")).text())).toEqual(WHOLE);
    // A second "Stop" for the first answer does not reach the second one.
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    expect(await turns(threadId)).toEqual([
      { run_id: expect.any(String), status: "completed", end_reason: "stopped", text: "Half an answer" },
      { run_id: expect.any(String), status: "completed", end_reason: "done", text: "The second answer" },
    ]);
  });

  it.each([
    ["", "left"],
    [", also when the message was asked again", "stopped"],
  ])("stops an answer whose page has closed its connection first%s", async (asked, reason) => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const page = new AbortController();
    const goesOn: Producer = async (send) => {
      send("text", { content: "Half an answer" });
      await new Promise(() => {});
    };
    await (await ask(threadId, goesOn, "m-1", page.signal)).body!.getReader().read();
    page.abort();
    // The answer has given up its place, and still knows its message.
    await expect.poll(async () => (await turns(threadId))[0].end_reason).toBe("left");
    if (asked) await ask(threadId, goesOn, "m-1");
    expect(await stopAnswer({ threadId, answer: "m-1" })).toBe(true);
    await expect.poll(async () => (await turns(threadId)).map((turn) => [turn.status, turn.end_reason, turn.text]), { timeout: 4_000 })
      .toEqual([["completed", reason, "Half an answer"]]);
  });

  it.each([
    ["its page reads it", "stopped"],
    ["its page went away", "left"],
  ])("stops an answer that runs on another server than the request: %s", async (_page, reason) => {
    const threadId = await conversation();
    const page = new AbortController();
    const answer = held("Half an answer");
    const one = await ask(threadId, answer.producer, "m-1", page.signal);
    await expect.poll(answer.asked, { interval: 10 }).toBe(1);
    if (reason === "left") {
      page.abort();
      await expect.poll(async () => (await turns(threadId))[0].end_reason).toBe("left");
    }
    // What the request does on a server without this answer: it writes the row only.
    const { requestAnswerStop } = await import("@/lib/assistant-answer-store");
    const from = Date.now();
    const [{ run_id: runId }] = await turns(threadId);
    expect(await requestAnswerStop({ threadId, answer: "m-1" })).toEqual({ runId, running: true });
    if (reason === "stopped") expect(typesOf(await one.text())).toEqual(WHOLE);
    await expect.poll(() => turns(threadId)).toEqual([{ run_id: runId, status: "completed", end_reason: reason, text: "Half an answer" }]);
    expect(Date.now() - from).toBeLessThan(2_500);
  });

  it("asks no model and starts no tool in a run that had its place, but did not listen yet, when it was told to stop", async () => {
    const { keepAnswer, stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const { claimAnswer, CONVERSATION_SLOT } = await import("@/lib/assistant-answer-store");
    const threadId = await conversation();
    const got = await claimAnswer({
      threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId: "m-1", promptMessageId: "p-1", slot: CONVERSATION_SLOT,
    });
    if (got.kind !== "started") throw new Error(`expected a new answer, got ${got.kind}`);
    expect(await stopAnswer({ threadId, answer: "m-1", waitMs: 0 })).toBe(true);
    for (const before of ["beforeModel", "beforeTool"] as const) {
      const orders: string[] = [];
      const run = keepAnswer(got.runId, (order) => orders.push(order));
      await expect(run[before](), before).rejects.toThrow();
      expect(orders, before).toEqual(["stop"]);
    }
  });

  it("knows for every state of the answers of a conversation what \"Stop\" for the message m-1 does", async () => {
    const { keepAnswer, stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const store = await import("@/lib/assistant-answer-store");
    /** One answer after the other: what came before "Stop". Each has a name. */
    type Answers = {
      threadId: string;
      /** `here`: its run is in this process, as the request is. Else the row is all that this process has. */
      start: (name: string, over?: { messageId?: string; leaseMs?: number; here?: boolean; at?: string }) => Promise<string>;
    };
    const lose = async ({ start }: Answers, name: string) => void await start(name, { leaseMs: 1 });
    const end = (runId: string, reason: "done" | "stopped" | "error", left = false) => store.endAnswer({ runId, reason, left, content: null });
    /** What came before; is the request told that it has stopped an answer; which runs in this
     *  process ended at once; every answer afterwards: name, state, end, was told to stop. */
    const states: Record<string, [(answers: Answers) => Promise<unknown>, boolean, string[], [string, string, string | null, boolean][]]> = {
      "it runs here": [({ start }) => start("one", { here: true }), true, ["one"], [["one", "running", null, true]]],
      "it runs on another server": [({ start }) => start("one"), true, [], [["one", "running", null, true]]],
      "it runs here, and its page went away": [async ({ start }) => {
        await store.checkAnswer(await start("one", { here: true }), { renew: true, left: true });
      }, true, ["one"], [["one", "running", "left", true]]],
      "it runs on another server, and its page went away": [async ({ start }) => {
        await store.checkAnswer(await start("one"), { renew: true, left: true });
      }, true, [], [["one", "running", "left", true]]],
      "its page went away, and another request reads it": [async ({ start }) => {
        const runId = await start("one");
        await store.checkAnswer(runId, { renew: true, left: true });
        await store.readAgain(runId, "reader-1");
      }, true, [], [["one", "running", null, true]]],
      "it was told to stop before": [async ({ start, threadId }) => {
        await start("one");
        await store.requestAnswerStop({ threadId, answer: "m-1" });
      }, true, [], [["one", "running", null, true]]],
      "its server is gone, and nobody knows it yet": [(answers) => lose(answers, "one"), true, [], [["one", "running", null, true]]],
      "it ended well": [async ({ start }) => end(await start("one"), "done"), true, [], [["one", "completed", "done", false]]],
      "it ended as stopped": [async ({ start }) => end(await start("one"), "stopped"), true, [], [["one", "completed", "stopped", false]]],
      "it ended with an error": [async ({ start }) => end(await start("one"), "error"), true, [], [["one", "error", "error", false]]],
      "it ended without its page": [async ({ start }) => end(await start("one"), "done", true), true, [], [["one", "completed", "left", false]]],
      "it was lost": [async (answers) => {
        await lose(answers, "one");
        await answers.start("two", { messageId: "m-2" });
      }, false, [], [["one", "error", "lost", false], ["two", "running", null, false]]],
      "it was lost, and its message was asked again": [async (answers) => {
        await lose(answers, "one");
        await answers.start("again", { here: true });
      }, true, ["again"], [["one", "error", "lost", false], ["again", "running", null, true]]],
      "it was lost, and the answer to the second request has ended": [async (answers) => {
        await lose(answers, "one");
        await end(await answers.start("again"), "done");
      }, true, [], [["one", "error", "lost", false], ["again", "completed", "done", false]]],
      "it was told to stop, and then it was lost": [async (answers) => {
        await lose(answers, "one");
        await store.requestAnswerStop({ threadId: answers.threadId, answer: "m-1" });
        await answers.start("two", { messageId: "m-2" });
      }, false, [], [["one", "error", "lost", true], ["two", "running", null, false]]],
      "it ended, and the next answer runs": [async ({ start }) => {
        await end(await start("one"), "done");
        await start("two", { messageId: "m-2", here: true });
      }, true, [], [["one", "completed", "done", false], ["two", "running", null, false]]],
      "several assistants answer": [async ({ start, threadId }) => {
        await db.query(`UPDATE ${THREADS} SET scalars = '{"slackMode": true}' WHERE id = $1`, [threadId]);
        await start("one", { here: true });
        await start("two", { messageId: "m-2", here: true });
        await start("three", { messageId: "m-3" });
      }, true, ["one"], [["one", "running", null, true], ["two", "running", null, false], ["three", "running", null, false]]],
      "only another conversation has this message": [async ({ start }) => start("one", { at: await conversation(), here: true }),
        false, [], [["one", "running", null, false]]],
      "nobody has asked": [async () => {}, false, [], []],
    };
    const seen = await Promise.all(Object.entries(states).map(async ([state, [before]]) => {
      const names = new Map<string, string>();
      const ended: string[] = [];
      const runs: Array<{ stop: () => void }> = [];
      const threadId = await conversation();
      const rows = async () => (await db.query(
        `SELECT run_id, status, end_reason, stop_requested_at AS told FROM ${TURNS} WHERE run_id = ANY($1) ORDER BY created_at`, [[...names.keys()]],
      )).rows;
      await before({
        threadId,
        start: async (name, { messageId = "m-1", leaseMs, here = false, at = threadId } = {}) => {
          const got = await store.claimAnswer({
            threadId: at, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId, promptMessageId: "p-1",
            slot: store.CONVERSATION_SLOT, ...(leaseMs ? { leaseMs } : {}),
          });
          if (got.kind !== "started") throw new Error(`${state}: expected a new answer, got ${got.kind}`);
          names.set(got.runId, name);
          if (here) runs.push(keepAnswer(got.runId, (order) => ended.push(order === "stop" ? name : `${name} ${order}`)));
          return got.runId;
        },
      });
      const already = await rows();
      const told = await stopAnswer({ threadId, answer: "m-1", waitMs: 0 });
      const endedAtOnce = [...ended];
      for (const run of runs) run.stop();
      const after = await rows();
      // The time of the first request stays.
      for (const [i, { told: time }] of already.entries()) if (time) expect(after[i].told, state).toEqual(time);
      return [state, [told, endedAtOnce, after.map((row) => [names.get(row.run_id), row.status, row.end_reason, row.told !== null])]];
    }));
    expect(Object.fromEntries(seen)).toEqual(Object.fromEntries(Object.entries(states).map(([state, [, ...then]]) => [state, then])));
  });

  it("lets a running tool end after Stop, and starts no further one", async () => {
    const { startAnswer, stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const did: string[] = [];
    let release = (): void => {};
    const working = new Promise<void>((resolve) => { release = resolve; });
    let worked = Promise.resolve();
    let runs = false;
    const answer = await startAnswer({
      threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId: "m-1", promptMessageId: "p-1",
      produce: (_send, _signal, _identity, beforeTool) => {
        worked = (async () => {
          await beforeTool();
          runs = true;
          await working;
          did.push("the running tool");
          await beforeTool().then(() => did.push("a further tool"), () => {});
        })();
        return worked;
      },
    });
    if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
    await expect.poll(() => runs, { interval: 10 }).toBe(true);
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
    expect(typesOf(await one.text())).toEqual(WHOLE);
    expect(await turns(threadId)).toEqual([{ run_id: expect.any(String), status: "completed", end_reason: "stopped", text: "Half an answer" }]);
  });

  it("does not stop another answer because of a request that waits, and forgets the request after its wait", async () => {
    const { stopAnswer } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const stopping = stopAnswer({ threadId, answer: "m-1", waitMs: 1_500 });
    // The person tried again: that is a message of its own.
    for (const messageId of ["m-2", "m-1"]) {
      const answer = held(`The whole answer of ${messageId}`);
      const reading = await ask(threadId, answer.producer, messageId);
      if (messageId === "m-2") expect(await stopping).toBe(false);
      else await delay(1_300);
      answer.release();
      expect(typesOf(await reading.text())).toEqual(WHOLE);
    }
    expect(await turns(threadId)).toEqual(["m-2", "m-1"].map((messageId) => (
      { run_id: expect.any(String), status: "completed", end_reason: "done", text: `The whole answer of ${messageId}` })));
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

  it("goes on reading an answer of a server from before, which renews nothing, and does not block the conversation", async () => {
    const { readFromElsewhere } = await import("@/lib/assistant-runtime/answer-run");
    const threadId = await conversation();
    const runId = `old-${randomUUID()}`;
    await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id, status) VALUES ($1, $2, $1, 'running')`, [runId, threadId]);
    const page = new AbortController();
    let over = false;
    void readFromElsewhere(runId, page.signal).then(() => { over = true; });
    await delay(7_000);
    expect(over).toBe(false);
    const next = held("The next answer");
    next.release();
    expect(await (await ask(threadId, next.producer, "m-2", AbortSignal.timeout(5_000))).text()).toContain("RUN_FINISHED");
    page.abort();
  }, 20_000);

  it("shows an error, and no second answer, when the server stood still and its answer was closed", async () => {
    const threadId = await conversation();
    let works = false;
    const obeys: Producer = async (send, signal) => {
      works = true;
      send("text", { content: "Before the pause" });
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      send("text", { content: "Too late" });
    };
    const one = await ask(threadId, obeys, "m-1");
    await expect.poll(() => works).toBe(true);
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
    const tool = async (name: string, beforeTool: () => Promise<void>) => {
      await beforeTool();
      ran.push(name);
    };
    const answer = await startAnswer({
      threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId: "m-1", promptMessageId: "p-1",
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

  it("answers 404 when the conversation has another owner after the question waited", async () => {
    const threadId = await conversation();
    const page = new AbortController();
    await ask(threadId, held("The first answer").producer, "m-1", page.signal);
    const next = held("no");
    const waiting = ask(threadId, next.producer, "m-2");
    await delay(50);
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    await db.query(`INSERT INTO ${THREADS} (id, owner_user_id) VALUES ($1, 'u-2')`, [threadId]);
    expect((await waiting).status).toBe(404);
    expect([next.asked(), await turns(threadId)]).toEqual([0, []]);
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
