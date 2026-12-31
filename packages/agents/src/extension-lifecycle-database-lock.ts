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

const START_CHECK_WAIT_MS = 10_000;
const lockKey = () => "cinatra:extension-lifecycle:" + postgresSchema;

/**
 * The lock keeps one connection, and the operation needs another. Behind a pooler with
 * a single database connection it would wait for itself without end and without an error,
 * so this is tried before the operation starts. This does not count what an operation
 * needs: when the database refuses it a connection later, it gets that error and undoes
 * its work, as it would without the lock.
 */
async function requireSecondConnection() {
  const refused = (cause?: unknown) => {
    const error = Object.assign(
      new Error("The change could not start: the database gives this server only one connection at a time.", { cause }),
      { code: "EXTENSION_CHANGE_NEEDS_SECOND_CONNECTION" },
    );
    console.error(
      "[extension-lifecycle] The lock holds one database connection, and a second one gave no answer. " +
        "Allow this server at least two database connections at the same time.", cause ?? "",
    );
    return error;
  };
  const client = new Client({ connectionString: getPostgresConnectionString(), application_name: "cinatra-extension-lifecycle" });
  client.on("error", () => {});
  const late = new Error("No answer within 10 seconds");
  try {
    await beforeDeadline(client.connect().then(() => client.query("SELECT 1")), Date.now() + START_CHECK_WAIT_MS, late);
  } catch (error) {
    // 53300: the database has no connection left for this server.
    if (error === late || (error as { code?: unknown } | null)?.code === "53300") throw refused(error);
    throw error;
  } finally {
    await beforeDeadline(client.end(), Date.now() + 1000, late).catch(() => undefined);
  }
}

/**
 * A connection can break without a word: the database gives the lock to another server,
 * and nothing here says so. Only an answer on the lock's own connection shows that its
 * transaction still has the lock.
 */
async function requireLock(client: Client) {
  const answer: Promise<{ rows: { granted: boolean }[] }> = client.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted
      AND objsubid = 1 AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)) AS granted`, [lockKey()]);
  const late = new Error("The connection of the lock gave no answer within 10 seconds");
  const result = await beforeDeadline(answer, Date.now() + START_CHECK_WAIT_MS, late);
  if (result.rows[0]?.granted !== true) throw new Error("The transaction of the lock has ended");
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
    // The connection can end after the database gave the lock and before the answer is read here.
    let loss: { cause?: unknown } | undefined;
    // Once it runs, the operation goes on without the lock; stopping it is not part of this lock.
    const lost = (error?: unknown) => {
      if (loss) return;
      loss = { cause: error };
      if (held) console.error("[extension-lifecycle] The database connection of the lock was lost.", error ?? "");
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
        const result = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS granted", [lockKey()]);
        const granted = result.rows[0].granted;
        if (typeof granted !== "boolean") throw new Error("Missing database lock result");
        return granted;
      };
      if (await beforeDeadline(acquire(), deadline, timeout)) {
        held = true;
        // When the database goes away, both connections fail. The lost lock is the cause to name.
        if (!loss) await requireSecondConnection().catch((error: unknown) => { if (!loss) throw error; });
        // Last, because the check above takes its time.
        if (!loss) await requireLock(client).catch(lost);
        if (loss) {
          throw Object.assign(new Error("The change could not start: the connection to the database was lost. Try again.", loss), {
            code: "EXTENSION_CHANGE_CONNECTION_LOST",
          });
        }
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
