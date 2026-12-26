import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    if (action === "batch") {
      const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } =
        await import("@/lib/extension-install-batch");
      const deps = await makeDefaultInstallBatchSagaDeps();
      const install = deps.installMember;
      deps.installMember = async (...args) => {
        if (args[0].packageName === pkg) await pause();
        return install(...args);
      };
      const result = await installExtensionWithDependencies({
        packageName: pkg, version: "1.0.0", actor,
      }, deps);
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
      if (action === "lost") expect(outcome).toMatchObject({ message: expect.stringContaining("connection was lost") });
      else expect(outcome).toBeUndefined();
    }
  });
} else {
  const schema = "lock_" + randomUUID().replaceAll("-", "");
  if (hasDb) process.env.SUPABASE_SCHEMA = schema;

  it.skipIf(!hasDb)("releases the session on SIGKILL", async () => {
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

    async function publish(name: string, requires: string[] = [], version = "1.0.0") {
      const root = await mkdtemp(path.join(work, "pack-"));
      const slug = name.split("/")[1]!;
      const manifest = {
        name, version, description: slug, license: "Apache-2.0",
        cinatra: {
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

    it("waits for the dependent's archive before archiving its dependency", async () => {
      const dep = await install("@x7108/archive-dep");
      const root = await install("@x7108/archive-root", [dep.packageName]);
      const archive = () => registry.archive("artifact", dep, actor).catch((error: unknown) => error);
      expect(await archive()).toMatchObject({ code: "ARCHIVE_BREAKS_CLOSURE", dependents: [root.packageName] });

      await withLockChild({ action: "archive", pkg: root.packageName }, async (release) => {
        const result = archive();
        await waitForLock(db, false);
        await release();
        expect(await result).toBeUndefined();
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
        const result = registry.update("artifact", next, actor).catch((error: unknown) => error);
        await waitForLock(db, false);
        await release();
        expect(await result).toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS", dependents: [root.packageName] });
      });
      expect(await rows(root.packageName)).toMatchObject([{ status: "active" }]);
      expect(await rows(dep.packageName)).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
    });

    it("leaves the installed row unchanged when Postgres ends the archive session", async () => {
      const { packageName } = await install("@x7108/lost");
      const before = await rows(packageName);
      expect(before).toMatchObject([{ status: "active" }]);
      await withLockChild({ action: "lost", pkg: packageName }, async (release) => {
        const pid = await waitForLock(db, true);
        const result = await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid]);
        expect(result.rows[0].killed).toBe(true);
        await release();
      });
      expect(await rows(packageName)).toEqual(before);
    });
  });
}
