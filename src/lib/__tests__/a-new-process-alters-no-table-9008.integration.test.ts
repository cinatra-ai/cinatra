/**
 * A NEW PROCESS ON AN UP-TO-DATE DATABASE RUNS NO `ALTER TABLE`, on a real database (cinatra#9008).
 *
 * `start` starts a second process for real, lets it run `ensurePostgresSchema` and gives
 * back the statements of each of its sends. `startHere` does the same in this process,
 * where a case can give it another list of statements.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

type Statement = { text: string; values?: unknown[] };
const list = vi.hoisted(() => ({ change: (statements: Statement[]) => statements }));
vi.mock("@/lib/drizzle-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/drizzle-store")>();
  return { ...actual, buildCreateStoreSchemaQueries: (name: string) => list.change(actual.buildCreateStoreSchemaQueries(name)) };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#9008 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const schema = `cinatra_x9008_${randomUUID().slice(0, 8)}`;
/** Another application schema of the same database. */
const other = `${schema}_other`;
const root = path.resolve(__dirname, "../../..");
const LOCK = "hashtext('cinatra-schema-init')";
const TRIGGERS = `tgname IN ('user_slug_move_trg', 'team_slug_move_trg', 'org_slug_move_trg')`;

/** Runs the setup and writes the statements of each send to a file. */
const PROCESS = `
  const threads = require("node:worker_threads");
  const { Worker } = threads;
  threads.Worker = class extends Worker {
    constructor(source, options) {
      const queries = options?.workerData?.queries;
      if (queries) require("node:fs").appendFileSync(process.env.X9008_SENT, JSON.stringify(queries.map(({ text }) => text)) + "\\n");
      super(source, options);
    }
  };
  require("node:module").syncBuiltinESMExports();
  import("./src/lib/postgres-schema-init.ts").then((m) => (m.ensurePostgresSchema ?? m.default.ensurePostgresSchema)());
`;

