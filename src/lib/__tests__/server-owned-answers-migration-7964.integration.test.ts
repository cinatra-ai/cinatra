/**
 * cinatra#7964: the migrations for the server-owned answer, driven through the
 * REAL core migration runner over this repository's migrations folder.
 *
 * Both tables start in the shape they have before the first one, WITH ROWS:
 * conversations, messages that a page saved, finished answers, and answers that
 * an ended server left on `running`, three of them in one conversation. The
 * migrations go up, down and up again, and no row may change. A conversation can be
 * saved with the statements of the application at each step.
 *
 * The runner finds the migrations in their folder: on a tree without them there is
 * nothing to run, and the assertions fail on what is missing. Only the test of a run
 * that gave up in between reads the statements, to do the first ones by itself.
 *
 * A LATER MIGRATION of these tables adds its line to `MIGRATIONS` and raises `COMPLETE`; one
 * with a table of its own names it in `TABLES` too. Every test here then takes it along.
 *
 *   SUPABASE_DB_URL=<scratch DSN> pnpm test:server-owned-answer
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
/**
 * The migrations in their order, by name, so that a number can change alone. With each, how
 * much a run of it leaves that gave up before the first statement, the second one, and so
 * on: columns, constraints and indexes, together with what the ones before it added.
 */
const MIGRATIONS: Array<{ name: string; leaves: Array<[number, number, number]> }> = [
  // The six columns come together, then the check, then one index after the other.
  { name: "server-owned-answers", leaves: [[0, 0, 0], [6, 0, 0], [6, 1, 0], [6, 1, 1], [6, 1, 2]] },
  { name: "answer-readers", leaves: [[6, 1, 3]] },
];
const ALL = MIGRATIONS.length;
const OURS = new RegExp(`^core__\\d{4}_(${MIGRATIONS.map(({ name }) => name).join("|")})\\.mjs$`);

/** The same count when all of them are through. */
const COMPLETE = [7, 1, 3];
/** The tables that they change. */
const TABLES = ["assistant_threads", "assistant_turns"];
const ONE_RUNNING = "assistant_turns_one_running_answer_uniq";
const ONE_PER_MESSAGE = "assistant_turns_answer_message_uniq";
const BY_MESSAGE = "assistant_turns_message_idx";

let db: Client;
/** The shape before the first migration. */
let old: Shape;
const threads = (schema = SCHEMA) => `"${schema}"."assistant_threads"`;
const turns = (schema = SCHEMA) => `"${schema}"."assistant_turns"`;

/** All of them, or the next `count`. */
const migrate = (direction: "up" | "down" = "up", count = ALL) =>
  runCoreMigrations({
    connectionString: DB_URL,
    schemaName: SCHEMA,
    rootDir: ROOT,
    direction,
    count,
    log: () => {},
  });

/** The statements of a migration, in their order. */
async function statementsOf(name: string): Promise<string[]> {
  const folder = path.join(ROOT, "migrations/core");
  const file = readdirSync(folder).find((found) => found.endsWith(`_${name}.mjs`));
  expect(file, "the migration is not in its folder").toBeDefined();
  const migration = await import(/* @vite-ignore */ pathToFileURL(path.join(folder, file!)).href);
  return Object.entries(migration).find(([found]) => found.endsWith("UpSql"))![1] as string[];
}

/**
 * Both tables as they are on a database that has run none of the migrations: complete, with
 * each index and constraint, and written down here. So a change of the table of the
 * conversations shows, also one that only a new installation gets.
 */
