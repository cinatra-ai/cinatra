/**
 * A NEW PROCESS ON AN UP-TO-DATE DATABASE RUNS NO `ALTER TABLE`, on a real database (cinatra#9008).
 *
 * `start` starts a second process for real, lets it run `ensurePostgresSchema` and gives back
 * what each of its connections did. THE DATABASE ITSELF WRITES THAT DOWN: an event trigger
 * notes every command on the schema that runs, also inside a block. `startHere` runs the setup
 * in this process, where a case can give it another list of statements.
 *
 * EVERY CASE RUNS IN A DATABASE THAT THIS FILE MAKES AND DROPS. The setup changes the
 * tables of the sign-in library, which all schemas of a database share, and some cases
 * take parts of them away. The database that SUPABASE_DB_URL names is only connected to;
 * the last case proves that its shared tables have the same columns, indexes, constraints
 * and triggers as before.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

type Statement = import("@/lib/agent-run-created-at-schema").SchemaStatement;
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

const database = `x9008_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const schema = "cinatra_x9008";
/** Another application schema of the same database. */
const other = `${schema}_other`;
const root = path.resolve(__dirname, "../../..");
const LOCK = "hashtext('cinatra-schema-init')";
const TRIGGERS = `tgname IN ('user_slug_move_trg', 'team_slug_move_trg', 'org_slug_move_trg')`;

const PROCESS = `import("./src/lib/postgres-schema-init.ts").then((m) => (m.ensurePostgresSchema ?? m.default.ensurePostgresSchema)());`;
const BOOTSTRAP = ["--import", "tsx", "scripts/schema-bootstrap.mts"];
const PROVISION = ["--import", "tsx", "scripts/ci/apply-store-schema.mjs"];
const MIGRATE = `import("./packages/migrations/src/core-migrations.mjs").then((m) => m.runCoreMigrations({
  connectionString: process.env.SUPABASE_DB_URL, schemaName: process.env.SUPABASE_SCHEMA, rootDir: process.argv[1] }));`;
/** Notes each command on the schema with the session that ran it. A block that catches an error takes
 *  the note back with the command; the step of the program's own sequence stays. */
const NOTES = `
  CREATE SCHEMA x9008_notes;
  CREATE TABLE x9008_notes.ran (id bigint GENERATED ALWAYS AS IDENTITY, app text, pid int, tag text);
  CREATE FUNCTION x9008_notes.note() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
    IF tg_tag = 'ALTER TABLE' THEN
      PERFORM nextval(oid) FROM pg_class WHERE relnamespace = 'x9008_notes'::regnamespace AND relkind = 'S' AND relname = current_setting('application_name');
    END IF;
    INSERT INTO x9008_notes.ran (app, pid, tag) VALUES (current_setting('application_name'), pg_backend_pid(), tg_tag);
  END $$;
  CREATE EVENT TRIGGER x9008_note ON ddl_command_start EXECUTE FUNCTION x9008_notes.note();
`;

