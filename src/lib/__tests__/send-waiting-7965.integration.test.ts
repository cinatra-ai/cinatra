/**
 * cinatra#7965: messages that waited are sent by one statement, on a real Postgres.
 *
 * It asks for the two promises that only the database can keep. A message is sent once,
 * whoever looks at it at the same moment. And a server that dies leaves either everything
 * as it was or everything done, never a half of it.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

type Answers = typeof import("@/lib/assistant-answer-store");

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const ROOT = path.resolve(__dirname, "../../..");
const SCHEMA = `t7965s_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const t = (name: string) => `"${SCHEMA}"."${name}"`;
const PLACE = "conversation";
const LEASE_MS = 1_000;

let db: Client;
let answers: Answers;
let waiting: typeof import("@/lib/assistant-waiting-store");

/** A conversation in which these messages wait. */
async function conversation(...ids: string[]): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO ${t("assistant_threads")} (id, owner_user_id) VALUES ($1, 'u-1')`, [id]);
  await db.query(`INSERT INTO ${t("assistant_waiting_lanes")} (thread_id, place) VALUES ($1, $2)`, [id, PLACE]);
  await wait(id, ...ids);
  return id;
}

const wait = async (threadId: string, ...ids: string[]) => {
  for (const [at, id] of ids.entries()) {
    await db.query(
      `INSERT INTO ${t("assistant_waiting_messages")} (thread_id, place, message_id, position, content, asked_by_user_id, asked_in_org_id)
       SELECT $1, $2, $3, count(*) + $5, $4, 'u-1', 'org-1' FROM ${t("assistant_waiting_messages")} WHERE thread_id = $1`,
      [threadId, PLACE, id, JSON.stringify({ id, role: "user", content: `text of ${id}` }), at + 1],
    );
  }
};

const laneOf = (threadId: string) => ({ threadId, place: PLACE });
const lane = async (threadId: string) => (await waiting.readLane(laneOf(threadId)))!;

const request = (threadId: string, version: string, messageIds: string[], over: object = {}) => ({
  threadId, assistantUserId: null, messageId: `answer-${randomUUID()}`, slot: PLACE, leaseMs: LEASE_MS,
  version, newestAnswer: null, answers: null, messageIds, after: "q-0", ...over,
});
/** Send all that wait, as a look that has just read the lane. */
async function send(threadId: string, ids: string[], over: object = {}) {
  expect(answers.sendWaitingMessages, "messages that wait can be sent").toBeTypeOf("function");
  const { version, newestAnswer, answers: seen } = await lane(threadId);
  return answers.sendWaitingMessages(request(threadId, version, ids, { newestAnswer, answers: seen, ...over }));
}

const claim = (threadId: string, over: object = {}) =>
  answers.claimAnswer({
    threadId, assistantUserId: null, messageId: `m-${randomUUID()}`, promptMessageId: "p-1", slot: PLACE, waitMs: 0, leaseMs: LEASE_MS, ...over,
  } as Parameters<Answers["claimAnswer"]>[0]);

const rows = async (threadId: string) =>
  (await db.query(
    `SELECT role, status, content->>'content' AS text, after_message_id, asked_by_user_id, prompt_message_id, run_id, answer_slot
       FROM ${t("assistant_turns")} WHERE thread_id = $1 ORDER BY created_at, id`, [threadId],
  )).rows;
const waits = async (threadId: string) => (await lane(threadId)).messages.map((m) => m.id);

/** All that must hold after every accident: the messages stand in one place only, and those
 *  that were sent have one answer. */
async function wholeOrNothing(threadId: string, ids: string[]): Promise<"sent" | "waits"> {
  const [turns, left] = [await rows(threadId), await waits(threadId)];
  const [sent, answered] = [turns.filter((row) => row.role === "user"), turns.filter((row) => row.role === "assistant")];
  if (left.length > 0) {
    expect([left, turns]).toEqual([ids, []]);
    return "waits";
  }
  expect(sent.map((row) => row.text)).toEqual(ids.map((id) => `text of ${id}`));
  expect(answered).toMatchObject([{ prompt_message_id: ids.at(-1), asked_by_user_id: "u-1" }]);
  return "sent";
}

/** Another server, which can be killed. It says `ready`, does its work, and lives on. */
async function otherServer(threadId: string, work: string) {
  const file = (name: string) => JSON.stringify(path.join(ROOT, `src/lib/${name}.ts`));
  const code = `
    globalThis.__cinatraPostgresSchemaInitialized = true;
    const { sendWaitingMessages } = await import(${file("assistant-answer-store")});
    const { readLane } = await import(${file("assistant-waiting-store")});
    const lane = await readLane(${JSON.stringify(laneOf(threadId))});
    const request = { ...${JSON.stringify(request(threadId, "", []))}, version: lane.version, messageIds: lane.messages.map((m) => m.id) };
    console.log("ready");
    setInterval(() => {}, 1000);
    ${work}`;
  const child = spawn(
    process.execPath, ["--conditions=react-server", "--import", "tsx", "--input-type=module", "-e", code],
    { cwd: ROOT, env: { ...process.env, SUPABASE_SCHEMA: SCHEMA, SUPABASE_DB_URL: DB_URL, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let [out, err] = ["", ""];
  child.stdout.on("data", (data) => { out += data; });
  child.stderr.on("data", (data) => { err += data; });
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const says = (line: string) =>
    vi.waitFor(() => { if (!out.includes(line)) throw new Error(`the other server did not say ${line}: ${err}`); }, { timeout: 30_000, interval: 20 });
  await says("ready");
  return { says, kill: () => { child.kill("SIGKILL"); return ended; } };
}

/** Hold the lane, so a statement that sends stands still in its middle until `free`. */
async function inTheMiddle(threadId: string) {
  const other = new Client({ connectionString: DB_URL });
  await other.connect();
  await other.query("BEGIN");
  await other.query(`SELECT 1 FROM ${t("assistant_waiting_lanes")} WHERE thread_id = $1 FOR UPDATE`, [threadId]);
  const standing = async () => {
    const { rows: found } = await db.query(
      `SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%${SCHEMA}%FOR KEY SHARE%'`,
    );
    return found.map((row) => row.pid as number);
  };
  return {
    stands: () => vi.waitFor(async () => {
      const pids = await standing();
      expect(pids).toHaveLength(1);
      return pids[0]!;
    }, { timeout: 5_000 }),
    free: async () => {
      await other.query("COMMIT");
      await other.end();
      await vi.waitFor(async () => expect(await standing()).toEqual([]), { timeout: 5_000 });
    },
  };
}

