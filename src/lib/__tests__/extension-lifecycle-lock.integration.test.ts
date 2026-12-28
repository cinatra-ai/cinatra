import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import * as tar from "tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { waitForLock, withLockChild, type Job } from "@/lib/test-support/extension-lock-child";

vi.mock("@/lib/background-jobs", async (original) => ({
  ...await original<Record<string, unknown>>(),
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));

const connectionString = process.env.SUPABASE_DB_URL;
const hasDb = !!connectionString && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_EXTENSION_TABLES_REALDB) throw new Error("Set SUPABASE_DB_URL");
const job = process.env.EXTENSION_LOCK_CHILD;
const lock = async () => (await import("@cinatra-ai/agents/materialize-agent-package")).withGlobalExtensionLifecycleLock;

const orgId = "org-lock";
const actor = {
  actorType: "human", source: "ui", userId: "admin-" + orgId, orgId, platformRole: "platform_admin",
} as Actor;

if (job) {
  it("runs the other server", async () => {
    const { schema, dir, ...task } = JSON.parse(job) as Job & { schema: string; dir: string };
    process.env.SUPABASE_SCHEMA = schema;
    Object.assign(globalThis, { __cinatraPostgresSchemaInitialized: true });
    const pause = async () => {
      await writeFile(path.join(dir, "ready"), "");
      while (!existsSync(path.join(dir, "go"))) await sleep(20);
    };
    if (task.action === "hold") return (await lock())(pause);
    const { action, pkg } = task;
    const { extensionRegistry } = await import("@/lib/extensions");
    if (action === "purge-loss") {
      const { defaultPurgeDeps } = await import("@cinatra-ai/extensions/purge-deps");
      const { planExtensionPurge, purgeExtension } = await import("@cinatra-ai/extensions/purge");
      const deps = await defaultPurgeDeps();
      deps.loadVerdaccioConfig = async () => ({
        registryUrl: process.env.CINATRA_AGENT_REGISTRY_URL!, packageScope: "@x7108", token: "read-token",
      });
      const remove = deps.strictDiskPurge;
      deps.strictDiskPurge = async (name) => {
        const result = await remove(name, { reload: false });
        expect(result.dirPresentAtStart).toBe(true);
        await pause();
        throw new Error("reload failed");
      };
      const { digest } = await planExtensionPurge({ packageName: pkg }, deps);
      await expect(purgeExtension({ packageName: pkg, actor, expectedDigest: digest }, deps))
        .rejects.toMatchObject({ code: "EXTENSION_LOCK_LOST" });
      return;
    }
    if (action === "batch" || action === "batch-loss") {
      const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } =
        await import("@/lib/extension-install-batch");
      const deps = await makeDefaultInstallBatchSagaDeps();
      const install = deps.installMember;
      const capture = vi.spyOn(deps, "listScopedRowIds");
      deps.installMember = async (...args) => {
        if (args[0].packageName === pkg) {
          capture.mockClear();
          await pause();
          if (action === "batch-loss") throw new Error("member interrupted");
        }
        return install(...args);
      };
      const pending = installExtensionWithDependencies({
        packageName: pkg, version: "1.0.0", actor,
      }, deps);
      if (action === "batch-loss") {
        await expect(pending).rejects.toMatchObject({
          code: "EXTENSION_LOCK_LOST", message: "The installation was interrupted.",
        });
        expect(capture).not.toHaveBeenCalled();
        return;
      }
      const result = await pending;
      expect(result.batchId).toBeTruthy();
      expect(result.installed).toContainEqual({ packageName: pkg, version: "1.0.0" });
    } else {
      const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const transition = lifecycle.transitionExtensionLifecycle;
      vi.spyOn(lifecycle, "transitionExtensionLifecycle").mockImplementationOnce(async (...args) => {
        await pause();
        return transition(...args);
      });
      const ref = { packageName: pkg, version: "1.0.0", registryUrl: process.env.CINATRA_AGENT_REGISTRY_URL! };
      const archive = extensionRegistry.archive("artifact", ref, actor);
      const outcome = await archive.catch((error: unknown) => error);
      if (action === "lost") {
        const { ExtensionLockLost } = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
        expect(outcome).toBeInstanceOf(ExtensionLockLost);
      } else expect(outcome).toBeUndefined();
    }
  });
} else {
  const schema = "lock_" + randomUUID().replaceAll("-", "");
  if (hasDb) process.env.SUPABASE_SCHEMA = schema;

  it.skipIf(!hasDb)("releases the transaction on SIGKILL", async () => {
    const withLock = await lock();
    await withLockChild({ action: "hold" }, async (_, kill) => {
      const db = new Client({ connectionString });
      await db.connect();
      try {
        await waitForLock(db, true);
        await kill();
        await expect(withLock(async () => true, 4000)).resolves.toBe(true);
      } finally {
        await db.end();
      }
    });
  });

  it.skipIf(!hasDb)("bounds both waits without advancing the queue past its holder", async () => {
    const withLock = await lock();
    const busy = {
      code: "EXTENSION_CHANGE_IN_PROGRESS",
      message: "Another installation is running. Try again in a moment.",
    };
    await withLockChild({ action: "hold" }, async (release) => {
      await expect(withLock(async () => false, 500)).rejects.toMatchObject(busy);
      await release();
    });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const holder = withLock(async () => { entered.resolve(); await finish.promise; return "done"; });
    await entered.promise;
    const impatient = withLock(async () => false, 100);
    let passed = false;
    const last = withLock(async () => { passed = true; });
    try {
      await expect(impatient).rejects.toMatchObject(busy);
      await sleep(100);
      expect(passed).toBe(false);
    } finally {
      finish.resolve();
      expect(await holder).toBe("done");
      await last;
    }
    expect(passed).toBe(true);
  });

  describe.skipIf(!hasDb)("artifact lifecycle across servers", () => {
    const db = new Client({ connectionString });
    let registry: typeof import("@/lib/extensions").extensionRegistry;
    let work: string;
    let registryUrl: string;
    const versions = new Map<string, Record<string, unknown>>();
    const tarballs = new Map<string, Buffer>();
    const server = createServer((req, res) => {
      const name = decodeURIComponent(new URL(req.url!, "http://localhost").pathname.slice(1));
      const tarball = tarballs.get(name);
      if (tarball) return res.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
      const releases = versions.get(name);
      if (!releases) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ name, versions: releases, "dist-tags": { latest: Object.keys(releases).at(-1) } }));
    });

    beforeAll(async () => {
      work = await mkdtemp(path.join(tmpdir(), "lock-registry-"));
      server.listen(0, "localhost");
      await once(server, "listening");
      registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      Object.assign(process.env, {
        CINATRA_GATEKEPT_INSTALL: "false",
        CINATRA_EXTENSION_DATA_ROOT: path.join(work, "store"),
        CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL: registryUrl,
        CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN: "read-token",
        CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE: "scope-based",
        CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP: "true",
        CINATRA_AGENT_REGISTRY_URL: registryUrl,
        CINATRA_AGENT_REGISTRY_TOKEN: "read-token",
      });
      await db.connect();
      await db.query(`CREATE SCHEMA "${schema}"`);
      // The sign-in library owns these tables. The columns match extension-artifact-reads, which shares the database.
      await db.query(`CREATE TABLE IF NOT EXISTS public."user" (id text PRIMARY KEY, username text, name text NOT NULL,
        email text NOT NULL, "emailVerified" boolean NOT NULL)`);
      await db.query(`CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, slug text NOT NULL,
        name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int)`);
      const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
      const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
      await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
      Object.assign(globalThis, { __cinatraPostgresSchemaInitialized: true });
      ({ extensionRegistry: registry } = await import("@/lib/extensions"));
    });

    afterAll(async () => {
      globalThis.__cinatraPostgresSchemaInitialized = undefined;
      await globalThis.__cinatraCanonicalManifestPool?.end();
      globalThis.__cinatraCanonicalManifestPool = undefined;
      try {
        await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await db.end();
        server.closeAllConnections();
        server.close();
        if (work) await rm(work, { recursive: true, force: true });
      }
    });

    async function publish(name: string, requires: string[] = [], version = "1.0.0", agent = false) {
      const root = await mkdtemp(path.join(work, "pack-"));
      const slug = name.split("/")[1]!;
      const manifest = {
        name, version, description: slug, license: "Apache-2.0",
        cinatra: agent ? {
          kind: "agent", type: "flow", packageType: "agent", manifestVersion: 1,
          sourceTemplateId: slug, sourceVersionId: slug + version, sourceVersionNumber: 1,
          riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null,
        } : {
          apiVersion: "cinatra.ai/v1", kind: "artifact",
          artifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
          dependencies: requires.map((packageName) => ({
            packageName, kind: "artifact", edgeType: "runtime", requirement: "required",
            versionConstraint: { kind: "semver-range", range: "^1.0.0" },
          })),
        },
      };
      await mkdir(path.join(root, "package"));
      await writeFile(path.join(root, "package/package.json"), JSON.stringify(manifest));
      if (agent) {
        const node = (id: string, component_type: string) => ({ component_type, id, name: id, inputs: [], outputs: [] });
        const flow = {
          agentspec_version: "26.1.0", component_type: "Flow", id: slug, name: slug, description: slug,
          metadata: { cinatra: { packageName: name, packageVersion: version, type: "flow" } },
          inputs: [], outputs: [], start_node: { $component_ref: "start" },
          nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
          control_flow_connections: [{ component_type: "ControlFlowEdge", id: "edge", name: "edge",
            from_node: { $component_ref: "start" }, to_node: { $component_ref: "end" } }],
          data_flow_connections: [],
          $referenced_components: { start: node("start", "StartNode"), end: node("end", "EndNode") },
        };
        await mkdir(path.join(root, "package/cinatra"));
        await writeFile(path.join(root, "package/cinatra/oas.json"), JSON.stringify(flow));
      }
      const file = path.join(root, "package.tgz");
      await tar.c({ gzip: true, cwd: root, file }, ["package"]);
      const bytes = await readFile(file);
      const key = `${name}/-/${slug}-${version}.tgz`;
      tarballs.set(key, bytes);
      const dist = {
        tarball: `${registryUrl}/${key}`,
        integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
        shasum: createHash("sha1").update(bytes).digest("hex"),
      };
      versions.set(name, { ...versions.get(name), [version]: { ...manifest, dist } });
      return { packageName: name, version, registryUrl };
    }

    async function install(name: string, requires?: string[]) {
      const ref = await publish(name, requires);
      await registry.install("artifact", ref, actor);
      return ref;
    }

    async function rows(packageName: string) {
      return (await db.query(`SELECT * FROM "${schema}".installed_extension WHERE package_name = $1`, [packageName])).rows;
    }

    async function disconnect() {
      const pid = await waitForLock(db, true);
      expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
    }

    it.each(["run lookup", "last delete"] as const)("ends the purge transaction as a whole, before the next server starts, on loss during the %s", async (step) => {
      const agents = await import("@cinatra-ai/agents/store");
      const id = randomUUID();
      const packageName = "@x7108/" + id;
      await agents.createAgentTemplate({ id, packageName, orgId, name: packageName, sourceNl: "",
        compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] } });
      await agents.createAgentVersion({ id, templateId: id, snapshot: {}, contentHash: "old" });
      await db.query(`INSERT INTO "${schema}".agent_runs (id, template_id, org_id, input_params) VALUES ($1, $1, $2, '{}')`, [id, orgId]);
      await db.query(`INSERT INTO "${schema}".agent_forks (id, registry_entry_id, forked_template_id, forked_by)
        VALUES ($1, $1, $1, 'admin')`, [id]);

      // Hold the result until the other connection has gone away.
      const proto = Client.prototype as unknown as { query(...args: unknown[]): Promise<unknown> };
      const query = proto.query;
      const cut = step === "run lookup" ? /^select .*from .*"agent_runs"/i : /^delete from .*"agent_templates"/i;
      const { withDatabaseLock } = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      let interrupted = false;
      const spy = vi.spyOn(proto, "query").mockImplementation(function (this: Client, ...args) {
        const sql = String((args[0] as { text?: string }).text ?? args[0]);
        const pending = query.apply(this, args);
        if (interrupted || !cut.test(sql)) return pending;
        interrupted = true;
        return Promise.all([pending, disconnect().then(() =>
          expect(withDatabaseLock(Date.now() + 2500, new Error("still open"), async () => true)).rejects.toThrow("still open"),
        )]).then(([result]) => result);
      });
      try {
        await expect((await lock())(() => agents.purgeAgentTemplateAtomic(packageName)))
          .rejects.toMatchObject({ code: "EXTENSION_LOCK_LOST" });
        expect(interrupted).toBe(true);
      } finally {
        spy.mockRestore();
      }
      for (const table of ["agent_runs", "agent_versions", "agent_forks", "agent_templates"]) {
        expect((await db.query(`SELECT id FROM "${schema}"."${table}" WHERE id = $1`, [id])).rows).toEqual([]);
      }
    });

    async function ledger(pkg: string) {
      const { rows } = await db.query(`SELECT * FROM "${schema}".extension_install_batches
        WHERE root_package = $1 ORDER BY created_at DESC LIMIT 1`, [pkg]);
      expect(rows).toHaveLength(1);
      return rows[0];
    }

    it("leaves the second server's install and the open batch alone", async () => {
      const dep = await publish("@x7108/race-dep");
      const root = await publish("@x7108/race-root", [dep.packageName]);
      const pkg = root.packageName;
      await withLockChild({ action: "batch-loss", pkg }, async (release) => {
        expect(await rows(dep.packageName)).toMatchObject([{ status: "active" }]);
        const before = await ledger(pkg);
        await disconnect();
        await registry.install("artifact", root, actor);
        const replacement = await rows(pkg);
        expect(replacement).toMatchObject([{ status: "active" }]);
        await release();
        expect(await rows(pkg)).toEqual(replacement);
        expect(await ledger(pkg)).toEqual(before);
      });
    });

    const mount = (pkg: string) => path.join(work, "store/.agent-mount", pkg.slice(1));

    it("does not compensate a lost lock at finalization or record a failed boot compensation", async () => {
      const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps, sweepStaleInstallBatches } =
        await import("@/lib/extension-install-batch");
      const dep = await publish("@x7108/final-dep");
      const { packageName } = await publish("@x7108/final-root", [dep.packageName]);
      const deps = await makeDefaultInstallBatchSagaDeps();
      const setPhase = deps.ledger.setPhase;
      const loss = Object.assign(new Error("lost"), { code: "EXTENSION_LOCK_LOST" });
      deps.ledger.setPhase = async (id, phase) => {
        if (phase === "finalized") throw loss;
        return setPhase(id, phase);
      };
      await expect(installExtensionWithDependencies({ packageName, version: "1.0.0", actor }, deps))
        .rejects.toMatchObject({ code: loss.code, message: "The installation was interrupted." });
      const open = await ledger(packageName);
      expect(open).toMatchObject({ phase: "installing", members: [{ status: "installed" }, { status: "installed" }] });
      const { readInstallBatch } = await import("@/lib/extension-install-batch-ops");
      const batch = await readInstallBatch(open.batch_id);
      const updateMember = vi.fn();
      await expect(sweepStaleInstallBatches({ olderThanMs: 0 }, {
        listStale: async () => [batch!],
        isMemberProtected: async () => false,
        uninstallMemberRowScoped: async () => { throw loss; },
        updateMember,
      })).rejects.toBe(loss);
      expect(updateMember).not.toHaveBeenCalled();
      expect(await ledger(packageName)).toEqual(open);
    });

    it("puts the previous mount back when the move fails after a disconnect", async () => {
      const { materializeAgentPackageToDisk } = await import("@cinatra-ai/agents/materialize-agent-package");
      const move = await import("../../../packages/agents/src/exdev-safe-move");
      const pkg = "@x7108/" + randomUUID();
      const source = await mkdtemp(path.join(work, "move-"));
      await mkdir(path.join(source, "cinatra"));
      await writeFile(path.join(source, "cinatra/oas.json"), "{}");
      await mkdir(mount(pkg), { recursive: true });
      await writeFile(path.join(mount(pkg), "old"), "old");
      const spy = vi.spyOn(move, "moveDirExdevSafe").mockImplementationOnce(async () => {
        await disconnect();
        throw new Error("move failed");
      });
      try {
        await expect((await lock())(() => materializeAgentPackageToDisk({
          packageName: pkg, extractedTempDir: source, agentInstallDir: path.join(work, "store/.agent-mount"),
        }))).rejects.toThrow();
        expect(spy).toHaveBeenCalledOnce();
        expect(existsSync(path.join(mount(pkg), "old"))).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    async function state(pkg: string, dep?: string) {
      const names = dep ? [pkg, dep] : [pkg];
      const read = async (table: string) => (await db.query(
        `SELECT * FROM "${schema}"."${table}" WHERE package_name = ANY($1) ORDER BY package_name`, [names],
      )).rows;
      const root = path.join(work, "store");
      const files = (await readdir(root, { recursive: true })).filter((file) =>
        names.some((name) => file.split("/").includes(name.split("/")[1]!))).sort();
      const templates = await read("agent_templates");
      const audit = await read("extension_lifecycle_audit");
      const versions = (await db.query(`SELECT * FROM "${schema}".agent_versions WHERE template_id = ANY($1)`,
        [templates.map((row) => row.id)])).rows;
      const quarantine = await purgeFolders(pkg);
      return {
        quarantine: await Promise.all(quarantine.map(async (dir) => (await readdir(dir)).sort())),
        files, audit, templates, versions, installed: await read("installed_extension"), ops: await read("extension_install_ops"),
        batch: dep ? await ledger(pkg) : undefined,
        flow: existsSync(mount(pkg)) ? await readFile(path.join(mount(pkg), "cinatra/oas.json"), "utf8") : null,
      };
    }

    async function purgeFolders(pkg: string) {
      const root = path.join(process.cwd(), "data/extension-quarantine");
      if (!existsSync(root)) return [];
      const prefix = pkg.slice(1).replace("/", "__") + "-";
      return (await readdir(root)).filter((name) => name.startsWith(prefix)).map((name) => path.join(root, name));
    }

    function normalized(data: unknown) {
      const ids = new Map<string, number>();
      function normalizeId(id: string) {
        if (!ids.has(id)) ids.set(id, ids.size);
        return "id-" + ids.get(id);
      }
      return JSON.parse(JSON.stringify(data)
        .replace(/iext_[0-9a-f-]{12}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|@x7108\/[a-z0-9-]+@1\.0\.0:[a-z0-9]+/gi, normalizeId)
        .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::\d\d)?)?/g, "time"));
    }

    it.each(["batch", "purge"] as const)("leaves the same %s state as SIGKILL before and after boot", async (kind) => {
      const pkg = "@x7108/" + randomUUID().replaceAll("-", "");
      const dep = kind === "batch" ? "@x7108/" + randomUUID().replaceAll("-", "") : undefined;
      if (dep) {
        await publish(dep);
        await publish(pkg, [dep]);
      } else {
        await registry.install("agent", await publish(pkg, [], "1.0.0", true), actor);
      }
      async function interrupt(killProcess: boolean) {
        await withLockChild({ action: dep ? "batch-loss" : "purge-loss", pkg }, async (release, kill) => {
          if (killProcess) await kill();
          else {
            await disconnect();
            await release();
          }
        });
        const before = await state(pkg, dep);
        if (dep) {
          expect(before.batch).toMatchObject({ phase: "installing", members: [{ status: "installed" }, { status: "installing" }] });
          expect(before.installed).toMatchObject([{ package_name: dep, status: "active" }]);
          expect(before.files.some((file) => file.endsWith("/package.json"))).toBe(true);
          const { sweepStaleInstallBatches } = await import("@/lib/extension-install-batch");
          await sweepStaleInstallBatches({ olderThanMs: 0 });
          // Boot removes the known dependency and refuses to guess who created the root.
          expect(await ledger(pkg)).toMatchObject({ phase: "failed", members: [{ status: "compensated" }, { status: "compensation-failed" }] });
          expect(await rows(dep)).toEqual([]);
        } else {
          expect(before.flow).toBeNull();
          expect(before.quarantine).toHaveLength(1);
          expect(before.audit).toMatchObject([{ operation: "purge_started" }]);
          expect(before.templates).toHaveLength(1);
          const { agentMountProjectionPhases } = await import("@/lib/boot/phases/agent-mount-projection");
          await agentMountProjectionPhases()[0]!.run();
          // Boot projects the installed version back onto the mount.
          expect(JSON.parse(await readFile(path.join(mount(pkg), "package.json"), "utf8"))).toMatchObject({ name: pkg, version: "1.0.0" });
        }
        return { before, after: await state(pkg, dep) };
      }
      const clearQuarantine = async () => {
        for (const dir of await purgeFolders(pkg)) await rm(dir, { recursive: true, force: true });
      };
      try {
        const crash = normalized(await interrupt(true));
        // Start again from the same package and journal state.
        await clearQuarantine();
        if (dep) {
          await db.query(`DELETE FROM "${schema}".extension_install_ops WHERE package_name = $1`, [dep]);
          await rm(path.join(work, "store/artifact", dep), { recursive: true, force: true });
        }
        await db.query(`DELETE FROM "${schema}".extension_lifecycle_audit WHERE package_name = ANY($1)`, [dep ? [pkg, dep] : [pkg]]);
        expect(normalized(await interrupt(false))).toEqual(crash);
      } finally {
        await clearQuarantine();
      }
    });

    it("retries an interrupted agent update with new files and the old template", async () => {
      const pkg = "@x7108/" + randomUUID();
      const { installAgentFromPackage } = await import("@cinatra-ai/agents");
      const installVersion = async (version: string, whileReversible?: () => Promise<void>) =>
        installAgentFromPackage({ packageName: pkg, packageVersion: version, orgId, whileReversible },
          { registryUrl, uiUrl: registryUrl, token: "read-token", packageScope: "@x7108" });
      await publish(pkg, [], "1.0.0", true);
      await installVersion("1.0.0");
      await publish(pkg, [], "2.0.0", true);
      const update = (cut?: () => Promise<void>) => installVersion("2.0.0", cut);
      await expect(update(disconnect)).rejects.toMatchObject({ code: "EXTENSION_LOCK_LOST", message: "This was interrupted. Try again." });
      const partial = await state(pkg);
      expect(JSON.parse(partial.flow!).metadata.cinatra.packageVersion).toBe("2.0.0");
      expect(partial.templates).toMatchObject([{ package_version: "1.0.0" }]);
      const result = await update();
      const complete = await state(pkg);
      expect(complete.flow).toEqual(partial.flow);
      expect(complete.templates).toMatchObject([{ id: result.templateId, package_version: "2.0.0" }]);
      expect(complete.versions).toContainEqual(expect.objectContaining({ id: result.versionId, template_id: result.templateId }));
      expect(JSON.parse(await readFile(path.join(mount(pkg), ".cinatra-published.json"), "utf8")))
        .toMatchObject({ packageName: pkg, packageVersion: "2.0.0" });
    });

    async function afterRefusal<T>(start: () => Promise<T>, release: () => Promise<void>) {
      const spy = vi.spyOn(Client.prototype, "query");
      const result = start();
      try {
        const attempt = () => spy.mock.calls.findIndex(([sql]) => String(sql).includes("pg_try_advisory_xact_lock"));
        await expect.poll(attempt, { timeout: 10000 }).toBeGreaterThanOrEqual(0);
        const index = attempt();
        expect(await spy.mock.results[index]!.value).toMatchObject({ rows: [{ granted: false }] });
        const { processID } = spy.mock.contexts[index] as unknown as { processID: number };
        expect(processID).toBeGreaterThan(0);
        await expect.poll(async () => (await db.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [processID])).rowCount,
          { interval: 20, timeout: 900 }).toBe(0);
        expect(spy.mock.calls.filter(([sql]) => String(sql).includes("pg_try_advisory_xact_lock"))).toHaveLength(1);
      } finally {
        spy.mockRestore();
        await release();
      }
      return result;
    }

    it("waits for the dependent's archive before archiving its dependency", async () => {
      const dep = await install("@x7108/archive-dep");
      const root = await install("@x7108/archive-root", [dep.packageName]);
      const archive = () => registry.archive("artifact", dep, actor).catch((error: unknown) => error);
      expect(await archive()).toMatchObject({ code: "ARCHIVE_BREAKS_CLOSURE", dependents: [root.packageName] });

      await withLockChild({ action: "archive", pkg: root.packageName }, async (release) => {
        expect(await afterRefusal(archive, release)).toBeUndefined();
      });
      expect(await rows(root.packageName)).toMatchObject([{ status: "archived" }]);
      expect(await rows(dep.packageName)).toMatchObject([{ status: "archived" }]);
    });

    it("waits for a dependency batch and refuses an update that would break its root", async () => {
      const dep = await install("@x7108/batch-dep");
      // A fresh dependency keeps the batch off the root-only path.
      const extra = await publish("@x7108/batch-extra");
      const root = await publish("@x7108/batch-root", [dep.packageName, extra.packageName]);
      const next = await publish(dep.packageName, [], "2.0.0");

      await withLockChild({ action: "batch", pkg: root.packageName }, async (release) => {
        const result = afterRefusal(() => registry.update("artifact", next, actor).catch((error: unknown) => error), release);
        expect(await result).toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS", dependents: [root.packageName] });
      });
      expect(await rows(root.packageName)).toMatchObject([{ status: "active" }]);
      expect(await rows(dep.packageName)).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
    });

    it("hands the lock to a waiting server while the disconnected archiver unwinds", async () => {
      const { packageName } = await install("@x7108/lost");
      const before = await rows(packageName);
      expect(before).toMatchObject([{ status: "active" }]);
      await withLockChild({ action: "lost", pkg: packageName }, async (release) => {
        const pid = await waitForLock(db, true);
        const withLock = await lock();
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const next = afterRefusal(() => withLock(async () => {
          entered.resolve();
          await finish.promise;
          await registry.archive("artifact", { packageName, version: "1.0.0", registryUrl }, actor);
        }, 5000), async () => {
          const result = await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid]);
          expect(result.rows[0].killed).toBe(true);
        });
        try {
          await Promise.race([entered.promise, next]);
          await release();
          expect(await rows(packageName)).toEqual(before);
        } finally {
          finish.resolve();
          await next;
        }
      });
      expect(await rows(packageName)).toMatchObject([{ status: "archived" }]);
    });

    it.each(["archive", "restore"] as const)("loses the lock after the dashboard %s scan", async (action) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const dashboards = await import("@cinatra-ai/dashboards/extension-materialization");
      const write = action === "archive" ? dashboards.archiveExtensionDashboards : dashboards.restoreExtensionDashboards;
      const update = vi.fn();
      const where = async () => {
        const pid = await waitForLock(db, true);
        expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
        return [];
      };
      const sent: string[] = [];
      const execute = async (query: unknown) => void sent.push(JSON.stringify(query));
      const tx = { select: () => ({ from: () => ({ where }) }), update, execute };
      await expect((await lock())(() => write(tx as never, {
        extensionId: "@x7108/dashboards", organizationId: orgId, actor: { userId: "admin" } as never,
      }))).rejects.toBeInstanceOf(guard.ExtensionLockLost);
      // The next server waits for this transaction, not only this one for the lock.
      expect(sent).toEqual([expect.stringContaining("pg_advisory_xact_lock_shared")]);
      expect(update).not.toHaveBeenCalled();
    });

    it.each(["archive", "removal"])("stops before %s drops environment references", async (action) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const service = await import("@/lib/execution/register-execution-environment-service");
      const hooks = await import("@cinatra-ai/extensions");
      const saved = globalThis.__cinatraExecutionEnvironmentService;
      const drop = vi.fn(async () => 1);
      const packageName = "@x7108/environment";
      let cut: Promise<void> | undefined;
      service.registerExecutionEnvironmentService({
        state: "ready",
        getEnvironmentTeardownParticipant() { return drop; },
        get dropEnvironmentReferences() { return drop; },
      });
      const check = guard.assertExtensionLifecycleLockHeld;
      const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
        // The steps of a removal run side by side, so each of them waits for the cut.
        await (cut ??= (async () => {
          const pid = await waitForLock(db, true);
          expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
        })());
        await check();
      });
      try {
        await expect((await lock())(async () => action === "archive"
          ? hooks.fireExtensionDashboardLifecycle({ transition: "archive", packageName, organizationId: orgId, actorPrincipalId: "admin" })
          : hooks.fireExtensionDataTeardown(packageName))).rejects.toBeInstanceOf(guard.ExtensionLockLost);
        expect(cut).toBeDefined();
        expect(drop).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        globalThis.__cinatraExecutionEnvironmentService = saved;
      }
    });

    it("stops before dispatching matching", async () => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const skills = await import("@cinatra-ai/skills");
      const write = vi.mocked((await import("@/lib/background-jobs")).enqueueBackgroundJob);
      write.mockClear();
      const check = guard.assertExtensionLifecycleLockHeld;
      const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
        await disconnect();
        await check();
      });
      try {
        await expect((await lock())(() => skills.enqueueInlineForAgent("@x7108/dispatch")))
          .rejects.toBeInstanceOf(guard.ExtensionLockLost);
        expect(write).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        vi.restoreAllMocks();
      }
    });

    it("migrates nothing when the lock is lost while the runner waits for its own", async () => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const { applyExtensionMigrationsFromStore } = await import("@/lib/extension-migration-host");
      const { CORE_MIGRATION_LOCK_KEY, extensionMigrationNamespace } = await import("@cinatra-ai/migrations");
      const { extensionDatabaseRoleName } = await import("@cinatra-ai/sdk-extensions/manifest");
      const packageName = "@x7108/migrate-" + randomUUID().slice(0, 8);
      const role = extensionDatabaseRoleName(packageName);
      const name = extensionMigrationNamespace(packageName) + "0001_fixture";
      const storeDir = await mkdtemp(path.join(work, "host-"));
      await mkdir(path.join(storeDir, "migrations"));
      await writeFile(path.join(storeDir, "package.json"), JSON.stringify({ name: packageName, cinatra: { migrationsDir: "migrations" } }));
      await writeFile(path.join(storeDir, "migrations", name + ".mjs"),
        // Divides by zero unless its own transaction is tied to the lock.
        `export function up(pgm) { pgm.sql("SELECT 1 / count(*) FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND mode = 'ShareLock'"); }`);
      const apply = () => applyExtensionMigrationsFromStore({ storeDir, packageName, schema });
      const marked = async () => {
        const { rows: [{ found }] } = await db.query("SELECT to_regclass($1) AS found", [`"${schema}".pgmigrations`]);
        return found ? (await db.query(`SELECT 1 FROM "${schema}".pgmigrations WHERE name = $1`, [name])).rowCount : 0;
      };
      try {
        await db.query("SELECT pg_advisory_lock(hashtext($1))", [CORE_MIGRATION_LOCK_KEY]);
        const lost = expect((await lock())(apply)).rejects.toBeInstanceOf(guard.ExtensionLockLost);
        try {
          await vi.waitFor(async () => expect((await db.query(`SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT pg_advisory_lock(hashtext%'`)).rowCount).toBe(1), 20_000);
          await disconnect();
        } finally {
          await db.query("SELECT pg_advisory_unlock(hashtext($1))", [CORE_MIGRATION_LOCK_KEY]);
        }
        await lost;
        expect(await marked()).toBe(0);
        await (await lock())(apply);
        expect(await marked()).toBe(1);
      } finally {
        await db.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
        await db.query(`DROP ROLE IF EXISTS "${role}"`);
      }
    });

    it.each(["is lost", "is taken"])("finishes the undo of a failed batch at the next start when the lock %s during it", async (how) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps, sweepStaleInstallBatches } =
        await import("@/lib/extension-install-batch");
      const dep = await publish("@x7108/undo-dep");
      const { packageName } = await publish("@x7108/undo-root", [dep.packageName]);
      const deps = await makeDefaultInstallBatchSagaDeps();
      const { installMember } = deps;
      deps.installMember = async (member, who) => {
        await installMember(member, who);
        if (member.packageName === packageName) throw new Error("activation failed");
      };
      deps.uninstallMemberRowScoped = how === "is taken" ? async () => {
        throw Object.assign(new Error("busy"), { code: "EXTENSION_CHANGE_IN_PROGRESS" });
      } : async () => (await lock())(async () => {
        await disconnect();
        await guard.assertExtensionLifecycleLockHeld();
      });
      await expect(installExtensionWithDependencies({ packageName, version: "1.0.0", actor }, deps))
        .rejects.toMatchObject({ code: "EXTENSION_LOCK_LOST" });
      expect(await ledger(packageName)).toMatchObject({ phase: "installing", members: [{ status: "installed" }, { status: "failed" }] });
      expect(await rows(dep.packageName)).toHaveLength(1);
      expect(await rows(packageName)).toHaveLength(1);
      await sweepStaleInstallBatches({ olderThanMs: 0 });
      expect(await rows(dep.packageName)).toEqual([]);
      expect(await rows(packageName)).toEqual([]);
      expect(await ledger(packageName)).toMatchObject({ phase: "compensated", members: [{ status: "compensated" }, { status: "failed" }] });
    });

    it("stops run teardown after the backend disappears between jobs", async () => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const { createExecutionRunTeardownParticipant } = await import("@/lib/execution/execution-run-teardown");
      const terminateJobsForRun = vi.fn(async () => {
        const pid = await waitForLock(db, true);
        expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
        return 1;
      });
      const teardown = createExecutionRunTeardownParticipant({ terminateJobsForRun });
      await expect((await lock())(async () => teardown({
        packageName: "@x7108/runs", runIds: ["first", "second"], runIdsTruncated: false,
      }))).rejects.toBeInstanceOf(guard.ExtensionLockLost);
      expect(terminateJobsForRun).toHaveBeenCalledOnce();
    });

    const writes = [
      ["install", "installed_extension", 1],
      ["retire all scopes", "artifact_type_claims", 1],
      ["retire claims", "artifact_type_claims", 1],
      ["compensate claims", "artifact_type_claims", 2],
      ["reactivate claims", "artifact_type_claims", 1],
      ["archive", "installed_extension", 2],
      ["restore", "installed_extension", 2],
      ["archive audit", "extension_lifecycle_audit", 3],
      ["reanchor", "installed_extension", 1],
      ["source", "installed_extension", 1],
      ["dependencies", "extension_dependency_edge", 1],
      ["uninstall", "installed_extension", 1],
      ["scoped compensation", "installed_extension", 1],
      ["begin op", "extension_install_ops", 1],
      ["advance op", "extension_install_ops", 1],
      ["finalize op", "extension_install_ops", 1],
      ["begin batch", "extension_install_batches", 1],
      ["batch phase", "extension_install_batches", 1],
      ["batch member", "extension_install_batches", 1],
      ["package assignments", "agent_assigned_skills", 1],
      ["agent assignments", "agent_assigned_skills", 1],
      ["agent matches", "skill_matches", 1],
      ["skill package owners", "skill_package_co_owners", 1],
      ["skill owners", "skill_co_owners", 1],
      ["skill permissions", "extension_access_policy", 1],
      ["reset ports", "extension_host_port_grant", 1],
      ["revoke ports", "extension_host_port_grant", 1],
      ["recreate ports", "extension_host_port_grant", 1],
      ["request ports", "extension_host_port_grant", 1],
      ["approve ports", "extension_host_port_grant", 1],
      ["restore ports", "extension_host_port_grant", 1],
      ["recreate ownership", "extension_capability_ownership_grant", 1],
      ["reset ownership", "extension_capability_ownership_grant", 1],
      ["request ownership", "extension_capability_ownership_grant", 1],
      ["approve ownership", "extension_capability_ownership_grant", 1],
      ["revoke ownership", "extension_capability_ownership_grant", 1],
      ["restore ownership", "extension_capability_ownership_grant", 1],
      ["create template", "agent_templates", 1],
      ["create shadow", "objects", 2],
      ["update template", "agent_templates", 1],
      ["update shadow", "objects", 2],
      ["update flow", "agent_templates", 1],
      ["version", "agent_versions", 1],
      ["force delete", "agent_versions", 1],
      ["install access", "extension_access_policy", 1],
      ["copied owners", "skill_package_co_owners", 1],
      ["agent access", "extension_access_policy", 1],
      ["ownership update", "agent_templates", 1],
      ["permissions", "extension_co_owners", 1],
      ["delete template", "agent_templates", 2],
      ["delete shadow", "objects", 3],
      ["purge", "agent_templates", 1],
      ["purge shadow", "objects", 2],
      ["revoke admissions", "metadata", 1],
      ["settings", "metadata", 1],
      ["secrets", "metadata", 2],
      ["fixtures", "metadata", 3],
    ] as const;

    it.each(writes)("stops before %s", async (write, table, boundary) => {
      await exercise(write, table, boundary, false);
      await exercise(write, table, boundary, true);
    });

    // One row for each kind of transaction that writes under the lock.
    it.each([
      ["install", "installed_extension"],
      ["archive", "installed_extension"],
      ["source", "installed_extension"],
      ["dependencies", "extension_dependency_edge"],
      ["reanchor", "installed_extension"],
      ["side by side", "installed_extension"],
      ["finalize op", "extension_install_ops"],
      ["agent access", "extension_access_policy"],
      ["update flow", "agent_templates"],
      ["delete template", "agent_templates"],
      ["force delete", "agent_versions"],
      ["purge", "agent_templates"],
    ])("holds the next server back until the open transaction of %s ends", async (write, table) => {
      await exercise(write, table, 1, "open");
    });

    async function exercise(write: string, table: string, boundary: number, lose: boolean | "open") {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const ops = await import("@/lib/extension-install-ops");
      const batches = await import("@/lib/extension-install-batch-ops");
      const ports = await import("@/lib/extension-host-port-grants");
      const ownership = await import("@/lib/extension-capability-ownership-grants");
      const agents = await import("@cinatra-ai/agents/store");
      const { fireExtensionDataTeardown } = await import("@cinatra-ai/extensions");
      const packageName = "@x7108/" + randomUUID();
      const id = randomUUID();
      const scope = { packageName, orgId };
      let run: () => Promise<unknown>;
      let partialClaim: unknown;
      let activate: { mock: { calls: unknown[] } } | undefined;
      if (table === "agent_assigned_skills") {
        await db.query(`INSERT INTO "${schema}".agent_assigned_skills
          (agent_package_name, skill_id, scope_kind, scope_id, position, created_by)
          VALUES ($1, $2, 'organization', $3, 0, 'admin')`,
          write === "package assignments" ? [id, packageName, orgId] : [packageName, id, orgId]);
      }
      if (write === "install access") {
        const { writeExtensionInstallAccessAtomic } = await import("@cinatra-ai/extensions/permissions-store");
        run = () => writeExtensionInstallAccessAtomic({
          resourceKind: "artifact", resourceId: packageName, installedByUserId: "admin",
          policy: {} as never, coOwners: [],
        });
      } else if (write === "copied owners") {
        await db.query(`INSERT INTO "${schema}".skill_packages (id, payload) VALUES ($1, '{}')`, [packageName]);
        const { syncLegacyCoOwnersFromCanonical } = await import("@cinatra-ai/extensions/permissions-store");
        await db.query(`INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
          VALUES ('skill_package', $1, 'user', 'admin')`, [packageName]);
        run = () => syncLegacyCoOwnersFromCanonical({
          resourceKind: "skill_package", resourceId: packageName,
          legacyTable: "skill_package_co_owners", legacyIdColumn: "package_id",
        });
      } else if (write === "package assignments") {
        const { deleteAssignedSkillsForSkillIds } = await import("@/lib/agent-assigned-skills-store");
        run = () => deleteAssignedSkillsForSkillIds([packageName]);
      } else if (write === "agent assignments") {
        const { deleteAssignedSkillsForAgentPackage } = await import("@/lib/agent-assigned-skills-store");
        run = () => deleteAssignedSkillsForAgentPackage(packageName);
      } else if (write === "agent matches") {
        const { cleanupForAgent } = await import("@cinatra-ai/skills");
        await db.query(`INSERT INTO "${schema}".skill_matches
          (agent_id, skill_id, source, matched, evaluator_version, agent_input_hash, skill_input_hash, status, evaluated_at, job_started_at)
          VALUES ($1, $2, 'manual', true, '1', 'a', 's', 'ok', now(), now())`, [packageName, id]);
        run = () => cleanupForAgent(packageName);
      } else if (write.startsWith("skill ")) {
        const skills = await import("@cinatra-ai/skills/skill-packages");
        if (write === "skill package owners") {
          await db.query(`INSERT INTO "${schema}".skill_packages (id, payload) VALUES ($1, '{}')`, [packageName]);
          await db.query(`INSERT INTO "${schema}".skill_package_co_owners (package_id, user_id, granted_by)
            VALUES ($1, 'user', 'admin')`, [packageName]);
        } else {
          await db.query(`INSERT INTO "${schema}".skills (id, payload) VALUES ($1, $2)`, [id, JSON.stringify({ packageId: packageName })]);
          await db.query(write === "skill owners"
            ? `INSERT INTO "${schema}".skill_co_owners (skill_id, user_id, granted_by) VALUES ($1, 'user', 'admin')`
            : `INSERT INTO "${schema}".extension_access_policy (resource_kind, resource_id, policy) VALUES ('skill', $1, '{}')`, [id]);
        }
        run = write === "skill package owners" ? () => skills.removeAllSkillPackageCoOwners(packageName)
          : write === "skill owners" ? () => skills.removeAllSkillCoOwnersForPackage(packageName)
          : () => skills.removeAllPolymorphicSkillPermissionsForPackage(packageName);
      } else if (table === "extension_install_ops") {
        const op = { ...scope, installOpId: randomUUID(), digest: "a".repeat(64) };
        if (write !== "begin op") await ops.beginInstallOp(op);
        run = write === "begin op" ? () => ops.beginInstallOp(op)
          : write === "advance op" ? () => ops.advanceInstallOpPhase({ installOpId: op.installOpId, phase: "granted" })
          : () => ops.finalizeInstallOp(op.installOpId);
      } else if (table === "extension_install_batches") {
        const batchId = randomUUID();
        const batch = { batchId, rootPackage: packageName, orgId, members: [
          { packageName, version: "1.0.0", typeId: "artifact", status: "planned" as const, preState: { present: false } },
        ] };
        if (write !== "begin batch") await batches.beginInstallBatch(batch);
        run = write === "begin batch" ? () => batches.beginInstallBatch(batch)
          : write === "batch phase" ? () => batches.setInstallBatchPhase(batchId, "installing")
          : () => batches.updateInstallBatchMember(batchId, packageName, { status: "installed" });
      } else if (table === "extension_host_port_grant") {
        const request = { ...scope, requestedPorts: [] };
        if (write === "reset ports") {
          await ports.restoreGrant({ ...scope, status: "revoked", approvedPorts: [], approvedBy: null, requestedPortsHash: "old" });
        } else if (write !== "request ports" && write !== "recreate ports") await ports.recordRequestedGrant(request);
        run = write === "revoke ports" ? () => ports.revokeGrant(scope)
          : write === "request ports" || write === "reset ports" ? () => ports.recordRequestedGrant(request)
          : write === "approve ports" ? () => ports.approveGrant({ ...request, approvedBy: "admin", approvedPorts: [] })
          : () => ports.restoreGrant({ ...scope, status: "revoked", approvedPorts: [], approvedBy: null, requestedPortsHash: "old" });
      } else if (table === "extension_capability_ownership_grant") {
        const request = { ...scope, tokenConfigKey: "token" };
        if (write === "reset ownership") {
          await ownership.restoreOwnershipGrant({ ...request, status: "revoked", manifestBindingHash: "old", approvedBy: null });
        } else if (write !== "request ownership" && write !== "recreate ownership") await ownership.recordRequestedOwnershipGrant(request);
        run = write === "request ownership" || write === "reset ownership" ? () => ownership.recordRequestedOwnershipGrant(request)
          : write === "approve ownership" ? () => ownership.approveOwnershipGrant({ ...request, approvedBy: "admin", tokenConfigKeyBasis: "token" })
          : write === "revoke ownership" ? () => ownership.revokeOwnershipGrant(request)
          : () => ownership.restoreOwnershipGrant({ ...request, status: "revoked", manifestBindingHash: "old", approvedBy: null });
      } else if (table === "metadata") {
        const { writeMetadataValueToDatabase } = await import("@/lib/database");
        if (write === "revoke admissions") {
          const admissions = await import("@/lib/delegated-chat-admission-store");
          expect(await admissions.admitDelegatedChatDeclaration({
            ownerPackage: packageName, resolvedVersion: "1.0.0", primitiveName: "read", declaredClass: "read",
          })).toBe(true);
          run = () => admissions.revokeDelegatedChatAdmissionsForPackage(packageName);
        } else {
          const prefix = write === "settings" ? "ext" : write === "secrets" ? "ext-secret" : "ext-fixture-prov";
          writeMetadataValueToDatabase(`connector_config:${prefix}:${packageName}:org:key`, "present");
          run = () => fireExtensionDataTeardown(packageName);
        }
      } else if (table === "artifact_type_claims" || table === "extension_dependency_edge" || table === "installed_extension" || table === "extension_lifecycle_audit") {
        const ref = write === "install" ? await publish(packageName) : await install(packageName);
        const [row] = await rows(packageName);
        const claims = await import("@/lib/objects/artifact-claim-store");
        const activateClaim = () => {
          const claimId = claims.reserveArtifactTypeClaim({
            scope: write === "retire all scopes" ? `org:${orgId}` : row.organization_id ? `org:${row.organization_id}` : "platform",
            extensionPackage: packageName, extensionVersion: ref.version, installId: row.id,
            objectTypeId: packageName + ":item", claimKind: "dedicated", actor: "system",
          });
          claims.activateArtifactTypeClaim({ claimId, actor: "system" });
          partialClaim = claims.readArtifactTypeClaimById(claimId);
        };
        if (write === "retire all scopes" || write === "retire claims") activateClaim();
        if (write === "restore" || write === "compensate claims" || write === "reactivate claims") {
          await registry.archive("artifact", ref, actor);
          const anchor = await import("@/lib/objects/artifact-claim-install-anchor");
          vi.spyOn(await import("@/lib/extension-artifact-bridge-rescan"), "rescanArtifactBridgeFromStore")
            .mockResolvedValue({ registered: [packageName], registeredRecords: [{ packageName, storeDir: work }], skippedNotActive: [] });
          vi.spyOn(anchor, "readInstallAnchorManifestClaims").mockResolvedValue([]);
          activate = vi.spyOn(anchor, "runInstallAnchorClaimActivation").mockImplementation(() => {
            if (write !== "restore") activateClaim();
            return write === "compensate claims"
              ? { outcome: "failed", reason: "test", conflict: false }
              : { outcome: "activated", activatedClaims: 1, replayedOperationIds: [] };
          });
        }
        if (write === "side by side") {
          await db.query(`UPDATE "${schema}".installed_extension SET is_default = false WHERE id = $1`, [row.id]);
          await db.query(`INSERT INTO "${schema}".installed_extension
            SELECT (jsonb_populate_record(t, jsonb_build_object('id', $2::text, 'is_default', true, 'version', '2.0.0'))).*
            FROM "${schema}".installed_extension t WHERE id = $1`, [row.id, randomUUID()]);
        }
        const opts = { actor: { source: "ui" }, reason: "lock test" };
        run = write === "install" ? () => registry.install("artifact", ref, actor)
          : write === "retire all scopes" ? async () => (await import("@cinatra-ai/extensions")).fireExtensionArtifactClaimArchivalAllScopes({
            packageName, extensionVersion: ref.version,
          })
          : (write === "restore" || write === "reactivate claims" || write === "compensate claims") ? () => registry.restore("artifact", ref, actor)
          : write === "reanchor" ? () => lifecycle.reanchorInstallRow({
            rowId: row.id, resourceKind: "artifact", policy: {},
            destination: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null },
          })
          : write === "source" ? () => lifecycle.sourceSwitchExtension(row.id, { ...row.source, version: "1.0.1" }, { ...opts, version: "1.0.1" })
          : write === "dependencies" ? () => lifecycle.recordExtensionDependencies(row.id, [{
            packageName: packageName + "-child", edgeType: "runtime", kind: "artifact", requirement: "optional",
            versionConstraint: { kind: "exact", version: "1.0.0" },
          }], opts)
          : write === "uninstall" ? () => lifecycle.transitionExtensionLifecycle(row.id, "uninstall", opts)
          : write === "side by side" ? () => lifecycle.deleteSideBySideVersionRow(row.id)
          : write === "scoped compensation" ? () => lifecycle.deleteScopedCanonicalRow(row.id)
          : () => registry.archive("artifact", ref, actor);
      } else {
        const template = { id, ...scope, name: packageName, sourceNl: "", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] } };
        if (!write.startsWith("create")) await agents.createAgentTemplate(template);
        if (write.startsWith("force delete")) {
          await agents.createAgentVersion({ id: randomUUID(), templateId: id, snapshot: {}, contentHash: "old" });
        }
        if (write === "permissions") {
          await db.query(`INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
            VALUES ('agent_template', $1, 'user', 'admin')`, [id]);
        }
        run = write.startsWith("create") ? () => agents.createAgentTemplate(template)
          : write.startsWith("force delete") ? async () => (await import("@cinatra-ai/agents")).removeReferencingRunRows(id)
          : write === "agent access" ? () => agents.writeAgentTemplateAccessPolicy(id, {} as never, schema)
          : write === "ownership update" ? () => agents.updateAgentTemplate(id, { ownerLevel: "user", ownerId: "other" })
          : write === "update flow" ? () => agents.updateAgentTemplate(id, { name: "changed", recordSeededFlowDigest: true })
          : write.startsWith("update") ? () => agents.updateAgentTemplate(id, { name: "changed" })
          : write.startsWith("purge") ? () => agents.purgeAgentTemplateAtomic(packageName)
          : write === "version" ? () => agents.createAgentVersion({ id: randomUUID(), templateId: id, snapshot: {}, contentHash: "new" })
          : () => agents.deleteAgentTemplate(id);
      }

      const snapshot = async () => (await db.query(
        `SELECT to_jsonb(t) AS value FROM "${schema}"."${table}" t
         WHERE strpos(to_jsonb(t)::text, $1) > 0 OR strpos(to_jsonb(t)::text, $2) > 0 ORDER BY 1`,
        [packageName, id],
      )).rows;
      const initial = await snapshot();
      if (!lose) {
        try {
          const result = (await lock())(run);
          if (write === "compensate claims") {
            await expect(result).rejects.toThrow(/reactivation failed/);
            expect(partialClaim).toMatchObject({ status: "active" });
            expect(await snapshot()).toMatchObject([{ value: { status: "retired" } }]);
          } else await result;
          expect(await snapshot()).not.toEqual(initial);
        } finally {
          vi.restoreAllMocks();
        }
        return;
      }
      let before = initial;
      const check = guard.assertExtensionLifecycleLockHeld;
      const insert = lifecycle.installExtensionManifest;
      let calls = 0;
      const terminate = async () => {
        if (write === "compensate claims") {
          before = await snapshot();
          expect(before).toMatchObject([{ value: { status: "active" } }]);
        }
        const pid = await waitForLock(db, true);
        expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
      };
      const bind = guard.bindToExtensionLifecycleLock;
      if (lose === "open") {
        const next = (ms: number) => guard.withDatabaseLock(Date.now() + ms, new Error("still open"), async () => true);
        const tie = vi.spyOn(guard, "bindToExtensionLifecycleLock").mockImplementationOnce(async (tx) => {
          await bind(tx);
          await terminate();
          await expect(next(2500)).rejects.toThrow("still open");
        });
        try {
          await expect((await lock())(run)).rejects.toBeInstanceOf(guard.ExtensionLockLost);
          expect(tie).toHaveBeenCalled();
          expect(await snapshot()).not.toEqual(initial);
          await expect(next(10_000)).resolves.toBe(true);
        } finally {
          vi.restoreAllMocks();
        }
        return;
      }
      vi.spyOn(guard, "bindToExtensionLifecycleLock").mockImplementation(async (tx) => {
        if (write !== "install" && ++calls === boundary) await terminate();
        await bind(tx);
      });
      const spy = write === "install"
        ? vi.spyOn(lifecycle, "installExtensionManifest").mockImplementation(async (...args) => {
          calls++;
          await terminate();
          return insert(...args);
        })
        : vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
          if (++calls === boundary) await terminate();
          await check();
        });
      try {
        await expect((await lock())(run)).rejects.toBeInstanceOf(guard.ExtensionLockLost);
        expect(calls).toBeGreaterThanOrEqual(boundary);
        if (write === "reactivate claims") expect(activate!.mock.calls).toEqual([]);
        expect(await snapshot()).toEqual(before);
      } finally {
        spy.mockRestore();
        vi.restoreAllMocks();
      }
    }

    it.each([
      ["materialize", "published tarball", 1], ["materialize", "publish", 2], ["failed publish", "discard tarball", 3],
      ["repair", "remove invalid digest", 1], ["repair", "remove invalid tarball", 2],
      ["mount", "swap", 1], ["rollback", "swap back", 1], ["purge", "remove mount", 1], ["uninstall", "remove mount", 1],
      ["current", "publish", 1], ["restore", "swap back", 1], ["restore", "remove quarantine", 2], ["gc", "remove digest", 1],
      ["hot update", "move to quarantine", 1],
    ] as const)("stops %s before %s", async (op, _write, boundary) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const mount = await import("@cinatra-ai/agents/materialize-agent-package");
      const removal = await import("@cinatra-ai/agents/extension-handler-rollback");
      const { resolveAgentRuntimeMountDir } = await import("@cinatra-ai/agents/agent-runtime-mount");
      const { promoteCurrent } = await import("@/lib/extension-store-io");
      const { restoreQuarantined } = await import("@/lib/extension-runtime-activate");
      const { makeDefaultInstallPipelineDeps } = await import("@/lib/extension-install-pipeline-deps");
      const root = resolveAgentRuntimeMountDir();
      const slug = randomUUID();
      const packageName = "@x7108/" + slug;
      const targetDir = path.join(root, "x7108", slug);
      const priorDirBackup = path.join(root, slug, "backup");
      const source = path.join(root, "source-" + slug);
      await mkdir(path.join(source, "cinatra"), { recursive: true });
      await writeFile(path.join(source, "cinatra/oas.json"), "{}");
      await mkdir(targetDir, { recursive: true });
      await writeFile(path.join(targetDir, "old"), "old");
      if (op === "rollback" || op === "restore") {
        await mkdir(priorDirBackup, { recursive: true });
        await writeFile(path.join(priorDirBackup, "prior"), "prior");
      }
      if (op === "restore") await writeFile(priorDirBackup + ".tgz", "prior");
      if (op === "gc") await writeFile(targetDir + ".tgz", "old");
      const materialized = { materialized: true as const, targetDir, priorDirBackup, wasReinstall: true };
      const { materializePackageToStore } = await import("@/lib/extension-package-store");
      const storeRoot = path.join(root, "store-" + slug);
      const ref = await publish(packageName);
      const bytes = tarballs.get(`${packageName}/-/${slug}-1.0.0.tgz`)!;
      const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
      const input = { ...ref, storeRoot, expectedIntegrity: integrity };
      const deps = { fetchTarball: async () => ({ bytes, integrity }) };
      if (op === "repair") {
        const prior = await materializePackageToStore(input, deps);
        await writeFile(path.join(prior.storeDir, "package.json"), "{}");
      }
      if (op === "failed publish") {
        vi.spyOn(await import("@/lib/fs-safety"), "atomicReplaceDir").mockRejectedValueOnce(new Error("publish"));
      }
      if (op === "hot update") {
        await writeFile(targetDir + ".tgz", "old");
        vi.spyOn(await import("@/lib/extension-store-io"), "discoverStoreRecordsV2").mockResolvedValueOnce([
          { packageName, storeDir: targetDir, digest: "old" } as never,
        ]);
        // It runs beside the update and asks for the lock too, which would move the boundary.
        vi.spyOn(await import("@/lib/delegated-chat-admission-store"), "revokeDelegatedChatAdmissionsForPackage")
          .mockResolvedValue(true);
      }
      vi.stubEnv("TMPDIR", root);
      // The private staging folders of the operation are not part of the state.
      const snapshot = async () => {
        const files = (await readdir(root, { recursive: true, withFileTypes: true }))
          .map((entry) => ({ entry, file: path.join(entry.parentPath, entry.name) }))
          .filter(({ file }) => !/\/(\.staging|\.tmp-|\.current\.tmp-)/.test(file));
        return (await Promise.all(files.map(async ({ entry, file }) =>
          file + (entry.isFile() ? " " + createHash("sha256").update(await readFile(file)).digest("hex") : "")))).sort();
      };
      const check = guard.assertExtensionLifecycleLockHeld;
      let calls = 0;
      let before: string[] | undefined;
      const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
        if (++calls === boundary) {
          before = await snapshot();
          const pid = await waitForLock(db, true);
          expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
        }
        await check();
      });
      try {
        await expect((await lock())(async () => {
          switch (op) {
            case "hot update": return (await import("@/lib/extension-runtime-activate")).hotUpdateWithDurableRollback(
              packageName, orgId, source, { restoreDurableAnchor: vi.fn(), discardNewStoreDir: vi.fn() },
              { storeRoot, priorDigest: "other" },
            );
            case "failed publish":
            case "repair":
            case "materialize": return materializePackageToStore(input, deps);
            case "mount": return mount.materializeAgentPackageToDisk({ agentInstallDir: root, extractedTempDir: source, packageName });
            case "rollback": return mount.rollbackMaterialize(materialized);
            case "purge": return removal.strictPurgeExtensionDir(packageName, { reload: false });
            case "uninstall": return removal.rmDirForRolledBackInstall(packageName);
            case "current": return promoteCurrent(root, "artifact", packageName, "a".repeat(64));
            case "restore": return restoreQuarantined([{ originalDir: targetDir, quarantineDir: priorDirBackup }]);
            case "gc": return (await makeDefaultInstallPipelineDeps()).gcStoreDir!(targetDir);
          }
        })).rejects.toBeInstanceOf(guard.ExtensionLockLost);
        expect(calls).toBeGreaterThanOrEqual(boundary);
        expect(await snapshot()).toEqual(before);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        spy.mockRestore();
      }
    });
  });
}
