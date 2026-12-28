/**
 * The pool of the sessions has the time limits of the shared pools (cinatra#7965). What they
 * do with a real Postgres stands in `session-pool-limits-7965.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const built = vi.hoisted(() => [] as { options: Record<string, unknown>; onConnect: (client: unknown) => void }[]);
vi.mock("pg", () => {
  class Pool {
    totalCount = 0;
    onConnect = (): void => {};
    constructor(readonly options: Record<string, unknown>) { built.push(this); }
    listenerCount() { return 0; }
    on(event: string, listener: () => void) { if (event === "connect") this.onConnect = listener; return this; }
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
  const one = {
    on: () => one,
    query: (...args: unknown[]): unknown => {
      const back = args.at(-1);
      return typeof back === "function" ? void back(new Error("Query read timeout")) : Promise.resolve().then(end);
    },
    release: (error?: unknown): void => { given.push(error); },
  };
  (await pool()).onConnect(one);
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
