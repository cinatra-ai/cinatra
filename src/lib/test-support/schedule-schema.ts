import { Client } from "pg";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { requireOwnRedisUrl } from "./own-redis-url";
import { replayStoreSchema } from "./store-schema-replay";

const PUBLIC_FLOOR: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS public."user" (id text PRIMARY KEY, username text, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL, role text)`,
  `CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int)`,
  `CREATE TABLE IF NOT EXISTS public."team" (id text PRIMARY KEY, "organizationId" text, name text, slug text)`,
  `CREATE TABLE IF NOT EXISTS public."teamMember" (id text PRIMARY KEY, "teamId" text, "userId" text)`,
  `CREATE TABLE IF NOT EXISTS public."member" (id text PRIMARY KEY, "organizationId" text, "userId" text, "createdAt" timestamptz, role text)`,
  `CREATE TABLE IF NOT EXISTS public."oauthClient" (id text PRIMARY KEY, "clientId" text)`,
  // THE SIGN-IN ROW's table. The widget authorisation names the session that
  // made it and every later read asks whether that session is still there.
  `CREATE TABLE IF NOT EXISTS public."session" (id text PRIMARY KEY, "userId" text, token text, "expiresAt" timestamptz NOT NULL, "createdAt" timestamptz, "updatedAt" timestamptz, "activeOrganizationId" text, cinatra_db_created_at timestamptz DEFAULT now())`,
];

export function scheduleSchema(
  schema: string,
  tier: "2853" | "3052",
  extra?: (schema: string) => readonly { text: string }[],
) {
  const connectionString = process.env.SUPABASE_DB_URL;
  let createdSchema = false;

  async function teardown() {
    if (!createdSchema) return;
    const admin = new Client({ connectionString });
    try {
      await admin.connect();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      createdSchema = false;
    } finally {
      await admin.end();
    }
  }

  async function setup() {
    if (!connectionString) return;
    requireOwnRedisUrl(`schedule x${tier}`);
    if (!new RegExp(`^cinatra_x${tier}_[a-f0-9]{32}$`).test(schema)) {
      throw new Error("Missing or invalid throwaway schedule schema");
    }
    const admin = new Client({ connectionString });
    try {
      await admin.connect();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      createdSchema = true;
      // Serialize first creation of the shared auth tables on an empty DB.
      await admin.query("BEGIN");
      await admin.query("SELECT pg_advisory_xact_lock(2853, 3052)");
      for (const stmt of PUBLIC_FLOOR) await admin.query(stmt);
      await admin.query("COMMIT");
      await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema));
      for (const stmt of extra?.(schema) ?? []) await admin.query(stmt.text);
    } catch (error) {
      // Vitest does not register teardown for a failed global setup.
      await teardown();
      throw error;
    } finally {
      await admin.end();
    }
  }

  return { setup, teardown };
}