async function buildTheShapeBefore(): Promise<void> {
  await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await db.query(`CREATE SCHEMA "${SCHEMA}"`);
  await db.query(`CREATE TABLE ${threads()} (
    id text PRIMARY KEY, assistant_user_id text, owner_user_id text, org_id text,
    project_id text, team_id text, origin text, scalars jsonb, title text, context_id text,
    assistant_package text, instance_id text, title_slug text, assignment_scope_snapshot jsonb, launch_scope_anchor jsonb,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT assistant_threads_origin_domain_check CHECK (origin IS NULL OR origin IN ('legacy-chat', 'assistant-native')),
    CONSTRAINT assistant_threads_scalars_object_check CHECK (scalars IS NULL OR jsonb_typeof(scalars) = 'object'))`);
  await db.query(`CREATE UNIQUE INDEX assistant_threads_container_slug_uniq ON ${threads()}
    (COALESCE(assistant_package, ''), COALESCE(instance_id, ''), title_slug) WHERE title_slug IS NOT NULL`);
  await db.query(`CREATE INDEX assistant_threads_org_updated_idx ON ${threads()} (org_id, updated_at DESC, id)`);
  await db.query(`CREATE INDEX assistant_threads_project_updated_idx ON ${threads()} (project_id, updated_at DESC, id) WHERE project_id IS NOT NULL`);
  await db.query(`CREATE INDEX assistant_threads_team_updated_idx ON ${threads()} (team_id, updated_at DESC, id) WHERE team_id IS NOT NULL`);
  await db.query(`CREATE TABLE ${turns()} (
    id text PRIMARY KEY, thread_id text NOT NULL REFERENCES ${threads()} (id) ON DELETE CASCADE,
    run_id text, assistant_user_id text, role text NOT NULL DEFAULT 'assistant',
    status text NOT NULL DEFAULT 'running', content jsonb, ordinal integer, superseded_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT assistant_turns_status_check CHECK (status IN ('running', 'completed', 'error')),
    CONSTRAINT assistant_turns_role_check CHECK (role IN ('user', 'assistant')),
    CONSTRAINT assistant_turns_content_object_check CHECK (content IS NULL OR jsonb_typeof(content) = 'object'))`);
  await db.query(`CREATE INDEX assistant_turns_thread_created_idx ON ${turns()} (thread_id, created_at, id)`);
  await db.query(`CREATE INDEX assistant_turns_run_id_idx ON ${turns()} (run_id) WHERE run_id IS NOT NULL`);
  await db.query(`CREATE TABLE "${SCHEMA}"."pgmigrations" (id serial PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL)`);
  for (const file of readdirSync(path.join(ROOT, "migrations/core")).sort()) {
    if (!file.endsWith(".mjs") || OURS.test(file)) continue;
    await db.query(`INSERT INTO "${SCHEMA}"."pgmigrations" (name, run_on) VALUES ($1, now())`, [file.slice(0, -4)]);
  }
}

/** The tables that the application makes on an empty database. */
async function buildANewInstallation(): Promise<void> {
  await db.query(`DROP SCHEMA IF EXISTS "${FRESH}" CASCADE`);
  await db.query(`CREATE SCHEMA "${FRESH}"`);
  for (const q of assistantThreadSchemaQueries(FRESH)) await db.query(q.text);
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

/** Every column, index and constraint of the tables. */
async function shape(schema = SCHEMA) {
  const rows = async (text: string) => (await db.query(text, [schema, TABLES])).rows.map((r) => Object.values(r).join(" "));
  const clean = (lines: string[]) => lines.map((l) => l.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""));
  return {
    columns: await rows(`SELECT table_name, column_name, data_type, is_nullable, COALESCE(column_default, '-') AS d
      FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2) ORDER BY 1, 2`),
    indexes: clean(await rows(`SELECT indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename = ANY($2) ORDER BY 1`)),
    // Each kind of constraint: checks, primary keys and foreign keys. One kind is left out:
    // Postgres 18 lists NOT NULL here too, and the columns above already say it.
    constraints: clean(await rows(`SELECT t.relname, c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND t.relname = ANY($2) AND c.contype <> 'n' ORDER BY 1, 2`)),
  };
}
type Shape = Awaited<ReturnType<typeof shape>>;

/** What a shape says about the table of the conversations, complete. */
const conversationsOf = (s: Shape) => ({
  columns: s.columns.filter((line) => line.startsWith("assistant_threads ")),
  indexes: s.indexes.filter((line) => line.includes(" ON assistant_threads ")),
  constraints: s.constraints.filter((line) => line.startsWith("assistant_threads ")),
});

/** How many columns, constraints and indexes a shape has that the old one has not. */
const addedIn = (s: Shape) =>
  [[s.columns, old.columns], [s.constraints, old.constraints], [s.indexes, old.indexes]]
    .map(([now, before]) => now!.filter((line) => !before!.includes(line)).length);

