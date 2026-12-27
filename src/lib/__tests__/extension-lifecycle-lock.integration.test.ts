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

    it("hands the lock to a waiting server while the disconnected archiver unwinds", async () => {
      const { packageName } = await install("@x7108/lost");
      const before = await rows(packageName);
      expect(before).toMatchObject([{ status: "active" }]);
      await withLockChild({ action: "lost", pkg: packageName }, async (release) => {
        const pid = await waitForLock(db, true);
        const withLock = await lock();
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const next = withLock(async () => {
          entered.resolve();
          await finish.promise;
          await registry.archive("artifact", { packageName, version: "1.0.0", registryUrl }, actor);
        }, 5000);
        await waitForLock(db, false);
        const result = await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid]);
        expect(result.rows[0].killed).toBe(true);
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
      const tx = { select: () => ({ from: () => ({ where }) }), update };
      await expect((await lock())(() => write(tx as never, {
        extensionId: "@x7108/dashboards", organizationId: orgId, actor: { userId: "admin" } as never,
      }))).rejects.toBeInstanceOf(guard.ExtensionLockLost);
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

    it.each(["matching", "migration"])("stops before dispatching %s", async (step) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const packageName = "@x7108/dispatch";
      let dispatch: () => Promise<unknown>;
      const run = vi.fn();
      let write: { mockClear(): unknown } = run;
      if (step === "matching") {
        const skills = await import("@cinatra-ai/skills");
        write = vi.mocked((await import("@/lib/background-jobs")).enqueueBackgroundJob);
        dispatch = () => skills.enqueueInlineForAgent(packageName);
      } else {
        const { applyExtensionMigrationsFromStore } = await import("@/lib/extension-migration-host");
        const { extensionMigrationNamespace } = await import("@cinatra-ai/migrations");
        const storeDir = await mkdtemp(path.join(work, "host-"));
        await mkdir(path.join(storeDir, "migrations"));
        await writeFile(path.join(storeDir, "package.json"), JSON.stringify({ name: packageName, cinatra: { migrationsDir: "migrations" } }));
        await writeFile(path.join(storeDir, "migrations", extensionMigrationNamespace(packageName) + "0001_fixture.mjs"), "export function up() {}");
        dispatch = () => applyExtensionMigrationsFromStore({ storeDir, packageName }, { ensureDatabaseObjects: async () => {}, run });
      }
      write.mockClear();
      const check = guard.assertExtensionLifecycleLockHeld;
      const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
        const pid = await waitForLock(db, true);
        expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
        await check();
      });
      try {
        await expect((await lock())(dispatch)).rejects.toBeInstanceOf(guard.ExtensionLockLost);
        expect(write).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        vi.restoreAllMocks();
      }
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

    it.each([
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
      ["dependencies", "installed_extension", 1],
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
    ] as const)("stops before %s", async (write, table, boundary) => {
      const guard = await import("@cinatra-ai/agents/extension-lifecycle-database-lock");
      const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const ops = await import("@/lib/extension-install-ops");
      const batches = await import("@/lib/extension-install-batch-ops");
      const ports = await import("@/lib/extension-host-port-grants");
      const ownership = await import("@/lib/extension-capability-ownership-grants");
      const agents = await import("@cinatra-ai/agents/store");
      const { fireExtensionDataTeardown } = await import("@cinatra-ai/extensions");
      const packageName = "@x7108/" + randomUUID();
      const scope = { packageName, orgId };
      let run: () => Promise<unknown>;
      let activate: { mock: { calls: unknown[] } } | undefined;
      if (write === "install access") {
        const { writeExtensionInstallAccessAtomic } = await import("@cinatra-ai/extensions/permissions-store");
        run = () => writeExtensionInstallAccessAtomic({
          resourceKind: "artifact" as never, resourceId: packageName, installedByUserId: "admin",
          policy: {} as never, coOwners: [],
        });
      } else if (write === "copied owners") {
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
        run = () => cleanupForAgent(packageName);
      } else if (write.startsWith("skill ")) {
        const skills = await import("@cinatra-ai/skills/skill-packages");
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
        for (const prefix of ["ext", "ext-secret", "ext-fixture-prov"]) {
          writeMetadataValueToDatabase(`connector_config:${prefix}:${packageName}:org:key`, "present");
        }
        run = write === "revoke admissions" ? async () => (await import("@/lib/delegated-chat-admission-store")).revokeDelegatedChatAdmissionsForPackage(packageName, { reviewedNotAfter: new Date().toISOString() } as never)
          : () => fireExtensionDataTeardown(packageName);
      } else if (table === "artifact_type_claims" || table === "installed_extension" || table === "extension_lifecycle_audit") {
        const ref = write === "install" ? await publish(packageName) : await install(packageName);
        if (write === "restore" || write === "reactivate claims" || write === "compensate claims") await registry.archive("artifact", ref, actor);
        if (write === "restore" || write === "compensate claims" || write === "reactivate claims") {
          // This package declares no object type, so the store has no claims to bring back.
          const anchor = await import("@/lib/objects/artifact-claim-install-anchor");
          vi.spyOn(await import("@/lib/extension-artifact-bridge-rescan"), "rescanArtifactBridgeFromStore")
            .mockResolvedValue({ registered: [packageName], registeredRecords: [{ packageName, storeDir: work }], skippedNotActive: [] });
          vi.spyOn(anchor, "readInstallAnchorManifestClaims").mockResolvedValue([]);
          activate = vi.spyOn(anchor, "runInstallAnchorClaimActivation").mockReturnValue(write === "restore"
            ? { outcome: "activated", replayedOperationIds: [] } as never
            : { outcome: "failed", reason: "test", conflict: false });
        }
        const [row] = await rows(packageName);
        const opts = { actor: { source: "ui" }, reason: "lock test" };
        run = write === "install" ? () => registry.install("artifact", ref, actor)
          : write === "retire all scopes" ? async () => (await import("@cinatra-ai/extensions")).fireExtensionArtifactClaimArchivalAllScopes({
            packageName, extensionVersion: ref.version,
          })
          : (write === "restore" || write === "reactivate claims" || write === "compensate claims") ? () => registry.restore("artifact", ref, actor)
          : write === "reanchor" ? () => lifecycle.reanchorInstallRow({
            rowId: row.id, resourceKind: "artifact", policy: {},
            destination: { ownerLevel: "platform", ownerId: null, organizationId: null },
          })
          : write === "source" ? () => lifecycle.sourceSwitchExtension(row.id, row.source, opts)
          : write === "dependencies" ? () => lifecycle.recordExtensionDependencies(row.id, [], opts)
          : write === "uninstall" ? () => lifecycle.transitionExtensionLifecycle(row.id, "uninstall", opts)
          : write === "scoped compensation" ? () => lifecycle.deleteScopedCanonicalRow(row.id)
          : () => registry.archive("artifact", ref, actor);
      } else {
        const id = randomUUID();
        const template = { id, ...scope, name: packageName, sourceNl: "", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] } };
        if (!write.startsWith("create")) await agents.createAgentTemplate(template);
        if (write === "force delete") {
          await agents.createAgentVersion({ id: randomUUID(), templateId: id, snapshot: {}, contentHash: "old" });
        }
        if (write === "permissions") {
          await db.query(`INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
            VALUES ('agent_template', $1, 'user', 'admin')`, [id]);
        }
        run = write.startsWith("create") ? () => agents.createAgentTemplate(template)
          : write === "force delete" ? async () => (await import("@cinatra-ai/agents")).removeReferencingRunRows(id)
          : write === "agent access" ? () => agents.writeAgentTemplateAccessPolicy(id, {} as never, schema)
          : write === "ownership update" ? () => agents.updateAgentTemplate(id, { ownerLevel: "user", ownerId: "other" })
          : write.startsWith("update") ? () => agents.updateAgentTemplate(id, { name: "changed" })
          : write.startsWith("purge") ? () => agents.purgeAgentTemplateAtomic(packageName)
          : write === "version" ? () => agents.createAgentVersion({ id: randomUUID(), templateId: id, snapshot: {}, contentHash: "new" })
          : () => agents.deleteAgentTemplate(id);
      }

      // The three run at the same time, so each row looks at its own key.
      const prefix = { settings: "ext", secrets: "ext-secret", fixtures: "ext-fixture-prov" }[write as string];
      const snapshot = async () => (await db.query(`SELECT to_jsonb(t) AS value FROM "${schema}"."${table}" t ORDER BY 1`)).rows
        .filter((row) => !prefix || String(row.value.key).startsWith(`connector_config:${prefix}:${packageName}`));
      let before: unknown;
      const check = guard.assertExtensionLifecycleLockHeld;
      const insert = lifecycle.installExtensionManifest;
      let calls = 0;
      const terminate = async () => {
        before = await snapshot();
        const pid = await waitForLock(db, true);
        expect((await db.query("SELECT pg_terminate_backend($1, 3000) AS killed", [pid])).rows[0].killed).toBe(true);
      };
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
    });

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
      }
      vi.stubEnv("TMPDIR", root);
      // The private staging folders of the operation are not part of the state.
      const snapshot = async () => (await readdir(root, { recursive: true }))
        .filter((file) => !/\/(\.staging|\.tmp-|\.current\.tmp-)/.test("/" + file)).sort();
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
