/**
 * The order of an uninstall that deletes, on a real Postgres: the agent or
 * skill, then the settings and secrets, then the install record.
 *
 * The process "ends" after the k-th write (a database statement, a COMMIT or a
 * deleted folder), for every k the uninstall has: no database statement and no
 * deletion of a folder of it goes on after that, and the server drops its database
 * sessions. Statements sent in one batch
 * count as one write. Then a second uninstall follows, if the install record is
 * still there. Measured are the settings, the secrets and the install record, and where the
 * agent or skill cannot be deleted also its own row.
 *
 * Then the last step against a setting or secret saved at the same moment. Such a
 * save is the real one; where two servers are meant, the statements it sent are
 * sent again on a session of their own.
 *
 * What stands in: the organization of the person who saves, the flow runtime's reload call, the query thread,
 * the queue of background jobs and the
 * connector handler (the real one only logs). The agent, skill and artifact
 * handlers, the stores and the locks are the real ones.
 *
 * Runs in the install-semantics tier (pnpm test:install-semantics) with a real
 * SUPABASE_DB_URL; skips itself otherwise.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor, PackageRef } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/**
 * The running process: how many writes it did, and the write it ends after. Code
 * that an ended process started belongs to that process for good, also when it
 * would go on only while the next one runs.
 */
const { processes, world, sent, isWrite, wrote, never } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  type Process = { writes: number; endAfter: number | RegExp; ended: boolean };
  const start = (endAfter: number | RegExp = Infinity): Process => ({ writes: 0, endAfter, ended: false });
  const processes = { of: new AsyncLocalStorage<Process>(), latest: start(), start };
  const world = () => processes.of.getStore() ?? processes.latest;
  return {
    processes,
    world,
    /** What the last call on the query thread that inserts sent. */
    sent: { last: [] as { text: string; values?: unknown[] }[] },
    // The last step of an uninstall is one message, which starts with its lock.
    isWrite: (text: string) => /\bfor update;|^\s*(insert|update|delete|commit|with\b[\s\S]*\b(insert|update|delete)\b)/i.test(text),
    wrote: (what: string, by = world()) => {
      by.writes += 1;
      if (typeof by.endAfter === "number" ? by.writes >= by.endAfter : by.endAfter.test(what)) by.ended = true;
    },
    never: () => new Promise<never>(() => {}),
  };
});

