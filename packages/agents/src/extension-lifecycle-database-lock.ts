import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "pg";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

type Session = { client: Client; lost: boolean; released?: boolean };

// Next can load the same server module in several route bundles.
const shared = globalThis as typeof globalThis & {
  __cinatraExtensionSession?: AsyncLocalStorage<Session>;
};
const session = (shared.__cinatraExtensionSession ??= new AsyncLocalStorage<Session>());

export class ExtensionLockLost extends Error {
  constructor() {
    // People read this sentence. The technical cause goes to the log in markLost.
    super("This was interrupted. Try again.");
  }
}

function markLost(state: Session, error?: unknown) {
  if (state.released || state.lost) return;
  state.lost = true;
  console.error("[extension-lifecycle] The database connection of the lock was lost.", error ?? "");
}

function openClient() {
  const client = new Client({
    connectionString: getPostgresConnectionString(),
    application_name: "cinatra-extension-lifecycle",
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  const state: Session = { client, lost: false };
  client.on("error", (error) => markLost(state, error));
  client.on("end", () => markLost(state));
  return state;
}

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

export async function assertExtensionLifecycleLockHeld() {
  const state = session.getStore();
  if (!state || (state.released && !state.lost)) return;
  if (!state.lost) {
    try {
      await beforeDeadline(state.client.query("SELECT 1"), Date.now() + 5000, new Error());
    } catch (error) {
      markLost(state, error);
    }
  }
  if (state.lost) throw new ExtensionLockLost();
}

export async function withDatabaseLock<T>(deadline: number, timeout: Error, fn: () => Promise<T>) {
  const state = openClient();
  const { client } = state;
  try {
    const acquire = async () => {
      await client.connect();
      await client.query("BEGIN");
      await client.query(`SELECT set_config(name, '0', true) FROM pg_settings
        WHERE name IN ('idle_in_transaction_session_timeout', 'statement_timeout', 'transaction_timeout')`);
      await client.query(`SET LOCAL tcp_keepalives_idle = 10; SET LOCAL tcp_keepalives_interval = 3;
        SET LOCAL tcp_keepalives_count = 3`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeout;
      await client.query(`SET LOCAL lock_timeout = ${remaining}`);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "cinatra:extension-lifecycle:" + postgresSchema,
      ]);
    };
    try {
      await beforeDeadline(acquire(), deadline, timeout);
    } catch (err) {
      if ((err as { code?: string }).code === "55P03") throw timeout;
      throw err;
    }
    let result: T;
    try {
      result = await session.run(state, fn);
    } catch (error) {
      if (state.lost) throw new ExtensionLockLost();
      throw error;
    }
    // Best-effort steps may have swallowed the loss; what followed it was not written.
    if (state.lost) throw new ExtensionLockLost();
    return result;
  } finally {
    state.released = true;
    void client.end().catch(() => undefined);
  }
}
