/**
 * A NEW PROCESS ON AN UP-TO-DATE DATABASE RUNS NO `ALTER TABLE`, on a real database (cinatra#9008).
 *
 * `newProcess` runs `ensurePostgresSchema` as a process does that just started, without the
 * two notes the last start left in this one, and gives back what it sent. One case
 * starts a second process for real, beside an open transaction and a waiting `ALTER TABLE`.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const traffic = vi.hoisted(() => ({ sent: [] as string[], failBeforeTheLast: false }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      traffic.sent.push(...input.queries.map(({ text }) => text));
      const queries = traffic.failBeforeTheLast && input.queries.length > 100 ? input.queries.with(-1, { text: "SELECT 1 / 0" }) : input.queries;
      return actual.runPostgresQueriesSync({ ...input, queries });
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#9008 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const schema = `cinatra_x9008_${randomUUID().slice(0, 8)}`;
const root = path.resolve(__dirname, "../../..");

describe.skipIf(!HAS_DB)("a new process and the schema of the database (cinatra#9008)", () => {
  let db: Client;
  /** The triggers another schema of this database has on the shared tables: each setup takes them over. */
  let othersTriggers: string[] = [];
  const before = { schema: process.env.SUPABASE_SCHEMA, ready: globalThis.__cinatraPostgresSchemaInitialized };

  async function newProcess(): Promise<string[]> {
    globalThis.__cinatraPostgresSchemaInitialized = undefined;
    rmSync(path.join(tmpdir(), `cinatra-schema-init-${schema}-${process.pid}.done`), { force: true });
    vi.resetModules();
    traffic.sent.length = 0;
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    return [...traffic.sent];
  }
  const note = async () =>
    (await db.query(`SELECT obj_description(to_regnamespace($1), 'pg_namespace') AS note`, [schema])).rows[0].note as string | null;
  const altersTables = (sent: string[]) => sent.some((text) => /\bALTER TABLE\b/.test(text));

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query(
      `SELECT pg_get_triggerdef(oid) AS text FROM pg_trigger WHERE tgname IN ('user_slug_move_trg', 'team_slug_move_trg', 'org_slug_move_trg')`,
    );
    othersTriggers = rows.map(({ text }) => text as string);
    await newProcess();
  }, 300_000);

  afterAll(async () => {
    globalThis.__cinatraPostgresSchemaInitialized = before.ready;
    if (before.schema === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = before.schema;
    rmSync(path.join(tmpdir(), `cinatra-schema-init-${schema}-${process.pid}.done`), { force: true });
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const text of othersTriggers) await db.query(text);
    await db.end();
  });

  it("sends one question, the lock and the statements that change rows, and no statement on the schema", async () => {
    const [question, lock, ...rest] = await newProcess();
    expect(question).toContain("obj_description");
    expect(lock).toContain("pg_advisory_lock");
    expect(rest.filter((text) => /\b(ALTER|CREATE|DROP|COMMENT)\b/.test(text))).toEqual([]);
    // Every plain statement of the list that changes rows is still sent, and two blocks that do.
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const plain = (text: string) => /^\s*(UPDATE|INSERT|DELETE)\b/.test(text);
    expect(rest.filter(plain)).toEqual(buildCreateStoreSchemaQueries(schema).map(({ text }) => text).filter(plain));
    expect(rest.filter((text) => !plain(text))).toEqual([
      expect.stringContaining("SET origin = jsonb_build_object"),
      expect.stringContaining("to_regclass('public.member_org_user_uniq') IS NULL"),
    ]);
  });

  it("a second process finishes beside an open transaction and an ALTER TABLE that waits for it", async () => {
    const reader = new Client({ connectionString: DB_URL });
    const altering = new Client({ connectionString: DB_URL });
    await Promise.all([reader.connect(), altering.connect()]);
    let altered: Promise<unknown> | undefined;
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await reader.query(`SELECT 1 FROM "${schema}".assistant_threads LIMIT 1`);
      altered = altering.query(`ALTER TABLE "${schema}".assistant_threads ADD COLUMN IF NOT EXISTS x9008 text`);
      const waits = async () =>
        (await db.query(
          `SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND mode = 'AccessExclusiveLock' AND NOT granted`,
          [`"${schema}".assistant_threads`],
        )).rows.length;
      await vi.waitFor(async () => expect(await waits()).toBe(1), 10_000);

      const second = spawn(
        process.execPath,
        ["--import", "tsx", "-e", `import("./src/lib/postgres-schema-init.ts").then((m) => (m.ensurePostgresSchema ?? m.default.ensurePostgresSchema)())`],
        { cwd: root, env: { ...process.env, SUPABASE_SCHEMA: schema }, stdio: "ignore", timeout: 60_000 },
      );
      const [code, signal] = await once(second, "exit");
      expect({ code, signal }).toEqual({ code: 0, signal: null });
      // The two others stood in the way for the whole of it.
      expect(await waits()).toBe(1);
    } finally {
      await reader.query("ROLLBACK");
      await altered;
      await Promise.all([reader.end(), altering.end()]);
    }
  });

  it.each([
    {
      what: "a schema set up by another list",
      change: () => [
        `COMMENT ON SCHEMA "${schema}" IS 'cinatra-schema-setup:of-an-earlier-list'`,
        `ALTER TABLE "${schema}".assistant_threads DROP COLUMN title_slug`,
      ],
      there: () => `SELECT 1 FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = 'assistant_threads' AND column_name = 'title_slug'`,
    },
    {
      what: "a table of the sign-in library that was made anew",
      change: () => [`DROP TRIGGER user_slug_move_trg ON public."user"`],
      there: () => `SELECT 1 FROM pg_trigger WHERE tgname = 'user_slug_move_trg'`,
    },
    {
      what: "a membership table without its index",
      change: () => [`DROP INDEX public.member_org_user_uniq`],
      there: () => `SELECT 1 WHERE to_regclass('public.member_org_user_uniq') IS NOT NULL`,
    },
  ])("$what is brought up to date once", async ({ change, there }) => {
    for (const text of change()) await db.query(text);
    expect((await db.query(there())).rows).toHaveLength(0);
    expect(altersTables(await newProcess())).toBe(true);
    expect((await db.query(there())).rows).toHaveLength(1);
    expect(altersTables(await newProcess())).toBe(false);
  });

  it("a setup that fails leaves no note, and the next process runs the list again", async () => {
    await db.query(`COMMENT ON SCHEMA "${schema}" IS 'cinatra-schema-setup:of-an-earlier-list'`);
    traffic.failBeforeTheLast = true;
    try {
      await expect(newProcess()).rejects.toThrow("division by zero");
    } finally {
      traffic.failBeforeTheLast = false;
    }
    expect(await note()).toBeNull();
    expect(altersTables(await newProcess())).toBe(true);
    expect(await note()).toMatch(/^cinatra-schema-setup:[0-9a-f]{64}$/);
  });
});