vi.mock("@/lib/postgres-sync", async (original) => {
  const real = await original<typeof import("@/lib/postgres-sync")>();
  type Input = Parameters<typeof real.runPostgresQueriesSync>[0];
  // The real one starts a thread for every call, which is most of this test's
  // time. Here one thread with one session answers all of them.
  const { MessageChannel, receiveMessageOnPort, Worker } = await import("node:worker_threads");
  const { port1, port2 } = new MessageChannel();
  const answered = new Int32Array(new SharedArrayBuffer(4));
  let worker: InstanceType<typeof Worker> | undefined;
  let silent = false;
  const ask = (input: Input) => {
    if (!worker) {
      worker = new Worker(
        `const { workerData: { port, answered, connectionString } } = require("node:worker_threads");
         const client = new (require("pg").Client)({ connectionString, application_name: "removal-test", lock_timeout: 10_000 });
         const ready = client.connect();
         port.on("message", async ({ queries, transaction }) => {
           let answer;
           try {
             await ready;
             if (transaction) await client.query("BEGIN");
             const results = [];
             for (const { text, values } of queries) {
               const { rows, rowCount } = await client.query(text, values || []);
               results.push({ rows, rowCount: rowCount ?? 0 });
             }
             if (transaction) await client.query("COMMIT");
             answer = JSON.stringify({ results });
           } catch (error) {
             if (transaction) await client.query("ROLLBACK").catch(() => {});
             answer = JSON.stringify({ error: { message: error.message, code: error.code } });
           }
           port.postMessage(answer);
           Atomics.store(answered, 0, 1);
           Atomics.notify(answered, 0);
         });`,
        { eval: true, workerData: { port: port2, answered, connectionString: input.connectionString }, transferList: [port2] },
      );
      worker.unref();
    }
    Atomics.store(answered, 0, 0);
    port1.postMessage({ queries: input.queries, transaction: input.transaction === true });
    if (silent || Atomics.wait(answered, 0, 0, 30_000) === "timed-out") {
      // Every further call would wait as long: the test fails now, not at the limit of the job.
      silent = true;
      throw new Error(`no answer from Postgres to: ${input.queries.map((q) => q.text).join("; ")}`);
    }
    return real.resultsOrThrow(JSON.parse(receiveMessageOnPort(port1)!.message as string));
  };
  return {
    ...real,
    runPostgresQueriesSync: (input: Input) => {
      if (world().ended) throw new Error("the process has ended");
      const result = ask(input);
      if (input.queries.some((q) => /insert into/i.test(q.text))) sent.last = input.queries;
      const writes = input.queries.filter((q) => isWrite(q.text));
      if (writes.length > 0) wrote(writes.map((q) => `${q.text} ${JSON.stringify(q.values ?? [])}`).join("; "));
      if (world().ended) throw new Error("the process has ended");
      return result;
    },
  };
});
vi.mock("@/lib/extension-host-actor", async (original) => ({
  ...(await original<object>()),
  requireExtensionOrganizationId: async () => "org-removal",
}));
// Its server is not part of this tier; without one a call waits for ever.
vi.mock("@/lib/background-jobs", async (original) => ({
  ...(await original<object>()),
  enqueueBackgroundJob: async () => ({ id: "job" }),
}));
vi.mock("../../../../packages/agents/src/wayflow-reload-client", async (original) => ({
  ...(await original<object>()),
  triggerWayflowReload: async () => ({ ok: true, report: { failed: [], mounted: [] } }),
}));

const dbUrl = process.env.SUPABASE_DB_URL ?? "";
const enabled = dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);
const SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const LOCKS = Symbol.for("@cinatra-ai/agents:extension-lifecycle-lock/v1");
const ORG = "org-removal";
const SKILL = "---\nname: help\ndescription: x\n---\nx";
const admin: Actor = {
  actorType: "human", source: "ui", userId: "admin", orgId: ORG, orgRole: "org_admin", platformRole: "platform_admin",
};

type Kind = "agent" | "connector" | "artifact" | "skill";
type Extension = { token: string; packageName: string; rowId: string; typeId: Kind };

