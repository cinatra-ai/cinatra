import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Client } from "pg";

// cinatra#7169 — the suite gets a database of its own on the given server, with
// the committed `public` schema, and the database goes when the run is over. No
// statement of the suite reaches another database, also not when it is stopped.

export default async function createSuiteDatabase(): Promise<(() => Promise<void>) | undefined> {
  const serverUrl = process.env.SUPABASE_DB_URL;
  // The suite itself says that the address is missing.
  if (!serverUrl) return undefined;
  const database = `connection_use_${randomUUID().replaceAll("-", "")}`;
  const onServer = async (statement: string) => {
    const client = new Client({ connectionString: serverUrl });
    await client.connect();
    await client.query(statement).finally(() => client.end());
  };
  await onServer(`CREATE DATABASE "${database}"`);
  const drop = async () => {
    process.env.SUPABASE_DB_URL = serverUrl;
    await onServer(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  };
  try {
    const own = new URL(serverUrl);
    own.pathname = `/${database}`;
    const client = new Client({ connectionString: own.href });
    await client.connect();
    const publicSchema = path.resolve(__dirname, "../../tests/e2e/rbac/fixtures/public-schema.sql");
    await client.query(readFileSync(publicSchema, "utf8")).finally(() => client.end());
    process.env.SUPABASE_DB_URL = own.href;
  } catch (err) {
    await drop();
    throw err;
  }
  return drop;
}
