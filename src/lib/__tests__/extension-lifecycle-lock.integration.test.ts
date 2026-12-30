import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect as connectSocket, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import * as tar from "tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { lockHolder, withLockChild, type Job } from "@/lib/test-support/extension-lock-child";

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
    if (task.action === "install with few connections") {
      process.env.SUPABASE_DB_URL = task.url;
      await import("@/lib/extensions");
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const result = await installExtensionWithDependencies({ packageName: task.pkg, version: "1.0.0", actor })
        .catch((error: unknown) => error);
      expect(result).toMatchObject({ message: expect.stringContaining("too many connections") });
      // Before the batch exists there is nothing to undo; afterwards the batch reports its undo.
      if (task.started) expect(result).toMatchObject({ compensationFailures: [] });
      else expect(result).not.toHaveProperty("compensationFailures");
      return pause();
    }
    const db = new Client({ connectionString });
    await db.connect();
    // One turn: at each step the same transaction has the lock.
    const turns = new Set<string | undefined>();
    const checkTurn = async () => { turns.add(await lockHolder(db)); };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const checkTurnAt = (steps: any, ...names: string[]) => names.forEach((name) => {
      const step = steps[name];
      vi.spyOn(steps, name).mockImplementation(async (...args: unknown[]) => {
        await checkTurn();
        try {
          return await step(...args);
        } finally {
          await checkTurn();
        }
      });
    });
    const expectOneTurn = async () => {
      await db.end();
      expect([...turns]).toEqual([expect.any(String)]);
    };
    if (task.action === "hold") {
      await (await lock())(async () => {
        await checkTurn();
        await pause();
        await checkTurn();
      });
      return expectOneTurn();
    }
    const { action, pkg } = task;
    const { extensionRegistry } = await import("@/lib/extensions");
    if (action !== "archive") {
      const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } =
        await import("@/lib/extension-install-batch");
      const deps = await makeDefaultInstallBatchSagaDeps();
      checkTurnAt(deps, "plan", "installMember", "uninstallMemberRowScoped");
      checkTurnAt(deps.ledger, "begin", "updateMember", "setPhase");
      if (action === "batch between packages") {
        const { withPackageInstallLock } = deps;
        deps.withPackageInstallLock = async (name, run) => {
          if (name === pkg) await pause();
          return withPackageInstallLock(name, run);
        };
      } else if (action === "batch before its end") {
        const { setPhase } = deps.ledger;
        deps.ledger.setPhase = async (id, next) => {
          if (next === "finalized") await pause();
          return setPhase(id, next);
        };
      } else {
        const { installMember, uninstallMemberRowScoped } = deps;
        deps.installMember = async (member, who) => {
          if (member.packageName === pkg) throw new Error("activation failed");
          return installMember(member, who);
        };
        // The next thing the undo does is to ask for the lock itself.
        deps.uninstallMemberRowScoped = async (member, who) => {
          await pause();
          return uninstallMemberRowScoped(member, who);
        };
      }
      const pending = installExtensionWithDependencies({ packageName: pkg, version: "1.0.0", actor }, deps);
      if (action === "batch before its undo") {
        const error = await pending.catch((reason: unknown) => reason);
        expect(error).toMatchObject({ message: expect.stringContaining("activation failed"), compensationFailures: [] });
        expect(error).toHaveProperty("compensated", expect.arrayContaining([pkg.replace("-root", "-extra")]));
      } else expect((await pending).installed).toContainEqual({ packageName: pkg, version: "1.0.0" });
    } else {
      const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const transition = lifecycle.transitionExtensionLifecycle;
      checkTurnAt(
        await import("@cinatra-ai/extensions/canonical-store"), "readInstalledExtensionsByPackageName", "listInstalledExtensions",
      );
      // The last write. The package does not export this module.
      checkTurnAt(await import("../../../packages/extensions/src/dashboard-lifecycle-hook"), "fireExtensionDashboardLifecycle");
      vi.spyOn(lifecycle, "transitionExtensionLifecycle").mockImplementationOnce(async (...args) => {
        await pause();
        return transition(...args);
      });
      const ref = { packageName: pkg, version: "1.0.0", registryUrl: process.env.CINATRA_AGENT_REGISTRY_URL! };
      await extensionRegistry.archive("artifact", ref, actor);
    }
    await expectOneTurn();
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
        const turn = await lockHolder(db);
        expect(turn).toBeTruthy();
        await expect(withLock(async () => false, 500)).rejects.toMatchObject({ code: "EXTENSION_CHANGE_IN_PROGRESS" });
        expect(await lockHolder(db)).toBe(turn);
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
    let ended = false;
    const holder = withLock(async () => { entered.resolve(); await finish.promise; ended = true; return "done"; });
    await entered.promise;
    // Postgres would hold back a waiter that starts too early, so its first connection counts, not its work.
    const connect = vi.spyOn(Client.prototype, "connect");
    const impatient = withLock(async () => false, 100);
    const last = withLock(async () => ended);
    let connections = 0;
    try {
      await expect(impatient).rejects.toMatchObject(busy);
      await sleep(100);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      expect(await holder).toBe("done");
      expect(await last).toBe(true);
      connections = connect.mock.calls.length;
      connect.mockRestore();
    }
    expect(connections).toBeGreaterThan(0);
  });

  // A transaction pooler with one database connection: who comes second waits until the first has gone.
  it.skipIf(!hasDb)("starts nothing when the database gives only one connection at a time", async () => {
    const withLock = await lock();
    const target = new URL(connectionString!);
    const waiting: Socket[] = [];
    let current: Socket | undefined;
    const next = () => {
      current = waiting.shift();
      if (!current) return;
      const client = current;
      const backend = connectSocket(Number(target.port || 5432), target.hostname);
      client.pipe(backend).pipe(client);
      backend.on("error", () => client.destroy());
      client.on("close", () => { backend.destroy(); next(); });
    };
    const pooler = createTcpServer((socket) => {
      socket.on("error", () => {});
      waiting.push(socket);
      socket.on("close", () => { if (waiting.includes(socket)) waiting.splice(waiting.indexOf(socket), 1); });
      if (!current) next();
    });
    pooler.listen(0, "localhost");
    await once(pooler, "listening");
    const single = new URL(target);
    single.hostname = "localhost";
    single.port = String((pooler.address() as AddressInfo).port);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const change = vi.fn(async () => {});
    try {
      process.env.SUPABASE_DB_URL = single.href;
      await expect(withLock(change, 10_000)).rejects.toMatchObject({
        code: "EXTENSION_CHANGE_NEEDS_SECOND_CONNECTION",
        message: "The change could not start: the database gives this server only one connection at a time.",
      });
      expect(log).toHaveBeenCalledOnce();
    } finally {
      process.env.SUPABASE_DB_URL = connectionString;
      log.mockRestore();
      pooler.close();
    }
    expect(change).not.toHaveBeenCalled();
    // The refusal gave the lock back.
    await expect(withLock(async () => true, 4000)).resolves.toBe(true);
  });

  it.skipIf(!hasDb)("starts nothing when the lock's connection breaks silently while the second one is tried", async () => {
    const withLock = await lock();
    const target = new URL(connectionString!);
    const clients: Socket[] = [];
    let connections = 0;
    const relay = createTcpServer((client) => {
      connections += 1;
      client.on("error", () => {});
      clients.push(client);
      const backend = connectSocket(Number(target.port || 5432), target.hostname);
      backend.on("error", () => {});
      client.pipe(backend);
      if (connections === 1) {
        // The database loses this connection and gives the lock back; its client hears nothing.
        backend.on("data", (chunk) => client.write(chunk));
        first = backend;
      } else {
        backend.pipe(client);
        first?.destroy();
      }
    });
    let first: Socket | undefined;
    relay.listen(0, "localhost");
    await once(relay, "listening");
    const url = new URL(target);
    url.hostname = "localhost";
    url.port = String((relay.address() as AddressInfo).port);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const change = vi.fn(async () => {});
    try {
      process.env.SUPABASE_DB_URL = url.href;
      const error = await withLock(change, 60_000).catch((reason: unknown) => reason);
      expect(change).not.toHaveBeenCalled();
      expect(error).toMatchObject({ code: "EXTENSION_CHANGE_CONNECTION_LOST" });
      expect(connections).toBe(2);
    } finally {
      process.env.SUPABASE_DB_URL = connectionString;
      log.mockRestore();
      clients.forEach((client) => client.destroy());
      relay.close();
    }
    await expect(withLock(async () => true, 4000)).resolves.toBe(true);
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

    // A server that starts lists the unfinished steps first and closes them afterwards.
    describe("the step of an installation that a starting server lists as left behind", () => {
      async function listed(packageName: string) {
        const ops = await import("@/lib/extension-install-ops");
        const installOpId = randomUUID();
        await ops.beginInstallOp({ installOpId, packageName, orgId: null });
        await db.query(`UPDATE "${schema}".extension_install_ops SET updated_at = now() - interval '6 minutes'
          WHERE install_op_id = $1`, [installOpId]);
        const op = (await ops.listUnfinalizedInstallOps(5 * 60 * 1000)).find((o) => o.installOpId === installOpId)!;
        expect(op).toMatchObject({ packageName, phase: "materialized" });
        const phase = async () => (await db.query(`SELECT phase FROM "${schema}".extension_install_ops
          WHERE install_op_id = $1`, [installOpId])).rows[0].phase;
        return { ops, op, installOpId, phase };
      }

      it("stays finished when it finishes before it is closed", async () => {
        const { ops, op, installOpId, phase } = await listed("@x7108/step-finished");
        await ops.finalizeInstallOp(installOpId);
        await ops.compensateOrphanInstallOp(op);
        expect(await phase()).toBe("finalized");
        expect(await ops.readInstallOp(op.packageName, null)).toMatchObject({ installOpId, phase: "finalized" });
      });

      it("stays finished when it finishes while it is being closed", async () => {
        const { ops, op, installOpId, phase } = await listed("@x7108/step-finishing");
        const finishing = new Client({ connectionString });
        await finishing.connect();
        try {
          await finishing.query("BEGIN");
          await finishing.query(`UPDATE "${schema}".extension_install_ops SET phase = 'finalized' WHERE install_op_id = $1`, [installOpId]);
          const { rows: [{ pid }] } = await finishing.query("SELECT pg_backend_pid() AS pid");
          const closing = ops.compensateOrphanInstallOp(op);
          // The statement that closes the step waits for the one that finishes it.
          await expect.poll(async () => (await db.query(
            "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount, { timeout: 5000 }).toBe(1);
          await finishing.query("COMMIT");
          await closing;
        } finally {
          await finishing.end();
        }
        expect(await phase()).toBe("finalized");
      });

      it("ends as finished when it still runs and was closed too early", async () => {
        const { ops, op, installOpId, phase } = await listed("@x7108/step-running");
        await ops.compensateOrphanInstallOp(op);
        expect(await phase()).toBe("rolled_back");
        await ops.advanceInstallOpPhase({ installOpId, phase: "granted" });
        await ops.advanceInstallOpPhase({ installOpId, phase: "preflighted" });
        await ops.finalizeInstallOp(installOpId);
        expect(await ops.readInstallOp(op.packageName, null)).toMatchObject({ installOpId, phase: "finalized" });
      });

      it("is closed when it was left behind", async () => {
        const { ops, op, phase } = await listed("@x7108/step-left");
        await ops.compensateOrphanInstallOp(op);
        expect(await phase()).toBe("rolled_back");
        expect((await ops.listUnfinalizedInstallOps()).map((o) => o.packageName)).not.toContain(op.packageName);
      });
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

    /**
     * Starts `start`, lets the other server go on after the first refused attempt, and waits for the
     * result. `start` reads no installation before its turn, and it takes one turn only.
     */
    async function afterRefusal<T>(start: () => Promise<T>, release: () => Promise<void>) {
      const query = Client.prototype.query as (...args: unknown[]) => unknown;
      const spy = vi.spyOn(Client.prototype, "query");
      // How many statements were sent when the database answered that the turn is ours.
      let sentBeforeTurn = -1;
      spy.mockImplementation(function (this: Client, ...args: unknown[]) {
        const answer = query.apply(this, args);
        if (String(args[0]).includes("pg_try_advisory_xact_lock")) {
          void (answer as Promise<{ rows: Array<{ granted: boolean }> }>).then(
            ({ rows: [row] }) => { if (row?.granted) sentBeforeTurn = spy.mock.calls.length; },
            () => {},
          );
        }
        return answer;
      } as never);
      const result = start();
      const attempts = () => spy.mock.calls.flatMap(([sql], i) => String(sql).includes("pg_try_advisory_xact_lock") ? [i] : []);
      try {
        const attempt = () => attempts()[0] ?? -1;
        await expect.poll(attempt, { timeout: 10000 }).toBeGreaterThanOrEqual(0);
        const index = attempt();
        expect(await spy.mock.results[index]!.value).toMatchObject({ rows: [{ granted: false }] });
        const { processID } = spy.mock.contexts[index] as unknown as { processID: number };
        expect(processID).toBeGreaterThan(0);
        await expect.poll(async () => (await db.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [processID])).rowCount,
          { interval: 20, timeout: 900 }).toBe(0);
        expect(attempts()).toHaveLength(1);
        await release();
        const value = await result;
        const granted = await Promise.all(attempts().map(async (i) => (await spy.mock.results[i]!.value).rows[0].granted));
        expect(granted.filter(Boolean)).toHaveLength(1);
        // Every statement stands in its order, those between two attempts too.
        expect(sentBeforeTurn).toBeGreaterThan(attempts()[granted.indexOf(true)]!);
        const reads = spy.mock.calls.flatMap(([sql], i) => JSON.stringify(sql).includes("installed_extension") ? [i] : []);
        expect(reads.filter((i) => i < sentBeforeTurn)).toEqual([]);
        expect(reads.length).toBeGreaterThan(0);
        return value;
      } finally {
        spy.mockRestore();
        // After a failed check the other server still has to end.
        await release();
      }
    }

    // This installation needs five connections, the lock's own included. With fewer it fails, at another place each time.
    it.each([
      { limit: 2, started: false }, { limit: 3, started: false }, { limit: 4, started: true },
    ])("an installation with $limit database connections fails and leaves nothing", async ({ limit, started }) => {
      const id = randomUUID();
      const role = `lock_${id.slice(0, 8)}`;
      const extra = await publish(`@x7108/few-extra-${limit}`);
      const root = await publish(`@x7108/few-root-${limit}`, [extra.packageName]);
      const { rows: [{ admin }] } = await db.query("SELECT quote_ident(current_user) AS admin");
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${id}' CONNECTION LIMIT ${limit} IN ROLE ${admin}`);
      try {
        const url = Object.assign(new URL(connectionString!), { username: role, password: id });
        await withLockChild({ action: "install with few connections", pkg: root.packageName, url: url.href, started }, async (release) => {
          expect(await lockHolder(db)).toBeUndefined();
          await release();
        });
      } finally {
        await db.query(`DROP ROLE ${role}`);
      }
      const states = async () => [...await rows(extra.packageName), ...await rows(root.packageName)].map((row) => row.status);
      expect(await states()).toEqual([]);
      const batches = await db.query(`SELECT phase FROM "${schema}".extension_install_batches WHERE root_package = $1`, [root.packageName]);
      expect(batches.rows).toEqual(started ? [{ phase: "compensated" }] : []);
      const steps = await db.query(`SELECT phase FROM "${schema}".extension_install_ops WHERE package_name = ANY($1)`,
        [[extra.packageName, root.packageName]]);
      expect(steps.rows).toEqual([]);
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      await installExtensionWithDependencies({ packageName: root.packageName, version: "1.0.0", actor });
      expect(await states()).toEqual(["active", "active"]);
    });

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

    it.each(["batch between packages", "batch before its end"] as const)(
      "waits for a %s and refuses an update that would break its root", async (action) => {
        const id = randomUUID().slice(0, 8);
        const dep = await install(`@x7108/batch-dep-${id}`);
        // A fresh dependency keeps the batch off the root-only path.
        const extra = await publish(`@x7108/batch-extra-${id}`);
        const root = await publish(`@x7108/batch-root-${id}`, [dep.packageName, extra.packageName]);
        const next = await publish(dep.packageName, [], "2.0.0");

        await withLockChild({ action, pkg: root.packageName }, async (release) => {
          const result = afterRefusal(() => registry.update("artifact", next, actor).catch((error: unknown) => error), release);
          expect(await result).toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS", dependents: [root.packageName] });
        });
        expect(await rows(root.packageName)).toMatchObject([{ status: "active" }]);
        expect(await rows(dep.packageName)).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
      },
    );

    it("waits for the undo of a batch before installing the same package", async () => {
      const extra = await publish("@x7108/undo-extra");
      const root = await publish("@x7108/undo-root", [extra.packageName]);
      let undone: string | undefined;
      await withLockChild({ action: "batch before its undo", pkg: root.packageName }, async (release) => {
        undone = (await rows(extra.packageName))[0]?.id;
        expect(undone).toBeTruthy();
        await afterRefusal(() => registry.install("artifact", extra, actor), release);
      });
      const installed = await rows(extra.packageName);
      expect(installed).toMatchObject([{ status: "active" }]);
      expect(installed[0].id).not.toBe(undone);
      expect(await rows(root.packageName)).toEqual([]);
    });
  });
}