describe.skipIf(!enabled)("the order of an uninstall, on Postgres", () => {
  let db: pg.Client;
  let dataRoot: string;
  let counter = 0;
  const realQuery = pg.Client.prototype.query;
  const realConnect = pg.Pool.prototype.connect;
  const realRm = fsPromises.rm;

  beforeAll(async () => {
    dataRoot = mkdtempSync(path.join(tmpdir(), "removal-"));
    db = new pg.Client({ connectionString: dbUrl, application_name: "removal-test" });
    await db.connect();
    vi.stubEnv("SUPABASE_SCHEMA", SCHEMA);
    // Names every session of the code under test, so that only these are ended.
    vi.stubEnv("PGAPPNAME", SCHEMA);
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    // Every other session: it hangs once the process has ended.
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const run = () => (realQuery as (...a: unknown[]) => unknown).apply(this, args);
      if (this === db) return run();
      const by = world();
      if (by.ended) return never();
      const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
      const values = Array.isArray(args[1]) ? args[1] : (args[0] as { values?: unknown[] })?.values;
      const counts = isWrite(text);
      const what = `${text} ${JSON.stringify(values ?? [])}`;
      // `Pool.query` asks with a callback, everything else awaits a promise.
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = (...answer: unknown[]) => {
          if (by.ended) return;
          if (counts) wrote(what, by);
          if (!by.ended) callback(...answer);
        };
        return run();
      }
      const answer = run();
      // A cursor or a stream is no promise: nothing to hold back.
      if (!(answer instanceof Promise)) return answer;
      return answer.then(
        (value) => {
          if (counts && !by.ended) wrote(what, by);
          return by.ended ? never() : value;
        },
        (error) => {
          if (by.ended) return never();
          throw error;
        },
      );
    } as typeof realQuery;
    // A session of an ended process is never handed back, so no pool may run full.
    pg.Pool.prototype.connect = function (this: pg.Pool, ...args: unknown[]) {
      this.options.max = 10_000;
      return (realConnect as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof realConnect;
    vi.spyOn(fsPromises, "rm").mockImplementation(async (...args) => {
      const by = world();
      if (by.ended) return never();
      await realRm(...args);
      if (String(args[0]).startsWith(dataRoot)) wrote(`rm ${args[0]}`, by);
      if (by.ended) return never();
    });
    // Without it, `import { rm }` keeps the real one.
    syncBuiltinESMExports();

    await import("@/lib/extension-data-teardown-wiring");
    const { writeSkillsStorageConfig } = await import("@cinatra-ai/skills");
    writeSkillsStorageConfig({ dataPath: path.join(dataRoot, "skills"), storePath: path.join(dataRoot, "skill-store") });
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const { createAgentExtensionHandler } = await import("@cinatra-ai/agents/extension-handler");
    const { createSkillExtensionHandler } = await import("@cinatra-ai/skills/extension-handler");
    const { createArtifactExtensionHandler } = await import("../../../../packages/extensions/src/artifact-handler");
    await import("@/lib/objects/extension-artifact-claim-archival-wiring");
    const nothing = async () => {};
    extensionRegistry.register(createAgentExtensionHandler());
    extensionRegistry.register(createSkillExtensionHandler());
    extensionRegistry.register(createArtifactExtensionHandler());
    extensionRegistry.register({
      typeId: "connector", install: nothing, update: nothing, uninstall: nothing, archive: nothing, restore: nothing,
    });
  }, 180_000);

  afterAll(async () => {
    pg.Client.prototype.query = realQuery;
    pg.Pool.prototype.connect = realConnect;
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
    await db.end();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  beforeEach(() => newProcess());

  function newProcess(endAfter: number | RegExp = Infinity) {
    processes.latest = processes.start(endAfter);
  }

  /** The ended process loses its database sessions and everything it held in memory. */
  async function processIsGone() {
    // Again and again: one that was still logging in is there only later. The lock on
    // changes of extensions has a session of its own, under a name that all test files share.
    const end = `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 OR pid IN (
      SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1
         AND (classid::bigint << 32 | objid::bigint) = hashtextextended('cinatra:extension-lifecycle:' || $1, 0))`;
    while ((await db.query(end, [SCHEMA])).rows.length > 0) await new Promise((r) => setTimeout(r, 5));
    // The pools hear of it, and hand none of these sessions out again.
    await new Promise((r) => setTimeout(r, 25));
    const locks = (globalThis as unknown as Record<symbol, { installLocks: Map<string, unknown>; globalChain: Promise<void> }>)[LOCKS];
    if (locks) {
      locks.installLocks.clear();
      locks.globalChain = Promise.resolve();
    }
    // The lease of the skill catalog runs out by itself, after five minutes: that time has passed.
    await db.query(`DELETE FROM "${SCHEMA}".metadata WHERE key = 'skills_catalog_rebuild_lease'`);
    newProcess();
  }

  /** Runs `work` in a process that ends after a write. False: it ran to its end. */
  async function endsAfter(write: number | RegExp, work: () => Promise<unknown>): Promise<boolean> {
    newProcess(write);
    const outcome = await Promise.race([
      processes.of.run(processes.latest, work).then(() => "done", (error: unknown) => ({ error })),
      (async () => {
        while (!world().ended) await new Promise((r) => setTimeout(r, 5));
        await new Promise((r) => setTimeout(r, 25));
        return "ended";
      })(),
    ]);
    const ended = world().ended;
    if (!ended && typeof outcome === "object") throw outcome.error;
    await processIsGone();
    return ended;
  }

  async function writeSettings({ packageName }: Extension, value: string) {
    for (const prefix of ["ext", "ext-secret", "ext-fixture-prov"]) {
      await db.query(
        `INSERT INTO "${SCHEMA}".metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [`connector_config:${prefix}:${packageName}:${ORG}:entry`, JSON.stringify(value)],
      );
    }
  }

  async function settingsOf(ext: Extension): Promise<string[]> {
    const { rows } = await db.query<{ value: string }>(
      `SELECT value FROM "${SCHEMA}".metadata WHERE key LIKE 'connector_config:%' AND strpos(key, $1) > 0`, [ext.token],
    );
    return rows.map((row) => JSON.parse(row.value) as string);
  }

  async function insertRow(ext: Extension, id = ext.rowId, more: object = {}) {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await installExtensionManifest(
      {
        id, packageName: ext.packageName, kind: ext.typeId, ownerLevel: "organization", ownerId: ORG,
        organizationId: ORG, requiredInProd: false, manifestHash: null, dependencies: [],
        source: {
          type: "verdaccio", registryUrl: "https://registry.example", packageName: ext.packageName, version: "1.0.0",
          integrity: `sha512-${"a".repeat(20)}`, resolvedAt: new Date().toISOString(),
        },
        ...more,
      } as Parameters<typeof installExtensionManifest>[0],
      { actor: { source: "worker" }, reason: "integration fixture" },
    );
  }

  function file(...parts: string[]) {
    const target = path.join(dataRoot, ...parts);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, SKILL);
    return target;
  }

  async function addRun(ext: Extension) {
    await db.query(
      `INSERT INTO "${SCHEMA}".agent_runs (id, template_id, status, input_params, org_id, run_by)
       VALUES ($1, $2, 'completed', '{}', $3, 'admin')`,
      [`run-${ext.token}`, `tpl-${ext.token}`, ORG],
    );
  }

  async function installed(typeId: Kind, more: object = {}): Promise<Extension> {
    counter += 1;
    const token = `r${counter}x${SCHEMA.slice(-6)}`;
    const ext: Extension = { token, packageName: `@acme/${token}-${typeId}`, rowId: `iext-${token}`, typeId };
    if (typeId === "agent") {
      await db.query(
        `INSERT INTO "${SCHEMA}".agent_templates
           (id, name, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, package_version)
         VALUES ($1, $1, 'x', '[]', '{}', '{}', 'published', $2, '1.0.0')`,
        [`tpl-${token}`, ext.packageName],
      );
      file(".agent-mount", "acme", `${token}-agent`, "cinatra", "oas.json");
    }
    if (typeId === "skill") {
      // As a repository install leaves it: the marker names the package that the folder belongs to.
      const packageId = `github:${ext.packageName}`;
      const repositoryPath = path.dirname(file("skills", token, ".cinatra-skill-source.json"));
      writeFileSync(path.join(repositoryPath, ".cinatra-skill-source.json"), JSON.stringify({ packageId }));
      file("skills", token, "skills", "help", "SKILL.md");
      const { upsertRepositoryBackedSkillPackage } = await import("../../../../packages/skills/src/skills-store");
      await upsertRepositoryBackedSkillPackage({
        packageId, name: token, slug: token, description: "x", repositoryUrl: "https://git.example", repositoryPath,
      });
    }
    await insertRow(ext, ext.rowId, more);
    await writeSettings(ext, "old");
    return ext;
  }

  async function uninstall(ext: Extension) {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    await extensionRegistry.uninstall(ext.typeId, refOf(ext), admin);
  }

  function refOf({ packageName, typeId }: Extension): PackageRef {
    const ref: PackageRef = { registryUrl: "", packageName, version: "1.0.0" };
    if (typeId === "skill") {
      ref.provenance = {
        type: "git", host: "git.example", repo: "acme/x", ref: "main", resolvedSha: "a".repeat(40), contentDigest: `sha256:${"a".repeat(64)}`,
      } as PackageRef["provenance"];
    }
    return ref;
  }

  async function rowsOf({ packageName }: Extension) {
    const { rows } = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM "${SCHEMA}".installed_extension WHERE package_name = $1`, [packageName],
    );
    return rows;
  }

  /** `work` while the database refuses to delete some keys: "success", or what the failure says. */
  async function whileKeysStay(keys: string, work: () => Promise<unknown>): Promise<string> {
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.key LIKE 'connector_config:${keys}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$`);
    await db.query(`CREATE TRIGGER refuse BEFORE DELETE ON "${SCHEMA}".metadata FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse()`);
    const outcome = await outcomeOf(work());
    await db.query(`DROP FUNCTION "${SCHEMA}".refuse() CASCADE`);
    return outcome;
  }

  /** `work` while the database refuses to delete from `table`: "success", or what the failure says. */
  async function whileKept(table: string, ext: Extension, work: () => Promise<unknown>): Promise<string> {
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse_table() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF strpos(OLD::text, '${ext.token}') > 0 THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$`);
    await db.query(`CREATE TRIGGER refuse_table BEFORE DELETE ON "${SCHEMA}"."${table}" FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse_table()`);
    const outcome = await outcomeOf(work());
    await db.query(`DROP FUNCTION "${SCHEMA}".refuse_table() CASCADE`);
    return outcome;
  }

  async function hostOf(ext: Extension) {
    const { createExtensionHostContext } = await import("@/lib/extension-host-context");
    return createExtensionHostContext(ext.packageName, ["settings", "secrets"]);
  }

  const outcomeOf = (work: Promise<unknown>) => work.then(() => "success", (error: Error) => error.message);
  const settingsStay = ({ packageName }: Extension) => `The stored settings of ${packageName} could not be deleted. Uninstall it again.`;
  const nothingSaved = ({ packageName }: Extension) => `${packageName} is not installed, so nothing was saved.`;

  /** Uninstalls, and saves a setting and a secret between the first deletion of them and the last step. */
  async function uninstallWithSaveBetween(ext: Extension) {
    const holder = (globalThis as unknown as Record<symbol, { hook: (...args: unknown[]) => Promise<unknown> }>)[
      Symbol.for("cinatra.extensions.dataTeardownHook.v1")
    ];
    const host = await hostOf(ext);
    const { hook } = holder;
    holder.hook = async (...args) => {
      const result = await hook(...args);
      await host.settings.set("late", "blue");
      await host.secrets.set("late", "s3");
      return result;
    };
    await uninstall(ext).finally(() => { holder.hook = hook; });
  }

  /** Saves once, takes down what was sent, and removes the saved entry again. */
  async function statementsOfSave(ext: Extension, what: "setting" | "secret") {
    const host = await hostOf(ext);
    await (what === "secret" ? host.secrets.set("late", "s3") : host.settings.set("late", "blue"));
    const save = sent.last;
    expect(await settingsOf(ext)).toHaveLength(4);
    await db.query(`DELETE FROM "${SCHEMA}".metadata WHERE key LIKE '%:late' AND strpos(key, $1) > 0`, [ext.token]);
    return save;
  }

  async function otherServer() {
    const other = new pg.Client({ connectionString: dbUrl, application_name: "removal-test" });
    other.query = realQuery;
    await other.connect();
    return other;
  }

  async function sessionWaitsFor(condition: string): Promise<boolean> {
    const { rows } = await db.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND ${condition}`, [SCHEMA]);
    return rows.length > 0;
  }

  async function backingOf(table: string, ext: Extension): Promise<number> {
    return (await db.query(`SELECT 1 FROM "${SCHEMA}"."${table}" x WHERE strpos(x::text, $1) > 0`, [ext.token])).rows.length;
  }

  const kinds: Kind[] = ["agent", "skill", "connector", "artifact"];

  it.each(kinds)("%s: whichever write an uninstall stops after, no setting stays without the install record, and a second one finishes", async (kind) => {
    const wrong: Record<string, unknown> = {};
    let stops = 0;
    for (let k = 1; ; k += 1) {
      const ext = await installed(kind);
      expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
      if (!(await endsAfter(k, () => uninstall(ext)))) break;
      stops += 1;
      const stopped = { rows: (await rowsOf(ext)).length, settings: (await settingsOf(ext)).length };
      if (stopped.rows > 0) await uninstall(ext);
      const after = { rows: (await rowsOf(ext)).length, settings: (await settingsOf(ext)).length };
      if ((stopped.rows === 0 && stopped.settings > 0) || after.rows > 0 || after.settings > 0) {
        wrong[`stopped after write ${k}`] = { stopped, after };
      }
    }
    expect(stops).toBeGreaterThan(3);
    expect(wrong).toEqual({});
  }, 300_000);

  it("installed in two organizations: whichever write an uninstall stops after, both install records are there or none, and a second one finishes", async () => {
    const wrong: Record<string, unknown> = {};
    let stops = 0;
    for (let k = 1; ; k += 1) {
      const ext = await installed("connector");
      await insertRow(ext, `${ext.rowId}-b`, { organizationId: "org-b", ownerId: "org-b" });
      if (!(await endsAfter(k, () => uninstall(ext)))) break;
      stops += 1;
      const stopped = (await rowsOf(ext)).length;
      if (stopped > 0) await uninstall(ext);
      const after = { rows: (await rowsOf(ext)).length, settings: (await settingsOf(ext)).length };
      if (stopped === 1 || after.rows > 0 || after.settings > 0) wrong[`stopped after write ${k}`] = { stopped, after };
    }
    expect(stops).toBeGreaterThan(3);
    expect(wrong).toEqual({});
  }, 300_000);

  // red-first-pin: a connector in two organizations loses its co-owners
  it("a connector in two organizations loses its co-owners with its install records", async () => {
    const ext = await installed("connector");
    await insertRow(ext, `${ext.rowId}-b`, { organizationId: "org-b", ownerId: "org-b" });
    for (const id of [ext.rowId, `${ext.rowId}-b`]) {
      await db.query(
        `INSERT INTO "${SCHEMA}".extension_co_owners (resource_kind, resource_id, user_id, granted_by) VALUES ('connector', $1, 'u', 'admin')`, [id],
      );
    }
    expect(await backingOf("extension_co_owners", ext)).toBe(2);
    await uninstall(ext);
    expect(await backingOf("extension_co_owners", ext)).toBe(0);
  });

  // red-first-pin: a setting and a secret are saved while
  it("a setting and a secret are saved while the extension is installed", async () => {
    const ext = await installed("connector");
    const host = await hostOf(ext);
    await host.settings.set("color", "blue");
    await host.secrets.set("key", "s3");
    expect([await host.settings.get("color"), await host.secrets.get("key")]).toEqual(["blue", "s3"]);
    expect(await settingsOf(ext)).toHaveLength(5);
  });

  it("a setting and a secret saved after an uninstall are refused, and nothing is stored", async () => {
    const ext = await installed("connector");
    const host = await hostOf(ext);
    await uninstall(ext);
    const outcomes = await Promise.all([outcomeOf(host.settings.set("color", "blue")), outcomeOf(host.secrets.set("key", "s3"))]);
    expect(await settingsOf(ext)).toEqual([]);
    expect(outcomes).toEqual([nothingSaved(ext), nothingSaved(ext)]);
  });

  it("a bundled extension keeps an archived install record after an uninstall, and a setting saved then is refused", async () => {
    const ext = await installed("connector", { source: { type: "bundled", packageName: "@acme/bundled", version: "1.0.0" } });
    const host = await hostOf(ext);
    await uninstall(ext);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "archived" }]);
    expect(await outcomeOf(host.settings.set("color", "blue"))).toBe(nothingSaved(ext));
    expect(await settingsOf(ext)).toEqual([]);
  });

  it.each(["setting", "secret"] as const)("another server is saving a %s when an uninstall comes to its last step: it goes with the rest", async (what) => {
    const ext = await installed("connector");
    const save = await statementsOfSave(ext, what);
    const other = await otherServer();
    await other.query("BEGIN");
    for (const { text, values } of save) await other.query(text, values);
    let done = false;
    const removal = uninstall(ext).finally(() => { done = true; });
    // The uninstall waits for the save, or it is through without waiting.
    while (!done && !(await sessionWaitsFor("wait_event_type = 'Lock'"))) await new Promise((r) => setTimeout(r, 5));
    await other.query("COMMIT");
    await removal;
    await other.end();
    expect(await rowsOf(ext)).toEqual([]);
    expect(await settingsOf(ext)).toEqual([]);
  });

  it.each(["setting", "secret"] as const)("a save of a %s takes the install records in the order of their ids, as the last step of an uninstall does", async (what) => {
    const ext = await installed("connector");
    const save = await statementsOfSave(ext, what);
    // Stored first, with the higher id: without an order it would be taken first.
    await uninstall(ext);
    await insertRow(ext, `${ext.rowId}-b`, { organizationId: "org-b", ownerId: "org-b" });
    await insertRow(ext);
    const [uninstalls, saves] = [await otherServer(), await otherServer()];
    const lock = `SELECT id FROM "${SCHEMA}".installed_extension WHERE id = $1 FOR UPDATE`;
    await uninstalls.query("BEGIN");
    await uninstalls.query(lock, [ext.rowId]);
    const { rows: [{ pid }] } = await saves.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    let done = false;
    const saving = (async () => {
      await saves.query("BEGIN");
      for (const { text, values } of save) await saves.query(text, values);
      await saves.query("COMMIT");
    })().finally(() => { done = true; });
    const waits = async () => (await db.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid])).rows.length > 0;
    let waited = false;
    while (!done && !(waited = await waits())) await new Promise((r) => setTimeout(r, 5));
    const second = await outcomeOf(uninstalls.query(`${lock} NOWAIT`, [`${ext.rowId}-b`]));
    await uninstalls.query("ROLLBACK");
    await saving;
    await Promise.all([uninstalls.end(), saves.end()]);
    expect({ waited, second }).toEqual({ waited: true, second: "success" });
  });

  // red-first-pin: another server saves a setting during
  // red-first-pin: another server saves a secret during
  it.each(["setting", "secret"] as const)("another server saves a %s during the last step of an uninstall: nothing is stored", async (what) => {
    const ext = await installed("connector");
    const save = await statementsOfSave(ext, what);
    const other = await otherServer();
    await db.query(`CREATE FUNCTION "${SCHEMA}".slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN OLD; END $$`);
    await db.query(`CREATE TRIGGER slow BEFORE DELETE ON "${SCHEMA}".installed_extension FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".slow()`);
    const removal = uninstall(ext);
    while (!(await sessionWaitsFor("wait_event = 'PgSleep'"))) await new Promise((r) => setTimeout(r, 5));
    await other.query("BEGIN");
    for (const { text, values } of save) await other.query(text, values);
    await other.query("COMMIT");
    await removal;
    await other.end();
    await db.query(`DROP FUNCTION "${SCHEMA}".slow() CASCADE`);
    expect(await rowsOf(ext)).toEqual([]);
    expect(await settingsOf(ext)).toEqual([]);
  });

  it("a setting and a secret saved just before the last step of an uninstall are not read again, not even after a new install", async () => {
    const ext = await installed("connector");
    const host = await hostOf(ext);
    const read = async () => [await host.settings.get("late"), await host.secrets.get("late")];
    await uninstallWithSaveBetween(ext);
    expect(await settingsOf(ext)).toEqual([]);
    expect(await read()).toEqual([null, null]);
    await insertRow(ext);
    expect(await read()).toEqual([null, null]);
  });

  it.each(["ext", "ext-secret"])("an uninstall whose last step cannot delete a key %s: says so, keeps the install record, and a second one finishes", async (prefix) => {
    const ext = await installed("connector");
    expect(await whileKeysStay(`${prefix}:%:late`, () => uninstallWithSaveBetween(ext))).toBe(settingsStay(ext));
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    expect(await settingsOf(ext)).toHaveLength(2);
    await uninstall(ext);
    expect(await settingsOf(ext)).toEqual([]);
    expect(await rowsOf(ext)).toEqual([]);
  });

  it.each(["ext", "ext-fixture-prov"])("an uninstall fails too when the keys %s: cannot be deleted, and keeps the install record", async (prefix) => {
    const ext = await installed("connector");
    expect(await whileKeysStay(`${prefix}:%`, () => uninstall(ext))).toBe(settingsStay(ext));
    expect(await settingsOf(ext)).toEqual(["old"]);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
  });

  it.each(kinds)("%s: an uninstall fails when a secret cannot be deleted, keeps the install record, and a second one finishes", async (kind) => {
    const ext = await installed(kind);
    expect(await whileKeysStay("ext-secret:%", () => uninstall(ext))).toBe(settingsStay(ext));
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    await uninstall(ext);
    expect(await settingsOf(ext)).toEqual([]);
    expect(await rowsOf(ext)).toEqual([]);
  });

  // red-first-pin: agent: one that cannot be deleted
  // red-first-pin: skill: one that cannot be deleted
  it.each([["agent", "agent_templates"], ["skill", "skill_packages"]] as const)(
    "%s: one that cannot be deleted keeps every setting and its install record",
    async (kind, table) => {
      const ext = await installed(kind);
      expect(await whileKept(table, ext, () => uninstall(ext))).toMatch(/refused|^Failed query: delete from .*agent_templates/);
      expect(await backingOf(table, ext)).toBe(1);
      expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
      expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    },
  );

  // red-first-pin: an agent with a run is archived
  it("an agent with a run is archived and keeps every setting", async () => {
    const ext = await installed("agent");
    await addRun(ext);
    await uninstall(ext);
    expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "archived" }]);
  });

  // red-first-pin: a force delete removes the install records of a bundled
  it("a force delete removes the install records of a bundled extension in two organizations, and archives none", async () => {
    const source = { type: "bundled", packageName: "@acme/bundled", version: "1.0.0" };
    const ext = await installed("connector", { source });
    await insertRow(ext, `${ext.rowId}-b`, { organizationId: "org-b", ownerId: "org-b", source });
    expect(await rowsOf(ext)).toHaveLength(2);
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    await extensionRegistry.forceDelete("connector", refOf(ext), admin, "test");
    expect(await rowsOf(ext)).toEqual([]);
  });

  // red-first-pin: agent: a force delete goes on
  // red-first-pin: skill: a force delete goes on
  // red-first-pin: connector: a force delete goes on
  // red-first-pin: artifact: a force delete goes on
  it.each(kinds)("%s: a force delete goes on when a secret cannot be deleted", async (kind) => {
    const ext = await installed(kind);
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    expect(await whileKeysStay("ext-secret:%", () => extensionRegistry.forceDelete(kind, refOf(ext), admin, "test"))).toBe("success");
    expect(await settingsOf(ext)).toEqual(["old"]);
    expect(await rowsOf(ext)).toEqual([]);
  });
});
