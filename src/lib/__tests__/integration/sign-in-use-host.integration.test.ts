/**
 * Who depends on a sign-in method, read from real account rows.
 *
 * Runs with CINATRA_DB_INTEGRATION_TESTS=1 and a real SUPABASE_DB_URL; skips
 * itself otherwise.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const dbUrl = process.env.SUPABASE_DB_URL ?? "";
const enabled =
  process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && dbUrl !== "" && !isPlaceholderDbUrl(dbUrl);
const PUBLIC_SCHEMA_SQL = path.resolve(
  __dirname,
  "../../../../tests/e2e/rbac/fixtures/public-schema.sql",
);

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
  });

  afterAll(async () => {
    await db.query(`DELETE FROM public."account" WHERE "userId" = ANY($1)`, [users]);
    await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [users]);
    await db.end();
  });

  it("counts each person once, and nobody who has a password or never used the method", async () => {
    await person({ provider: method });
    await person({ provider: method }, { provider: method });
    await person({ provider: method }, { provider: "credential" });
    await person({ provider: method }, { provider: "credential", password: "hash" });
    await person({ provider: "credential", password: "hash" });
    await person({ provider: "other" });

    registerCapabilityProvider("sign-in-client", {
      packageName: "@acme/login-connector",
      impl: { signInId: method, readClient: async () => ({ clientId: "id", clientSecret: "secret" }) },
    });
    const { countPeopleWhoOnlySignInThrough } = await import("@/lib/sign-in-use-host");
    expect(await countPeopleWhoOnlySignInThrough("@acme/login-connector")).toBe(3);
  });
});