describe.skipIf(!RUN)("the statement that sends messages that waited", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    answers = await import("@/lib/assistant-answer-store");
    waiting = await import("@/lib/assistant-waiting-store");
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("puts them into the conversation in their order, under their writer, and gives them one answer", async () => {
    const thread = await conversation("m-1", "m-2", "m-3");
    const got = await send(thread, ["m-1", "m-2"], { assistantUserId: "a-1" });
    const user = { role: "user", status: "completed", asked_by_user_id: "u-1", run_id: null, prompt_message_id: null };
    expect(await rows(thread)).toEqual([
      { ...user, text: "text of m-1", after_message_id: "q-0", answer_slot: null },
      { ...user, text: "text of m-2", after_message_id: "m-1", answer_slot: null },
      { role: "assistant", status: "running", text: null, after_message_id: null, asked_by_user_id: "u-1", prompt_message_id: "m-2", run_id: got!.runId, answer_slot: PLACE },
    ]);
    expect(await waits(thread)).toEqual(["m-3"]);
    expect(await lane(thread)).toMatchObject({ place: "taken" });
    // The run of the answer goes on as every other one.
    expect(await answers.checkAnswer(got!.runId, { renew: true })).toBe("go-on");
    const at = await db.query(`SELECT bool_and(created_at = updated_at OR role = 'user') AS ok, count(DISTINCT created_at)::int AS times FROM ${t("assistant_turns")} WHERE thread_id = $1`, [thread]);
    expect(at.rows).toEqual([{ ok: true, times: 3 }]);
  });

  it("does nothing when somebody changed the lane since the look, or the place is taken", async () => {
    const thread = await conversation("m-1", "m-2");
    const { version } = await lane(thread);
    expect(await waiting.changeWaitingMessage({ ...laneOf(thread), id: "m-1", page: "p", change: { kind: "edit" } })).toBe("done");
    expect(await answers.sendWaitingMessages(request(thread, version, ["m-1", "m-2"]))).toBeNull();
    // An answer that came and ended since the look: a person can have stopped it.
    const before = await lane(thread);
    const short = await claim(thread);
    if (short.kind !== "started") throw new Error("expected a new answer");
    await answers.endAnswer({ runId: short.runId, reason: "stopped", content: null });
    expect(await answers.sendWaitingMessages(request(thread, before.version, ["m-1", "m-2"]))).toBeNull();
    const asked = await claim(thread);
    expect(asked.kind).toBe("started");
    expect(await send(thread, ["m-1", "m-2"])).toBeNull();
    expect(await waits(thread)).toEqual(["m-1", "m-2"]);
    expect(await rows(thread)).toHaveLength(2);

    // An answer whose server is gone still has the place: its end must hold the messages first.
    await delay(LEASE_MS + 100);
    expect(await lane(thread)).toMatchObject({ place: "lost", failed: false });
    expect(await send(thread, ["m-1", "m-2"])).toBeNull();
    await answers.closeLostAnswers(thread);
    expect(await lane(thread)).toMatchObject({ place: "free", failed: true });
  });

  it("does nothing when a person stopped an answer without a place since the look", async () => {
    const thread = await conversation("m-1");
    const left = await claim(thread);
    if (left.kind !== "started") throw new Error("expected a new answer");
    await answers.checkAnswer(left.runId, { renew: true, left: true });
    const { version, newestAnswer, answers: seen, stopped } = await lane(thread);
    expect(stopped).toBe(false);
    await answers.requestAnswerStop({ threadId: thread, answer: left.runId });
    expect(await answers.sendWaitingMessages(request(thread, version, ["m-1"], { newestAnswer, answers: seen }))).toBeNull();
    expect(await waits(thread)).toEqual(["m-1"]);
    expect(await lane(thread)).toMatchObject({ place: "free", stopped: true });
  });

  it("does nothing when a change of the lane that was before it goes in while it waits", async () => {
    const thread = await conversation("m-1", "m-2");
    const other = new Client({ connectionString: DB_URL });
    await other.connect();
    await other.query("BEGIN");
    await other.query(`UPDATE ${t("assistant_waiting_lanes")} SET version = version + 1 WHERE thread_id = $1`, [thread]);
    await other.query(`UPDATE ${t("assistant_waiting_messages")} SET editing_by = 'p', editing_until = now() + interval '1 minute' WHERE thread_id = $1`, [thread]);
    const sending = send(thread, ["m-1", "m-2"]);
    await vi.waitFor(async () => {
      const { rowCount } = await db.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%${SCHEMA}%FOR KEY SHARE%'`);
      expect(rowCount).toBe(1);
    }, { timeout: 5_000 });
    await other.query("COMMIT");
    await other.end();
    expect(await sending).toBeNull();
    expect(await waits(thread)).toEqual(["m-1", "m-2"]);
    expect(await rows(thread)).toEqual([]);
  });

  it("leaves a lane that holds nothing for the messages that still wait", async () => {
    const thread = await conversation("m-1", "m-2");
    await db.query(
      `UPDATE ${t("assistant_waiting_lanes")} SET hold = 'stopped', send_next = 'm-1', behind = 'a-0', look_after = now() + interval '1 hour' WHERE thread_id = $1`,
      [thread]);
    const before = await lane(thread);
    expect(before).toMatchObject({ hold: "stopped", sendNext: "m-1", behind: "awaited" });
    expect(await send(thread, ["m-1"])).not.toBeNull();
    const now = await lane(thread);
    expect(now).toMatchObject({ hold: null, sendNext: null, behind: "none", messages: [{ id: "m-2" }] });
    // Whoever read the lane before finds that it has changed.
    expect(Number(now.version)).toBe(Number(before.version) + 1);
  });

  it("sends once when many look at the same moment, in two servers", async () => {
    for (let round = 0; round < 5; round += 1) {
      const thread = await conversation("m-1", "m-2");
      const other = await otherServer(thread, `
        await Promise.all(Array.from({ length: 10 }, () => sendWaitingMessages(request)));
        console.log("done");`);
      const { version } = await lane(thread);
      const here = await Promise.all(
        Array.from({ length: 20 }, () => answers.sendWaitingMessages(request(thread, version, ["m-1", "m-2"]))),
      );
      await other.says("done");
      await other.kill();
      expect(here.filter(Boolean).length).toBeLessThanOrEqual(1);
      expect(await wholeOrNothing(thread, ["m-1", "m-2"])).toBe("sent");
    }
  }, 120_000);

  it("leaves them waiting when the server is killed after its look", async () => {
    const thread = await conversation("m-1", "m-2");
    const other = await otherServer(thread, "");
    await other.kill();
    expect(await wholeOrNothing(thread, ["m-1", "m-2"])).toBe("waits");
    // Another server finds them.
    expect(await waiting.lanesToLookAt()).toContainEqual(laneOf(thread));
    expect(await send(thread, ["m-1", "m-2"])).not.toBeNull();
  });

  it("leaves nothing half done when the server is killed in the middle of the statement", async () => {
    const thread = await conversation("m-1", "m-2");
    const held = await inTheMiddle(thread);
    const other = await otherServer(thread, "await sendWaitingMessages(request);");
    await held.stands();
    await other.kill();
    await held.free();
    // Postgres has the whole statement, so it does it, also when nobody reads the result.
    expect(await wholeOrNothing(thread, ["m-1", "m-2"])).toBe("sent");
  });

  it("leaves nothing half done when the connection breaks in the middle of the statement", async () => {
    const thread = await conversation("m-1", "m-2");
    const held = await inTheMiddle(thread);
    const sending = send(thread, ["m-1", "m-2"]).then(() => "sent", () => "not known");
    await db.query("SELECT pg_terminate_backend($1)", [await held.stands()]);
    expect(await sending).toBe("not known");
    await held.free();
    expect(await wholeOrNothing(thread, ["m-1", "m-2"])).toBe("waits");
    expect(await send(thread, ["m-1", "m-2"])).not.toBeNull();
  });

  it("never sends them again when the server is killed after the statement, and holds the others", async () => {
    const thread = await conversation("m-1", "m-2");
    const other = await otherServer(thread, `await sendWaitingMessages(request); console.log("sent");`);
    await other.says("sent");
    await other.kill();
    await wait(thread, "m-3");
    expect(await lane(thread)).toMatchObject({ place: "taken" });
    await delay(LEASE_MS + 100);
    expect(await lane(thread)).toMatchObject({ place: "lost" });
    expect(await waiting.lanesToLookAt()).toContainEqual(laneOf(thread));
    await answers.closeLostAnswers(thread);
    expect(await lane(thread)).toMatchObject({ place: "free", failed: true, messages: [{ id: "m-3" }] });
    expect((await rows(thread)).map((row) => [row.role, row.status])).toEqual([["user", "completed"], ["user", "completed"], ["assistant", "error"]]);
  });

  it("ends without a deadlock when the conversation is deleted in its middle", async () => {
    const thread = await conversation("m-1", "m-2");
    const held = await inTheMiddle(thread);
    const sending = send(thread, ["m-1", "m-2"]).then(Boolean);
    await held.stands();
    const deleting = db.query(`DELETE FROM ${t("assistant_threads")} WHERE id = $1`, [thread]);
    await delay(100);
    await held.free();
    await deleting;
    expect(await sending).toBe(true);
    expect(await rows(thread)).toEqual([]);
    expect(await waiting.readLane(laneOf(thread))).toBeNull();
    // After it, there is nothing to send, and that is no error.
    expect(await answers.sendWaitingMessages(request(thread, "0", ["m-1"]))).toBeNull();
  });

  it("makes room among the answers that nobody sees, and is sent also when that fails", async () => {
    const thread = await conversation("m-1", "m-2");
    for (const n of [1, 2, 3]) {
      await db.query(
        `INSERT INTO ${t("assistant_turns")} (id, thread_id, run_id, status, end_reason, lease_expires_at, created_at)
         VALUES ($1, $2, $1, 'running', 'left', now() + interval '1 hour', now() - $3 * interval '1 minute')`, [`${thread}-${n}`, thread, n],
      );
    }
    const asked = async () => (await db.query(
      `SELECT id FROM ${t("assistant_turns")} WHERE thread_id = $1 AND stop_reason = 'unseen' ORDER BY id`, [thread],
    )).rows.map((row) => row.id);
    expect(await send(thread, ["m-1"])).not.toBeNull();
    expect(await asked()).toEqual([`${thread}-3`]);

    await db.query(`UPDATE ${t("assistant_turns")} SET status = 'completed', stop_reason = NULL, stop_requested_at = NULL WHERE thread_id = $1`, [thread]);
    const { version, newestAnswer, answers: seen } = await lane(thread);
    await db.query(`ALTER TABLE ${t("assistant_turns")} RENAME COLUMN stop_reason TO gone`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await answers.sendWaitingMessages(request(thread, version, ["m-2"], { newestAnswer, answers: seen }))).not.toBeNull();
      expect(said).toHaveBeenCalledOnce();
    } finally {
      said.mockRestore();
      await db.query(`ALTER TABLE ${t("assistant_turns")} RENAME COLUMN gone TO stop_reason`);
    }
    expect(await waits(thread)).toEqual([]);
  });
});
