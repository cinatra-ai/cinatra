/**
 * cinatra#7964: one running answer per conversation, on a real Postgres.
 *
 * What a stand-in cannot show: that the partial index lets one of many claims
 * win, that an answer whose server was KILLED (a second process, SIGKILL) is
 * closed by the next claim and by nothing else, and that nobody can write into an
 * answer that was closed.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { buildSupersedeRunBoundTurnsQuery } from "@/lib/assistant-turn-supersede";
import { getPostgresAsyncPool } from "@/lib/postgres-async";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { buildAssistantThreadMirrorDeleteQuery } from "@/lib/project-inheritance";

type Store = typeof import("@/lib/assistant-answer-store");

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const ROOT = path.resolve(__dirname, "../../..");
const SCHEMA = `t7964a_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
/** Short, so that a test can wait for the end of a lease. */
const LEASE_MS = 1_500;

let db: Client;
let store: Store;
const running: Array<() => void> = [];

type Checked = Parameters<Store["claimAnswer"]>[0]["checked"];
/** What a caller reads about a conversation when it checks who may write there. */
const NOBODY: Checked = { ownerUserId: null, teamId: null, orgId: null, assistantUserId: null };
const MINE: Checked = { ...NOBODY, ownerUserId: "u-1" };

async function conversation(of: Checked = MINE, id = `t-${randomUUID()}`): Promise<string> {
  await db.query(`INSERT INTO ${THREADS} (id, owner_user_id, team_id, org_id, assistant_user_id) VALUES ($1, $2, $3, $4, $5)`,
    [id, of.ownerUserId, of.teamId, of.orgId, of.assistantUserId]);
  return id;
}

const claim = (threadId: string, over: Partial<Parameters<Store["claimAnswer"]>[0]> = {}) =>
  store.claimAnswer({
    threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId: `m-${randomUUID()}`, promptMessageId: "p-1",
    slot: store.CONVERSATION_SLOT, leaseMs: LEASE_MS, ...over,
  });

/** Claim and expect to get it. */
async function start(threadId: string, over: Partial<Parameters<Store["claimAnswer"]>[0]> = {}) {
  const got = await claim(threadId, over);
  if (got.kind !== "started") throw new Error(`expected a new answer, got ${got.kind}`);
  return got;
}

const stop = (threadId: string, answer: string) => store.requestAnswerStop({ threadId, answer });

/** What a living run does all the time. Ends with the test. */
function keepAlive(runId: string): () => void {
  let on = true;
  void (async () => {
    while (on) {
      await store.checkAnswer(runId, { renew: true, leaseMs: LEASE_MS });
      await delay(150);
    }
  })();
  const stop = () => { on = false; };
  running.push(stop);
  return stop;
}

const row = async (runId: string) =>
  (await db.query(`SELECT status, end_reason, content, message_id FROM ${TURNS} WHERE run_id = $1`, [runId])).rows[0];

/** Another server: a process of its own that claims, renews, and can be killed.
 *  `blockMs`: once, it stands still that long and then goes on; `after` tells what
 *  it finds then: its order, and whether it could still write its end. */
