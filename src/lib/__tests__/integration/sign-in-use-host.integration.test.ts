/**
 * Sign-in removal checks against real account and installation rows.
 *
 * Runs in the install-semantics tier (pnpm test:install-semantics) with a real
 * SUPABASE_DB_URL; skips itself otherwise.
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
const enabled = dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);
const PUBLIC_SCHEMA_SQL = path.resolve(
  __dirname,
  "../../../../tests/e2e/rbac/fixtures/public-schema.sql",
);

const SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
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
    // The archive loads the sign-in configuration, which does not start without a secret.
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized =
      true;
  }, 120_000);

  async function installConnector(
    packageName: string,
    signInMethods: string[],
    organizationId: string | null = null,
    { version = "1.0.0", isDefault = true } = {},
  ) {
    const { installExtensionManifest, recordExtensionConnectorConnectionDeclaration } =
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
        version,
        isDefault,
        source: {
          type: "verdaccio",
          registryUrl: "https://registry.example",
          packageName,
          version,
          integrity: `sha512-${"a".repeat(20)}`,
          contentHash: "c".repeat(64),
          activeDigest: digest,
          resolvedAt: new Date().toISOString(),
        },
      } as Parameters<typeof installExtensionManifest>[0],
      opts,
    );
    if (signInMethods.length > 0) await recordExtensionConnectorConnectionDeclaration(id, { signInMethods }, opts);
    const installOpId = randomUUID();
    await beginInstallOp({
      installOpId, packageName, orgId: organizationId, digest, ...(!isDefault && { version }),
    });
    await advanceInstallOpPhase({ installOpId, phase: "granted" });
    await finalizeInstallOp(installOpId);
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

    await installConnector("@acme/login-connector", [method]);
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
    await installConnector("@acme/unusable-connector", [provider]);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);

    const other = await hashPassword("another password");
    expect(await verifyPassword({ hash: other, password })).toBe(false);
    expect(await verifyPassword({ hash: other, password: "another password" })).toBe(true);
    await person({ provider }, { provider: "credential", password: other });
    expect(await countPeopleWhoOnlySignInThrough("@acme/unusable-connector")).toBe(unusable.length);
  });

  it("counts people with several credential rows until every one is usable", async () => {
    const provider = `acme-${randomUUID().slice(0, 8)}`;
    const usable = { provider: "credential", password: await hashPassword("test password") };
    const other = { provider: "credential", password: await hashPassword("another password") };
    const missing = { provider: "credential" };
    await person({ provider }, usable, missing);
    await person({ provider }, missing, usable);
    await person({ provider }, usable, other);
    await person({ provider }, usable);

    await installConnector("@acme/duplicate-connector", [provider]);
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/duplicate-connector")).toBe(2);

    await db.query(
      `UPDATE public."account" SET password = $1 WHERE "providerId" = 'credential'
         AND "userId" IN (SELECT "userId" FROM public."account" WHERE "providerId" = $2)`,
      [await hashPassword("new password"), provider],
    );
    expect(await countPeopleWhoOnlySignInThrough("@acme/duplicate-connector")).toBe(0);
  });

  it("tells an empty declaration column from a stored value that is no object", async () => {
    const provider = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider });
    const packageName = "@acme/declaration-connector";
    const id = await installConnector(packageName, [provider]);
    const { readStoredConnectionDeclarations } = await import("@cinatra-ai/extensions/canonical-store");
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    const store = (json: string | null) =>
      db.query(`UPDATE "${SCHEMA}".installed_extension SET connector_connection_declaration = $1::jsonb WHERE id = $2`, [json, id]);
    const read = async () => (await readStoredConnectionDeclarations(packageName)).get(id);

    expect(await read()).toEqual({ state: "object", declaration: { signInMethods: [provider] } });
    expect(await countPeopleWhoOnlySignInThrough(packageName)).toBe(1);
    await store("{}");
    expect(await read()).toEqual({ state: "object", declaration: {} });
    expect(await countPeopleWhoOnlySignInThrough(packageName)).toBe(0);
    await store(null);
    expect(await read()).toEqual({ state: "absent" });
    expect(await countPeopleWhoOnlySignInThrough(packageName)).toBe(0);
    for (const json of ["null", '""', '"acme"', "0", "1", "true", "false", "[]", '[{"signInMethods":["acme"]}]']) {
      await store(json);
      expect(await read(), json).toEqual({ state: "malformed" });
      await expect(countPeopleWhoOnlySignInThrough(packageName), json).rejects.toThrow("Invalid connection declaration");
    }
  });

  /** Archives as the administrator of one organization, or of the platform. */
  async function archiveOf(packageName: string) {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const nothing = async () => {};
    extensionRegistry._resetForTesting();
    extensionRegistry.register({
      typeId: "connector", install: nothing, update: nothing, uninstall: nothing, archive: nothing, restore: nothing,
    });
    return (orgId: string, platformRole: "member" | "platform_admin" = "member") => {
      const actor: Actor = {
        actorType: "human", source: "ui", userId: `admin-${orgId}`, orgId, orgRole: "org_admin", platformRole,
      };
      return extensionRegistry.archive("connector", { packageName, registryUrl: "", version: "1.0.0" }, actor);
    };
  }
  const refusal = { code: "SIGN_IN_METHOD_IN_USE", people: 1 };

  async function statusOf(id: string) {
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    return (await readInstalledExtensionById(id))?.status;
  }

  it("allows an organization administrator to archive only the first of two installations", async () => {
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    const first = await installConnector("@acme/shared-connector", [shared], "org-a");
    const last = await installConnector("@acme/shared-connector", [shared], "org-b");
    const archive = await archiveOf("@acme/shared-connector");
    await expect(archive("org-a", "platform_admin")).rejects.toMatchObject(refusal);
    expect(await statusOf(first)).toBe("active");
    await archive("org-a");
    expect(await statusOf(first)).toBe("archived");
    await expect(archive("org-b")).rejects.toMatchObject(refusal);
    expect(await statusOf(last)).toBe("active");
  });

  it("refuses when only a version that is not the default one still offers the method", async () => {
    const shared = `acme-${randomUUID().slice(0, 8)}`;
    await person({ provider: shared });
    const first = await installConnector("@acme/versions-connector", [shared], "org-a");
    await installConnector("@acme/versions-connector", [], "org-b", { version: "2.0.0" });
    await installConnector("@acme/versions-connector", [shared], "org-b", { isDefault: false });
    const archive = await archiveOf("@acme/versions-connector");
    await expect(archive("org-a")).rejects.toMatchObject(refusal);
    expect(await statusOf(first)).toBe("active");
  });
});
