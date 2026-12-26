/**
 * Who depends on a sign-in method, read from real account rows, and which other
 * package can take over, read from real installation rows.
 *
 * Runs with CINATRA_DB_INTEGRATION_TESTS=1 and a real SUPABASE_DB_URL; skips
 * itself otherwise.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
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

  beforeEach(() => __resetCapabilityRegistry());

  async function installSupplier(packageName: string, signInId: string, organizationId: string | null = null) {
    const { installExtensionManifest, recordExtensionConnectorConnectionDeclaration } =
      await import("@cinatra-ai/extensions/lifecycle-primitive");
    const id = `iext_${randomUUID()}`;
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
        source: {
          type: "verdaccio",
          registryUrl: "https://registry.example",
          packageName,
          version: "1.0.0",
          integrity: `sha512-${"a".repeat(20)}`,
          resolvedAt: new Date().toISOString(),
        },
      } as Parameters<typeof installExtensionManifest>[0],
      { actor: { source: "worker" }, reason: "integration fixture" },
    );
    await recordExtensionConnectorConnectionDeclaration(id, { signInMethods: [signInId] }, {
      actor: { source: "worker" },
      reason: "integration fixture",
    });
    if (organizationId) return id;
    registerCapabilityProvider("sign-in-client", {
      packageName,
      impl: { signInId, readClient: async () => ({ clientId: "id", clientSecret: "secret" }) },
    });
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

    await installSupplier("@acme/login-connector", method);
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
    await installSupplier("@acme/unusable-connector", provider);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);

    const other = await hashPassword("another password");
    expect(await verifyPassword({ hash: other, password })).toBe(false);
    expect(await verifyPassword({ hash: other, password: "another password" })).toBe(true);
    await person({ provider }, { provider: "credential", password: other });
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);
  });

  it("does not count on a package that another process has archived", async () => {
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    await installSupplier("@acme/first-connector", shared);
    const second = await installSupplier("@acme/second-connector", shared);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/first-connector")).toBe(0);

    // Only the row changes: this process keeps the package registered.
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(second, "archive", {
      actor: { source: "worker" },
      reason: "another process",
    });
    expect(await countPeopleWhoOnlySignInThrough("@acme/first-connector")).toBe(1);
  });

  async function connectorRegistry() {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const nothing = async () => {};
    extensionRegistry._resetForTesting();
    extensionRegistry.register({
      typeId: "connector",
      install: nothing,
      update: nothing,
      uninstall: nothing,
      archive: nothing,
      restore: nothing,
    });
    return extensionRegistry;
  }

  it("a second process permits only the organization archive that leaves a live supplier", async () => {
    const packageName = "@acme/shared-connector";
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    const first = await installSupplier(packageName, shared, "org-a");
    const last = await installSupplier(packageName, shared, "org-b");
    const registry = await connectorRegistry();
    const ref = { packageName, registryUrl: "", version: "1.0.0" };
    const archive = (orgId: string, platform: boolean) => registry.archive("connector", ref, {
      ...admin, orgId, orgRole: "org_admin", platformRole: platform ? "platform_admin" : "member",
    });
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const refusal = { code: "SIGN_IN_METHOD_IN_USE", people: 1 };
    await expect(archive("org-a", true)).rejects.toMatchObject(refusal);
    expect((await readInstalledExtensionById(first))?.status).toBe("active");
    await archive("org-a", false);
    expect((await readInstalledExtensionById(first))?.status).toBe("archived");
    await expect(archive("org-b", false)).rejects.toMatchObject(refusal);
    await expect(archive("org-b", true)).rejects.toMatchObject(refusal);
    expect((await readInstalledExtensionById(last))?.status).toBe("active");
  });

  it.each(["forceDelete", "archive", "uninstall"] as const)(
    "of two packages with the same method, only one goes when both are removed at once by %s",
    async (road) => {
      const shared = `acme-${randomUUID().slice(0, 8)}`;
      await person({ provider: shared });
      const packages = [`@acme/${shared}-a-connector`, `@acme/${shared}-b-connector`];
      for (const packageName of packages) await installSupplier(packageName, shared);

      const extensionRegistry = await connectorRegistry();
      const results = await Promise.allSettled(
        packages.map((packageName) =>
          extensionRegistry[road]("connector", { registryUrl: "", packageName, version: "1.0.0" }, admin),
        ),
      );

      const refused = results.filter((result) => result.status === "rejected");
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toMatchObject({ code: "SIGN_IN_METHOD_IN_USE" });
      const { readEffectiveStatusByPackageNames } = await import("@cinatra-ai/extensions/canonical-store");
      const status = await readEffectiveStatusByPackageNames(packages);
      expect(packages.filter((name) => status.get(name) === "active")).toHaveLength(1);
    },
    60_000,
  );
});
