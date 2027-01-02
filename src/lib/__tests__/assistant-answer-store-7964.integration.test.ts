/**
 * cinatra#7964: the end of an answer, on a real Postgres. A stand-in cannot show which rows
 * the statement finds, which text Postgres refuses, and with which code.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { getPostgresAsyncPool } from "@/lib/postgres-async";

type Store = typeof import("@/lib/assistant-answer-store");
type End = Omit<Parameters<Store["endAnswer"]>[0], "runId">;

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964a_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
const text = (content: string) => ({ format: "assistant-turn-v1", role: "assistant", content }) as End["content"];
const [DONE, HALF, NO_TEXT, REFUSED]: End[] = [
  { status: "completed", content: text("All") }, { status: "error", content: text("Half") }, { status: "error" },
  { status: "completed", content: text("Hi \u0000") },
] as End[];

let db: Client;
let store: Store;

describe.skipIf(!RUN)("the end of an answer", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    store = await import("@/lib/assistant-answer-store");
  });
  afterAll(async () => {
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  const row = async (runId: string) =>
    (await db.query(`SELECT status, content->>'content' AS text FROM ${TURNS} WHERE run_id = $1`, [runId])).rows[0] ?? "no row";

  /** Each end that is given, one after the other: what the caller hears, and the row after it. */
  it.each<[string, { deleted?: boolean; stored?: End["content"] }, End[], Array<[heard: boolean | string, row: unknown]>]>([
    ["one end", {}, [DONE], [[true, { status: "completed", text: "All" }]]],
    ["an end without a text", {}, [NO_TEXT], [[true, { status: "error", text: null }]]],
    ["an end without a text, of an answer that has one", { stored: text("Old") }, [NO_TEXT], [[true, { status: "error", text: "Old" }]]],
    ["the same end again, for a reply that was lost", {}, [DONE, DONE, HALF],
      [[true, { status: "completed", text: "All" }], [true, { status: "completed", text: "All" }], [false, { status: "completed", text: "All" }]]],
    ["another end after the first one", {}, [HALF, DONE, { status: "error", content: text("More") }],
      [[true, { status: "error", text: "Half" }], [false, { status: "error", text: "Half" }], [false, { status: "error", text: "Half" }]]],
    ["a text that Postgres refuses, and then the state alone", {}, [REFUSED, NO_TEXT],
      [["22P05", { status: "running", text: null }], [true, { status: "error", text: null }]]],
    ["an answer whose conversation was deleted", { deleted: true }, [DONE, NO_TEXT], [[false, "no row"], [false, "no row"]]],
  ])("is written once, and its caller hears whether the row has it: %s", async (_name, { deleted, stored }, ends, expected) => {
    const [threadId, runId, otherRun] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query(`INSERT INTO ${THREADS} (id, owner_user_id) VALUES ($1, 'u-1')`, [threadId]);
    for (const id of [runId, otherRun]) {
      await db.query(`INSERT INTO ${TURNS} (id, thread_id, run_id, role, status) VALUES ($1, $2, $3, 'assistant', 'running')`, [randomUUID(), threadId, id]);
    }
    if (stored) await db.query(`UPDATE ${TURNS} SET content = $2 WHERE run_id = $1`, [runId, stored]);
    if (deleted) await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    const found: Array<[boolean | string, unknown]> = [];
    for (const end of ends) {
      const heard = await store.endAnswer({ runId, ...end }).catch((err: { code: string }) => err.code);
      found.push([heard, await row(runId)]);
    }
    expect(found).toEqual(expected);
    // The other answer in this conversation is not touched.
    expect(await row(otherRun)).toEqual(deleted ? "no row" : { status: "running", text: null });
  });

  // Only the server gives a row its run. A save of the page writes rows too.
  it.each([["user", 1], ["assistant", 1], ["system", 0]])("finds no saved message of the role %s that names a run", async (role, rows) => {
    const { buildAssistantThreadMirrorQueries } = await import("@/lib/project-inheritance");
    const threadId = randomUUID();
    const says = { status: "running", runId: "r-forged", run_id: "r-forged" };
    const thread = { id: threadId, title: "T", ownerUserId: "u-1", messages: [{ id: "m-1", role, content: "Hi", ...says }], ...says };
    for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org-1" })) await db.query(q.text, q.values);
    const saved = async () => (await db.query(`SELECT run_id, status, content FROM ${TURNS} WHERE thread_id = $1`, [threadId])).rows;
    const before = await saved();
    expect(before.map(({ run_id }) => run_id)).toEqual(Array(rows).fill(null));
    expect(await store.endAnswer({ runId: "r-forged", ...DONE! })).toBe(false);
    expect(await saved()).toEqual(before);
  });
});