async function otherServer(threadId: string, blockMs = 0): Promise<{ child: ChildProcess; runId: string; after: Promise<string> }> {
  const code = `
    const store = await import(${JSON.stringify(path.join(ROOT, "src/lib/assistant-answer-store.ts"))});
    globalThis.__cinatraPostgresSchemaInitialized = true;
    const got = await store.claimAnswer({ threadId: ${JSON.stringify(threadId)}, checked: ${JSON.stringify(MINE)}, askedBy: "u-1", assistantUserId: null,
      messageId: "m-other", promptMessageId: "p-1", slot: store.CONVERSATION_SLOT, leaseMs: ${LEASE_MS} });
    console.log("RUN " + got.runId);
    setInterval(() => void store.checkAnswer(got.runId, { renew: true, leaseMs: ${LEASE_MS} }), 150);
    if (${blockMs} > 0) setTimeout(async () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${blockMs});
      const order = await store.checkAnswer(got.runId, { renew: true, leaseMs: ${LEASE_MS} });
      const wrote = await store.endAnswer({ runId: got.runId, reason: "done", content: { content: "Too late" } });
      console.log("AFTER " + order + " " + wrote);
    }, 300);`;
  const child = spawn(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", "--input-type=module", "-e", code],
    { cwd: ROOT, env: { ...process.env, SUPABASE_SCHEMA: SCHEMA, SUPABASE_DB_URL: DB_URL, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  running.push(() => void child.kill("SIGKILL"));
  let out = "";
  let err = "";
  child.stderr?.on("data", (d) => { err += d; });
  child.stdout?.on("data", (d) => { out += d; });
  const says = (line: RegExp) =>
    new Promise<string>((resolve, reject) => {
      const look = () => {
        const found = line.exec(out);
        if (found) resolve(found[1]!);
      };
      child.stdout?.on("data", look);
      child.once("exit", (exit) => reject(new Error(`the second server ended (${exit}): ${err}`)));
    });
  const after = says(/AFTER (.+)/);
  after.catch(() => {}); // Only one test asks for it; the others kill the process.
  return { child, runId: await says(/RUN (\S+)/), after };
}

/** The delete of a conversation as the application does it: this process stands
 *  still until the database answers. Returns how long that took. */
function deleteOnTheSynchronousRoad(threadId: string): number {
  const from = Date.now();
  runPostgresQueriesSync({
    connectionString: DB_URL, transaction: true, queries: [buildAssistantThreadMirrorDeleteQuery(SCHEMA, threadId)],
  });
  return Date.now() - from;
}

describe.skipIf(!RUN)("the running answer of a conversation", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    store = await import("@/lib/assistant-answer-store");
  });
  afterEach(() => {
    for (const stop of running.splice(0)) stop();
  });
  afterAll(async () => {
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("lets one of twenty claims at the same time win, and refuses the others with its run", async () => {
    const threadId = await conversation();
    const claims = Array.from({ length: 20 }, () =>
      claim(threadId).then((got) => {
        if (got.kind === "started") keepAlive(got.runId);
        return got;
      }));
    const got = await Promise.all(claims);
    const winners = got.filter((g) => g.kind === "started");
    expect(winners).toHaveLength(1);
    expect(got.filter((g) => g.kind === "taken" && g.runId === winners[0]!.runId)).toHaveLength(19);
    expect((await db.query(`SELECT count(*)::int AS n FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows[0].n).toBe(1);
  });

  it("starts a message that was written directly after Stop", async () => {
    const threadId = await conversation();
    const first = await start(threadId);
    const quiet = keepAlive(first.runId);
    expect(await stop(threadId, first.runId)).toEqual({ runId: first.runId, running: true });
    const next = claim(threadId);
    expect(await store.checkAnswer(first.runId, { renew: false })).toBe("stop");
    // The new message arrives while the old answer still holds the place.
    await delay(400);
    expect((await row(first.runId)).status).toBe("running");
    quiet();
    expect(await store.endAnswer({ runId: first.runId, reason: "stopped", content: { content: "Half" } })).toBe("stopped");
    expect((await next).kind).toBe("started");
    expect(await row(first.runId)).toMatchObject({
      status: "completed", end_reason: "stopped", content: { content: "Half" },
    });
  });

  it("does not take a stopped answer for a living one, although it renewed just before the stop", async () => {
    const threadId = await conversation();
    const first = await start(threadId);
    const next = claim(threadId);
    await delay(100); // The claim has looked once.
    await store.checkAnswer(first.runId, { renew: true, leaseMs: LEASE_MS });
    await stop(threadId, first.runId);
    await delay(400);
    await store.endAnswer({ runId: first.runId, reason: "stopped", content: null });
    expect((await next).kind).toBe("started");
  });

  it("asks only a run of this conversation to stop", async () => {
    const [mine, other] = [await conversation(), await conversation()];
    const { runId } = await start(other);
    expect(await stop(mine, runId)).toBeNull();
    expect(await store.checkAnswer(runId, { renew: false })).toBe("go-on");
  });

  it("finds the answer to stop by the message that shows it, in its own conversation only", async () => {
    const [mine, other] = [await conversation(), await conversation()];
    const { runId } = await start(mine, { messageId: "m-shown" });
    expect(await stop(other, "m-shown")).toBeNull();
    expect(await store.checkAnswer(runId, { renew: false })).toBe("go-on");
    expect(await stop(mine, "m-shown")).toEqual({ runId, running: true });
    expect(await store.checkAnswer(runId, { renew: false })).toBe("stop");
    await store.endAnswer({ runId, reason: "stopped", content: null });
    expect(await stop(mine, "m-shown")).toEqual({ runId, running: false });
  });

  it.each([
    ["completed", "done", true],
    ["error", "lost", false],
  ])("finds at its next look how an answer ended while the request to stop waited for its row: %s, %s", async (status, reason, found) => {
    const threadId = await conversation();
    const { runId } = await start(threadId, { messageId: "m-ending" });
    const ending = new Client({ connectionString: DB_URL });
    await ending.connect();
    await ending.query("BEGIN");
    await ending.query(`UPDATE ${TURNS} SET status = $2, end_reason = $3 WHERE run_id = $1`, [runId, status, reason]);
    const asked = stop(threadId, "m-ending");
    await delay(200);
    await ending.query("COMMIT");
    await ending.end();
    expect(await asked).toBeNull();
    expect(await stop(threadId, "m-ending")).toEqual(found ? { runId, running: false } : null);
    expect((await db.query(`SELECT status, end_reason, stop_requested_at FROM ${TURNS} WHERE run_id = $1`, [runId])).rows)
      .toEqual([{ status, end_reason: reason, stop_requested_at: null }]);
  });

  it("keeps nothing of a stop that comes before the answer", async () => {
    const threadId = await conversation();
    expect(await stop(threadId, "m-early")).toBeNull();
    const { runId } = await start(threadId, { messageId: "m-early" });
    expect(await store.checkAnswer(runId, { renew: false })).toBe("go-on");
  });

  it("closes the answer of a killed server at the next claim, and lets it write nothing more", async () => {
    const threadId = await conversation();
    const { child, runId } = await otherServer(threadId);
    // While that server lives, its answer is safe, however long it takes.
    await delay(LEASE_MS + 300);
    expect(await claim(threadId)).toEqual({ kind: "taken", runId });

    child.kill("SIGKILL");
    const next = await start(threadId);
    keepAlive(next.runId);
    expect(next.runId).not.toBe(runId);
    expect(await row(runId)).toMatchObject({ status: "error", end_reason: "lost" });

    // A late writer of the dead answer changes nothing, not even with a text.
    expect(await store.checkAnswer(runId, { renew: true })).toBe("ended");
    expect(await store.endAnswer({ runId, reason: "done", content: { content: "Too late" } })).toBe(null);
    expect(await stop(threadId, runId)).toBeNull();
    expect(await row(runId)).toMatchObject({ status: "error", end_reason: "lost", content: null });
    expect(await store.checkAnswer(next.runId, { renew: false })).toBe("go-on");
  });

  it("lets a server that stood still for longer than its lease write nothing more", async () => {
    const threadId = await conversation();
    const { runId, after } = await otherServer(threadId, 2 * LEASE_MS);
    await delay(500); // It stands still now.
    const next = await start(threadId);
    keepAlive(next.runId);
    expect(await after).toBe("ended null");
    expect(await row(runId)).toMatchObject({ status: "error", end_reason: "lost", content: null });
    expect(await row(next.runId)).toMatchObject({ status: "running" });
  });

  it("does not hold up this server when a conversation is deleted during a claim", async () => {
    for (let turns = 0; turns < 40; turns += 1) {
      const threadId = await conversation();
      const claimed = claim(threadId).then((got) => got.kind, (error: Error) => error.message);
      for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(deleteOnTheSynchronousRoad(threadId), `after ${turns} turns`).toBeLessThan(2_000);
      expect(["started", "gone"]).toContain(await claimed);
    }
  });

  it("does not deadlock with the delete of a conversation that has a lost answer", async () => {
    for (let round = 0; round < 150; round += 1) {
      const threadId = await conversation();
      await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id, answer_slot, lease_expires_at)
        VALUES ($1, $1, $1, $2, now() - interval '1 second')`, [threadId, store.CONVERSATION_SLOT]);
      const [claimed] = await Promise.all([
        claim(threadId).then((got) => got.kind, (error: Error) => error.message),
        db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]),
      ]);
      expect(["started", "gone"]).toContain(claimed);
    }
  });

  it("says that the conversation is gone when it was deleted while the claim waits", async () => {
    const threadId = await conversation();
    await start(threadId, { leaseMs: 60_000 });
    const waiting = claim(threadId);
    await delay(100);
    deleteOnTheSynchronousRoad(threadId);
    expect(await waiting).toEqual({ kind: "gone" });
  });

  it("checks the owner again at each try of a claim that waits", async () => {
    const threadId = await conversation();
    await start(threadId, { leaseMs: 60_000 });
    const waiting = claim(threadId);
    await delay(400); // It has looked twice.
    deleteOnTheSynchronousRoad(threadId);
    await conversation({ ...NOBODY, ownerUserId: "u-2" }, threadId);
    await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id, message_id, answer_slot, lease_expires_at)
      VALUES ($1, $1, $1, 'm-2', $2, now() - interval '1 second')`, [threadId, store.CONVERSATION_SLOT]);
    expect(await waiting).toEqual({ kind: "gone" });
    // Nothing of the conversation of the other owner has changed.
    const turns = await db.query(`SELECT id, status, end_reason FROM ${TURNS} WHERE thread_id = $1`, [threadId]);
    expect(turns.rows).toEqual([{ id: threadId, status: "running", end_reason: null }]);
  });

  it("checks the owner in the statement that writes the answer", async () => {
    const threadId = await conversation();
    const other = new Client({ connectionString: DB_URL });
    await other.connect();
    try {
      // The other change is not visible yet when the claim begins, and is when it writes.
      await other.query("BEGIN");
      await other.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
      await other.query(`INSERT INTO ${THREADS} (id, owner_user_id) VALUES ($1, 'u-2')`, [threadId]);
      const waiting = claim(threadId);
      await delay(300);
      await other.query("COMMIT");
      expect(await waiting).toEqual({ kind: "gone" });
    } finally {
      await other.end();
    }
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rowCount).toBe(0);
  });

  it.each<[string, Checked, Checked]>([
    ["another owner has it", MINE, { ...MINE, ownerUserId: "u-2" }],
    ["it had no owner, and now another one has it", NOBODY, { ...NOBODY, ownerUserId: "u-2" }],
    ["another team has it", { ...NOBODY, teamId: "team-1" }, { ...NOBODY, teamId: "team-2" }],
    ["it had no owner, and now a team has it", NOBODY, { ...NOBODY, teamId: "team-2" }],
    ["it is in another organization", { ...MINE, orgId: "org-1" }, { ...MINE, orgId: "org-2" }],
    ["the asker was its assistant and is not any more", { ...NOBODY, ownerUserId: "u-9", orgId: "org-1", assistantUserId: "u-1" }, { ...NOBODY, ownerUserId: "u-9", orgId: "org-1" }],
  ])("does not claim in a conversation that is not the checked one: %s", async (_name, checked, now) => {
    const threadId = await conversation(now);
    expect(await claim(threadId, { checked })).toEqual({ kind: "gone" });
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rowCount).toBe(0);
  });

  it.each<[string, Checked, Checked]>([
    ["an administrator asks in the conversation of another person", { ...MINE, ownerUserId: "u-9" }, { ...MINE, ownerUserId: "u-9" }],
    ["it belongs to a team", { ...NOBODY, teamId: "team-1" }, { ...NOBODY, teamId: "team-1" }],
    ["it has no owner", NOBODY, NOBODY],
    ["its first save gave it to the asker", NOBODY, { ...MINE, orgId: "org-1" }],
    ["its first save gave it an organization", { ...MINE, ownerUserId: "u-9" }, { ...MINE, ownerUserId: "u-9", orgId: "org-1" }],
  ])("claims in the conversation that was checked: %s", async (_name, checked, now) => {
    expect((await claim(await conversation(now), { checked })).kind).toBe("started");
  });

  it("frees the conversation when a stopped answer never ends", async () => {
    const threadId = await conversation();
    const first = await start(threadId);
    keepAlive(first.runId); // It goes on renewing, and must not get more time.
    await stop(threadId, first.runId);
    expect((await claim(threadId)).kind).toBe("started");
    expect(await row(first.runId)).toMatchObject({ status: "error", end_reason: "lost" });
  });

  it("gives one answer to a message that was asked twice", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1" });
    const quiet = keepAlive(first.runId);
    const joined = { kind: "joined", runId: first.runId, turnId: first.turnId, reader: expect.any(String) };
    expect(await claim(threadId, { messageId: "m-1" })).toEqual(joined);
    quiet();
    await store.endAnswer({ runId: first.runId, reason: "done", content: { content: "Four" } });
    expect(await claim(threadId, { messageId: "m-1" })).toEqual(joined);
  });

  it("gives one answer to a message that was asked twenty times at the same moment", async () => {
    const threadId = await conversation();
    const got = await Promise.all(Array.from({ length: 20 }, () =>
      claim(threadId, { messageId: "m-1" }).then((g) => {
        if (g.kind === "started") keepAlive(g.runId);
        return g;
      })));
    const { runId } = got.find((g) => g.kind === "started") as { runId: string };
    expect(got.filter((g) => g.kind === "joined" && g.runId === runId)).toHaveLength(19);
  });

  it("leaves a lost answer with its message when another answer has the place", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1" });
    const second = await start(threadId, { messageId: "m-2" });
    keepAlive(second.runId);
    expect(await claim(threadId, { messageId: "m-1" })).toEqual({ kind: "taken", runId: second.runId });
    expect(await row(first.runId)).toMatchObject({ end_reason: "lost", message_id: "m-1" });
  });

  it("ends an answer also when its text holds what the database cannot store", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId);
    const content = { content: "a\u0000b \ud83d", parts: [{ text: "\\u0000 stays", args: { "na\u0000me \ud83d": 1 } }] };
    expect(await store.endAnswer({ runId, reason: "done", content })).toBe("done");
    expect((await row(runId)).content).toEqual({ content: "ab \ufffd", parts: [{ text: "\\u0000 stays", args: { "name \ufffd": 1 } }] });
  });

  it("loses no value of an answer when a name in it cannot be stored as it is", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId);
    const args = { "na\u0000me": 1, name: 2, "name\u0000": 3, "half \ud83d": 4, "half \ud83c": 5, "half \ufffd": 6 };
    expect(await store.endAnswer({ runId, reason: "done", content: { args } })).toBe("done");
    const stored = (await row(runId)).content.args;
    expect(Object.values(stored).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    // A name that can be stored as it is keeps its value.
    expect(stored).toMatchObject({ name: 2, "half \ufffd": 6 });
  });

  it("gives a new answer to that message when the first one was lost", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1" });
    // Its server says nothing more.
    const second = await start(threadId, { messageId: "m-1" });
    expect(await row(first.runId)).toMatchObject({ end_reason: "lost", message_id: "m-1" });
    expect(await row(second.runId)).toMatchObject({ status: "running", message_id: "m-1" });
  });

  it("keeps the one answer of a message when its page cannot read it any more: asked again, it is that answer", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1" });
    await store.endAnswer({ runId: first.runId, reason: "error", left: true, content: { content: "Fo" } });
    expect(await claim(threadId, { messageId: "m-1" })).toMatchObject({ kind: "joined", runId: first.runId, turnId: first.turnId });
    // The database itself refuses a second one.
    await expect(db.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, status, message_id) VALUES ('second', $1, 'second', 'running', 'm-1')`, [threadId],
    )).rejects.toMatchObject({ code: "23505" });
  });

  it("lets an answer that its page cannot read go on without its place, and end beside the next ones", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1", leaseMs: 60_000 });
    expect(await store.checkAnswer(first.runId, { renew: true, left: true })).toBe("go-on");
    // The next question starts without a wait.
    const from = Date.now();
    const next = await start(threadId, { messageId: "m-2", leaseMs: 60_000 });
    expect(Date.now() - from).toBeLessThan(200);
    await store.endAnswer({ runId: next.runId, reason: "done", content: { content: "Five" } });
    const last = await start(threadId, { messageId: "m-3", leaseMs: 60_000 });

    expect(await store.checkAnswer(first.runId, { renew: true, left: true })).toBe("go-on");
    expect(await store.endAnswer({ runId: first.runId, reason: "done", left: true, content: { content: "Four" } })).toBe("done");
    expect(await row(first.runId)).toMatchObject({ status: "completed", end_reason: "left", content: { content: "Four" } });
    expect(await row(next.runId)).toMatchObject({ status: "completed", end_reason: "done", content: { content: "Five" } });
    expect(await row(last.runId)).toMatchObject({ status: "running", end_reason: null, content: null });
    // The place still belongs to the last one.
    keepAlive(last.runId);
    expect(await claim(threadId, { messageId: "m-4" })).toEqual({ kind: "taken", runId: last.runId });
  });

  it("closes an answer that its page cannot read when its server is gone, and not before", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId, { messageId: "m-1" });
    await store.checkAnswer(runId, { renew: true, left: true });
    await delay(LEASE_MS + 200);
    const next = await start(threadId, { messageId: "m-2" });
    expect(await row(runId)).toMatchObject({ status: "running" });
    await store.endAnswer({ runId: next.runId, reason: "done", content: null });
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = lease_expires_at - $2::int * interval '1 millisecond' WHERE run_id = $1`,
      [runId, store.LEFT_LEASE_MS]);
    await start(threadId, { messageId: "m-3" });
    expect(await row(runId)).toMatchObject({ status: "error", end_reason: "lost" });
  });

  describe("an answer that is read again after its first page could not read it any more", () => {
    const place = async (runId: string) =>
      (await db.query(
        `SELECT answer_slot AS slot, end_reason AS reason,
                lease_expires_at < clock_timestamp() + interval '1 minute' AS soon FROM ${TURNS} WHERE run_id = $1`, [runId])).rows[0];
    const gone = { slot: null, reason: "left" };
    const taken = { slot: "conversation", reason: null };

    it("has its place again, keeps it while somebody reads, and gives it up after that", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      const threadId = await conversation();
      const { runId } = await start(threadId, { messageId: "m-1" });
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject({ ...gone, soon: false });
      expect(await store.readAgain(runId, "reader-1")).toEqual({ lease: expect.any(String), alive: true });
      // Its server can be gone since, so nobody waits ten minutes for it.
      expect(await place(runId)).toMatchObject({ ...taken, soon: true });
      // Its own server only knows that the first page cannot read it any more.
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject({ ...taken, soon: true });
      await store.stopReading(runId, "reader-1");
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject(gone);
    });

    it("ends as every other answer while somebody reads it, and as one without a page when nobody does", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      for (const [read, reason] of [[true, "done"], [false, "left"]] as const) {
        const { runId } = await start(await conversation(), { messageId: "m-1" });
        if (read) await store.readAgain(runId, "reader-1");
        await store.endAnswer({ runId, reason: "done", left: true, content: null });
        expect(await row(runId)).toMatchObject({ status: "completed", end_reason: reason });
        expect(await store.readAgain(runId, "reader-1")).toBe(null);
      }
    });

    it("does not count a reader whose server is gone for long", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      const { runId } = await start(await conversation(), { messageId: "m-1" });
      await store.readAgain(runId, "reader-1");
      await db.query(`UPDATE ${TURNS} SET read_by = jsonb_build_object('reader-1', clock_timestamp()) WHERE run_id = $1`, [runId]);
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject(gone);
    });

    it("keeps its place when one of two readers goes", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      const { runId } = await start(await conversation(), { messageId: "m-1" });
      await store.readAgain(runId, "reader-1");
      await store.readAgain(runId, "reader-2");
      await store.stopReading(runId, "reader-1");
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject(taken);
      await store.stopReading(runId, "reader-2");
      await store.checkAnswer(runId, { renew: true, left: true });
      expect(await place(runId)).toMatchObject(gone);
    });

    it("goes on beside the answer that took the place, also when both want it at the same moment", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      for (let round = 0; round < 10; round += 1) {
        const threadId = await conversation();
        const first = await start(threadId, { messageId: "m-1" });
        await store.checkAnswer(first.runId, { renew: true, left: true });
        const ends = keepAlive(first.runId);
        const [found, next] = await Promise.all([store.readAgain(first.runId, "reader-1"), claim(threadId, { messageId: "m-2", leaseMs: 60_000 })]);
        expect(found).toMatchObject({ alive: true });
        const { rows } = await db.query(`SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND status = 'running' AND answer_slot IS NOT NULL`, [threadId]);
        expect(rows).toHaveLength(1);
        expect(rows).toEqual([{ run_id: next.kind === "started" ? next.runId : first.runId }]);
        ends();
      }
    });

    it("takes no place among several assistants", async () => {
      expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
      const threadId = await conversation();
      await db.query(`UPDATE "${SCHEMA}"."assistant_threads" SET scalars = '{"slackMode": true}' WHERE id = $1`, [threadId]);
      const { runId } = await start(threadId, { messageId: "m-1" });
      await store.checkAnswer(runId, { renew: true, left: true });
      await store.readAgain(runId, "reader-1");
      expect(await place(runId)).toMatchObject({ slot: null, reason: null });
    });
  });

  it("tells a reader at once that an answer without its page is no longer renewed", async () => {
    expect(store.readAgain, "a reader is known to the answer").toBeTypeOf("function");
    const { runId } = await start(await conversation(), { messageId: "m-1" });
    await store.checkAnswer(runId, { renew: true, left: true });
    // Its server ended 25 seconds ago, and nobody has read it since.
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = lease_expires_at - interval '25 seconds' WHERE run_id = $1`, [runId]);
    expect(await store.readAgain(runId, "reader-1")).toMatchObject({ alive: false });
    // The server only stood still.
    await store.checkAnswer(runId, { renew: true, left: true });
    expect(await store.readAgain(runId, "reader-1")).toMatchObject({ alive: true });
  });

  it("waits as long for an answer that lost its page as for another one, when its message is asked again", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { messageId: "m-1" });
    await store.checkAnswer(first.runId, { renew: true, left: true });
    // Its server can be gone too. Then ten minutes would be long.
    const waiting = claim(threadId, { messageId: "m-1" });
    await delay(600);
    const { rows } = await db.query(`SELECT lease_expires_at < clock_timestamp() + interval '21 seconds' AS soon FROM ${TURNS} WHERE run_id = $1`, [first.runId]);
    expect(rows).toEqual([{ soon: true }]);
    // It is not.
    keepAlive(first.runId);
    expect(await waiting).toMatchObject({ kind: "joined", runId: first.runId, turnId: first.turnId });
  });

  it("lets several assistants answer at the same time", async () => {
    const threadId = await conversation();
    const got = await Promise.all(
      ["a", "b", "c"].map((assistantUserId) => claim(threadId, { assistantUserId, slot: null })));
    expect(got.map((g) => g.kind)).toEqual(["started", "started", "started"]);
  });

  it("writes the turn of the person before the answer, and nothing for a refused claim", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId, { withQuestion: true });
    keepAlive(runId);
    expect((await claim(threadId, { withQuestion: true })).kind).toBe("taken");
    const { rows } = await db.query(`SELECT role, status FROM ${TURNS} WHERE thread_id = $1 ORDER BY created_at, id`, [threadId]);
    expect(rows).toEqual([{ role: "user", status: "completed" }, { role: "assistant", status: "running" }]);
  });

  it("leaves no running answer behind when the turn of the person cannot be written", async () => {
    const threadId = await conversation();
    await db.query(`ALTER TABLE ${TURNS} ADD CONSTRAINT no_question CHECK (thread_id <> '${threadId}' OR role <> 'user')`);
    try {
      await expect(claim(threadId, { withQuestion: true })).rejects.toThrow(/no_question/);
    } finally {
      await db.query(`ALTER TABLE ${TURNS} DROP CONSTRAINT no_question`);
    }
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rowCount).toBe(0);
  });

  it("is not blocked by old running rows, and does not touch them", async () => {
    const threadId = await conversation();
    await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id) VALUES ($1, $3, $1), ($2, $3, $2)`,
      [`old-1-${threadId}`, `old-2-${threadId}`, threadId]);
    expect((await claim(threadId)).kind).toBe("started");
    const old = await db.query(`SELECT status, end_reason FROM ${TURNS} WHERE thread_id = $1 AND answer_slot IS NULL`, [threadId]);
    expect(old.rows).toEqual([{ status: "running", end_reason: null }, { status: "running", end_reason: null }]);
  });

  it("gives no place to an old running row that is read again, and calls it alive as long as it can be", async () => {
    const threadId = await conversation();
    const old = `old-${threadId}`;
    await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id) VALUES ($1, $2, $1)`, [old, threadId]);
    // Its server is of before and renews nothing. It lives, so its reader must not get an error.
    expect(await store.readAgain(old, "reader-1")).toEqual({ lease: null, alive: true });
    expect((await claim(threadId, { signal: AbortSignal.timeout(5_000) })).kind).toBe("started");
    expect(await row(old)).toMatchObject({ status: "running" });
    // No answer of such a server takes that long.
    await db.query(`UPDATE ${TURNS} SET created_at = now() - interval '11 minutes' WHERE id = $1`, [old]);
    expect(await store.readAgain(old, "reader-1")).toMatchObject({ alive: false });
  });

  it.each([
    ["the answer was written", 2],
    ["everything was read", 3],
  ])("leaves nothing behind when the reply to a claim is lost after %s, and is asked again", async (_when, statement) => {
    const threadId = await conversation();
    // Another answer of this conversation runs in another place. It must stay.
    const { runId: other } = await start(threadId, { slot: null });
    const pool = getPostgresAsyncPool(DB_URL);
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    vi.spyOn(pool, "connect").mockImplementationOnce((async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...given: unknown[]) => Promise<unknown>;
      let asked = 0;
      client.query = (async (...given: unknown[]) => {
        const reply = await query(...given);
        asked += 1;
        if (asked < statement) return reply;
        client.query = query as never;
        throw new Error("Connection terminated unexpectedly");
      }) as never;
      return client;
    }) as never);
    // Long, so that the end of a lease does not help.
    const again = { messageId: "m-1", withQuestion: true, leaseMs: 60_000, signal: AbortSignal.timeout(5_000) };
    await expect(claim(threadId, again)).rejects.toThrow("terminated");
    expect((await claim(threadId, again)).kind).toBe("started");
    expect(await row(other)).toMatchObject({ status: "running" });
    const { rows } = await db.query(`SELECT role FROM ${TURNS} WHERE thread_id = $1 AND run_id IS DISTINCT FROM $2 ORDER BY created_at, id`, [threadId, other]);
    expect(rows).toEqual([{ role: "user" }, { role: "assistant" }]);
  });

  it("knows the end that a run wrote, also when nobody read it, and no other one", async () => {
    expect(store.storedEnd, "a run can ask for its end").toBeTypeOf("function");
    const end = async (reason: "done" | "error", left = false) => {
      const { runId } = await start(await conversation());
      expect(await store.storedEnd(runId, reason)).toBe(null);
      await store.endAnswer({ runId, reason, left, content: { content: "Four" } });
      return runId;
    };
    const [done, gone, failed] = [await end("done"), await end("done", true), await end("error")];
    expect([await store.storedEnd(done, "done"), await store.storedEnd(gone, "done"), await store.storedEnd(failed, "error")]).toEqual(["done", "done", "error"]);
    expect(await store.storedEnd(failed, "done")).toBe(null);
    const lost = await end("error");
    await db.query(`UPDATE ${TURNS} SET end_reason = 'lost' WHERE run_id = $1`, [lost]);
    expect(await store.storedEnd(lost, "error")).toBe(null);
  });

  it.each([["that a page reads", false, "stopped"], ["without its page", true, "left"]])(
    "never calls an answer done that was told to stop, and keeps its text: one %s", async (_which, left, end_reason) => {
      const threadId = await conversation();
      const { runId } = await start(threadId);
      // "Stop" comes at the moment when the run writes its end.
      const other = new Client({ connectionString: DB_URL });
      await other.connect();
      await other.query("BEGIN");
      await other.query(`UPDATE ${TURNS} SET stop_requested_at = clock_timestamp() WHERE run_id = $1`, [runId]);
      const ended = store.endAnswer({ runId, reason: "done", left, content: { content: "Four" } });
      await delay(200);
      await other.query("COMMIT");
      await other.end();
      expect(await ended).toBe("stopped");
      expect(await row(runId)).toMatchObject({ status: "completed", end_reason, content: { content: "Four" } });
      // The same for a run that got no reply.
      expect([await store.storedEnd(runId, "done"), await store.storedEnd(runId, "stopped")]).toEqual(["stopped", "stopped"]);
    });

  it("tells the readers of a conversation which of its answers somebody stopped", async () => {
    const { listAssistantTurns } = await import("@/lib/assistant-thread-store");
    const threadId = await conversation();
    const say = async (reason: "done" | "stopped" | "error", stops: boolean, left = false) => {
      const { runId } = await start(threadId);
      if (stops) await stop(threadId, runId);
      await store.endAnswer({ runId, reason, left, content: null });
      return runId;
    };
    const ended = [
      await say("done", false), await say("stopped", true), await say("done", true), await say("stopped", true, true), await say("error", true),
    ];
    const { runId: running } = await start(threadId);
    await stop(threadId, running);
    const read = listAssistantTurns(threadId).map(({ runId, status, stopped }) => [runId, status, stopped]);
    expect(read).toEqual([
      [ended[0], "completed", undefined], [ended[1], "completed", true], [ended[2], "completed", true],
      [ended[3], "completed", true], [ended[4], "error", undefined], [running, "running", undefined],
    ]);
  });

  it("keeps an error of an answer that was told to stop", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId);
    await stop(threadId, runId);
    expect(await store.endAnswer({ runId, reason: "error", content: null })).toBe("error");
    expect([await store.storedEnd(runId, "error"), await row(runId)]).toMatchObject(["error", { status: "error", end_reason: "error" }]);
  });

  it("keeps an answer away that the person removed while it still ran, also after its end", async () => {
    const threadId = await conversation();
    const [{ runId }, { runId: other }] = [await start(threadId, { slot: null }), await start(threadId, { slot: null })];
    const { text, values } = buildSupersedeRunBoundTurnsQuery({
      schema: SCHEMA, threadId, keptIds: [], removedIds: [], removedRunIds: [runId], mirrorPrefix: "legacy:", actorUserId: "u-1",
    });
    await db.query(text, values);
    for (const ends of [runId, other]) {
      await store.endAnswer({ runId: ends, reason: "done", content: { format: "assistant-turn-v1", content: "Four" } });
    }
    const { rows } = await db.query(`SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND superseded_at IS NULL`, [threadId]);
    expect(rows).toEqual([{ run_id: other }]);
  });

  it("tells the run when its conversation was deleted", async () => {
    const threadId = await conversation();
    const { runId } = await start(threadId);
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    expect(await store.checkAnswer(runId, { renew: true })).toBe("ended");
    expect(await store.endAnswer({ runId, reason: "done", content: { content: "Four" } })).toBe(null);
  });

  it("claims in one transaction with a statement that counts only for the winner", async () => {
    const threadId = await conversation();
    const title = async () => (await db.query(`SELECT title FROM ${THREADS} WHERE id = $1`, [threadId])).rows[0].title;
    const lock = { text: `SELECT 1 FROM ${THREADS} WHERE id = $1 FOR KEY SHARE`, values: [threadId] };
    const send = (words: string, ...more: { text: string; values: unknown[] }[]) => {
      const { turnId, queries, read } = store.buildAnswerClaim(
        { threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, messageId: words, promptMessageId: "p-1", slot: store.CONVERSATION_SLOT });
      const mark = {
        text: `UPDATE ${THREADS} SET title = $2 WHERE id = $1 AND EXISTS (SELECT 1 FROM ${TURNS} WHERE id = $3)`,
        values: [threadId, words, turnId],
      };
      const [, ...results] = runPostgresQueriesSync({
        connectionString: DB_URL, transaction: true, queries: [lock, ...queries, mark, ...more],
      });
      return read(results);
    };
    expect(() => send("fails", { text: "SELECT 1 / 0", values: [] })).toThrow(/zero/);
    expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rowCount).toBe(0);
    expect(send("first")).toMatchObject({ kind: "started" });
    expect(send("second")).toMatchObject({ kind: "held", sameMessage: false, running: true });
    expect(await title()).toBe("first");
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    expect(send("third")).toEqual({ kind: "gone" });
  });

  it("stops waiting when nobody waits for the claim any more", async () => {
    const threadId = await conversation();
    await start(threadId, { leaseMs: 60_000 });
    const gone = new AbortController();
    const waiting = claim(threadId, { signal: gone.signal });
    setTimeout(() => gone.abort(), 100);
    await expect(waiting).rejects.toThrow(/abort/i);
  });
});
