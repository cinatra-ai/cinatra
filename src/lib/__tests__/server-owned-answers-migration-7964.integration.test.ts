/**
 * cinatra#7964: the migration for the server-owned answer, driven through the
 * REAL core migration runner over this repository's migrations folder.
 *
 * Both tables start in the shape they have before the migration, WITH ROWS:
 * conversations, messages that a page saved, finished answers, and answers that
 * an ended server left on `running`, three of them in one conversation. The
 * migration goes up, down and up again, and no row may change. A conversation can be
 * saved with the statements of the application at each step.
 *
 * The test never imports the migration: on a tree without it the runner has
 * nothing to do, and the assertions fail on what is missing.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { runCoreMigrations } from "@cinatra-ai/migrations";
import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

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

/** What the application does with its tables when it starts. */
async function start(schema = SCHEMA): Promise<void> {
  for (const q of assistantThreadSchemaQueries(schema)) await db.query(q.text);
}

/** Both tables as they are on a database that has not run the migration. */
async function buildTheShapeBefore(): Promise<void> {
  await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await db.query(`CREATE SCHEMA "${SCHEMA}"`);
  await db.query(`CREATE TABLE ${threads()} (
    id text PRIMARY KEY, assistant_user_id text, owner_user_id text, org_id text,
    project_id text, team_id text, origin text, scalars jsonb, title text, context_id text,
    assistant_package text, instance_id text, title_slug text, assignment_scope_snapshot jsonb, launch_scope_anchor jsonb,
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

/** Every column, index and constraint of every table of the conversations. */
async function shape(schema = SCHEMA) {
  const rows = async (text: string) => (await db.query(text, [schema])).rows.map((r) => Object.values(r).join(" "));
  const clean = (lines: string[]) => lines.map((l) => l.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""));
  return {
    columns: await rows(`SELECT table_name, column_name, data_type, is_nullable, COALESCE(column_default, '-') AS d
      FROM information_schema.columns WHERE table_schema = $1 AND table_name <> 'pgmigrations' ORDER BY 1, 2`),
    indexes: clean(await rows(`SELECT indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename <> 'pgmigrations' ORDER BY 1`)),
    constraints: clean(await rows(`SELECT t.relname, c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace JOIN pg_class t ON t.oid = c.conrelid
      WHERE n.nspname = $1 AND t.relname <> 'pgmigrations' ORDER BY 1, 2`)),
  };
}

/** The rows, without the columns that the migration adds. */
async function rowsAsBefore() {
  const strip = (r: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(r).filter(([k]) => !NEW_TURN_COLUMNS.includes(k)));
  return {
    threads: (await db.query(`SELECT * FROM ${threads()} ORDER BY id`)).rows,
    turns: (await db.query(`SELECT * FROM ${turns()} ORDER BY id`)).rows.map(strip),
  };
}

/** A save of the application, with its own statements and over its own road. Returns the texts then stored. */
async function save(id: string, texts: string[]): Promise<string[]> {
  runPostgresQueriesSync({
    connectionString: DB_URL,
    transaction: true,
    queries: buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA, explicitMirrorOrgId: "org-1",
      thread: { id, title: "Saved", ownerUserId: "u-1", messages: texts.map((content, i) => ({ id: `s${i}`, role: i % 2 === 0 ? "user" : "assistant", content })) },
    }),
  });
  return (await db.query(`SELECT content->>'content' AS text FROM ${turns()} WHERE thread_id = $1 AND ordinal IS NOT NULL ORDER BY ordinal`, [id]))
    .rows.map((r) => r.text);
}

const newColumns = async () =>
  (await shape()).columns.filter((c) => c.startsWith("assistant_turns ")).map((c) => c.split(" ")[1]!)
    .filter((c) => NEW_TURN_COLUMNS.includes(c)).sort();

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
    expect(await newColumns()).toEqual(NEW_TURN_COLUMNS);
    expect(await rowsAsBefore()).toEqual(before);
  });

  it("leaves the table of the conversations as it was, in an old database and in a new one", async () => {
    const conversations = async () => (await shape()).columns.filter((column) => column.startsWith("assistant_threads "));
    const before = await conversations();
    await migrate();
    expect(await conversations()).toEqual(before);
    await start();
    expect(await conversations()).toEqual(before);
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
    await migrate("down");
    expect(await shape()).toEqual(shapeBefore);
    expect(await ledger()).toEqual([]);
    const rowsDown = await rowsAsBefore();
    expect(rowsDown.threads).toEqual(rowsBefore.threads);
    expect(rowsDown.turns.filter((r) => r.id !== "new-1")).toEqual(rowsBefore.turns);
    expect(rowsDown.turns).toHaveLength(rowsBefore.turns.length + 1);

    // The application saves on: a conversation that is there, and one that it makes.
    expect(await save("t-new", ["one", "two"])).toEqual(["one", "two"]);
    expect(await save("t-after", ["three"])).toEqual(["three"]);
    const rowsSaved = await rowsAsBefore();

    await migrate();
    expect(await shape()).toEqual(shapeUp);
    expect(await rowsAsBefore()).toEqual(rowsSaved);
    expect(await save("t-after", ["three", "four"])).toEqual(["three", "four"]);
  });

  it("gives an old database the same columns, indexes and checks as a new installation", async () => {
    await migrate();
    await db.query(`DROP SCHEMA IF EXISTS "${FRESH}" CASCADE`);
    await db.query(`CREATE SCHEMA "${FRESH}"`);
    await start(FRESH);
    const isNew = (line: string) =>
      [...NEW_TURN_COLUMNS, ONE_RUNNING, ONE_PER_MESSAGE, BY_MESSAGE].some((name) => line.includes(name));
    const only = (s: Awaited<ReturnType<typeof shape>>) => ({
      columns: s.columns.filter(isNew), indexes: s.indexes.filter(isNew), constraints: s.constraints.filter(isNew),
    });
    const upgraded = only(await shape());
    expect(upgraded.columns).toHaveLength(NEW_TURN_COLUMNS.length);
    expect(upgraded.indexes).toHaveLength(3);
    expect(upgraded.constraints).toHaveLength(1);
    expect(upgraded.constraints[0]).not.toContain("NOT VALID");
    expect(only(await shape(FRESH))).toEqual(upgraded);
  });

  it.each([
    ["the migration runs before the start", [() => migrate(), () => start()]],
    ["the migration runs after the start", [() => start(), () => migrate()]],
  ])("gives an old database the whole schema of a new installation: %s", async (_name, upgrade) => {
    for (const step of upgrade) await step();
    await db.query(`DROP SCHEMA IF EXISTS "${FRESH}" CASCADE`);
    await db.query(`CREATE SCHEMA "${FRESH}"`);
    await start(FRESH);
    expect(await shape()).toEqual(await shape(FRESH));
  });

  it("changes nothing when the start of the application already added the same", async () => {
    // The application adds the columns at its start, before or after the migration.
    await start();
    const booted = await shape();
    expect(await newColumns()).toEqual(NEW_TURN_COLUMNS);
    await migrate();
    expect(await shape()).toEqual(booted);
    expect(await ledger()).toHaveLength(1);
  });

  it.each(["up", "down"] as const)("goes %s while a server saves, and neither of them fails", async (direction) => {
    if (direction === "down") await migrate();
    const saving = new Client({ connectionString: DB_URL });
    await saving.connect();
    try {
      // A save writes the conversation first and then its messages, in one transaction.
      await saving.query("BEGIN");
      await saving.query(`UPDATE ${threads()} SET title = 'Saved' WHERE id = 't-old'`);
      await saving.query(`UPDATE ${turns()} SET updated_at = now() WHERE id = 'done-1'`);
      const migration = migrate(direction).then(() => "done", (error: Error) => error.message);
      await vi.waitFor(async () => {
        const waits = await db.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND relation = to_regclass($1)`, [turns()]);
        expect(waits.rows).toHaveLength(1);
      }, { timeout: 10_000 });
      await saving.query(`UPDATE ${turns()} SET updated_at = now() WHERE thread_id = 't-old'`);
      await saving.query("COMMIT");
      expect(await migration).toBe("done");
    } finally {
      await saving.end();
    }
    expect(await ledger()).toHaveLength(direction === "up" ? 1 : 0);
    expect((await db.query(`SELECT title FROM ${threads()} WHERE id = 't-old'`)).rows).toEqual([{ title: "Saved" }]);
  });

  it.each([
    ["on an old table", []],
    // Each statement ends by itself, so a run that gave up at a later one leaves the first ones done.
    ["after a run before it that gave up between two statements", ["message_id text", "answer_slot text"]],
  ])("gives up in time behind a long transaction, changes nothing, and goes through when it runs again: %s", async (_name, done) => {
    for (const column of done) await db.query(`ALTER TABLE ${turns()} ADD COLUMN ${column}`);
    const before = await shape();
    const long = new Client({ connectionString: DB_URL });
    await long.connect();
    // A migration without a limit gets the table after this time, and the test fails.
    const release = setTimeout(() => void long.query("COMMIT").catch(() => {}), 15_000);
    try {
      await long.query("BEGIN");
      await long.query(`SELECT count(*) FROM ${turns()}`);
      const from = Date.now();
      await expect(migrate()).rejects.toMatchObject({ code: "55P03" });
      expect(Date.now() - from).toBeLessThan(10_000);
      expect(await shape()).toEqual(before);
      expect(await ledger()).toEqual([]);
      // The long transaction is still open, and the application saves.
      expect(await save("t-new", ["one", "two"])).toEqual(["one", "two"]);
    } finally {
      clearTimeout(release);
      await long.query("COMMIT").catch(() => {});
      await long.end();
    }
    const rows = await rowsAsBefore();
    await migrate();
    expect(await ledger()).toHaveLength(1);
    expect(await rowsAsBefore()).toEqual(rows);
    const upgraded = await shape();
    // The same as on a database where it went through at once.
    await buildTheShapeBefore();
    await migrate();
    expect(upgraded).toEqual(await shape());
  }, 40_000);

  it("finds the answers of a message by an index, also the lost ones", async () => {
    await migrate();
    // The unique index leaves out the lost ones, so it cannot answer this.
    await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, message_id, end_reason)
      SELECT 'n-' || n, 't-new', 'n-' || n, 'error', 'm-' || n, 'lost' FROM generate_series(1, 3000) n`);
    await db.query(`ANALYZE ${turns()}`);
    const plan = await db.query(`EXPLAIN SELECT 1 FROM ${turns()} WHERE thread_id = 't-new' AND message_id = 'm-7'`);
    expect(JSON.stringify(plan.rows)).toContain(BY_MESSAGE);
  });
});
