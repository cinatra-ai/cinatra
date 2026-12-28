/**
 * cinatra#7964: the migration for the server-owned answer, driven through the
 * REAL core migration runner over this repository's migrations folder.
 *
 * Both tables start in the shape they have before the migration, WITH ROWS:
 * conversations, messages that a page saved, finished answers, and answers that
 * an ended server left on `running`, three of them in one conversation. The
 * migration goes up, down and up again, and no row may change.
 *
 * The test never imports the migration: on a tree without it the runner has
 * nothing to do, and the assertions fail on what is missing.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runCoreMigrations } from "@cinatra-ai/migrations";
import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const ROOT = path.resolve(__dirname, "../../..");
const TAG = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const SCHEMA = `t7964m_${TAG}`;
const FRESH = `t7964f_${TAG}`;
/** The migration is found by its name, so that its number can change alone. */
const SLUG = /^core__\d{4}_server-owned-answers\.mjs$/;

const NEW_TURN_COLUMNS = [
  "answer_slot", "end_reason", "lease_expires_at", "message_id",
  "prompt_message_id", "stop_requested_at",
];
const NEW_THREAD_COLUMNS = ["last_writer_id", "last_writer_seq", "write_version"];
const ONE_RUNNING = "assistant_turns_one_running_answer_uniq";
const ONE_PER_MESSAGE = "assistant_turns_answer_message_uniq";
const BY_MESSAGE = "assistant_turns_message_idx";

let db: Client;
const threads = (schema = SCHEMA) => `"${schema}"."assistant_threads"`;
const turns = (schema = SCHEMA) => `"${schema}"."assistant_turns"`;

const migrate = (direction: "up" | "down" = "up") =>
  runCoreMigrations({
    connectionString: DB_URL,
    schemaName: SCHEMA,
    rootDir: ROOT,
    direction,
    ...(direction === "down" ? { count: 1 } : {}),
    log: () => {},
  });

