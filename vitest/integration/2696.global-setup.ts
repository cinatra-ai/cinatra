import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "../../src/lib/test-support/placeholder-db-url";

// cinatra#9021 — the shared `public` tables of the install-semantics tier are
// applied HERE, once, and by no test file.
//
// The files run at the same time on one database. A file that applies
// `public-schema.sql` locks one shared table after another until the whole
// script is done, while other files add foreign keys to the same tables, and
// Postgres ends one of the two with `40P01 deadlock detected`. Vitest runs a
// global setup to its end before it starts the first test file.
//
// Safe after `node scripts/apply-public-schema.mjs`, which the CI job runs
// first: the script creates only what is missing, so on tables that exist it
// changes nothing, and no test file uses the database yet.
export default async function applyPublicSchema(): Promise<void> {
  const url = process.env.SUPABASE_DB_URL ?? "";
  // Without a database there is nothing to apply.
  if (!url || isPlaceholderDbUrl(url)) return;
  const publicSchema = path.resolve(__dirname, "../../tests/e2e/rbac/fixtures/public-schema.sql");
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query(readFileSync(publicSchema, "utf8")).finally(() => client.end());
}
