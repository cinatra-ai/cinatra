import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "pg";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

/** Behind a transaction pooler nothing that needs the lock runs. The server itself does. */
const NO_DATABASE_SESSION = "EXTENSION_DATABASE_SESSION_UNAVAILABLE";
type Session = { client: Client; lost: boolean; released?: boolean };

// Next can load the same server module in several route bundles.
const shared = globalThis as typeof globalThis & {
  __cinatraExtensionSession?: AsyncLocalStorage<Session>;
  __cinatraExtensionSessionCheck?: Promise<void>;
};
const session = (shared.__cinatraExtensionSession ??= new AsyncLocalStorage<Session>());

export class ExtensionLockLost extends Error {
  constructor() {
    super("The extension lifecycle database connection was lost.");
  }
}

function openClient() {
  const client = new Client({
    connectionString: getPostgresConnectionString(),
    application_name: "cinatra-extension-lifecycle",
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  const state: Session = { client, lost: false };
  const lost = () => { state.lost = true; };
  client.on("error", lost);
  client.on("end", lost);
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

type ProbeClient = {
  connect(): Promise<unknown>;
  query(sql: string): Promise<{ rows: { pid: number }[] }>;
  end(): Promise<unknown>;
};

export async function probeExtensionSessions(a: ProbeClient, b: ProbeClient, timeoutMs = 4000) {
  const error = Object.assign(new Error("Extensions need a direct database connection or a session pooler."), {
    code: NO_DATABASE_SESSION,
  });
  const pid = async () => (await a.query("select pg_backend_pid() as pid")).rows[0]?.pid;
  try {
    // A database that cannot be reached reports its own error.
    await a.connect();
    const first = await pid();
    await b.connect();
    await beforeDeadline((async () => {
      // Pin the backend a transaction pooler just returned to its pool.
      await b.query("BEGIN");
      if (!first || first !== (await pid())) throw error;
    })(), Date.now() + timeoutMs, error);
  } finally {
    void a.end().catch(() => undefined);
    void b.end().catch(() => undefined);
  }
}

function checkExtensionSessions() {
  shared.__cinatraExtensionSessionCheck ??= probeExtensionSessions(openClient().client, openClient().client)
    .catch((err) => {
      if (err.code !== NO_DATABASE_SESSION) shared.__cinatraExtensionSessionCheck = undefined;
      throw err;
    });
  return shared.__cinatraExtensionSessionCheck;
}

export async function assertExtensionLifecycleLockHeld() {
  const state = session.getStore();
  // Work that outlives its operation no longer has a turn to lose.
  if (!state || state.released) return;
  if (!state.lost) {
    try {
      await beforeDeadline(state.client.query("SELECT 1"), Date.now() + 5000, new Error());
    } catch {
      state.lost = true;
    }
  }
  if (state.lost) throw new ExtensionLockLost();
}

export async function withDatabaseLock<T>(deadline: number, timeout: Error, fn: () => Promise<T>) {
  await beforeDeadline(checkExtensionSessions(), deadline, timeout);
  const state = openClient();
  const { client } = state;
  try {
    const acquire = async () => {
      await client.connect();
      await client.query(`SET idle_session_timeout = 0; SET statement_timeout = 0;
        SET tcp_keepalives_idle = 10; SET tcp_keepalives_interval = 3; SET tcp_keepalives_count = 3`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeout;
      await client.query(`SET lock_timeout = ${remaining}`);
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        "cinatra:extension-lifecycle:" + postgresSchema,
      ]);
    };
    try {
      await beforeDeadline(acquire(), deadline, timeout);
    } catch (err) {
      if ((err as { code?: string }).code === "55P03") throw timeout;
      throw err;
    }
    try {
      return await session.run(state, fn);
    } catch (error) {
      if (state.lost) throw new ExtensionLockLost();
      throw error;
    }
  } finally {
    state.released = true;
    void client.end().catch(() => undefined);
  }
}
