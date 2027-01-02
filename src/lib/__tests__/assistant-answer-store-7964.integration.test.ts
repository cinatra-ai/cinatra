/**
 * cinatra#7964: one running answer per conversation, on a real Postgres.
 *
 * What a stand-in cannot show: that the index lets one of many claims win, that an answer
 * whose server was KILLED (a second process, SIGKILL) is closed by the next claim, that
 * nobody can write into an answer that was closed, which text Postgres refuses, and what a
 * save of the page can write.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { getPostgresAsyncPool } from "@/lib/postgres-async";

type Store = typeof import("@/lib/assistant-answer-store");
type Asked = Parameters<Store["claimAnswer"]>[0];
type Owner = Asked["checked"];

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const ROOT = path.resolve(__dirname, "../../..");
const SCHEMA = `t7964a_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
/** Short, so that a test can wait for the end of a lease, and twenty renewals long, so that
 *  a slow machine does not end one. */
const LEASE_MS = 3_000;
const NOBODY: Owner = { ownerUserId: null, teamId: null };
const MINE: Owner = { ownerUserId: "u-1", teamId: null };
const LOST = { status: "error", end_reason: "lost", content: null, answer_slot: "conversation", lease_expires_at: null };
type End = Omit<Parameters<Store["endAnswer"]>[0], "runId">;
const text = (content: string) => ({ format: "assistant-turn-v1", role: "assistant", content }) as End["content"];
const [DONE, HALF, NO_TEXT, REFUSED]: End[] = [
  { status: "completed", content: text("All") }, { status: "error", content: text("Half") }, { status: "error" },
  { status: "completed", content: text("Hi \u0000") },
] as End[];

let db: Client;
let store: Store;
const running: Array<() => void> = [];

async function conversation(of: Owner = MINE, { id = `t-${randomUUID()}`, several = false } = {}): Promise<string> {
  await db.query(`INSERT INTO ${THREADS} (id, owner_user_id, team_id, scalars) VALUES ($1, $2, $3, $4)`,
    [id, of.ownerUserId, of.teamId, several ? { slackMode: true } : null]);
  return id;
}
const claim = (threadId: string, over: Partial<Asked> = {}) =>
  store.claimAnswer({ threadId, checked: MINE, askedBy: "u-1", assistantUserId: null, signal: new AbortController().signal, leaseMs: LEASE_MS, ...over });
/** Claim, and expect to get it. */
async function start(threadId: string, over: Partial<Asked> = {}): Promise<string> {
  const got = await claim(threadId, over);
  if (got.kind !== "started") throw new Error(`expected a new answer, got ${got.kind}`);
  return got.runId;
}
/** What a living run does all the time. Ends with the test. */
function keepAlive(runId: string): void {
  const timer = setInterval(() => void store.renewAnswer(runId, { left: false, leaseMs: LEASE_MS }), 150);
  running.push(() => clearInterval(timer));
}
const row = async (runId: string) =>
  (await db.query(`SELECT status, end_reason, content, answer_slot, lease_expires_at FROM ${TURNS} WHERE run_id = $1`, [runId])).rows[0];