describe.skipIf(!HAS_DB)("a new process and the schema of the database (cinatra#9008)", () => {
  /** Connected to the database that was named; makes and drops the one of this file. */
  let admin: Client;
  let db: Client;
  let ownUrl: string;
  let listOf: (name: string) => Statement[];
  /** What a connection did, by the commands on the schema that it ran. */
  const nameOf = (tags: string[]) => {
    if (tags.join() === "CREATE SCHEMA,CREATE TABLE") return "asks";
    return tags.filter((tag) => tag === "ALTER TABLE").length > 50 ? "runs the list" : tags.join();
  };
  const before = { url: process.env.SUPABASE_DB_URL, schema: process.env.SUPABASE_SCHEMA, ready: globalThis.__cinatraPostgresSchemaInitialized };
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

  /** A setup whose list fails in the middle, and that it failed there and not elsewhere. */
  async function failHalfWay() {
    const failure = await startHere((all) => all.toSpliced(500, 0, { text: "SELECT 1 / 0" })).then(() => "no failure", String);
    expect(failure).toBe("Error: division by zero");
  }

  /** What the sign-in library's side of a database looks like. */
  const sharedTables = async (client: Client) =>
    (await client.query(`
      SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS part
        FROM information_schema.columns WHERE table_schema = 'public'
      UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
      UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      UNION ALL SELECT 'trigger ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
      UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%'
      ORDER BY 1`)).rows.map(({ part }) => part as string);
  let givenDatabase: string[];

  /** Starts another program on this database. `said` is the end of what it wrote as an error. */
  function run(args: string[], name = schema, app = `x9008-${randomUUID()}`) {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, SUPABASE_SCHEMA: name, PGAPPNAME: app },
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 60_000,
    });
    let errors = "";
    child.stderr.on("data", (chunk) => (errors += chunk));
    return { app, child, end: once(child, "close").then(([code, signal]) => ({ code, signal, said: errors.replaceAll(ownUrl, "<database>").slice(-2000) })) };
  }

  /** The name of a program whose attempts to alter a table are counted. */
  async function newProgram() {
    const app = `x9008-${randomUUID()}`;
    await db.query(`CREATE SEQUENCE x9008_notes."${app}"`);
    return app;
  }

  /** What each connection of a program did, and what no note is left of. */
  async function whatDid(app: string): Promise<string[]> {
    const did = (await rows(`SELECT array_agg(tag ORDER BY id) AS tags FROM x9008_notes.ran WHERE app = '${app}' GROUP BY pid ORDER BY min(id)`)).map(({ tags }) => nameOf(tags));
    const [{ tried }] = await rows(`SELECT is_called AS tried FROM x9008_notes."${app}"`);
    return tried && !did.includes("runs the list") ? [...did, "tries to alter a table"] : did;
  }

  /** `failure`: what the process has to end with, when it is not to finish. */
  async function start(name = schema, failure?: string): Promise<string[]> {
    const app = await newProgram();
    const { child, end } = run(["--import", "tsx", "-e", PROCESS], name, app);
    const { code, signal, said } = await end;
    rmSync(path.join(tmpdir(), `cinatra-schema-init-${name}-${child.pid}.done`), { force: true });
    expect({ code, signal }, said).toEqual({ code: failure === undefined ? 0 : 1, signal: null });
    if (failure !== undefined) expect(said).toContain(failure);
    return whatDid(app);
  }

  type Migrate = { (direction?: "up" | "down"): Promise<{ ranNames: string[] }>; rootDir: string };
  /** For each second statement a folder with one migration of two, which runs without a transaction. */
  async function withMigrations(second: string[], body: (...migrate: Migrate[]) => Promise<unknown>) {
    const { runCoreMigrations } = await import("../../../packages/migrations/src/core-migrations.mjs");
    const roots = second.map((statement) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "x9008-"));
      mkdirSync(path.join(rootDir, "migrations/core"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "migrations/core/core__0001_x9008.mjs"),
        `export const up = (pgm) => { pgm.noTransaction(); pgm.sql('CREATE TABLE x9008_new (a int)'); pgm.sql('${statement}'); };\n`,
      );
      return rootDir;
    });
    try {
      const migrate = (rootDir: string) => (direction: "up" | "down" = "up") => runCoreMigrations({ connectionString: ownUrl, schemaName: schema, rootDir, direction, log: () => {} });
      await body(...roots.map((rootDir): Migrate => Object.assign(migrate(rootDir), { rootDir })));
    } finally {
      for (const rootDir of roots) rmSync(rootDir, { recursive: true, force: true });
      await db.query(`DROP TABLE IF EXISTS "${schema}".x9008_new, "${schema}".pgmigrations`);
    }
  }

  /** Until `count` sessions wait for the lock of the setup. */
  const untilTheyWait = (count: number) =>
    vi.waitFor(
      async () =>
        expect(
          await rows(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = ${LOCK}::oid
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`),
        ).toHaveLength(count),
      { timeout: 20_000, interval: 50 },
    );

  /** Starts `count` processes while another session has the lock of the setup, and lets that
   *  session do `meanwhile` when all of them wait for it. */
  async function startBehindTheLock(count: number, meanwhile: () => Promise<unknown> = async () => {}) {
    await db.query(`SELECT pg_advisory_lock(${LOCK})`);
    const [sends] = await Promise.all([
      Promise.all(Array.from({ length: count }, () => start())),
      (async () => {
        try {
          await untilTheyWait(count);
          await meanwhile();
        } finally {
          await db.query(`SELECT pg_advisory_unlock(${LOCK})`);
        }
      })(),
    ]);
    return sends;
  }

  async function expectUpToDate() {
    expect(await record()).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(await rows(`SELECT p.pronamespace::regnamespace::text AS own FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE ${TRIGGERS}`))
      .toEqual([{ own: schema }, { own: schema }, { own: schema }]);
    expect(await start()).toEqual(ROWS);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    givenDatabase = await sharedTables(admin);
    await admin.query(`CREATE DATABASE "${database}"`);
    const own = new URL(DB_URL);
    own.pathname = `/${database}`;
    // Would take the place of the name that each program gets here.
    own.searchParams.delete("application_name");
    ownUrl = own.toString();
    process.env.SUPABASE_DB_URL = ownUrl;
    process.env.SUPABASE_SCHEMA = schema;
    db = new Client({ connectionString: ownUrl });
    await db.connect();
    expect(await rows("SELECT current_database() AS name")).toEqual([{ name: database }]);
    await db.query(readFileSync(path.join(root, "tests/e2e/rbac/fixtures/public-schema.sql"), "utf8"));
    await db.query(NOTES);
    listOf = (await vi.importActual<typeof import("@/lib/drizzle-store")>("@/lib/drizzle-store")).buildCreateStoreSchemaQueries;
    await startHere();
  }, 300_000);

  afterAll(async () => {
    globalThis.__cinatraPostgresSchemaInitialized = before.ready;
    for (const [name, value] of [["SUPABASE_DB_URL", before.url], ["SUPABASE_SCHEMA", before.schema]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(marker, { force: true });
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.end();
  });

  // One entry is one connection, which has the lock from its first statement to its end.
  const ROWS = ["asks"];
  const LIST = ["runs the list"];
  const longer = (all: Statement[]) => [...all, { text: "SELECT 1" }];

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
        await db.query(`DROP TABLE IF EXISTS "${schema}".schema_setup`);
      },
      records: 0,
      sends: LIST,
    },
    {
      state: "a database whose setup failed half way",
      make: async () => {
        await startHere();
        await failHalfWay();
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
      // The one that gets the lock second finds the work done.
      expect((await startBehindTheLock(2)).flat().sort()).toEqual([...ROWS, ...sends].sort());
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
    expect(ofThisList, "the setup leaves its record").toBeDefined();
    await startHere(longer);
    const sends = await startBehindTheLock(1, () => db.query(`UPDATE "${schema}".schema_setup SET statements_hash = $1`, [ofThisList]));
    expect(sends).toEqual([ROWS]);
    await expectUpToDate();
  });

  it("an ALTER TABLE in a block that catches its error is noted too", async () => {
    await startHere();
    const block = listOf(schema).find(({ text }) => text.includes("dashboards_owner_level_check") && text.includes("duplicate_object"))!;
    const app = await newProgram();
    const program = new Client({ connectionString: ownUrl, application_name: app });
    await program.connect();
    try {
      expect(await whatDid(app)).toEqual([]);
      await program.query(block.text);
    } finally {
      await program.end();
    }
    expect(await whatDid(app)).toEqual(["tries to alter a table"]);
  });

  // A dump that is loaded makes each table anew and puts its rows in; the load can lose an index
  // and still be taken (scripts/upgrade/postgres-upgrade-major.sh leaves that to the next start).
  it("a record that came with the rows of a dump does not count", async () => {
    await startHere();
    const [before] = await record();
    const name = `"${schema}".schema_setup`;
    await db.query(`CREATE TABLE "${schema}".x9008_loaded (LIKE ${name} INCLUDING ALL); INSERT INTO "${schema}".x9008_loaded TABLE ${name};
      DROP TABLE ${name}; ALTER TABLE "${schema}".x9008_loaded RENAME TO schema_setup; DROP INDEX "${schema}".representation_resource_idx`);
    expect(await record()).toEqual([before]);
    expect(await start()).toEqual(LIST);
    expect(await rows(`SELECT 1 WHERE to_regclass('"${schema}".representation_resource_idx') IS NOT NULL`)).toHaveLength(1);
    expect(await record()).not.toEqual([before]);
    await expectUpToDate();
  });

  it("a second process finishes beside an open transaction and an ALTER TABLE that waits for it", async () => {
    await startHere();
    const reader = new Client({ connectionString: ownUrl });
    const altering = new Client({ connectionString: ownUrl });
    let altered: Promise<unknown> | undefined;
    try {
      await reader.connect();
      await altering.connect();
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
      await reader.end();
      await altered;
      await altering.end();
    }
  });

  it.each([
    { what: "a table of the sign-in library without its trigger", change: `DROP TRIGGER user_slug_move_trg ON public."user"` },
    { what: "a membership table without its index", change: `DROP INDEX public.member_org_user_uniq` },
    { what: "a session table that came after the setup", change: `ALTER TABLE public."session" DROP COLUMN cinatra_db_created_at` },
    ...["owner_scope", "binding_scope", "source_kind", "skill_slug"].map((column) => ({
      what: `a setup that put the NOT NULL of ${column} off`,
      change: `ALTER TABLE "${schema}".skill_packages ALTER COLUMN ${column} DROP NOT NULL`,
    })),
    {
      what: "a setup that put the validation of a foreign key off",
      change: `ALTER TABLE "${schema}".agent_versions DROP CONSTRAINT agent_versions_template_id_fkey, ADD CONSTRAINT agent_versions_template_id_fkey
        FOREIGN KEY (template_id) REFERENCES "${schema}".agent_templates (id) ON DELETE RESTRICT NOT VALID`,
    },
  ])("$what is brought up to date once", async ({ change }) => {
    await startHere();
    await db.query(change);
    expect(await start()).toEqual(LIST);
    expect(await rows(`SELECT 1 WHERE to_regclass('public.member_org_user_uniq') IS NOT NULL`)).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'session' AND column_name = 'cinatra_db_created_at'`)).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = 'skill_packages' AND column_name IN ('owner_scope', 'binding_scope', 'source_kind', 'skill_slug') AND is_nullable = 'NO'`)).toHaveLength(4);
    expect(await rows(`SELECT convalidated FROM pg_constraint WHERE conrelid = '"${schema}".agent_versions'::regclass AND conname = 'agent_versions_template_id_fkey'`)).toEqual([{ convalidated: true }]);
    await expectUpToDate();
  });

  // `DROP ... CASCADE` takes the foreign keys of the product to the table away, not only its triggers.
  it.each(["user", "team", "organization"])("the table %s of the sign-in library that was made anew gets back all that the setup put on it", async (table) => {
    await startHere();
    const put = async () => ({
      keys: await rows(`SELECT conrelid::regclass::text AS of, conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'f' AND confrelid = 'public."${table}"'::regclass AND connamespace = '"${schema}"'::regnamespace ORDER BY 1, 2`),
      triggers: await rows(`SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'public."${table}"'::regclass AND NOT tgisinternal ORDER BY 1`),
    });
    const before = await put();
    expect(before.triggers).toHaveLength(1);
    expect(before.keys).not.toEqual([]);
    await db.query(`CREATE TABLE public.x9008_anew (LIKE public."${table}" INCLUDING ALL); DROP TABLE public."${table}" CASCADE; ALTER TABLE public.x9008_anew RENAME TO "${table}"`);
    expect(await put()).toEqual({ keys: [], triggers: [] });
    expect(await start()).toEqual(LIST);
    expect(await put()).toEqual(before);
    await expectUpToDate();
  });

  // The old key is renamed by the first repair that every new process sends, and the last one
  // writes the marker. The other setup waits behind the process and gets the lock when the
  // process gives it up.
  it("nothing comes between the question of a process and its work, also no setup that then fails", async () => {
    await startHere();
    const old = () => rows(`SELECT key FROM "${schema}".metadata WHERE key = 'source_config:content-blog'`);
    const index = () => rows(`SELECT 1 WHERE to_regclass('"${schema}".representation_resource_idx') IS NOT NULL`);
    await db.query(`DELETE FROM "${schema}".metadata WHERE key = 'source_config:asset-blog'`);
    await db.query(`INSERT INTO "${schema}".metadata (key, value) VALUES ('source_config:content-blog', '{}')`);
    await db.query(`DELETE FROM "${schema}".assistant_cutover_marker`);
    expect(listOf(schema).filter((one) => one.everyNewProcess).at(-1)!.text).toContain("assistant_cutover_marker");
    const second = new Client({ connectionString: ownUrl });
    let leftToDo: unknown[] | undefined;
    let written: unknown[] | undefined;
    try {
      await second.connect();
      await db.query(`SELECT pg_advisory_lock(${LOCK})`);
      const first = start();
      await untilTheyWait(1);
      const itsTurn = second.query(`SELECT pg_advisory_lock(${LOCK})`);
      await untilTheyWait(2);
      await db.query(`SELECT pg_advisory_unlock(${LOCK})`);
      await itsTurn;
      leftToDo = (await second.query(`SELECT key FROM "${schema}".metadata WHERE key = 'source_config:content-blog'`)).rows;
      written = (await second.query(`SELECT id FROM "${schema}".assistant_cutover_marker`)).rows;
      for (const { text, values } of listOf(schema).slice(0, 5)) await second.query(text, values);
      await second.query(`DROP INDEX "${schema}".representation_resource_idx`);
      await second.end();
      expect(await first).toEqual(ROWS);
    } finally {
      await second.end().catch(() => {});
    }
    expect(leftToDo).toEqual([]);
    expect(written).toEqual([{ id: true }]);
    expect(await old()).toEqual([]);
    expect(await index()).toHaveLength(0);
    expect(await record()).toEqual([]);
    expect(await start()).toEqual(LIST);
    expect(await index()).toHaveLength(1);
    await expectUpToDate();
  });

  describe("a program that changes the schema and is interrupted after its first statement leaves no record", () => {
    /** Ends a process while a statement of it waits for the table. */
    async function interruptAt(table: string, args: string[]) {
      const holder = new Client({ connectionString: ownUrl });
      await holder.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(`LOCK TABLE "${schema}"."${table}" IN ACCESS EXCLUSIVE MODE`);
        const { app, child, end } = run(args);
        const waits = `SELECT pid FROM pg_stat_activity WHERE application_name = '${app}' AND wait_event_type = 'Lock'`;
        await vi.waitFor(async () => expect(await rows(waits)).toHaveLength(1), { timeout: 20_000, interval: 50 });
        child.kill("SIGKILL");
        expect((await end).signal).toBe("SIGKILL");
        await db.query(`SELECT pg_terminate_backend(pid) FROM (${waits}) AS waiting`);
        await vi.waitFor(async () => expect(await rows(waits)).toHaveLength(0), 10_000);
      } finally {
        await holder.end();
      }
    }

    it.each([
      ["the setup of a process", ["--import", "tsx", "-e", PROCESS], () => db.query(`UPDATE "${schema}".schema_setup SET statements_hash = repeat('0', 64)`)],
      ["the bootstrap script of a deployment", BOOTSTRAP, async () => {}],
      ["the script that provisions a database in CI", PROVISION, async () => {}],
    ])("%s", async (_who, args, before) => {
      await startHere();
      await before();
      expect(await record()).toHaveLength(1);
      await interruptAt("skill_packages", args);
      expect(await record()).toEqual([]);
      expect(await start()).toEqual(LIST);
      await expectUpToDate();
    });

    it("the list touches nothing but the record until the record is gone", () => {
      const [makesSchema, ...next] = listOf(schema).map(({ text }) => text);
      expect(makesSchema).toMatch(/^CREATE SCHEMA IF NOT EXISTS/);
      const gone = next.findIndex((text) => text.startsWith("DELETE FROM"));
      expect(next.slice(0, gone + 1).filter((text) => !text.includes(`"${schema}"."schema_setup"`))).toEqual([]);
    });

    it("a migration that runs without a transaction, and one that has nothing to do keeps the record", async () => {
      await withMigrations(["SELECT count(*) FROM skill_packages", "SELECT 1"], async (interrupted, migrate) => {
        await startHere();
        await interruptAt("skill_packages", ["-e", MIGRATE, interrupted.rootDir]);
        // Its first statement stays: there was no transaction to take it back.
        expect(await rows(`SELECT 1 WHERE to_regclass('"${schema}".x9008_new') IS NOT NULL`)).toHaveLength(1);
        expect(await record()).toEqual([]);
        expect(await start()).toEqual(LIST);

        await db.query(`DROP TABLE "${schema}".x9008_new`);
        expect((await migrate()).ranNames).toEqual(["core__0001_x9008"]);
        expect(await record()).toEqual([]);
        expect(await start()).toEqual(LIST);

        expect((await migrate()).ranNames).toEqual([]);
        await expectUpToDate();
        await db.query(`DELETE FROM "${schema}".pgmigrations`);
        expect((await migrate("down")).ranNames).toEqual([]);
        await expectUpToDate();
      });
    });
  });

  it.each([["setup of a process", ["--import", "tsx", "-e", PROCESS]], ["bootstrap script", BOOTSTRAP], ["provisioning script", PROVISION]])(
    "the %s waits for the lock before it touches the record",
    async (_who, args) => {
      await startHere();
      await db.query(`SELECT pg_advisory_lock(${LOCK})`);
      const program = run(args);
      try {
        await untilTheyWait(1);
        expect(await record()).toHaveLength(1);
      } finally {
        await db.query(`SELECT pg_advisory_unlock(${LOCK})`);
        const { code, said } = await program.end;
        expect(code, said).toBe(0);
      }
    },
  );

  describe("a relation of the same name that is not the record keeps its rows", () => {
    const name = `"${schema}".schema_setup`;
    const kept = `"${schema}".x9008_kept`;
    /** Makes the relation out of the present hash, and lets the three programs meet it. */
    async function meet(make: (hash: string) => string, met: (setup: Promise<unknown>, bootstrap: () => ReturnType<typeof run>["end"], migrate: Migrate) => Promise<unknown>) {
      await startHere();
      const [hash] = await record();
      await db.query(`DROP TABLE ${name}`);
      try {
        await db.query(make(hash));
        await withMigrations(["SELECT 1"], (migrate) => met(startHere(), () => run(BOOTSTRAP).end, migrate));
      } finally {
        const [{ kind }] = await rows(`SELECT relkind AS kind FROM pg_class WHERE oid = to_regclass('${name}')`);
        await db.query(`DROP ${{ v: "VIEW", m: "MATERIALIZED VIEW", f: "FOREIGN TABLE" }[kind as string] ?? "TABLE"} ${name}`);
        await db.query(`DROP TABLE IF EXISTS ${kept}`);
        await db.query("DROP FOREIGN DATA WRAPPER IF EXISTS x9008_wrapper CASCADE");
      }
    }

    // The foreign table has nothing behind it: reading it would be another error than the refusal.
    it.each([
      ["a table with another column", (hash: string) => `CREATE TABLE ${name} AS SELECT '${hash}' AS note`, name],
      ["a table with a second column", (hash: string) => `CREATE TABLE ${name} AS SELECT '${hash}' AS statements_hash, 'kept' AS note`, name],
      ["a table with a column of another type", (hash: string) => `CREATE TABLE ${name} AS SELECT '${hash}'::varchar AS statements_hash`, name],
      ["a view", (hash: string) => `CREATE TABLE ${kept} AS SELECT '${hash}' AS statements_hash, 'kept' AS note; CREATE VIEW ${name} AS SELECT statements_hash FROM ${kept}`, kept],
      ["a materialized view", (hash: string) => `CREATE MATERIALIZED VIEW ${name} AS SELECT '${hash}' AS statements_hash`, name],
      ["a partitioned table", (hash: string) => `CREATE TABLE ${name} (statements_hash text) PARTITION BY LIST (statements_hash); CREATE TABLE ${kept} PARTITION OF ${name} DEFAULT; INSERT INTO ${name} VALUES ('${hash}')`, kept],
      ["a foreign table", () => `CREATE FOREIGN DATA WRAPPER x9008_wrapper; CREATE SERVER x9008_server FOREIGN DATA WRAPPER x9008_wrapper; CREATE FOREIGN TABLE ${name} (statements_hash text) SERVER x9008_server`, "(SELECT) AS nothing"],
    ])("%s is refused", async (_what, make, holds) => {
      const refusal = "schema_setup is not the record of the schema setup";
      await meet(make, async (setup, bootstrap, migrate) => {
        await expect(setup).rejects.toThrow(refusal);
        const { code, said } = await bootstrap();
        expect({ code, said }).toEqual({ code: 1, said: expect.stringContaining(refusal) });
        await expect(migrate()).rejects.toThrow(refusal);
        expect(await rows(`SELECT 1 FROM ${holds}`)).toHaveLength(1);
      });
    });

    it("the record is taken for what it is in a database that writes every name with quotes", async () => {
      await startHere();
      await db.query(`ALTER DATABASE ${database} SET quote_all_identifiers = on`);
      try {
        expect(await start()).toEqual(ROWS);
        expect((await run(BOOTSTRAP).end).code).toBe(0);
        await withMigrations(["SELECT 1"], async (migrate) => expect((await migrate()).ranNames).toHaveLength(1));
        expect(await start()).toEqual(LIST);
        await expectUpToDate();
      } finally {
        await db.query(`ALTER DATABASE ${database} RESET quote_all_identifiers`);
      }
    });

    // The same table with the same hash in it, which counts until the column comes.
    it("the record itself is refused when it gets a second column", async () => {
      await startHere();
      const held = await record();
      await db.query(`ALTER TABLE ${name} ADD COLUMN note text DEFAULT 'kept'`);
      try {
        await expect(startHere()).rejects.toThrow("schema_setup is not the record of the schema setup");
        expect(await record()).toEqual(held);
      } finally {
        await db.query(`ALTER TABLE ${name} DROP COLUMN note`);
      }
      await expectUpToDate();
    });

    // PostgreSQL reads and deletes the rows of such a table together with those of the record.
    it("a table that inherits from the record is no part of it", async () => {
      await startHere();
      const [hash] = await record();
      const own = () => rows(`SELECT note FROM ${kept}`);
      try {
        await db.query(`DELETE FROM ${name}`);
        await db.query(`CREATE TABLE ${kept} (note text) INHERITS (${name})`);
        await db.query(`INSERT INTO ${kept} VALUES ('${hash}', 'kept')`);
        expect(await start()).toEqual(LIST);
        expect(await own()).toEqual([{ note: "kept" }]);
        expect((await run(BOOTSTRAP).end).code).toBe(0);
        expect(await own()).toEqual([{ note: "kept" }]);
        await withMigrations(["SELECT 1"], (migrate) => migrate());
        expect(await own()).toEqual([{ note: "kept" }]);
      } finally {
        await db.query(`DROP TABLE IF EXISTS ${kept}`);
      }
    });

    it("a row that is no hash stays", async () => {
      const others = ["kept", "z".repeat(64), "A".repeat(64), "a".repeat(63), "a".repeat(65)];
      const left = async () => (await db.query(`SELECT statements_hash AS hash FROM ${name} WHERE statements_hash = ANY ($1)`, [others])).rows.map(({ hash }) => hash);
      await meet(() => `CREATE TABLE ${name} AS SELECT unnest(ARRAY['${others.join("', '")}']) AS statements_hash`, async (setup, bootstrap, migrate) => {
        await setup;
        expect(await left()).toEqual(others);
        expect((await bootstrap()).code).toBe(0);
        expect(await left()).toEqual(others);
        expect((await migrate()).ranNames).toHaveLength(1);
        expect(await left()).toEqual(others);
      });
    });
  });

  // The names are read from the list, so a key that it validates later on is asked about too.
  it("each foreign key that the list validates is asked about", async () => {
    await startHere();
    const names = listOf(schema).flatMap(({ text }) => /VALIDATE CONSTRAINT (\w+_fkey)/.exec(text)?.[1] ?? []);
    expect(names).toHaveLength(5);
    const open = () => rows(`SELECT conname AS name FROM pg_constraint WHERE connamespace = '"${schema}"'::regnamespace AND contype = 'f' AND NOT convalidated`);
    for (const name of names) {
      const [key] = (await db.query(`SELECT conrelid::regclass::text AS of, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = '"${schema}"'::regnamespace AND conname = $1`, [name])).rows;
      await db.query(`ALTER TABLE ${key.of} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} ${key.def} NOT VALID`);
      expect(await open(), name).toEqual([{ name }]);
      expect(await start(), name).toEqual(LIST);
      expect(await open(), name).toEqual([]);
    }
    await expectUpToDate();
  }, 120_000);

  // An extension's own table gets its key to the run in this form, and it stays so.
  it.each(["x9008_run_fkey", "agent_runs_template_id_fkey"])("a foreign key %s of another table that nobody validates does not bring the list back", async (name) => {
    await startHere();
    await db.query(`CREATE TABLE "${schema}".x9008_rows (run_id text)`);
    try {
      await db.query(`ALTER TABLE "${schema}".x9008_rows ADD CONSTRAINT ${name} FOREIGN KEY (run_id) REFERENCES "${schema}".agent_runs (id) ON DELETE CASCADE NOT VALID`);
      expect(await start()).toEqual(ROWS);
      await expectUpToDate();
    } finally {
      await db.query(`DROP TABLE "${schema}".x9008_rows`);
    }
  });

  it("a trigger of the setup on another table counts neither for nor against it", async () => {
    await startHere();
    await db.query(`CREATE TABLE public.x9008_archive (LIKE public."user")`);
    try {
      await db.query(`CREATE TRIGGER user_slug_move_trg AFTER UPDATE ON public.x9008_archive FOR EACH ROW EXECUTE FUNCTION "${schema}".enqueue_user_slug_move()`);
      expect(await start()).toEqual(ROWS);
      await db.query(`DROP TRIGGER user_slug_move_trg ON public."user"`);
      expect(await start()).toEqual(LIST);
      expect(await start()).toEqual(ROWS);
    } finally {
      await db.query(`DROP TABLE public.x9008_archive`);
    }
    await expectUpToDate();
  });

  // The name comes from the environment. It stands in the statements as a quoted identifier.
  it.each(["cinatra", "CREATE", "Cinatra_Upper", "x$ask$y", "x$forget$y"])(
    "a schema named %s is set up by the first process and only asked about by the second",
    async (name) => {
      expect(await start(name)).toEqual(LIST);
      expect(await rows(`SELECT nspname AS name FROM pg_namespace WHERE nspname = '${name}'`)).toEqual([{ name }]);
      expect(await start(name)).toEqual(ROWS);
    },
  );

  // One statement of the list itself does not take such a name (the role check of
  // extension_dependency_edge). The question and the record do, and a failed setup leaves none.
  it("a schema name with a double quote is asked about, and its setup fails in the list as before", async () => {
    for (const attempt of ["first", "second"]) {
      expect(await start('x"y', "invalid name syntax"), attempt).toEqual(LIST);
      expect(await rows(`SELECT count(*)::int AS records FROM "x""y".schema_setup`)).toEqual([{ records: 0 }]);
    }
  });

  it("a comment that a person wrote on the schema stays, also when a setup fails", async () => {
    const comment = () => rows(`SELECT obj_description('"${schema}"'::regnamespace, 'pg_namespace') AS text`);
    await startHere();
    await db.query(`COMMENT ON SCHEMA "${schema}" IS 'kept by the operations team'`);
    await startHere();
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
    await failHalfWay();
    expect(await record()).toEqual([]);
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
    await startHere();
    expect(await comment()).toEqual([{ text: "kept by the operations team" }]);
  });

  it("leaves the shared tables of the database that was named as they were", async () => {
    expect(await sharedTables(admin)).toEqual(givenDatabase);
  });
});