/** Both tables as they are on a database that has not run the migration. */
async function buildTheShapeBefore(): Promise<void> {
  await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await db.query(`CREATE SCHEMA "${SCHEMA}"`);
  await db.query(`CREATE TABLE ${threads()} (
    id text PRIMARY KEY, assistant_user_id text, owner_user_id text, org_id text,
    project_id text, team_id text, origin text, scalars jsonb, title text, context_id text,
    assistant_package text, instance_id text, title_slug text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  await db.query(`CREATE TABLE ${turns()} (
    id text PRIMARY KEY, thread_id text NOT NULL REFERENCES ${threads()} (id) ON DELETE CASCADE,
    run_id text, assistant_user_id text, role text NOT NULL DEFAULT 'assistant',
    status text NOT NULL DEFAULT 'running', content jsonb, ordinal integer, superseded_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT assistant_turns_status_check CHECK (status IN ('running', 'completed', 'error')))`);
  await db.query(`CREATE INDEX assistant_turns_run_id_idx ON ${turns()} (run_id) WHERE run_id IS NOT NULL`);
  await db.query(`CREATE TABLE "${SCHEMA}"."pgmigrations" (id serial PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL)`);
  for (const file of readdirSync(path.join(ROOT, "migrations/core")).sort()) {
    if (!file.endsWith(".mjs") || SLUG.test(file)) continue;
    await db.query(`INSERT INTO "${SCHEMA}"."pgmigrations" (name, run_on) VALUES ($1, now())`, [file.slice(0, -4)]);
  }
}

async function addRows(): Promise<void> {
  await db.query(`INSERT INTO ${threads()} (id, owner_user_id, title) VALUES ('t-old', 'u-1', 'Old'), ('t-new', 'u-1', 'New')`);
  // An ended server left three answers on "running" in one conversation.
  await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status) VALUES
    ('stuck-1', 't-old', 'r-1', 'running'), ('stuck-2', 't-old', 'r-2', 'running'), ('stuck-3', 't-old', 'r-3', 'running')`);
  await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, content) VALUES
    ('done-1', 't-old', 'r-4', 'completed', '{"format":"assistant-turn-v1","content":"four"}'),
    ('fail-1', 't-old', 'r-5', 'error', NULL)`);
  await db.query(`INSERT INTO ${turns()} (id, thread_id, role, status, content, ordinal) VALUES
    ('legacy:5:t-old:m1', 't-old', 'user', 'completed', '{"id":"m1","role":"user","content":"two plus two"}', 0),
    ('legacy:5:t-old:m2', 't-old', 'assistant', 'completed', '{"id":"m2","role":"assistant","content":"four"}', 1)`);
}

/** Every column, index and constraint of the two tables, and what the ledger holds. */
async function shape(schema = SCHEMA) {
  const rows = async (text: string) => (await db.query(text, [schema])).rows.map((r) => Object.values(r).join(" "));
  const clean = (lines: string[]) => lines.map((l) => l.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""));
  return {
    columns: await rows(`SELECT table_name, column_name, data_type, is_nullable, COALESCE(column_default, '-') AS d
      FROM information_schema.columns WHERE table_schema = $1 AND table_name IN ('assistant_threads', 'assistant_turns') ORDER BY 1, 2`),
    indexes: clean(await rows(`SELECT indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename IN ('assistant_threads', 'assistant_turns') ORDER BY 1`)),
    checks: await rows(`SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 AND c.contype = 'c' ORDER BY 1`),
  };
}

/** The rows, without the columns that the migration adds. */
async function rowsAsBefore() {
  const strip = (r: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(r).filter(([k]) => ![...NEW_TURN_COLUMNS, ...NEW_THREAD_COLUMNS].includes(k)));
  return {
    threads: (await db.query(`SELECT * FROM ${threads()} ORDER BY id`)).rows.map(strip),
    turns: (await db.query(`SELECT * FROM ${turns()} ORDER BY id`)).rows.map(strip),
  };
}

const newColumns = async (table: string, schema = SCHEMA) =>
  (await shape(schema)).columns.filter((c) => c.startsWith(`${table} `)).map((c) => c.split(" ")[1])
    .filter((c) => [...NEW_TURN_COLUMNS, ...NEW_THREAD_COLUMNS].includes(c)).sort();

const ledger = async () =>
  (await db.query(`SELECT name FROM "${SCHEMA}"."pgmigrations" ORDER BY id`)).rows
    .map((r) => r.name as string).filter((name) => SLUG.test(`${name}.mjs`));

describe.skipIf(!RUN)("the migration for the server-owned answer", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
  });
  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`DROP SCHEMA IF EXISTS "${FRESH}" CASCADE`);
    await db.end();
  });
  beforeEach(async () => {
    await buildTheShapeBefore();
    await addRows();
  });

  it("goes up on a database with rows, and changes none of them", async () => {
    const before = await rowsAsBefore();
    await migrate();
    expect(await newColumns("assistant_turns")).toEqual(NEW_TURN_COLUMNS);
    expect(await newColumns("assistant_threads")).toEqual(NEW_THREAD_COLUMNS);
    expect(await rowsAsBefore()).toEqual(before);
    expect((await db.query(`SELECT DISTINCT write_version::int AS v FROM ${threads()}`)).rows).toEqual([{ v: 1 }]);
  });

  it("does not fail on three old running answers in one conversation, because an old row has no slot", async () => {
    await migrate();
    const stuck = await db.query(
      `SELECT count(*)::int AS n, count(answer_slot)::int AS slots FROM ${turns()} WHERE thread_id = 't-old' AND status = 'running'`,
    );
    expect(stuck.rows).toEqual([{ n: 3, slots: 0 }]);
    // The index is there and holds: the old rows leave room for ONE new answer.
    const add = (id: string) =>
      db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, answer_slot) VALUES ($1, 't-old', $1, 'conversation')`, [id]);
    await add("new-1");
    await expect(add("new-2")).rejects.toThrow(ONE_RUNNING);
  });

  it("goes down to exactly the shape before, keeps every row, and goes up again", async () => {
    const shapeBefore = await shape();
    const rowsBefore = await rowsAsBefore();
    await migrate();
    const shapeUp = await shape();
    expect(shapeUp).not.toEqual(shapeBefore);
    expect(await ledger()).toHaveLength(1);

    // What the new code wrote in between must not stop the way back.
    await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at)
      VALUES ('new-1', 't-new', 'r-9', 'running', 'm-9', 'm-8', 'conversation', now())`);
    await db.query(`UPDATE ${threads()} SET write_version = 7, last_writer_id = 'page', last_writer_seq = 3`);
    await migrate("down");
    expect(await shape()).toEqual(shapeBefore);
    expect(await ledger()).toEqual([]);
    const rowsDown = await rowsAsBefore();
    expect(rowsDown.threads).toEqual(rowsBefore.threads);
    expect(rowsDown.turns.filter((r) => r.id !== "new-1")).toEqual(rowsBefore.turns);
    expect(rowsDown.turns).toHaveLength(rowsBefore.turns.length + 1);

    await migrate();
    expect(await shape()).toEqual(shapeUp);
    expect(await rowsAsBefore()).toEqual(rowsDown);
  });

  it("gives an old database the same columns, indexes and checks as a new installation", async () => {
    await migrate();
    await db.query(`DROP SCHEMA IF EXISTS "${FRESH}" CASCADE`);
    await db.query(`CREATE SCHEMA "${FRESH}"`);
    for (const q of assistantThreadSchemaQueries(FRESH)) await db.query(q.text);
    const isNew = (line: string) =>
      [...NEW_TURN_COLUMNS, ...NEW_THREAD_COLUMNS, ONE_RUNNING, ONE_PER_MESSAGE, BY_MESSAGE].some((name) => new RegExp(`\\b${name}\\b`).test(line));
    const only = (s: Awaited<ReturnType<typeof shape>>) => ({
      columns: s.columns.filter(isNew), indexes: s.indexes.filter(isNew), checks: s.checks.filter(isNew),
    });
    const upgraded = only(await shape());
    expect(upgraded.columns).toHaveLength(NEW_TURN_COLUMNS.length + NEW_THREAD_COLUMNS.length);
    expect(upgraded.indexes).toHaveLength(3);
    expect(upgraded.checks).toHaveLength(1);
    expect(upgraded.checks[0]).not.toContain("NOT VALID");
    expect(only(await shape(FRESH))).toEqual(upgraded);
  });

  it("changes nothing when the start of the application already added the same", async () => {
    // The application adds the columns at its start, before or after the migration.
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    const booted = await shape();
    const index = async () => (await db.query(`SELECT to_regclass('"${SCHEMA}".${BY_MESSAGE}')::oid AS oid`)).rows;
    const made = await index();
    expect(await newColumns("assistant_turns")).toEqual(NEW_TURN_COLUMNS);
    await migrate();
    expect(await shape()).toEqual(booted);
    // Also not made anew: that would take time on a large table for nothing.
    expect(await index()).toEqual(made);
    expect(await ledger()).toHaveLength(1);
  });

  it("finds the answers of a message by an index, also the lost ones, and builds it again after a failed try", async () => {
    // A build that broke off leaves an index that holds nothing and that no query uses.
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE INDEX IF NOT EXISTS ${BY_MESSAGE} ON ${turns()} (thread_id)`);
    await db.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('"${SCHEMA}".${BY_MESSAGE}')`);
    await migrate();
    const { rows } = await db.query(
      `SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass('"${SCHEMA}".${BY_MESSAGE}')`,
    );
    expect(rows).toEqual([{ valid: true, def: expect.stringMatching(/\(thread_id, message_id\) WHERE \(message_id IS NOT NULL\)$/) }]);
    // The unique index leaves out the lost and the left ones, so it cannot answer this.
    await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, message_id, end_reason)
      SELECT 'n-' || n, 't-new', 'n-' || n, 'completed', 'm-' || n, 'left' FROM generate_series(1, 3000) n`);
    await db.query(`ANALYZE ${turns()}`);
    const plan = await db.query(`EXPLAIN SELECT 1 FROM ${turns()} WHERE thread_id = 't-new' AND message_id = 'm-7'`);
    expect(JSON.stringify(plan.rows)).toContain(BY_MESSAGE);
  });

  it("does not stop the writers while it builds the index for a large table", async () => {
    await migrate();
    await db.query(`DROP INDEX "${SCHEMA}".${BY_MESSAGE}`);
    const file = readdirSync(path.join(ROOT, "migrations/core")).find((name) => SLUG.test(name))!;
    const { serverOwnedAnswersUpSql } = await import(path.join(ROOT, "migrations/core", file));
    const [writer, migration] = [new Client({ connectionString: DB_URL }), new Client({ connectionString: DB_URL })];
    await Promise.all([writer.connect(), migration.connect()]);
    try {
      const write = (client: Client, id: string) => client.query(`INSERT INTO ${turns()} (id, thread_id) VALUES ($1, 't-new')`, [id]);
      // The build waits for this writer, who has not ended yet.
      await writer.query("BEGIN");
      await write(writer, "long");
      await migration.query(`SET search_path = "${SCHEMA}"`);
      const building = migration.query(serverOwnedAnswersUpSql.at(-1));
      await expect.poll(async () => (await db.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%INDEX%${BY_MESSAGE}%' AND pid <> pg_backend_pid()`,
      )).rowCount, { timeout: 4_000 }).toBe(1);
      await db.query("SET lock_timeout = 1000");
      await write(db, "meanwhile");
      await writer.query("COMMIT");
      await building;
    } finally {
      await db.query("RESET lock_timeout");
      await Promise.all([writer.end(), migration.end()]);
    }
    expect((await db.query(`SELECT 1 FROM ${turns()} WHERE id IN ('long', 'meanwhile')`)).rowCount).toBe(2);
  });

  it("gives up after a short wait behind a long reader, and completes at the next try", async () => {
    const reader = new Client({ connectionString: DB_URL });
    await reader.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(`SELECT count(*) FROM ${turns()}`);
      const from = Date.now();
      const failed = await migrate().then(() => null, (err: Error) => err);
      expect(failed?.message ?? "the migration did not wait for a lock").toMatch(/lock timeout/i);
      expect(Date.now() - from).toBeLessThan(10_000);
      expect(await ledger()).toEqual([]);
    } finally {
      await reader.query("ROLLBACK");
      await reader.end();
    }
    await migrate();
    expect(await newColumns("assistant_turns")).toEqual(NEW_TURN_COLUMNS);
    expect(await ledger()).toHaveLength(1);
  });
});
