/**
 * An interrupted uninstall of an extension, on a real Postgres.
 *
 * The process "ends" after the k-th write (a database statement, a COMMIT or a
 * deleted folder), for every k the removal has: nothing of the running removal
 * goes on after it, and the server drops its database sessions. Then either the
 * next start or a second uninstall follows, and the whole schema and the data
 * folders are searched for anything that still names the extension.
 *
 * What stands in: the flow runtime's reload call, the execution plane, the query
 * thread and the connector handler (the real one only logs). The agent
 * and skill handlers, the stores, the locks and the boot phases are the real ones.
 *
 * Runs in the install-semantics tier (pnpm test:install-semantics) with a real
 * SUPABASE_DB_URL; skips itself otherwise.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor, PackageRef } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/** The running process: how many writes it did, and the write it ends after. */
const { world, isWrite, wrote, never } = vi.hoisted(() => {
  const world = { writes: 0, endAfter: Infinity as number | RegExp, ended: false, looseBatches: [] as string[], foldersDeleted: 0 };
  return {
    world,
    isWrite: (text: string) => /^\s*(insert|update|delete|commit|with\b[\s\S]*\b(insert|update|delete)\b)/i.test(text),
    wrote: (what: string) => {
      world.writes += 1;
      if (typeof world.endAfter === "number" ? world.writes >= world.endAfter : world.endAfter.test(what)) world.ended = true;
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
  const ask = (input: Input) => {
    if (!worker) {
      worker = new Worker(
        `const { workerData: { port, answered, connectionString } } = require("node:worker_threads");
         const client = new (require("pg").Client)({ connectionString, application_name: "removal-test" });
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
    if (Atomics.wait(answered, 0, 0, 30_000) === "timed-out") throw new Error("no answer from Postgres");
    return real.resultsOrThrow(JSON.parse(receiveMessageOnPort(port1)!.message as string));
  };
  return {
    ...real,
    runPostgresQueriesSync: (input: Input) => {
      if (world.ended) throw new Error("the process has ended");
      const result = ask(input);
      const writes = input.queries.filter((q) => isWrite(q.text));
      // These commit one by one, and the test cannot stop in between.
      if (writes.length > 1 && !input.transaction) world.looseBatches.push(writes.map((q) => q.text).join("; "));
      if (writes.length > 0) wrote(writes.map((q) => `${q.text} ${JSON.stringify(q.values ?? [])}`).join("; "));
      if (world.ended) throw new Error("the process has ended");
      return result;
    },
  };
});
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

/** Every removal keeps the revision history of an agent's own skills, and the empty catalog group they stood in. */
const KEPT_BY_EVERY_REMOVAL = /^(skill_revisions|skill_revision_files|skill_bundle_heads): |^skill_packages: \(custom:/;

type Kind = "agent" | "connector" | "skill";
type Extension = { token: string; packageName: string; rowId: string; typeId: Kind };

describe.skipIf(!enabled)("an interrupted removal of an extension, on Postgres", () => {
  let db: pg.Client;
  let dataRoot: string;
  let everyRow: string;
  let counter = 0;
  let undeletable: string | null = null;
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
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    // The audit trail names what was removed: it stays by design.
    const { rows: tables } = await db.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name <> 'extension_lifecycle_audit'`,
      [SCHEMA],
    );
    everyRow = tables
      .map(({ t }) => `SELECT '${t}: ' || left(x::text, 100) AS found FROM "${SCHEMA}"."${t}" x WHERE strpos(x::text, $1) > 0`)
      .join(" UNION ALL ");

    // Every other session: it hangs once the process has ended.
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const run = () => (realQuery as (...a: unknown[]) => unknown).apply(this, args);
      if (this === db) return run();
      if (world.ended) return never();
      const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
      const values = Array.isArray(args[1]) ? args[1] : (args[0] as { values?: unknown[] })?.values;
      if (!isWrite(text)) return run();
      const what = `${text} ${JSON.stringify(values ?? [])}`;
      // `Pool.query` asks with a callback, everything else awaits a promise.
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = (...answer: unknown[]) => {
          if (world.ended) return;
          wrote(what);
          if (!world.ended) callback(...answer);
        };
        return run();
      }
      return (run() as Promise<unknown>).then((value) => {
        if (world.ended) return never();
        wrote(what);
        return world.ended ? never() : value;
      });
    } as typeof realQuery;
    // A session of an ended process is never handed back, so no pool may run full.
    pg.Pool.prototype.connect = function (this: pg.Pool, ...args: unknown[]) {
      this.options.max = 10_000;
      return (realConnect as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof realConnect;
    vi.spyOn(fsPromises, "rm").mockImplementation(async (...args) => {
      if (world.ended) return never();
      if (undeletable && String(args[0]).includes(undeletable)) throw new Error("permission denied");
      await realRm(...args);
      if (String(args[0]).startsWith(dataRoot)) {
        world.foldersDeleted += 1;
        wrote(`rm ${args[0]}`);
      }
      if (world.ended) return never();
    });
    // Without it, `import { rm }` keeps the real one.
    syncBuiltinESMExports();

    await import("@/lib/extension-data-teardown-wiring");
    const { writeSkillsStorageConfig } = await import("@cinatra-ai/skills");
    writeSkillsStorageConfig({ dataPath: path.join(dataRoot, "skills"), storePath: path.join(dataRoot, "skill-store") });
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const { createAgentExtensionHandler } = await import("@cinatra-ai/agents/extension-handler");
    const { createSkillExtensionHandler } = await import("@cinatra-ai/skills/extension-handler");
    const nothing = async () => {};
    extensionRegistry.register(createAgentExtensionHandler());
    extensionRegistry.register(createSkillExtensionHandler());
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

  beforeEach(async () => {
    newProcess();
    plane({ state: "disabled" });
  });

  /** What the boot has said about the execution plane. */
  function plane(service: Parameters<typeof import("@/lib/execution/register-execution-environment-service")["registerExecutionEnvironmentService"]>[0] | undefined) {
    globalThis.__cinatraExecutionEnvironmentService = service;
  }

  function newProcess(endAfter: number | RegExp = Infinity) {
    Object.assign(world, { writes: 0, endAfter, ended: false });
  }

  /** The ended process loses its database sessions and everything it held in memory. */
  async function processIsGone() {
    await db.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [SCHEMA]);
    const open = `SELECT 1 FROM pg_stat_activity WHERE application_name = $1`;
    while ((await db.query(open, [SCHEMA])).rows.length > 0) await new Promise((r) => setTimeout(r, 5));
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
      work().then(() => "done", (error: unknown) => ({ error })),
      (async () => {
        while (!world.ended) await new Promise((r) => setTimeout(r, 5));
        await new Promise((r) => setTimeout(r, 25));
        return "ended";
      })(),
    ]);
    const ended = world.ended;
    if (!ended && typeof outcome === "object") throw outcome.error;
    await processIsGone();
    return ended;
  }

  /** What the boot sequence itself runs for unfinished removals, in its order. */
  async function nextStart(which = "") {
    const { runBoot } = await import("@/lib/boot/boot-orchestrator");
    const phases: { name: string; run: () => Promise<unknown> }[] = [];
    await runBoot({
      isDevMode: () => false,
      isConnectorAutoSetupMode: () => false,
      armStallWatchdog: (() => ({ phaseStarted() {}, phaseFinished() {}, disarm() {} })) as never,
      runPhase: (async (phase: never) => void phases.push(phase)) as never,
    });
    for (const phase of phases) if (phase.name.startsWith(`unfinished-extension-removal-${which}`)) await phase.run();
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

  /** The state says that a removal is not finished. */
  async function isRecorded(ext: Extension): Promise<boolean> {
    const { rows } = await db.query(`SELECT 1 FROM "${SCHEMA}".metadata WHERE key = $1`, [`extension_removal:${ext.packageName}`]);
    return rows.length > 0;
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

  async function transition(ext: Extension, op: "lock" | "unlock" | "archive") {
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(ext.rowId, op, {
      actor: { source: "worker", roles: ["platform_admin"] }, reason: "integration fixture", allowUnlock: true,
    });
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
      await db.query(
        `INSERT INTO "${SCHEMA}".agent_versions (id, template_id, version_number, content_hash, snapshot)
         VALUES ($1, $2, 1, 'h', '{}')`,
        [`ver-${token}`, `tpl-${token}`],
      );
      // As an upload leaves it: a saved version.
      await db.query(
        `INSERT INTO "${SCHEMA}".agent_template_versions (id, template_id, version_number, semver, bump_type, content_hash, snapshot)
         VALUES ($1, $2, 1, '1.0.0', 'major', 'h', '{}')`,
        [`saved-${token}`, `tpl-${token}`],
      );
      await db.query(`INSERT INTO "${SCHEMA}".objects (id, type, data) VALUES ($1, 'agent_template', '{}')`, [`tpl-${token}`]);
      file(".agent-mount", "acme", `${token}-agent`, "cinatra", "oas.json");
      const { upsertSkill } = await import("@cinatra-ai/skills");
      await upsertSkill({
        type: "agent", packageName: ext.packageName, agentId: ext.packageName, name: "help", description: "x",
        content: SKILL, skillId: `custom:acme-${token}-agent:help`, prefillText: "-",
      });
      await db.query(`INSERT INTO "${SCHEMA}".skill_co_owners (skill_id, user_id, granted_by) VALUES ($1, 'u', 'u')`, [
        `custom:acme-${token}-agent:help`,
      ]);
    }
    if (typeId === "skill") {
      // As a repository install leaves it: the marker names the package that the folder belongs to.
      const packageId = `github:${ext.packageName}`;
      const repositoryPath = path.dirname(file("skills", token, ".cinatra-skill-source.json"));
      writeFileSync(path.join(repositoryPath, ".cinatra-skill-source.json"), JSON.stringify({ packageId }));
      file("skills", token, "skills", "help", "SKILL.md");
      // An agent folder of the repository, and the skill that its install registered.
      file("skills", token, "agents", `${token}-helper`, "skills", "guide", "SKILL.md");
      const { upsertSkill } = await import("@cinatra-ai/skills");
      await upsertSkill({
        type: "agent", packageName: `${token}-helper`, agentId: `${token}-helper`, name: "guide", description: "x",
        content: SKILL, skillId: `custom:${token}-helper:guide`, prefillText: "-",
      });
      const { upsertRepositoryBackedSkillPackage } = await import("../../../../packages/skills/src/skills-store");
      await upsertRepositoryBackedSkillPackage({
        packageId, name: token, slug: token, description: "x", repositoryUrl: "https://git.example", repositoryPath,
      });
    }
    await insertRow(ext, ext.rowId, more);
    // A connector's access rows hang on its install record, an agent's on its template.
    if (typeId !== "skill") {
      await db.query(
        `INSERT INTO "${SCHEMA}".extension_access_policy (resource_kind, resource_id, policy) VALUES ($1, $2, '{}')`,
        typeId === "agent" ? ["agent_template", `tpl-${token}`] : [typeId, ext.rowId],
      );
    }
    await writeSettings(ext, "old");
    return ext;
  }

  /** Every row and file that still belongs to the extension. */
  async function left(ext: Extension): Promise<string[]> {
    const { rows } = await db.query<{ found: string }>(everyRow, [ext.token]);
    const files = readdirSync(dataRoot, { recursive: true }).map(String).filter((f) => f.includes(ext.token));
    return [...rows.map((row) => row.found).filter((row) => !KEPT_BY_EVERY_REMOVAL.test(row)), ...files.map((f) => `file: ${f}`)];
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

  /** `work` while the database refuses to delete a secret. */
  async function whileSecretsStay(work: () => Promise<unknown>): Promise<string> {
    await db.query(`CREATE FUNCTION "${SCHEMA}".refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.key LIKE 'connector_config:ext-secret:%' THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$`);
    await db.query(`CREATE TRIGGER refuse BEFORE DELETE ON "${SCHEMA}".metadata FOR EACH ROW EXECUTE FUNCTION "${SCHEMA}".refuse()`);
    const outcome = await work().then(() => "success", () => "failure");
    await db.query(`DROP FUNCTION "${SCHEMA}".refuse() CASCADE`);
    return outcome;
  }

  const kinds: Kind[] = ["agent", "skill", "connector"];

  it.each(kinds)("%s: an uninstall that runs to its end leaves nothing", async (kind) => {
    const ext = await installed(kind);
    expect((await left(ext)).length).toBeGreaterThan(4);
    Object.assign(world, { looseBatches: [], foldersDeleted: 0 });
    await uninstall(ext);
    expect(await left(ext)).toEqual([]);
    // What the interruption counts: every folder, and no batch that commits in parts.
    expect(world.foldersDeleted > 0).toBe(kind !== "connector");
    expect(world.looseBatches).toEqual([]);
  });

  describe.each(kinds)("%s: an uninstall that stops", (kind) => {
    it.each(["the next start", "a second uninstall"])("is finished by %s, whichever write it stopped after", async (then) => {
      const leftovers: Record<string, string[]> = {};
      let stops = 0;
      for (let k = 1; ; k += 1) {
        const ext = await installed(kind);
        const whole = (await left(ext)).length;
        if (!(await endsAfter(k, () => uninstall(ext)))) break;
        stops += 1;
        // Stopped before it had begun: nothing is recorded, and nothing is gone.
        const refused: string[] = [];
        const begun = (await isRecorded(ext)) || (await left(ext)).length !== whole;
        if (then === "the next start") {
          await nextStart();
          if (!begun) continue;
        } else if ((await left(ext)).length > 0) {
          await uninstall(ext).catch((error: Error) => refused.push(`refused: ${error.message}`));
        }
        const rest = [...refused, ...(await left(ext))];
        if (rest.length > 0) leftovers[`stopped after write ${k}`] = rest;
      }
      expect(stops).toBeGreaterThan(5);
      expect(leftovers).toEqual({});
    }, 300_000);
  });

  it.each(kinds)("%s: an uninstall fails when a secret cannot be deleted, stays in the list, and is finished later", async (kind) => {
    const ext = await installed(kind);
    expect(await whileSecretsStay(() => uninstall(ext))).toBe("failure");
    expect(await isRecorded(ext)).toBe(true);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    // The list of installed agents starts from their templates.
    if (kind === "agent") expect((await left(ext)).filter((found) => found.startsWith("agent_templates"))).toHaveLength(1);
    await uninstall(ext);
    expect(await left(ext)).toEqual([]);
  });

  it("no new install begins before the stopped uninstall is finished, and it keeps its own settings", async () => {
    const ext = await installed("connector");
    expect(await whileSecretsStay(() => uninstall(ext))).toBe("failure");
    await expect(insertRow(ext, `new-${ext.token}`)).rejects.toThrow("is not finished");

    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    // This package is in no registry, so the install itself fails, after its first step.
    await extensionRegistry.install("connector", refOf(ext), admin).catch(() => undefined);
    expect(await left(ext)).toEqual([]);

    await insertRow(ext, `new-${ext.token}`);
    await writeSettings(ext, "new");
    await nextStart();
    expect(await settingsOf(ext)).toEqual(["new", "new", "new"]);
  });

  it("an extension installed again keeps its settings when references of the removed one are still recorded", async () => {
    const ext = await installed("connector");
    plane(undefined);
    await uninstall(ext);
    expect(await isRecorded(ext)).toBe(true);
    await insertRow(ext, `new-${ext.token}`);
    await writeSettings(ext, "new");
    plane({ state: "disabled" });
    await nextStart();
    expect(await settingsOf(ext)).toEqual(["new", "new", "new"]);
    expect(await isRecorded(ext)).toBe(false);
    expect(await rowsOf(ext)).toEqual([{ id: `new-${ext.token}`, status: "active" }]);
  });

  it.each([
    ["could not delete a secret", true],
    ["waits for the execution plane", false],
  ])("a bundled extension restored after an uninstall that %s keeps its new settings", async (_what, secretStays) => {
    const ext = await installed("connector", {
      source: { type: "bundled", packageName: "@acme/bundled", version: "1.0.0" },
    });
    if (secretStays) expect(await whileSecretsStay(() => uninstall(ext))).toBe("failure");
    else {
      plane(undefined);
      await uninstall(ext);
    }
    expect(await isRecorded(ext)).toBe(true);
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    // The row is live again; there is no such module here that could be loaded.
    await expect(extensionRegistry.restore("connector", refOf(ext), admin)).rejects.toThrow("re-activated the canonical row");
    expect(await settingsOf(ext)).toEqual([]);
    await writeSettings(ext, "new");
    plane({ state: "disabled" });
    await nextStart();
    expect(await settingsOf(ext)).toEqual(["new", "new", "new"]);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    expect(await isRecorded(ext)).toBe(false);
  });

  it("a bundled extension restored and archived while its removal is recorded keeps its new settings", async () => {
    const ext = await installed("connector", {
      source: { type: "bundled", packageName: "@acme/bundled", version: "1.0.0" },
    });
    plane(undefined);
    await uninstall(ext);
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    await expect(extensionRegistry.restore("connector", refOf(ext), admin)).rejects.toThrow("re-activated the canonical row");
    await writeSettings(ext, "new");
    await extensionRegistry.archive("connector", refOf(ext), admin);
    expect(await isRecorded(ext)).toBe(true);
    plane({ state: "disabled" });
    await nextStart();
    expect(await settingsOf(ext)).toEqual(["new", "new", "new"]);
    expect(await isRecorded(ext)).toBe(false);
  });

  it("a bundled extension uninstalled a second time while its first removal is recorded leaves no new settings", async () => {
    const ext = await installed("connector", {
      source: { type: "bundled", packageName: "@acme/bundled", version: "1.0.0" },
    });
    plane(undefined);
    await uninstall(ext);
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    await expect(extensionRegistry.restore("connector", refOf(ext), admin)).rejects.toThrow("re-activated the canonical row");
    await writeSettings(ext, "new");
    await extensionRegistry.archive("connector", refOf(ext), admin);
    await uninstall(ext);
    expect(await settingsOf(ext)).toEqual([]);
  });

  it("an extension whose kind has no handler keeps its settings", async () => {
    const ext = await installed("connector");
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    await expect(extensionRegistry.uninstall("workflow", refOf(ext), admin)).rejects.toThrow("No extension handler registered");
    expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
    expect(await isRecorded(ext)).toBe(false);
  });

  it("an install of an extension that another one requires by now gives its uninstall up", async () => {
    const ext = await installed("connector");
    expect(await whileSecretsStay(() => uninstall(ext))).toBe("failure");
    expect(await isRecorded(ext)).toBe(true);
    await installed("connector", {
      dependencies: [{ packageName: ext.packageName, kind: "connector", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" } }],
    });
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    // This package is in no registry, so the install itself fails, after its first step.
    await extensionRegistry.install("connector", refOf(ext), admin).catch(() => undefined);
    expect(await isRecorded(ext)).toBe(false);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
  });

  it.each(kinds)("%s: locked after its uninstall stopped, it keeps its settings until it is unlocked", async (kind) => {
    const ext = await installed(kind);
    expect(await endsAfter(/extension_removal:/, () => uninstall(ext))).toBe(true);
    await transition(ext, "lock");
    const before = await left(ext);
    await expect(nextStart()).rejects.toThrow("extension is locked");
    await expect(uninstall(ext)).rejects.toThrow("extension is locked");
    expect(await left(ext)).toEqual(before);
    expect(await isRecorded(ext)).toBe(true);
    await transition(ext, "unlock");
    await nextStart();
    expect(await left(ext)).toEqual([]);
  });

  describe("an agent added after the uninstall stopped names the extension as its dependency", () => {
    async function stoppedWithDependent() {
      const ext = await installed("connector");
      expect(await endsAfter(/extension_removal:/, () => uninstall(ext))).toBe(true);
      const dependent = await installed("agent");
      await db.query(`UPDATE "${SCHEMA}".agent_templates SET agent_dependencies = $1 WHERE id = $2`, [
        JSON.stringify({ [ext.packageName]: "*" }), `tpl-${dependent.token}`,
      ]);
      return { ext, dependent };
    }

    it("active: the extension stays as it is until that agent is gone", async () => {
      const { ext, dependent } = await stoppedWithDependent();
      await expect(nextStart()).rejects.toThrow("requires this extension");
      await expect(uninstall(ext)).rejects.toThrow("requires this extension");
      expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
      expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
      expect(await isRecorded(ext)).toBe(true);
      await uninstall(dependent);
      await nextStart();
      expect(await left(ext)).toEqual([]);
    });

    it("archived: the extension is archived, with its settings", async () => {
      const { ext, dependent } = await stoppedWithDependent();
      await transition(dependent, "archive");
      await nextStart();
      expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
      expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "archived" }]);
      expect(await isRecorded(ext)).toBe(false);
    });
  });

  it.each(["agent", "skill"] as const)("%s: a skill whose file cannot be deleted stays in the catalog, and is deleted later", async (kind) => {
    const ext = await installed(kind);
    const skill = async () => (await left(ext)).filter((found) => /^skills: \(custom:|^file: skill-store.*SKILL\.md$/.test(found));
    const before = await skill();
    expect(before).toHaveLength(2);
    undeletable = path.join(dataRoot, "skill-store");
    await uninstall(ext).catch(() => undefined);
    undeletable = null;
    expect(await skill()).toEqual(before);
    expect(await isRecorded(ext)).toBe(true);
    await nextStart();
    expect(await left(ext)).toEqual([]);
  });

  it("an extension that another one requires by now stays until that one is gone", async () => {
    const ext = await installed("connector");
    expect(await whileSecretsStay(() => uninstall(ext))).toBe("failure");
    const dependent = await installed("connector", {
      dependencies: [{ packageName: ext.packageName, kind: "connector", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" } }],
    });
    await expect(nextStart()).rejects.toThrow(ext.packageName);
    await expect(uninstall(ext)).rejects.toThrow(dependent.packageName);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "active" }]);
    expect(await isRecorded(ext)).toBe(true);
    await uninstall(dependent);
    await nextStart();
    expect(await left(ext)).toEqual([]);
  });

  it.each([
    ["its record", /extension_removal:/, ["old", "old", "old"]],
    ["its own skills were deleted", /delete from\W.*"skills"/i, []],
  ])("an agent used after its uninstall stopped at %s is archived, with its run and the settings it still had", async (_when, write, settings) => {
    const ext = await installed("agent");
    expect(await endsAfter(write, () => uninstall(ext))).toBe(true);
    await addRun(ext);
    await nextStart();
    expect(await isRecorded(ext)).toBe(false);
    expect(await rowsOf(ext)).toEqual([{ id: ext.rowId, status: "archived" }]);
    expect(await settingsOf(ext)).toEqual(settings);
    expect((await left(ext)).filter((found) => /^agent_(runs|templates)/.test(found))).toHaveLength(2);
  });

  it("the references of a removed extension wait for the execution plane", async () => {
    const ext = await installed("connector");
    plane(undefined);
    await uninstall(ext);
    expect(await settingsOf(ext)).toEqual([]);
    await nextStart("early");
    expect(await isRecorded(ext)).toBe(true);
    const referencesDropped: string[] = [];
    plane({
      state: "ready",
      getEnvironmentTeardownParticipant: () => async (packageName) => void referencesDropped.push(packageName),
    });
    await nextStart("late");
    expect(referencesDropped).toEqual([ext.packageName]);
    expect(await left(ext)).toEqual([]);
  });

  it("an uninstall that only archives keeps settings and secrets, also after the next start", async () => {
    const ext = await installed("agent");
    await addRun(ext);
    await uninstall(ext);
    await nextStart();
    expect(await settingsOf(ext)).toEqual(["old", "old", "old"]);
    expect(await isRecorded(ext)).toBe(false);
  });
});