/** The rows, without the columns that the migrations add. */
async function rowsAsBefore() {
  const strip = (r: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(r).filter(([name]) => old.columns.some((line) => line.startsWith(`assistant_turns ${name} `))));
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

const ledger = async () =>
  (await db.query(`SELECT name FROM "${SCHEMA}"."pgmigrations" ORDER BY id`)).rows
    .map((r) => r.name as string).filter((name) => OURS.test(`${name}.mjs`));

describe.skipIf(!RUN)("the migrations for the server-owned answer", () => {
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
    old = await shape();
    await addRows();
  });

  it("goes up on a database with rows, and changes none of them", async () => {
    const before = await rowsAsBefore();
    await migrate();
    expect(addedIn(await shape())).toEqual(COMPLETE);
    expect(await rowsAsBefore()).toEqual(before);
  });

  it("leaves the table of the conversations as it was, in an old database and in a new one", async () => {
    const before = conversationsOf(await shape());
    expect(before.indexes).toHaveLength(5);
    expect(before.constraints).toHaveLength(3);
    await migrate();
    expect(conversationsOf(await shape())).toEqual(before);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    expect(conversationsOf(await shape())).toEqual(before);
    await buildANewInstallation();
    expect(conversationsOf(await shape(FRESH))).toEqual(before);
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

  it("goes down step by step to exactly the shape before each, keeps every row, and goes up again", async () => {
    const shapes = [await shape()];
    const rowsBefore = await rowsAsBefore();
    for (const { name } of MIGRATIONS) {
      await migrate("up", 1);
      expect((await ledger()).at(-1)).toMatch(new RegExp(`_${name}$`));
      shapes.push(await shape());
      expect(shapes.at(-1)).not.toEqual(shapes.at(-2));
    }
    const shapeUp = shapes.pop()!;

    // What the new code wrote in between must not stop the way back.
    await db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at)
      VALUES ('new-1', 't-new', 'r-9', 'running', 'm-9', 'm-8', 'conversation', now())`);
    while (shapes.length > 0) {
      await migrate("down", 1);
      expect(await shape()).toEqual(shapes.pop());
      expect(await ledger()).toHaveLength(shapes.length);
    }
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

  it("gives an old database the same tables as a new installation, complete", async () => {
    await migrate();
    await buildANewInstallation();
    const upgraded = await shape();
    expect(addedIn(upgraded)).toEqual(COMPLETE);
    expect(upgraded.constraints.join("\n")).not.toContain("NOT VALID");
    expect(await shape(FRESH)).toEqual(upgraded);
  });

  it.each([["still running", null], ["done", "done"], ["stopped", "stopped"], ["error", "error"], ["left", "left"]])(
    "takes one answer for each message when the first one is %s, and a new one when it was lost", async (_state, reason) => {
      await migrate();
      const answer = (id: string) =>
        db.query(`INSERT INTO ${turns()} (id, thread_id, run_id, status, message_id, end_reason)
          VALUES ($1, 't-new', $1, $3, 'm-9', $2)`, [id, reason, reason === null ? "running" : "completed"]);
      await answer("first");
      await expect(answer("second")).rejects.toThrow(ONE_PER_MESSAGE);
      await db.query(`UPDATE ${turns()} SET status = 'error', end_reason = 'lost' WHERE id = 'first'`);
      await answer("second");
      // Only a lost answer makes room: the new one holds the message again.
      await expect(answer("third")).rejects.toThrow(ONE_PER_MESSAGE);
    });

  it("changes nothing when the start of the application already added the same", async () => {
    // The application adds the columns at its start, before or after the migration.
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    const booted = await shape();
    expect(addedIn(booted)).toEqual(COMPLETE);
    await migrate();
    expect(await shape()).toEqual(booted);
    expect(await ledger()).toHaveLength(ALL);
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
    expect(await ledger()).toHaveLength(direction === "up" ? ALL : 0);
    expect((await db.query(`SELECT title FROM ${threads()} WHERE id = 't-old'`)).rows).toEqual([{ title: "Saved" }]);
  });

  // Each statement ends by itself. So a run that gives up at a later one leaves the first
  // ones done, and the migrations before it.
  it.each(MIGRATIONS.flatMap(({ name, leaves }, before) => leaves.map((there, done) => ({ name, done, before, there }))))(
  "gives up in time behind a long transaction, changes nothing, and goes through when it runs again: $name with $done statements done", async ({ name, done, before: earlier, there }) => {
    if (earlier > 0) await migrate("up", earlier);
    const statements = await statementsOf(name);
    expect(statements).toHaveLength(MIGRATIONS[earlier]!.leaves.length);
    await db.query(`SET search_path TO "${SCHEMA}"`);
    for (const statement of statements.slice(0, done)) await db.query(statement);
    await db.query("RESET search_path");
    const before = await shape();
    expect(addedIn(before)).toEqual(there);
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
      expect(await ledger()).toHaveLength(earlier);
      // The long transaction is still open, and the application saves.
      expect(await save("t-new", ["one", "two"])).toEqual(["one", "two"]);
    } finally {
      clearTimeout(release);
      await long.query("COMMIT").catch(() => {});
      await long.end();
    }
    const rows = await rowsAsBefore();
    await migrate();
    expect(await ledger()).toHaveLength(ALL);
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