describe.skipIf(!HAS_DB)("a new process and the schema of the database (cinatra#9008)", () => {
  let db: Client;
  let statements: string[];
  /** What each send of a start is, by name. */
  let named: Record<"asks and changes rows" | "runs the list", (texts: string[]) => boolean>;
  /** The triggers another schema of this database has on the shared tables: each setup takes them over. */
  let othersTriggers: string[] = [];
  const before = { schema: process.env.SUPABASE_SCHEMA, ready: globalThis.__cinatraPostgresSchemaInitialized };
  const marker = path.join(tmpdir(), `cinatra-schema-init-${schema}-${process.pid}.done`);

  const rows = async (text: string) => (await db.query(text)).rows;
  const record = async (): Promise<string[]> =>
    (await rows(`SELECT to_regclass('"${schema}".schema_setup') IS NOT NULL AS there`))[0].there
      ? (await rows(`SELECT statements_hash AS hash FROM "${schema}".schema_setup`)).map(({ hash }) => hash as string)
      : [];

  async function startHere(change = (all: Statement[]) => all) {
    globalThis.__cinatraPostgresSchemaInitialized = undefined;
    rmSync(marker, { force: true });
    vi.resetModules();
    list.change = change;
    try {
      (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    } finally {
      list.change = (all) => all;
    }
  }

  async function start(): Promise<string[]> {
    const file = path.join(tmpdir(), `x9008-${randomUUID()}`);
    const child = spawn(process.execPath, ["--import", "tsx", "-e", PROCESS], {
      cwd: root,
      env: { ...process.env, SUPABASE_SCHEMA: schema, X9008_SENT: file },
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 60_000,
    });
    let errors = "";
    child.stderr.on("data", (chunk) => (errors += chunk));
    const [code, signal] = await once(child, "close");
    const sends = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : [];
    rmSync(file, { force: true });
    expect({ code, signal }, errors.replaceAll(DB_URL, "<database>").slice(-2000)).toEqual({ code: 0, signal: null });
    return sends.map((texts) => Object.entries(named).find(([, is]) => is(texts))?.[0] ?? `${texts.length} statements, first ${texts[0]}`);
  }

  /** Starts `count` processes while another session has the lock of the setup, and lets that
   *  session do `meanwhile` when all of them wait for it. */
  async function startBehindTheLock(count: number, meanwhile: () => Promise<unknown> = async () => {}) {
    await db.query(`SELECT pg_advisory_lock(${LOCK})`);
    let started: Promise<string[][]>;
    try {
      started = Promise.all(Array.from({ length: count }, start));
      started.catch(() => {});
      await vi.waitFor(
        async () => expect(await rows(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = ${LOCK}::oid`)).toHaveLength(count),
        { timeout: 20_000, interval: 50 },
      );
      await meanwhile();
    } finally {
      await db.query(`SELECT pg_advisory_unlock(${LOCK})`);
    }
    return started;
  }

  async function expectUpToDate() {
    expect(await record()).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(await rows(`SELECT p.pronamespace::regnamespace::text AS own FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE ${TRIGGERS}`))
      .toEqual([{ own: schema }, { own: schema }, { own: schema }]);
    expect(await start()).toEqual(["asks and changes rows"]);
  }

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    othersTriggers = (await rows(`SELECT pg_get_triggerdef(oid) AS text FROM pg_trigger WHERE ${TRIGGERS}`)).map(({ text }) => text as string);
    const actual = await vi.importActual<typeof import("@/lib/drizzle-store")>("@/lib/drizzle-store");
    statements = actual.buildCreateStoreSchemaQueries(schema).map(({ text }) => text);
    const plain = (text: string) => /^\s*(UPDATE|INSERT|DELETE)\b/.test(text);
    // Every plain statement of the list that changes rows, and two blocks that do.
    const changesRows = statements.filter(
      (text) => plain(text) || text.includes("SET origin = jsonb_build_object") && text.startsWith("DO") || /IF to_regclass\('public\.member_org_user_uniq'\) IS NULL/.test(text),
    );
    expect(changesRows.filter((text) => !plain(text))).toHaveLength(2);
    expect(changesRows.filter((text) => /\b(ALTER|CREATE|DROP)\b/.test(text))).toEqual([]);
    const same = (left: string[], right: string[]) => JSON.stringify(left) === JSON.stringify(right);
    named = {
      "asks and changes rows": ([lock, question, ...rest]) =>
        lock.includes("pg_advisory_lock") && question.includes("$ask$") && same(rest, changesRows),
      "runs the list": ([lock, forget, ...rest]) =>
        lock.includes("pg_advisory_lock") && forget.includes("$forget$") && same(rest.slice(0, -2), statements) &&
        rest.slice(-2).every((text) => text.includes("schema_setup")),
    };
    await startHere();
  }, 300_000);

  afterAll(async () => {
    globalThis.__cinatraPostgresSchemaInitialized = before.ready;
    if (before.schema === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = before.schema;
    rmSync(marker, { force: true });
    await db.query(`DROP SCHEMA IF EXISTS "${other}" CASCADE`);
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const text of othersTriggers) await db.query(text);
    await db.end();
  });

  const ROWS = ["asks and changes rows"];
  const LIST = ["asks and changes rows", "runs the list"];
  const longer = (all: Statement[]) => [...all, { text: "SELECT 1" }];
  const failing = (all: Statement[]) => all.toSpliced(500, 0, { text: "SELECT 1 / 0" });

  describe.each([
    { state: "an up-to-date database", make: async () => startHere(), records: 1, sends: ROWS },
    {
      state: "a database set up by another list",
      make: async () => {
        await startHere();
        const ofThisList = await record();
        await startHere(longer);
        expect(await record()).not.toEqual(ofThisList);
      },
      records: 1,
      sends: LIST,
    },
    {
      state: "a database without a record",
      make: async () => {
        await startHere();
        await db.query(`DROP TABLE "${schema}".schema_setup`);
      },
      records: 0,
      sends: LIST,
    },
    {
      state: "a database whose setup failed half way",
      make: async () => {
        await startHere();
        const failure = await startHere(failing).then(() => "none", String);
        expect(failure).toContain("division by zero");
      },
      records: 0,
      sends: LIST,
    },
  ])("$state", ({ make, records, sends }) => {
    it("a process alone", async () => {
      await make();
      expect(await record()).toHaveLength(records);
      expect(await start()).toEqual(sends);
      await expectUpToDate();
    });

    it("a process while a second one has the lock and changes nothing", async () => {
      await make();
      expect(await startBehindTheLock(1)).toEqual([sends]);
      await expectUpToDate();
    });

    it("two processes that wait for the lock at once", async () => {
      await make();
      expect(await startBehindTheLock(2)).toEqual([sends, sends]);
      await expectUpToDate();
    });
  });

  it("a process that waits while a second one takes the shared triggers over runs the list", async () => {
    await startHere();
    const functions = await rows(`SELECT pg_get_functiondef(tgfoid) AS f, pg_get_triggerdef(oid) AS t FROM pg_trigger WHERE ${TRIGGERS}`);
    expect(functions).toHaveLength(3);
    const sends = await startBehindTheLock(1, async () => {
      await db.query(`CREATE SCHEMA "${other}"`);
      for (const { f, t } of functions as Array<{ f: string; t: string }>) {
        await db.query(f.replaceAll(schema, other));
        await db.query(t.replaceAll(schema, other).replace("CREATE TRIGGER", "CREATE OR REPLACE TRIGGER"));
      }
    });
    expect(sends).toEqual([LIST]);
    await expectUpToDate();
  });

  it("a process that waits while a second one brings the database up to date runs no list", async () => {
    await startHere();
    const [ofThisList] = await record();
    await startHere(longer);
    const sends = await startBehindTheLock(1, () => db.query(`UPDATE "${schema}".schema_setup SET statements_hash = $1`, [ofThisList]));
    expect(sends).toEqual([ROWS]);
    await expectUpToDate();
  });

  it("a second process finishes beside an open transaction and an ALTER TABLE that waits for it", async () => {
    await startHere();
    const reader = new Client({ connectionString: DB_URL });
    const altering = new Client({ connectionString: DB_URL });
    await Promise.all([reader.connect(), altering.connect()]);
    let altered: Promise<unknown> | undefined;
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await reader.query(`SELECT 1 FROM "${schema}".assistant_threads LIMIT 1`);
      altered = altering.query(`ALTER TABLE "${schema}".assistant_threads ADD COLUMN IF NOT EXISTS x9008 text`);
      const waits = () =>
        rows(`SELECT 1 FROM pg_locks WHERE relation = '"${schema}".assistant_threads'::regclass AND mode = 'AccessExclusiveLock' AND NOT granted`);
      await vi.waitFor(async () => expect(await waits()).toHaveLength(1), 10_000);
      expect(await start()).toEqual(ROWS);
      // The two others stood in the way for the whole of it.
      expect(await waits()).toHaveLength(1);
    } finally {
      await reader.query("ROLLBACK");
      await altered;
      await Promise.all([reader.end(), altering.end()]);
    }
  });

  it.each([
    { what: "a table of the sign-in library that was made anew", change: `DROP TRIGGER user_slug_move_trg ON public."user"` },
    { what: "a membership table without its index", change: `DROP INDEX public.member_org_user_uniq` },
    { what: "a session table that came after the setup", change: `ALTER TABLE public."session" DROP COLUMN cinatra_db_created_at` },
  ])("$what is brought up to date once", async ({ change }) => {
    await startHere();
    await db.query(change);
    expect(await start()).toEqual(LIST);
    expect(await rows(`SELECT 1 WHERE to_regclass('public.member_org_user_uniq') IS NOT NULL`)).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'session' AND column_name = 'cinatra_db_created_at'`)).toHaveLength(1);
    await expectUpToDate();
  });

  it("a comment that a person wrote on the schema stays, also when a setup fails", async () => {
    const comment = () => rows(`SELECT obj_description('"${schema}"'::regnamespace, 'pg_namespace') AS text`);
    await startHere();
    await db.query(`COMMENT ON SCHEMA "${schema}" IS 'kept by the operations team'`);
    await startHere();
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
    await startHere(failing).catch(() => {});
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
    await startHere();
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
  });
});
