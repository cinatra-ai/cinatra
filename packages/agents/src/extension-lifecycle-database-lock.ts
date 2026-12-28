import "server-only";
import { Client } from "pg";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

export async function beforeDeadline<T>(work: Promise<T>, deadline: number, error: Error) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ms = deadline - Date.now();
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(error), ms); }),
    ]);
    if (Date.now() >= deadline) throw error;
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `fn` while this server has the turn for extension changes. The turn is an
 * advisory lock of one Postgres transaction on a connection of its own, so it is
 * free again when the process or the connection ends. A server that waits asks
 * once a second and has no connection open in between.
 */
export async function withDatabaseLock<T>(deadline: number, timeout: Error, fn: () => Promise<T>) {
  while (Date.now() < deadline) {
    const client = new Client({
      connectionString: getPostgresConnectionString(),
      application_name: "cinatra-extension-lifecycle",
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    });
    let held = false;
    // The operation goes on without the lock; stopping it is not part of this lock.
    const lost = (error?: unknown) => {
      if (!held) return;
      held = false;
      console.error("[extension-lifecycle] The database connection of the lock was lost.", error ?? "");
    };
    client.on("error", lost);
    client.on("end", () => lost());
    try {
      await beforeDeadline(client.connect(), deadline, timeout);
      const acquire = async () => {
        await client.query("BEGIN");
        await client.query(`SELECT set_config(name, '0', true) FROM pg_settings
          WHERE name IN ('idle_in_transaction_session_timeout', 'statement_timeout', 'transaction_timeout')`);
        await client.query(`SET LOCAL tcp_keepalives_idle = 10; SET LOCAL tcp_keepalives_interval = 3;
          SET LOCAL tcp_keepalives_count = 3`);
        // A pooler can hand a session lock to another connection. Use a transaction lock.
        const result = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS granted", [
          "cinatra:extension-lifecycle:" + postgresSchema,
        ]);
        const granted = result.rows[0].granted;
        if (typeof granted !== "boolean") throw new Error("Missing database lock result");
        return granted;
      };
      if (await beforeDeadline(acquire(), deadline, timeout)) {
        held = true;
        return await fn();
      }
    } finally {
      held = false;
      // The next attempt needs the lock back, but a dead connection must not hold up the queue.
      await beforeDeadline(client.end(), Date.now() + 1000, timeout).catch(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
  }
  throw timeout;
}
