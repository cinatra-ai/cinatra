/**
 * The pool of the sessions gives up on a connection that went silent (cinatra#7965), and so do
 * the others that a read of the rights or of an assistant asks.
 *
 * A real Postgres stands behind a wire that this file can cut off: the connection stays open,
 * and nothing goes through it any more, as when a router forgets it. The pool is the one of
 * the application, and Better Auth reads the sessions with it.
 */
import { execFileSync } from "node:child_process";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { sql } from "drizzle-orm";
import { Client, type Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const SERVER = process.env.SUPABASE_DB_URL ?? "";
const RUN = SERVER !== "" && !isPlaceholderDbUrl(SERVER);
const NAME = `t7965_limits_${process.pid}`;
/** The limit of `vitest/integration/2882.config.ts`, with some room. */
const LIMIT = Number(process.env.POSTGRES_ASYNC_TIMEOUT_MS) || 30_000;
const SOON = LIMIT + 3_000;
const PLACES = 10;

/** Stands before Postgres. */
async function wire(address: string) {
  const { hostname, port } = new URL(address);
  const open = new Set<{ ends: Socket[]; silent: boolean }>();
  let words: RegExp | null = null;
  let deaf = false;
  const listener = createServer((client) => {
    const behind = connect(Number(port), hostname);
    const one = { ends: [client, behind], silent: deaf };
    open.add(one);
    client.on("data", (data) => {
      if (words?.test(data.toString("latin1"))) { words = null; one.silent = true; }
      if (!one.silent) behind.write(data);
    });
    behind.on("data", (data) => { if (!one.silent) client.write(data); });
    for (const [end, other] of [[client, behind], [behind, client]] as const) {
      end.on("error", () => {});
      end.on("close", () => { open.delete(one); other.destroy(); });
    }
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const here = new URL(address);
  here.hostname = "127.0.0.1";
  here.port = String((listener.address() as AddressInfo).port);
  return {
    address: here.href,
    /** The connections that are open now go silent. A new one works. */
    silence: () => { for (const one of open) one.silent = true; },
    /** The next connection that sends such words goes silent with them. */
    silenceAt: (what: RegExp) => { words = what; },
    /** Each new connection is silent from its start. */
    deaf: (now: boolean) => { deaf = now; },
    end: () => { for (const one of open) for (const end of one.ends) end.destroy(); listener.close(); },
  };
}

let admin: Client;
let postgres: Awaited<ReturnType<typeof wire>>;
let sessions: typeof import("@/lib/better-auth-db");
let page: () => Promise<unknown>;
/** Past the wire. */
let direct: string;

/** What came of it: its value, its error, or that it still hangs. */
const outcome = (work: Promise<unknown>, within = SOON) =>
  Promise.race([
    work.then((value) => value, () => "an error"),
    new Promise((resolve) => setTimeout(resolve, within, "hangs")),
  ]);
const many = <Result>(count: number, one: () => Promise<Result>) => Array.from({ length: count }, one);

const roads: [string, () => Promise<unknown>][] = [
  ["a page that reads its session", () => page()],
  ["a read of the rights", async () => (await sessions.betterAuthDb.execute(sql`SELECT 'Ada' AS name`)).rows[0]?.name],
  ["a transaction", () => sessions.betterAuthDb.transaction(async (tx) => (await tx.execute(sql`SELECT 'Ada' AS name`)).rows[0]?.name)],
];

const others: [string, () => Promise<Pool>][] = [
  ["the projects", async () => (await import("@/lib/projects-store")).projectsPool],
  ["the agents", async () => (await import("../../../packages/agents/src/db")).agentBuilderPool],
];

describe.skipIf(!RUN)("the pool of the sessions, when connections go silent", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: SERVER });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const own = new URL(SERVER);
    own.pathname = `/${NAME}`;
    vi.stubEnv("BETTER_AUTH_SECRET", "a-secret-of-this-test-and-of-nothing-else");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], {
      env: { ...process.env, SUPABASE_DB_URL: own.href },
      stdio: "pipe",
    });
    direct = own.href;
    postgres = await wire(direct);
    vi.stubEnv("SUPABASE_DB_URL", postgres.address);
    delete globalThis.__cinatraBetterAuthPool;
    sessions = await import("@/lib/better-auth-db");
    const { betterAuth } = await import("better-auth");
    const auth = betterAuth({
      baseURL: "http://localhost",
      secret: process.env.BETTER_AUTH_SECRET,
      database: sessions.betterAuthPool,
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
    });
    const { headers } = await auth.api.signUpEmail({
      body: { name: "Ada", email: "ada@example.com", password: "a long password" },
      returnHeaders: true,
    });
    const cookie = headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
    page = async () => (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user.name;
  });
  afterEach(async () => {
    postgres.deaf(false);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    postgres?.end();
    delete globalThis.__cinatraBetterAuthPool;
    await admin?.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin?.end();
    vi.unstubAllEnvs();
  });

  /** All ten places can be used at the same moment. */
  const full = async () => {
    let here = 0;
    let all = (): void => {};
    const together = new Promise<void>((resolve) => { all = resolve; });
    const held = many(PLACES, () => sessions.betterAuthDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      if ((here += 1) === PLACES) all();
      await together;
      return "held";
    }));
    expect(await outcome(Promise.all(held), 2_000)).toEqual(many(PLACES, () => "held" as never));
    expect(sessions.betterAuthPool.totalCount).toBe(PLACES);
  };

  it.each(roads)("ends %s with an error after the limit, and the next one works", async (_what, read) => {
    await full();
    postgres.silence();
    expect(await Promise.all(many(PLACES, read).map((one) => outcome(one)))).toEqual(many(PLACES, () => "an error" as never));
    expect(await outcome(read(), 2_000)).toBe("Ada");
    await full();
  });

  it.each([["at its begin", /begin/i], ["in the middle", /SELECT 'middle'/], ["at its commit", /commit/i]])("gives the place of a transaction back that went silent %s", async (_when, words) => {
    await full();
    postgres.silenceAt(words);
    const work = sessions.betterAuthDb.transaction((tx) => tx.execute(sql`SELECT 'middle'`));
    expect(await outcome(work)).toBe("an error");
    await full();
  });

  it("ends the wait for a free place, and nobody loses one by it", async () => {
    let free = (): void => {};
    const until = new Promise<void>((resolve) => { free = resolve; });
    const held = many(PLACES, () => sessions.betterAuthDb.transaction(() => until));
    await vi.waitFor(() => expect(sessions.betterAuthPool.idleCount).toBe(0));
    expect(await outcome(page())).toBe("an error");
    free();
    await Promise.all(held);
    expect(await outcome(page(), 2_000)).toBe("Ada");
    await full();
  });

  it("ends the wait for a new connection that says nothing", async () => {
    postgres.silence();
    postgres.deaf(true);
    // The old ones first, then the new ones.
    expect(await Promise.all(many(PLACES, page).map((one) => outcome(one)))).toEqual(many(PLACES, () => "an error" as never));
    expect(await outcome(page())).toBe("an error");
    postgres.deaf(false);
    expect(await outcome(page(), 2_000)).toBe("Ada");
    await full();
  });

  it("ends the wait for a new connection that goes silent while the pool prepares it, and keeps nothing of it", async () => {
    const lost = vi.fn();
    process.on("unhandledRejection", lost);
    try {
      await full();
      postgres.silence();
      await Promise.all(many(PLACES, page).map((one) => outcome(one)));
      expect(sessions.betterAuthPool.totalCount).toBe(0);
      postgres.silenceAt(/client_connection_check_interval/);
      expect(await outcome(page())).toBe("an error");
      expect([sessions.betterAuthPool.totalCount, sessions.betterAuthPool.waitingCount]).toEqual([0, 0]);
      expect(await outcome(page(), 2_000)).toBe("Ada");
      await full();
      expect(lost).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", lost);
    }
  });

  it("leaves nothing behind in Postgres when a lock holds the reads up for longer than the limit", async () => {
    const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
    const roadsOfLocks = [
      page,
      () => sessions.betterAuthDb.execute(sql`INSERT INTO "verification" (id, identifier, value, "expiresAt") VALUES (gen_random_uuid(), 'late', 'x', now())`),
      () => runPostgresQueriesAsync({ connectionString: postgres.address, queries: [{ text: `SELECT 1 FROM "session"` }] }),
    ];
    const behind = async () => (await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [NAME])).rows[0].n;
    const holder = new Client({ connectionString: direct });
    await holder.connect();
    try {
      await holder.query(`BEGIN; LOCK TABLE "session", "verification" IN ACCESS EXCLUSIVE MODE`);
      for (let round = 1; round <= 2; round += 1) {
        const work = roadsOfLocks.flatMap((road) => many(3, road)).map((one) => outcome(one));
        await vi.waitFor(async () => expect(await behind()).toBeGreaterThanOrEqual(work.length), { timeout: 2_000 });
        expect(await Promise.all(work)).toEqual(work.map(() => "an error"));
      }
      await vi.waitFor(async () => expect(await behind()).toBe(0), { timeout: LIMIT });
    } finally {
      await holder.query("COMMIT");
      await holder.end();
    }
    // A write that ended with an error is not done later, when the lock goes away.
    expect(await outcome(page(), 2_000)).toBe("Ada");
    expect((await sessions.betterAuthDb.execute(sql`SELECT 1 FROM "verification" WHERE identifier = 'late'`)).rows).toEqual([]);
    await full();
  });

  it("lets a slow statement finish, and a refused one keeps its connection", async () => {
    const pid = async () => (await sessions.betterAuthDb.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0]?.pid;
    const before = await pid();
    expect(await outcome(sessions.betterAuthDb.execute(sql.raw(`SELECT pg_sleep(${(LIMIT - 1_500) / 1_000})`)))).not.toBe("an error");
    await expect(sessions.betterAuthDb.transaction((tx) => tx.execute(sql`SELECT 1/0`))).rejects.toThrow();
    expect(await pid()).toBe(before);
  });

  // Last: the wire goes silent for all pools.
  it.each(others)("ends ten silent reads of %s too, and the next one works", async (_what, load) => {
    const pool = await load();
    const read = async () => (await pool.query("SELECT 'Ada' AS name")).rows[0]?.name;
    expect(await outcome(Promise.all(many(PLACES, read)), 2_000)).toEqual(many(PLACES, () => "Ada" as never));
    postgres.silence();
    expect(await Promise.all(many(PLACES, read).map((one) => outcome(one)))).toEqual(many(PLACES, () => "an error" as never));
    expect(await outcome(Promise.all(many(PLACES, read)), 2_000)).toEqual(many(PLACES, () => "Ada" as never));
    await pool.end();
  });
});