const count = async (threadId: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows[0].n;

/** Another server: a process of its own that claims, renews, and can be killed. With
 *  `blockMs` it once stands still that long, and then says what it could still write. */
async function otherServer(threadId: string, blockMs = 0): Promise<{ child: ChildProcess; runId: string; after: Promise<string> }> {
  const code = `
    const store = await import(${JSON.stringify(path.join(ROOT, "src/lib/assistant-answer-store.ts"))});
    globalThis.__cinatraPostgresSchemaInitialized = true;
    const { runId } = await store.claimAnswer({ threadId: ${JSON.stringify(threadId)}, checked: ${JSON.stringify(MINE)}, askedBy: "u-1",
      assistantUserId: null, signal: new AbortController().signal, leaseMs: ${LEASE_MS} });
    console.log("RUN " + runId);
    const renew = () => store.renewAnswer(runId, { left: false, leaseMs: ${LEASE_MS} });
    setInterval(() => void renew(), 150);
    if (${blockMs} > 0) setTimeout(async () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${blockMs});
      console.log("AFTER " + await renew() + " " + await store.endAnswer({ runId, status: "completed", content: { content: "Too late" } }));
    }, 300);`;
  const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "--input-type=module", "-e", code], {
    cwd: ROOT, env: { ...process.env, SUPABASE_SCHEMA: SCHEMA, SUPABASE_DB_URL: DB_URL, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(() => void child.kill("SIGKILL"));
  let [out, err] = ["", ""];
  child.stderr?.on("data", (d) => { err += d; });
  child.stdout?.on("data", (d) => { out += d; });
  const says = (line: RegExp) => new Promise<string>((resolve, reject) => {
    child.stdout?.on("data", () => {
      const found = line.exec(out);
      if (found) resolve(found[1]!);
    });
    child.once("exit", (exit) => reject(new Error(`the second server ended (${exit}): ${err}`)));
  });
  const after = says(/AFTER (.+)/);
  after.catch(() => {}); // Only one test asks for it; the other kills the process.
  return { child, runId: await says(/RUN (\S+)/), after };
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

  it("lets one of twenty claims at the same time win", async () => {
    const threadId = await conversation();
    const got = await Promise.all(Array.from({ length: 20 }, () => claim(threadId).then((found) => {
      if (found.kind === "started") keepAlive(found.runId);
      return found.kind;
    })));
    expect(got.sort()).toEqual(["started", ...Array(19).fill("taken")]);
    expect(await count(threadId)).toBe(1);
  });

  it("closes the answer of a killed server at the next claim, and lets it write nothing more", async () => {
    const threadId = await conversation();
    const { child, runId } = await otherServer(threadId);
    // While that server lives, its answer is safe, however long it takes.
    await delay(LEASE_MS + 300);
    expect(await claim(threadId)).toEqual({ kind: "taken" });
    child.kill("SIGKILL");
    const next = await start(threadId);
    expect([await store.renewAnswer(runId, { left: false }), await store.renewAnswer(runId, { left: true }),
      await store.endAnswer({ runId, status: "completed", content: { content: "Too late" } })]).toEqual([false, false, false]);
    expect(await row(runId)).toEqual(LOST);
    expect(await row(next)).toMatchObject({ status: "running", answer_slot: "conversation" });
  });

  it("lets a server that stood still for longer than its lease write nothing more", async () => {
    const threadId = await conversation();
    const { runId, after } = await otherServer(threadId, 2 * LEASE_MS);
    await delay(500); // It stands still now.
    const next = await start(threadId);
    keepAlive(next);
    expect(await after).toBe("false false");
    expect([await row(runId), (await row(next)).status]).toEqual([LOST, "running"]);
  });

  it("starts at once when the other answer ends, and when its page goes away", async () => {
    const threadId = await conversation();
    const first = await start(threadId, { leaseMs: 60_000 });
    const second = start(threadId, { leaseMs: 60_000 });
    await delay(400);
    const from = performance.now();
    expect(await store.endAnswer({ runId: first, status: "completed", content: { content: "All" } })).toBe(true);
    const third = second.then(() => start(threadId, { leaseMs: 60_000 }));
    const left = await second;
    await delay(400);
    expect(await store.renewAnswer(left, { left: true })).toBe(true);
    const last = await third;
    // Two looks and the pause between them, not the end of a lease.
    expect(performance.now() - from).toBeLessThan(5_000);
    // It goes on beside the next one. A late renewal gives it no lease again, and it is stored at its end.
    expect(await store.renewAnswer(left, { left: false })).toBe(true);
    expect(await row(left)).toEqual({ status: "running", end_reason: null, content: null, answer_slot: null, lease_expires_at: null });
    expect(await store.endAnswer({ runId: left, status: "error", content: { content: "Half" } })).toBe(true);
    expect([await row(first), await row(left), (await row(last)).status]).toEqual([
      { status: "completed", end_reason: "done", content: { content: "All" }, answer_slot: "conversation", lease_expires_at: null },
      { status: "error", end_reason: "error", content: { content: "Half" }, answer_slot: null, lease_expires_at: null },
      "running",
    ]);
  });

  it("closes no answer without a place: one that its page left, and one of several assistants", async () => {
    const [one, group] = [await conversation(), await conversation(MINE, { several: true })];
    const left = await start(one);
    await store.renewAnswer(left, { left: true });
    const both = await Promise.all(["a", "b"].map((assistantUserId) => start(group, { assistantUserId })));
    await store.renewAnswer(both[0]!, { left: false });
    await delay(LEASE_MS + 200);
    await start(one);
    await start(group);
    for (const runId of [left, ...both]) {
      expect(await row(runId)).toEqual({ status: "running", end_reason: null, content: null, answer_slot: null, lease_expires_at: null });
    }
  });

  it.each<[string, Owner, Owner | null, string]>([
    ["it is as it was", MINE, MINE, "started"],
    ["it has the same owner, and that is not the asker", { ...MINE, ownerUserId: "u-9" }, { ...MINE, ownerUserId: "u-9" }, "started"],
    ["it belongs to a team", { ...NOBODY, teamId: "team-1" }, { ...NOBODY, teamId: "team-1" }, "started"],
    ["it has no owner", NOBODY, NOBODY, "started"],
    ["its first save gave it to the asker", NOBODY, MINE, "started"],
    ["its first save gave it a team", MINE, { ...MINE, teamId: "team-1" }, "started"],
    ["another owner has it", MINE, { ...MINE, ownerUserId: "u-2" }, "gone"],
    ["it lost its owner", MINE, NOBODY, "gone"],
    ["it had no owner, and now another one has it", NOBODY, { ...NOBODY, ownerUserId: "u-2" }, "gone"],
    ["it had no owner, and now a team has it", NOBODY, { ...NOBODY, teamId: "team-2" }, "gone"],
    ["another team has it", { ...NOBODY, teamId: "team-1" }, { ...NOBODY, teamId: "team-2" }, "gone"],
    ["it was deleted", MINE, null, "gone"],
  ])("checks at each try whose conversation it is: %s", async (_name, checked, now, kind) => {
    const threadId = now ? await conversation(now) : "t-nowhere";
    expect((await claim(threadId, { checked })).kind).toBe(kind);
    // The same when it became so while the claim waited.
    const later = await conversation(checked);
    await start(later, { checked, leaseMs: 60_000 });
    const waiting = claim(later, { checked });
    await delay(300);
    await db.query("BEGIN"); // So that no look of the claim falls between the two.
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [later]);
    if (now) await conversation(now, { id: later });
    await db.query("COMMIT");
    expect((await waiting).kind).toBe(kind);
    expect(await count(later)).toBe(kind === "started" ? 1 : 0);
  });

  it("does not deadlock with the delete of a conversation that has a lost answer", async () => {
    for (let round = 0; round < 60; round += 1) {
      const threadId = await conversation();
      await start(threadId, { leaseMs: -1 });
      const [claimed] = await Promise.all([claim(threadId), db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId])]);
      expect(["started", "gone"]).toContain(claimed.kind);
    }
  });

  it("stops waiting when its page goes away, and leaves nothing behind", async () => {
    const threadId = await conversation();
    await start(threadId, { leaseMs: 60_000 });
    const page = new AbortController();
    const waiting = claim(threadId, { signal: page.signal });
    await delay(300);
    page.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(await count(threadId)).toBe(1);
  });

  /** What another part of the application does with an ended answer. */
  const CARD = `UPDATE ${TURNS} SET content = content || '{"dataParts":[{"data":1}]}' WHERE thread_id = $1`;
  /** Each end that is given, one after the other: what the caller hears, and the row after it.
   *  A text in between is a statement. */
  it.each<[string, string | null, Array<End | string>, Array<[heard: boolean | string, row: string]>]>([
    ["one end", null, [DONE], [[true, "completed, done, All"]]],
    ["an end without a text", null, [NO_TEXT], [[true, "error, error, no text"]]],
    ["an end without a text, of an answer that has one", `UPDATE ${TURNS} SET content = '{"content":"Old"}' WHERE thread_id = $1`, [NO_TEXT], [[true, "error, error, Old"]]],
    ["the same end again, for a reply that was lost", null, [DONE, DONE, HALF],
      [[true, "completed, done, All"], [true, "completed, done, All"], [false, "completed, done, All"]]],
    ["the same end again, after a card came into the answer", null, [DONE, CARD, DONE, HALF],
      [[true, "completed, done, All"], ["UPDATE", "completed, done, All, a card"], [true, "completed, done, All, a card"], [false, "completed, done, All, a card"]]],
    ["the same end without a text again, after a card", `UPDATE ${TURNS} SET content = '{"content":"Old"}' WHERE thread_id = $1`, [NO_TEXT, CARD, NO_TEXT],
      [[true, "error, error, Old"], ["UPDATE", "error, error, Old, a card"], [true, "error, error, Old, a card"]]],
    ["another end after the first one", null, [HALF, DONE, { status: "error", content: text("More") }],
      [[true, "error, error, Half"], [false, "error, error, Half"], [false, "error, error, Half"]]],
    ["a text that Postgres refuses, and then the state alone", null, [REFUSED, NO_TEXT],
      [["22P05", "running, no reason, no text"], [true, "error, error, no text"]]],
    ["an answer that a claim closed as lost", `UPDATE ${TURNS} SET status = 'error', end_reason = 'lost' WHERE thread_id = $1`, [HALF, NO_TEXT],
      [[false, "error, lost, no text"], [false, "error, lost, no text"]]],
    ["an answer whose conversation was deleted", `DELETE FROM ${THREADS} WHERE id = $1`, [DONE, NO_TEXT], [[false, "no row"], [false, "no row"]]],
  ])("is ended once, and its caller hears whether the row has it: %s", async (_name, before, ends, expected) => {
    const threadId = await conversation();
    const [runId, otherRun] = [await start(threadId), await start(await conversation(), { leaseMs: 60_000 })];
    if (before) await db.query(before, [threadId]);
    const other = await row(otherRun);
    const found: Array<[boolean | string, string]> = [];
    for (const end of ends) {
      const heard = typeof end === "string" ? (await db.query(end, [threadId])).command
        : await store.endAnswer({ runId, ...end }).catch((err: { code: string }) => err.code);
      const now = await row(runId);
      found.push([heard, now ? `${now.status}, ${now.end_reason ?? "no reason"}, ${now.content?.content ?? "no text"}${now.content?.dataParts ? ", a card" : ""}` : "no row"]);
    }
    expect(found).toEqual(expected);
    expect(await row(otherRun)).toEqual(other);
  });

  // A place and a lease come only from a claim, and a run id only from the server. A save of
  // the page writes rows too, but none of these three.
  it.each([["user", 1], ["assistant", 1], ["system", 0]])("takes no saved message of the role %s for a running answer, whatever it says of itself", async (role, rows) => {
    const { buildAssistantThreadMirrorQueries } = await import("@/lib/project-inheritance");
    const threadId = `t-${randomUUID()}`;
    const says = { status: "running", runId: "r-forged", run_id: "r-forged", answerSlot: "conversation", answer_slot: "conversation", leaseExpiresAt: "2999-01-01", lease_expires_at: "2999-01-01" };
    const thread = { id: threadId, title: "T", ownerUserId: "u-1", messages: [{ id: "m-1", role, content: "Hi", ...says }], ...says };
    for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org-1" })) await db.query(q.text, q.values);
    expect((await db.query(`SELECT run_id, answer_slot, lease_expires_at FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows)
      .toEqual(Array(rows).fill({ run_id: null, answer_slot: null, lease_expires_at: null }));
    expect([await store.renewAnswer("r-forged", { left: false }), await store.endAnswer({ runId: "r-forged", status: "completed" })]).toEqual([false, false]);
    const runId = await start(threadId);
    // And a later save of the page changes nothing in the row of the answer.
    const before = await row(runId);
    for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org-1" })) await db.query(q.text, q.values);
    expect(await row(runId)).toEqual(before);
  });
});
