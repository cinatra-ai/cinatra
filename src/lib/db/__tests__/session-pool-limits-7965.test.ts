/**
 * The pools that the server asks for a session, for rights and for an assistant have the time
 * limits of the shared runner (cinatra#7965). What they do with a real Postgres stands in
 * `session-pool-limits.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Built = { options: Record<string, unknown> & { onConnect?: (client: unknown) => Promise<void> } };
const built = vi.hoisted(() => [] as Built[]);
vi.mock("pg", () => {
  class Pool {
    totalCount = 0;
    constructor(readonly options: Built["options"]) { built.push(this); }
    listenerCount() { return 0; }
    on() { return this; }
  }
  const types = { setTypeParser: () => undefined, getTypeParser: () => (value: unknown) => value };
  return { Pool, types, default: { Pool, types } };
});

/** The pool, as the application builds it. */
async function pool(limit?: string) {
  if (limit !== undefined) vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", limit);
  expect((await import("@/lib/better-auth-db")).betterAuthPool.totalCount).toBe(0);
  return built[0]!;
}
/** A client of this pool, whose statements end in this way. */
async function client(end: () => unknown) {
  const given: unknown[] = [];
  let ready = false;
  const one = {
    on: () => one,
    query: (...args: unknown[]): unknown => {
      const back = args.at(-1);
      if (!ready) return Promise.resolve();
      return typeof back === "function" ? void back(new Error("Query read timeout")) : Promise.resolve().then(end);
    },
    release: (error?: unknown): void => { given.push(error); },
  };
  const { onConnect } = (await pool()).options;
  expect(onConnect, "each new client is prepared").toBeTypeOf("function");
  await onConnect!(one);
  ready = true;
  return { one, given };
}
const ranOut = () => { throw new Error("Query read timeout"); };

beforeEach(() => {
  built.length = 0;
  delete globalThis.__cinatraBetterAuthPool;
  vi.resetModules();
  vi.stubEnv("SUPABASE_DB_URL", "postgres://nobody@127.0.0.1:1/none");
  vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", undefined);
});
afterEach(() => {
  delete globalThis.__cinatraBetterAuthPool;
  vi.unstubAllEnvs();
});

describe("the pools on the way of a page and of a look", () => {
  it.each([
    ["the sessions", async () => (await import("@/lib/better-auth-db")).betterAuthPool.totalCount],
    ["the projects", async () => (await import("@/lib/projects-store")).projectsPool.totalCount],
    ["the shared runner", async () => (await import("@/lib/postgres-async")).getPostgresAsyncPool("postgres://nobody@127.0.0.1:1/none").totalCount],
    ["the agents", async () => (await import("../../../../packages/agents/src/db")).agentBuilderPool.totalCount],
    ["the extensions", async () => (await import("../../../../packages/extensions/src/canonical-store")).listInstalledExtensions({}).catch(() => 0)],
  ] as [string, () => Promise<unknown>][])("%s: a time for a connection and for an answer", async (_what, use) => {
    await use();
    expect(built).toHaveLength(1);
    expect(built[0]!.options).toMatchObject({ connectionTimeoutMillis: 30_000, query_timeout: 30_000 });
    expect(built[0]!.options.onConnect).toBeTypeOf("function");
  });

  it.each([[undefined, 10_000], ["1500", 500], ["1e10", 10_000]])("lets Postgres look for a client that is gone, within the limit: %s", async (limit, every) => {
    const said: string[] = [];
    const { onConnect } = (await pool(limit)).options;
    await onConnect!({ query: async (text: string) => { said.push(text); } });
    expect(said).toEqual([`SET client_connection_check_interval = ${every}`]);
  });

  it("goes on when Postgres does not know that setting, and closes a client that says nothing", async () => {
    const { onConnect } = (await pool()).options;
    await onConnect!({ query: async () => { throw new Error("unrecognized configuration parameter"); } });
    await expect(onConnect!({ query: async () => ranOut() })).rejects.toThrow("Query read timeout");
  });
});

describe("a pool that two callers name", () => {
  it("is one pool for the same limits, and never one without them", async () => {
    const { getPooledDb, poolTimeLimits } = await import("@/lib/db/pooled");
    const get = (poolConfig: Parameters<typeof getPooledDb>[0]["poolConfig"]) => getPooledDb({ name: "one", poolConfig });
    const first = get(poolTimeLimits(50));
    expect(get(poolTimeLimits(50))).toBe(first);
    const { onConnect, ...numbers } = poolTimeLimits(50);
    expect(onConnect).toBeTypeOf("function");
    for (const other of [numbers, { ...numbers, onConnect: () => undefined }, poolTimeLimits(60)]) {
      expect(() => get(other)).toThrow("already registered with different options");
    }
    expect(built).toHaveLength(1);
  });
});

describe("the pool of the sessions", () => {
  it.each([[undefined, 30_000], ["12345", 12_345], ["1e10", 3_600_000], ["no number", 30_000]])("waits for a connection and for an answer as long as the shared pools: %s", async (set, limit) => {
    const { options } = await pool(set);
    expect(options).toMatchObject({ connectionTimeoutMillis: limit, query_timeout: limit });
    // These would travel in the startup packet, which a connection pooler can refuse.
    for (const key of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) {
      expect(Object.keys(options)).not.toContain(key);
    }
  });

  it("takes a client out after a read that ran out of time, and its borrower can give it back too", async () => {
    const { one, given } = await client(ranOut);
    await expect(one.query("SELECT 1")).rejects.toThrow("Query read timeout");
    expect(given).toEqual([expect.objectContaining({ message: "Query read timeout" })]);
    one.release();
    expect(given).toHaveLength(1);
  });

  it("keeps a client that answered, also with an error, and leaves the callbacks of the pool alone", async () => {
    let end: () => unknown = () => "a row";
    const { one, given } = await client(() => end());
    await expect(one.query("SELECT 1")).resolves.toBe("a row");
    end = () => { throw new Error("division by zero"); };
    await expect(one.query("SELECT 1/0")).rejects.toThrow("division by zero");
    const back = vi.fn();
    expect(one.query("SELECT 1", back)).toBeUndefined();
    expect(back).toHaveBeenCalledTimes(1);
    expect(given).toEqual([]);
  });

  it("does not fail when the client was given back before its read ran out of time", async () => {
    const lost = vi.fn();
    process.on("unhandledRejection", lost);
    try {
      const { one, given } = await client(ranOut);
      const release = one.release;
      one.release = () => { throw new Error("Release called on client which has already been released to the pool."); };
      await expect(one.query("SELECT 1")).rejects.toThrow("Query read timeout");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(lost).not.toHaveBeenCalled();
      // The pool lends it again, and the next read takes it out.
      one.release = release;
      await expect(one.query("SELECT 1")).rejects.toThrow("Query read timeout");
      expect(given).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", lost);
    }
  });
});
