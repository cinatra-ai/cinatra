/**
 * cinatra#7964: a save from an old copy of a conversation is refused, on a real
 * Postgres and with the real statements of a save.
 *
 * What a stand-in cannot show: that the refusal takes back EVERYTHING the save
 * wrote before it, that two saves at the same time cannot both go in, and that
 * the reason survives the synchronous database road, which hands on only text.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";
import type { ThreadSaveBase } from "@/lib/thread-write-version";

type VersionModule = typeof import("@/lib/thread-write-version");

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964v_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

let db: Client;
let version: VersionModule;

const from = (base: number | null, page?: string, seq = 1): ThreadSaveBase =>
  ({ version: base, writer: page === undefined ? null : { id: page, seq } });

/** The statements of one save: the conversation, its messages, then the version. The first
 *  one makes a row at version 0, as every save will that names its version. */
const statements = (id: string, texts: string[], base: ThreadSaveBase) => [
  { text: `INSERT INTO "${SCHEMA}"."assistant_threads" (id, owner_user_id, write_version) VALUES ($1, 'u-1', 0) ON CONFLICT (id) DO NOTHING`, values: [id] },
  ...buildAssistantThreadMirrorQueries({
    schemaName: SCHEMA,
    explicitMirrorOrgId: "org-1",
    thread: {
      id, title: "Sums", ownerUserId: "u-1",
      messages: texts.map((content, i) => ({ id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", content })),
    },
  }),
  version.buildThreadWriteVersionQuery({ schemaName: SCHEMA, threadId: id, base }),
];

/** A save over the road that saves use today. Returns the new version. */
const save = (id: string, texts: string[], base: ThreadSaveBase): number =>
  Number(runPostgresQueriesSync({ connectionString: DB_URL, transaction: true, queries: statements(id, texts, base) })
    .at(-1)?.rows[0]?.write_version);

/** The same, and true when it was refused as out of date. Any other failure throws. */
function refused(id: string, texts: string[], base: ThreadSaveBase): boolean {
  try {
    save(id, texts, base);
    return false;
  } catch (error) {
    if (version.isThreadSaveOutOfDate(error)) return true;
    throw error;
  }
}

const stored = async (id: string) =>
  (await db.query(`SELECT content->>'content' AS text FROM "${SCHEMA}"."assistant_turns" WHERE thread_id = $1 ORDER BY ordinal`, [id]))
    .rows.map((r) => r.text);

describe.skipIf(!RUN)("the version of a conversation", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    version = await import("@/lib/thread-write-version");
  });
  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("refuses an old tab, and keeps nothing of what it wrote", async () => {
    const id = randomUUID();
    const first = save(id, ["2 + 2?"], from(0, "tab-a"));
    const second = save(id, ["2 + 2?", "Four"], from(first, "tab-b"));
    expect(second).toBe(first + 1);
    expect(refused(id, ["2 + 2?", "Old", "3 + 3?"], from(first, "tab-a", 2))).toBe(true);
    expect(await stored(id)).toEqual(["2 + 2?", "Four"]);
    // With the last state in hand, the same tab may write again.
    save(id, ["2 + 2?", "Four", "3 + 3?"], from(second, "tab-a", 3));
    expect(await stored(id)).toEqual(["2 + 2?", "Four", "3 + 3?"]);
  });

  it("takes the next save of a page that did not wait for the answer to the one before", async () => {
    const id = randomUUID();
    const first = save(id, ["one"], from(0, "tab-a", 1));
    expect(save(id, ["one", "two"], from(0, "tab-a", 2))).toBe(first + 1);
    // The same save again, because its answer was lost on the way.
    expect(save(id, ["one", "two"], from(0, "tab-a", 2))).toBe(first + 2);
  });

  it("refuses a save of the same page that a newer one overtook", async () => {
    const id = randomUUID();
    save(id, ["one", "two"], from(0, "tab-a", 2));
    expect(refused(id, ["one"], from(0, "tab-a", 1))).toBe(true);
    expect(await stored(id)).toEqual(["one", "two"]);
  });

  it("does not take the next save of a page when another page wrote in between", async () => {
    const id = randomUUID();
    const first = save(id, ["one"], from(0, "tab-a", 1));
    const second = save(id, ["one", "two"], from(first, "tab-b", 1));
    expect(refused(id, ["one", "other"], from(0, "tab-a", 2))).toBe(true);
    // Also when that page is from before this rule and names nothing.
    const third = save(id, ["one", "two", "three"], from(second, "tab-a", 3));
    save(id, ["one", "two", "three", "four"], from(null));
    expect(refused(id, ["one"], from(third, "tab-a", 4))).toBe(true);
    expect(await stored(id)).toEqual(["one", "two", "three", "four"]);
  });

  it("takes the first save of a new conversation whose question arrived before it", async () => {
    // The question made the row; the page does not know of it and names no version yet.
    const id = randomUUID();
    await db.query(`INSERT INTO "${SCHEMA}"."assistant_threads" (id, owner_user_id, write_version) VALUES ($1, 'u-1', 0)`, [id]);
    expect(save(id, ["one"], from(0, "tab-a"))).toBeGreaterThan(0);
    expect(refused(id, ["other"], from(0, "tab-b"))).toBe(true);
  });

  it("refuses the save of a new conversation when one that names no version was there before", async () => {
    // A save of today: its row has version 1 and no writer, as every row before the migration.
    const id = randomUUID();
    const today = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, explicitMirrorOrgId: "org-1",
      thread: { id, title: "Sums", ownerUserId: "u-1", messages: [{ id: "m0", role: "user", content: "What is stored" }] },
    });
    runPostgresQueriesSync({ connectionString: DB_URL, transaction: true, queries: today });
    expect(refused(id, ["Something else"], from(0, "tab-a"))).toBe(true);
    expect(await stored(id)).toEqual(["What is stored"]);
    // A page that read it knows the version.
    save(id, ["What is stored", "Next"], from(1, "tab-a"));
    expect(await stored(id)).toEqual(["What is stored", "Next"]);
  });

  it("does not bring a deleted conversation back", async () => {
    const id = randomUUID();
    const first = save(id, ["one"], from(0, "tab-a"));
    await db.query(`DELETE FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [id]);
    expect(refused(id, ["one", "two"], from(first, "tab-a", 2))).toBe(true);
    expect((await db.query(`SELECT 1 FROM "${SCHEMA}"."assistant_threads" WHERE id = $1`, [id])).rows).toEqual([]);
  });

  it("takes no save for a new conversation after one that named no writer", () => {
    const id = randomUUID();
    save(id, ["one"], from(null));
    expect(refused(id, ["other"], from(0, "tab-a"))).toBe(true);
  });

  it("refuses a save whose conversation is not there", () => {
    const alone = version.buildThreadWriteVersionQuery({ schemaName: SCHEMA, threadId: randomUUID(), base: from(1, "tab-a") });
    let failure: unknown;
    try {
      runPostgresQueriesSync({ connectionString: DB_URL, queries: [alone] });
    } catch (error) {
      failure = error;
    }
    expect(version.isThreadSaveOutOfDate(failure)).toBe(true);
  });

  it("refuses on the asynchronous database road too, and keeps nothing", async () => {
    const id = randomUUID();
    save(id, ["one"], from(0, "tab-a"));
    const { getPostgresAsyncPool, runPostgresQueriesAsync } = await import("@/lib/postgres-async");
    const failure = await runPostgresQueriesAsync({
      connectionString: DB_URL, transaction: true, queries: statements(id, ["old"], from(0, "tab-b")),
    }).then(() => null, (error: unknown) => error);
    await getPostgresAsyncPool(DB_URL).end();
    expect(version.isThreadSaveOutOfDate(failure)).toBe(true);
    expect(await stored(id)).toEqual(["one"]);
  });

  it("lets one of ten saves at the same time in", async () => {
    const id = randomUUID();
    const first = save(id, ["one"], from(0, "tab-0"));
    const outcomes = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const page = new Client({ connectionString: DB_URL });
      await page.connect();
      try {
        await page.query("BEGIN");
        for (const q of statements(id, ["one", `from ${i}`], from(first, `tab-${i + 1}`))) await page.query(q.text, q.values);
        await page.query("COMMIT");
        return `from ${i}`;
      } catch (error) {
        await page.query("ROLLBACK");
        if (!version.isThreadSaveOutOfDate(error)) throw error;
        return null;
      } finally {
        await page.end();
      }
    }));
    const winners = outcomes.filter((o) => o !== null);
    expect(winners).toHaveLength(1);
    expect(await stored(id)).toEqual(["one", winners[0]]);
  });

  it("does not call another failure out of date", () => {
    const missing = { ...version.buildThreadWriteVersionQuery({ schemaName: "nowhere", threadId: "t", base: from(1) }) };
    let failure: unknown;
    try {
      runPostgresQueriesSync({ connectionString: DB_URL, queries: [missing] });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(version.isThreadSaveOutOfDate(failure)).toBe(false);
  });
});
