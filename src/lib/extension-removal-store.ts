import "server-only";

// The records of removals that are not finished (`UnfinishedRemoval` in
// `@cinatra-ai/extensions`): one row per package in the `metadata` table.
//
// The import below puts the data teardown in place wherever a removal runs.
import "@/lib/extension-data-teardown-wiring";

import type { UnfinishedRemoval } from "@cinatra-ai/extensions";
import { getPooledDb } from "@/lib/db/pooled";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

const KEY_PREFIX = "extension_removal:";
const LOCK_WAIT_MS = 15_000;

const pool = () => getPooledDb({ name: "extension-removals", connectionString: () => getPostgresConnectionString() });
const table = `"${postgresSchema.replaceAll('"', '""')}"."metadata"`;

export async function readRemoval(packageName: string): Promise<UnfinishedRemoval | null> {
  const { rows } = await pool().query<{ value: string }>(`SELECT value FROM ${table} WHERE key = $1`, [
    KEY_PREFIX + packageName,
  ]);
  return rows[0] ? (JSON.parse(rows[0].value) as UnfinishedRemoval) : null;
}

export async function listRemovals(): Promise<UnfinishedRemoval[]> {
  const { rows } = await pool().query<{ value: string }>(
    `SELECT value FROM ${table} WHERE starts_with(key, $1) ORDER BY key`,
    [KEY_PREFIX],
  );
  return rows.map((row) => JSON.parse(row.value) as UnfinishedRemoval);
}

export async function saveRemoval(removal: UnfinishedRemoval): Promise<void> {
  await pool().query(
    `INSERT INTO ${table} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [KEY_PREFIX + removal.packageName, JSON.stringify(removal)],
  );
}

/** Drops this removal only, never a later one of the same package. */
export async function dropRemoval(removal: UnfinishedRemoval): Promise<void> {
  await pool().query(`DELETE FROM ${table} WHERE key = $1 AND value::jsonb ->> 'id' = $2`, [
    KEY_PREFIX + removal.packageName,
    removal.id,
  ]);
}

/**
 * Runs `work` while no other process removes the same package. The lock belongs
 * to one database session, so it ends with the process. Not re-entrant.
 */
export async function withRemovalLock<T>(packageName: string, work: () => Promise<T>): Promise<T> {
  const client = await pool().connect();
  const key = `${postgresSchema}:${KEY_PREFIX}${packageName}`;
  const ask = async (call: "pg_try_advisory_lock" | "pg_advisory_unlock") => {
    const { rows } = await client.query<{ ok: boolean }>(`SELECT ${call}(hashtextextended($1, 0)) AS ok`, [key]);
    return rows[0]?.ok === true;
  };
  let clean = false;
  try {
    const until = Date.now() + LOCK_WAIT_MS;
    while (!(await ask("pg_try_advisory_lock"))) {
      if (Date.now() >= until) {
        clean = true;
        throw new Error(`Another process is removing ${packageName}. Try again later.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    try {
      return await work();
    } finally {
      clean = await ask("pg_advisory_unlock").catch(() => false);
    }
  } finally {
    // A session that may still hold the lock is closed, which gives it back.
    client.release(!clean);
  }
}
