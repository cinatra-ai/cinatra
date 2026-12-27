import "server-only";
import { getPooledDb } from "@/lib/db/pooled";
import { postgresSchema } from "@/lib/postgres-config";

/** How long a change waits for the one before it. */
const WAIT_MS = 10_000;

/** Another change of the default provider did not end in time. */
export class DefaultProviderChangeRunningError extends Error {
  constructor() {
    super("Another change of the default provider is still running. Try again in a moment.");
    this.name = "DefaultProviderChangeRunningError";
  }
}

/**
 * Runs one change of the default provider at a time, over all server processes
 * on the database. The commitment and the stored default are two records, so a
 * second change must not read them while the first is between them.
 *
 * The lock belongs to a transaction that stays open while `change` runs. Its
 * pool has one connection, so waiting changes of one process take no more. The
 * reads and writes of `change` use other connections.
 */
export async function withDefaultProviderChangeLock<T>(change: () => Promise<T>): Promise<T> {
  const pool = getPooledDb({
    name: "default-provider-change-lock",
    poolConfig: { max: 1, connectionTimeoutMillis: WAIT_MS },
  });
  const client = await pool.connect().catch((error: Error) => {
    // The pool's own words when its one connection stays in use.
    const inUse = error.message === "timeout exceeded when trying to connect";
    throw inUse ? new DefaultProviderChangeRunningError() : error;
  });
  let failed: Error | undefined;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lock_timeout', $1, true)", [`${WAIT_MS}ms`]);
    await client
      .query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${postgresSchema}:default-llm-provider-change`])
      .catch((error: Error & { code?: string }) => {
        throw error.code === "55P03" ? new DefaultProviderChangeRunningError() : error;
      });
    return await change();
  } finally {
    await client.query("ROLLBACK").catch((error: Error) => void (failed = error));
    client.release(failed);
  }
}
