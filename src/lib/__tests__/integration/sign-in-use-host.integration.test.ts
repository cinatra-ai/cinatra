/**
 * Sign-in removal checks against real account and installation rows.
 *
 * Runs with CINATRA_DB_INTEGRATION_TESTS=1 and a real SUPABASE_DB_URL; skips
 * itself otherwise.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Not under test; the audit writer is a stand-in in this sandbox anyway.
// The lock and the rows are the real ones.
vi.mock("../../../../packages/extensions/src/audit-log", () => ({
  computeDanglingReferences: async () => ({}),
  writeExtensionLifecycleAuditEntry: async () => {},
  writeExtensionLifecycleTransitionAudit: async () => {},
}));

const dbUrl = process.env.SUPABASE_DB_URL ?? "";
const enabled =
  process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);
const PUBLIC_SCHEMA_SQL = path.resolve(
  __dirname,
  "../../../../tests/e2e/rbac/fixtures/public-schema.sql",
);

const SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const admin: Actor = {
  actorType: "human",
  userId: "u-admin",
  source: "ui",
  platformRole: "platform_admin",
};

describe.skipIf(!enabled)("people who can sign in only through a package, on Postgres", () => {
  const method = `acme-${randomUUID().slice(0, 8)}`;
  const users: string[] = [];
  let db: Client;

  async function person(...accounts: { provider: string; password?: string }[]) {
    const id = `user_signin_${randomUUID().slice(0, 12)}`;
    users.push(id);
    await db.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
      [id, `${id}@example.test`],
    );
    for (const { provider, password } of accounts) {
      await db.query(
        `INSERT INTO public."account" (id, "accountId", "providerId", "userId", password, "updatedAt")
         VALUES ($1, $1, $2, $3, $4, now())`,
        [randomUUID(), provider, id, password ?? null],
      );
    }
  }

  beforeAll(async () => {
    db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query(readFileSync(PUBLIC_SCHEMA_SQL, "utf8"));
    // The canonical store binds its schema when it is loaded.
    vi.stubEnv("SUPABASE_SCHEMA", SCHEMA);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized =
      true;
  }, 120_000);

  type InstallState =
    | "active" | "locked" | "archived" | "open" | "missing" | "rolled-back"
    | "update-failed" | "restored" | "restore-failed" | "other-org" | "bundled";

  async function installConnector(
    packageName: string,
    signInId: string,
    organizationId: string | null = null,
    state: InstallState = "active",
  ) {
    const { installExtensionManifest, recordExtensionConnectorConnectionDeclaration, transitionExtensionLifecycle } =
      await import("@cinatra-ai/extensions/lifecycle-primitive");
    const { beginInstallOp, advanceInstallOpPhase, finalizeInstallOp } = await import("@/lib/extension-install-ops");
    const id = `iext_${randomUUID()}`;
    const digest = "a".repeat(64);
    const opts = { actor: { source: "worker" }, reason: "integration fixture" } as const;
    await installExtensionManifest(
      {
        id,
        packageName,
        kind: "connector",
        ownerLevel: organizationId ? "organization" : "workspace",
        ownerId: organizationId ?? "__platform__",
        organizationId,
        requiredInProd: false,
        manifestHash: null,
        dependencies: [],
        status: state === "locked" ? "locked" : "active",
        source: state === "bundled" ? { type: "bundled", packageName, version: "1.0.0", digest } : {
          type: "verdaccio",
          registryUrl: "https://registry.example",
          packageName,
          version: "1.0.0",
          integrity: `sha512-${"a".repeat(20)}`,
          contentHash: "c".repeat(64),
          activeDigest: digest,
          resolvedAt: new Date().toISOString(),
        },
      } as Parameters<typeof installExtensionManifest>[0],
      opts,
    );
    await recordExtensionConnectorConnectionDeclaration(id, { signInMethods: [signInId] }, opts);
    if (state === "missing" || state === "bundled") return id;

    const orgId = state === "other-org" ? "org-c" : organizationId;
    async function begin(digest: string) {
      const installOpId = randomUUID();
      await beginInstallOp({ installOpId, packageName, orgId, digest });
      await advanceInstallOpPhase({ installOpId, phase: "granted" });
      return installOpId;
    }
    async function rollBack(installOpId: string) {
      await advanceInstallOpPhase({ installOpId, phase: "failed" });
      await advanceInstallOpPhase({ installOpId, phase: "rolled_back" });
    }
    const installOpId = await begin(digest);
    if (state === "open") return id;
    if (state === "rolled-back") {
      await rollBack(installOpId);
      return id;
    }
    await finalizeInstallOp(installOpId);
    if (state === "archived") await transitionExtensionLifecycle(id, "archive", opts);
    if (state === "update-failed") await rollBack(await begin("b".repeat(64)));
    if (state === "restored" || state === "restore-failed") {
      // The old source is back. Rollback must also restore its finalized digest.
      await finalizeInstallOp(await begin("b".repeat(64)));
      if (state === "restored") await finalizeInstallOp(installOpId);
    }
    return id;
  }

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean })
      .__cinatraPostgresSchemaInitialized;
    await db.query(`DELETE FROM public."account" WHERE "userId" = ANY($1)`, [users]);
    await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [users]);
    await db.end();
  });

  it("counts each person once, and nobody who has a password or never used the method", async () => {
    const password = await hashPassword("test password");
    expect(await verifyPassword({ hash: password, password: "test password" })).toBe(true);
    await person({ provider: method });
    await person({ provider: method }, { provider: method });
    await person({ provider: method }, { provider: "credential" });
    await person({ provider: method }, { provider: "credential", password });
    await person({ provider: "credential", password });
    await person({ provider: "other" });

    await installConnector("@acme/login-connector", method);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/login-connector")).toBe(3);
  });

  it("counts everyone whose stored password cannot be used", async () => {
    const provider = `acme-${randomUUID().slice(0, 8)}`;
    const password = "test password";
    const original = await hashPassword(password);
    expect(await verifyPassword({ hash: original, password })).toBe(true);
    const [salt, key] = original.split(":");
    expect(key.toUpperCase()).not.toBe(key);
    const unusable = [
      undefined, "", "   ", "hash", `${salt}:`, `:${key}`,
      `${salt}:${key.slice(0, -1)}`, `${salt}:${key}0`,
      `${salt}:${key.toUpperCase()}`, `${salt}:${key.replace(/[a-f]/, "g")}`,
    ];
    for (const hash of unusable) {
      if (hash !== undefined) {
        expect(await verifyPassword({ hash, password }).catch(() => false)).toBe(false);
      }
      await person({ provider }, { provider: "credential", password: hash });
    }
    await installConnector("@acme/unusable-connector", provider);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);

    const other = await hashPassword("another password");
    expect(await verifyPassword({ hash: other, password })).toBe(false);
    expect(await verifyPassword({ hash: other, password: "another password" })).toBe(true);
    await person({ provider }, { provider: "credential", password: other });
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);
  });

  it("counts people with several credential rows until every one is usable, as after a reset", async () => {
    const provider = `acme-${randomUUID().slice(0, 8)}`;
    const usable = { provider: "credential", password: await hashPassword("test password") };
    const other = { provider: "credential", password: await hashPassword("another password") };
    const missing = { provider: "credential" };
    await person({ provider }, usable, missing);
    await person({ provider }, missing, usable);
    await person({ provider }, usable, other);
    await person({ provider }, usable);

    await installConnector("@acme/duplicate-connector", provider);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/duplicate-connector")).toBe(2);

    // A password reset writes the new hash to every credential row of the person.
    await db.query(
      `UPDATE public."account" SET password = $1 WHERE "providerId" = 'credential'
         AND "userId" IN (SELECT "userId" FROM public."account" WHERE "providerId" = $2)`,
      [await hashPassword("new password"), provider],
    );
    expect(await countPeopleWhoOnlySignInThrough("@acme/duplicate-connector")).toBe(0);
  });

  async function connectorRegistry(archive = async () => {}) {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const nothing = async () => {};
    extensionRegistry._resetForTesting();
    extensionRegistry.register({
      typeId: "connector",
      install: nothing,
      update: nothing,
      uninstall: nothing,
      archive,
      restore: nothing,
    });
    return extensionRegistry;
  }

  async function archiveFor(packageName: string, onArchive?: () => Promise<void>) {
    const registry = await connectorRegistry(onArchive);
    const ref = { packageName, registryUrl: "", version: "1.0.0" };
    return (orgId: string, platform = false) => registry.archive("connector", ref, {
      ...admin,
      userId: platform ? admin.userId : `admin-${orgId}`,
      orgId,
      orgRole: "org_admin",
      platformRole: platform ? "platform_admin" : "member",
    });
  }

  async function sharedInstallations(
    packageName: string,
    onArchive?: () => Promise<void>,
    state: InstallState = "active",
  ) {
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    const first = await installConnector(packageName, shared, "org-a");
    const last = await installConnector(packageName, shared, state === "bundled" ? null : "org-b", state);
    const archive = await archiveFor(packageName, onArchive);
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    return { first, last, archive, readInstalledExtensionById };
  }

  function checkSibling(state: InstallState, counts: boolean) {
    return async () => {
      const packageName = `@acme/${state}-connector`;
      const { first, archive, readInstalledExtensionById } = await sharedInstallations(packageName, undefined, state);
      const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
      expect(await countPeopleWhoOnlySignInThrough(packageName, first)).toBe(counts ? 0 : 1);
      const allowed = counts && state !== "locked";
      if (state === "locked") {
        await expect(archive("org-a")).rejects.toThrow("extension is locked");
      } else if (allowed) {
        await archive("org-a");
      } else {
        await expect(archive("org-a")).rejects.toMatchObject({ code: "SIGN_IN_METHOD_IN_USE", people: 1 });
      }
      expect((await readInstalledExtensionById(first))?.status).toBe(allowed ? "archived" : "active");
    };
  }

  // red-first-pin: a finished active installation preserves the method
  it("counts a finished active sibling", checkSibling("active", true));
  // red-first-pin: a lock keeps the installation live
  it("counts a finished locked sibling", checkSibling("locked", true));
  // red-first-pin: an archived installation no longer preserves the method
  it("ignores an archived sibling", checkSibling("archived", false));
  it("ignores an open fresh install", checkSibling("open", false));
  it("ignores a sibling without a journal", checkSibling("missing", false));
  it("ignores a rolled-back fresh install", checkSibling("rolled-back", false));
  // red-first-pin: an update aborted before finalization leaves the old installation usable
  it("counts a sibling whose update failed before finalization", checkSibling("update-failed", true));
  // red-first-pin: a restored installation still preserves the method
  it("counts a sibling restored after a failed update", checkSibling("restored", true));
  it("ignores a sibling whose journal restore failed", checkSibling("restore-failed", false));
  it("ignores a sibling finalized only for another organization", checkSibling("other-org", false));
  it("ignores a bundled sibling", async () => {
    const packageName = "@acme/bundled-connector";
    const { first, archive, readInstalledExtensionById } = await sharedInstallations(packageName, undefined, "bundled");
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough(packageName, first)).toBe(1);
    await expect(archive("org-a")).rejects.toMatchObject({ code: "NO_ADDRESSABLE_ROW" });
    expect((await readInstalledExtensionById(first))?.status).toBe("active");
  });

  // red-first-pin: an unfinished removal target still triggers the sign-in check
  it("refuses to archive the only installation even when it is unfinished", async () => {
    const packageName = "@acme/unfinished-connector";
    const provider = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider });
    const id = await installConnector(packageName, provider, "org-a", "open");
    const archive = await archiveFor(packageName);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough(packageName, id)).toBe(1);
    await expect(archive("org-a")).rejects.toMatchObject({ code: "SIGN_IN_METHOD_IN_USE", people: 1 });
  });

  it("allows an organization administrator to archive only the first of two installations", async () => {
    const { first, last, archive, readInstalledExtensionById } = await sharedInstallations("@acme/shared-connector");
    const refusal = { code: "SIGN_IN_METHOD_IN_USE", people: 1 };
    await expect(archive("org-a", true)).rejects.toMatchObject(refusal);
    expect((await readInstalledExtensionById(first))?.status).toBe("active");
    await archive("org-a", false);
    expect((await readInstalledExtensionById(first))?.status).toBe("archived");
    await expect(archive("org-b", false)).rejects.toMatchObject(refusal);
    await expect(archive("org-b", true)).rejects.toMatchObject(refusal);
    expect((await readInstalledExtensionById(last))?.status).toBe("active");
  });

  it("refuses the last archive when both organization administrators archive concurrently", async () => {
    // The first archive stands between its count and its change until the second
    // has counted too, which the lock prevents; then it goes on after a moment.
    let arrived = 0;
    let release = () => {};
    const bothCounted = new Promise<void>((resolve) => { release = resolve; });
    const { first, last, archive, readInstalledExtensionById } = await sharedInstallations(
      "@acme/race-connector",
      async () => {
        arrived += 1;
        if (arrived === 2) release();
        await Promise.race([bothCounted, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      },
    );
    const results = await Promise.allSettled([archive("org-a"), archive("org-b")]);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "SIGN_IN_METHOD_IN_USE", people: 1 } },
    ]);
    const rows = await Promise.all([readInstalledExtensionById(first), readInstalledExtensionById(last)]);
    expect(rows.map((row) => row?.status).sort()).toEqual(["active", "archived"]);
    for (const [index, result] of results.entries()) {
      expect(rows[index]?.status).toBe(result.status === "fulfilled" ? "archived" : "active");
    }
  }, 60_000);

  it("refuses both packages when someone depends on their shared method", async () => {
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    const packages = ["@acme/first-connector", "@acme/second-connector"];
    for (const name of packages) await installConnector(name, shared);
    const registry = await connectorRegistry();
    for (const packageName of packages) {
      const ref = { packageName, registryUrl: "", version: "1.0.0" };
      await expect(registry.archive("connector", ref, admin)).rejects.toMatchObject({
        code: "SIGN_IN_METHOD_IN_USE", people: 1,
      });
    }
  });
});
