import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Client } from "pg";

export default async function createSuiteDatabase(): Promise<() => Promise<void>> {
  const serverUrl = process.env.SUPABASE_DB_URL;
  if (!serverUrl) throw new Error("SUPABASE_DB_URL is required for the run area suite.");
  const database = `run_area_${randomUUID().replaceAll("-", "")}`;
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
