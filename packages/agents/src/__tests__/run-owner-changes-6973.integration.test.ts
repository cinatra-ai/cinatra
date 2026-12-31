/**
 * cinatra#6973, on a real database: a change of the people who own a run asks who may make it when it is made.
 * Another session holds the run, takes something from the person who asks, and commits while the change waits.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { runAllCleanups } from "./__fixtures__/integration-fixture-helpers";

const url = process.env.SUPABASE_DB_URL ?? "";
/** The database that the actions use. */
const used = { url };
const schema = `test_run_owners_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const starter = `starter-${randomUUID()}`;
const first = `first-${randomUUID()}`;
const second = `second-${randomUUID()}`;
const third = `third-${randomUUID()}`;
const administrator = `administrator-${randomUUID()}`;
const installer = `installer-${randomUUID()}`;
const newcomer = `newcomer-${randomUUID()}`;
const people = [starter, first, second, third, administrator, installer, newcomer];

/** Who is signed in. The session of the administrator says so also after the role is gone. */
const session = vi.hoisted(() => ({ user: "", isAdmin: false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  getActorContext: async () => ({
    principalType: "HumanUser",
    principalId: session.user,
    platformRole: session.isAdmin ? "platform_admin" : "member",
  }),
  requireAuthSession: async () => ({ user: { id: session.user, role: session.isAdmin ? "admin" : "user" } }),
}));
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  postgresSchema: schema,
  getPostgresConnectionString: () => used.url,
}));

describe.skipIf(!url || isPlaceholderDbUrl(url))("who may change the owners of a run", () => {
  const client = new Client({ connectionString: url });
  const other = new Client({ connectionString: url });
  let add: (kind: string, id: string, user: string) => Promise<unknown>;
  let remove: typeof add;
  let removeStarter: (id: string) => Promise<unknown>;
  let id: string;

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    await client.connect();
    await other.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    await client.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [org]);
    for (const user of people) {
      await client.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES ($1, $1, $2, true, now(), now())`, [user, `${user}@example.test`]);
    }
    await loadTheActions();
  }, 90_000);

  async function loadTheActions() {
    const { addExtensionCoOwner, removeExtensionCoOwner } = await import("@cinatra-ai/extensions/permissions-actions");
    const { removeRunOwner } = await import("../run-sharing-actions");
    [add, remove, removeStarter] = [addExtensionCoOwner, removeExtensionCoOwner, removeRunOwner];
  }

  afterAll(async () => {
    vi.unstubAllEnvs();
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    const pool = globalThis.__cinatraAgentBuilderPool;
    globalThis.__cinatraAgentBuilderPool = undefined;
    await runAllCleanups([
      () => pool?.end(),
      () => getPostgresAsyncPool(url).end(),
      () => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
      () => client.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [people]),
      () => client.query(`DELETE FROM public."organization" WHERE id = $1`, [org]),
      () => other.end(),
      () => client.end(),
    ]);
  });

  beforeEach(async () => {
    id = randomUUID();
    const template = randomUUID();
    await client.query(`INSERT INTO "${schema}".agent_templates
      (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
      VALUES ($1, $2, 'organization', $2, 'test', 'test', '[]', '{}', '{}', $3)`, [template, org, `@example/test-${template}`]);
    await client.query(`INSERT INTO "${schema}".agent_runs (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
      VALUES ($1, $2, $3, 'completed', '{}', $4, $5)`, [id, template, org, starter, randomUUID()]);
    const policy = { runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: true };
    for (const [kind, resource, installedBy] of [["agent_template", template, null], ["agent_run", id, installer]]) {
      await client.query(`INSERT INTO "${schema}".extension_access_policy (resource_kind, resource_id, policy, installed_by_user_id)
        VALUES ($1, $2, $3, $4)`, [kind, resource, JSON.stringify(policy), installedBy]);
    }
    for (const user of [first, second, third]) await giveTo(user);
    await client.query(`UPDATE public."user" SET role = 'user, admin' WHERE id = $1`, [administrator]);
  });

  async function giveTo(user: string) {
    await client.query(`INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
      VALUES ('agent_run', $1, $2, $3)`, [id, user, starter]);
    await client.query(`INSERT INTO "${schema}".run_co_owners (run_id, user_id, granted_by) VALUES ($1, $2, $3)`, [id, user, starter]);
  }

  async function owners() {
    const { rows } = await client.query(`SELECT run_by AS user_id FROM "${schema}".agent_runs WHERE id = $1 AND run_by IS NOT NULL
      UNION ALL SELECT user_id FROM "${schema}".extension_co_owners WHERE resource_kind = 'agent_run' AND resource_id = $1`, [id]);
    return rows.map((row) => row.user_id as string).sort();
  }

  /** The one session that waits for a session, read from the database. */
  const waitsFor = (pid: number) => vi.waitFor(async () => {
    const { rows } = await client.query("SELECT pid FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))", [pid]);
    expect(rows).toHaveLength(1);
    return rows[0].pid as number;
  }, { timeout: 3_000, interval: 20 });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Another session holds the run and does its work; it commits when the change waits for it. A change that does not wait fails the test. */
  async function whileTheRunIsHeld<T>(work: string, values: string[], change: () => Promise<T>): Promise<T> {
    await other.query("BEGIN");
    try {
      const { rows } = await other.query(`SELECT pg_backend_pid() AS pid FROM "${schema}".agent_runs WHERE id = $1 FOR NO KEY UPDATE`, [id]);
      await other.query(work, values);
      let over = false;
      const answer = change().finally(() => { over = true; });
      await vi.waitFor(async () => {
        const waiting = await client.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))", [rows[0].pid]);
        expect(over || waiting.rows.length > 0).toBe(true);
      }, { timeout: 10_000, interval: 20 });
      const waited = !over;
      await other.query("COMMIT");
      const result = await answer;
      expect(waited, "the change waited for the run").toBe(true);
      return result;
    } catch (error) {
      await other.query("ROLLBACK");
      throw error;
    }
  }

  const removal = () => `DELETE FROM "${schema}".extension_co_owners WHERE resource_kind = 'agent_run' AND resource_id = $1 AND user_id = $2`;
  const CHANGES = {
    "adding a person": { change: () => add("agent_run", id, newcomer), after: [starter, first, second, newcomer] },
    "removing a co-owner": { change: () => remove("agent_run", id, second), after: [starter, first] },
    "removing the starter": { change: () => removeStarter(id), after: [first, second] },
  };
  type Change = keyof typeof CHANGES;
  const ALL = Object.keys(CHANGES) as Change[];
  const LOSSES: [string, string, () => [string, string[]], string[], Change[]][] = [
    ["a co-owner who is removed", first, () => [removal(), [id, first]], [starter, second, third], ALL],
    ["a starter who is removed", starter, () => [`UPDATE "${schema}".agent_runs SET run_by = NULL WHERE id = $1`, [id]], [first, second, third], ALL],
    ["an administrator who loses the role", administrator, () => [`UPDATE public."user" SET role = 'nonadmin,user' WHERE id = $1`, [administrator]], [starter, first, second, third], ALL],
    // An installer may not remove the starter.
    ["an installer who is replaced", installer, () => [`UPDATE "${schema}".extension_access_policy SET installed_by_user_id = NULL WHERE resource_id = $1`, [id]], [starter, first, second, third], ALL.slice(0, 2)],
  ];

  it.each(LOSSES.flatMap(([who, user, loss, left, changes]) => changes.map((what) => ({ who, user, loss, left, what }))))(
    "$what is refused for $who at the same time",
    async ({ user, loss, left, what }) => {
      Object.assign(session, { user, isAdmin: user === administrator });
      const [work, values] = loss();
      expect(await whileTheRunIsHeld(work, values, CHANGES[what].change)).toEqual({ ok: false, error: "forbidden" });
      expect(await owners()).toEqual([...left].sort());
    },
  );

  const WHO = [["a co-owner", first], ["the starter", starter], ["an administrator", administrator], ["an installer", installer]] as const;
  it.each(ALL.flatMap((what) => WHO.filter(([who]) => what !== "removing the starter" || who !== "an installer").map(([who, user]) => ({ what, who, user }))))(
    "$what is saved for $who when somebody else is removed at the same time",
    async ({ what, user }) => {
      Object.assign(session, { user, isAdmin: user === administrator });
      expect(await whileTheRunIsHeld(removal(), [id, third], CHANGES[what].change)).toEqual({ ok: true });
      expect(await owners()).toEqual([...CHANGES[what].after].sort());
    },
  );

  it("the starter stays when the last co-owner is removed at the same time", async () => {
    await client.query(removal().replace("user_id = $2", "user_id <> $2"), [id, first]);
    Object.assign(session, { user: starter, isAdmin: false });
    const answer = await whileTheRunIsHeld(removal(), [id, first], () => removeStarter(id));
    expect(answer).toEqual({ ok: false, error: "last_owner" });
    expect(await owners()).toEqual([starter]);
  });

  it("the last co-owner stays when the starter is removed at the same time", async () => {
    await client.query(removal().replace("user_id = $2", "user_id = ANY ($2)"), [id, [third]]);
    Object.assign(session, { user: first, isAdmin: false });
    const work = `UPDATE "${schema}".agent_runs SET run_by = NULL WHERE id = $1`;
    expect(await whileTheRunIsHeld(work, [id], () => remove("agent_run", id, second))).toEqual({ ok: true });
    expect(await owners()).toEqual([first]);
    // Somebody who is not an owner leaves nothing to refuse.
    expect(await remove("agent_run", id, second)).toEqual({ ok: true });
    await client.query(`UPDATE "${schema}".agent_runs SET run_by = $2 WHERE id = $1`, [id, starter]);
    expect(await whileTheRunIsHeld(work, [id], () => remove("agent_run", id, first))).toEqual({ ok: false, error: "last_owner" });
    expect(await owners()).toEqual([first]);
  });

  it("the last co-owner stays when the account of the starter no longer exists", async () => {
    await client.query(`UPDATE "${schema}".agent_runs SET run_by = $2 WHERE id = $1`, [id, `gone-${id}`]);
    Object.assign(session, { user: first, isAdmin: false });
    for (const user of [second, third]) expect(await remove("agent_run", id, user)).toEqual({ ok: true });
    expect(await remove("agent_run", id, first)).toEqual({ ok: false, error: "last_owner" });
    expect(await owners()).toEqual([first, `gone-${id}`]);
  });

  it.each(ALL)("%s is refused for a starter whose account no longer exists", async (what) => {
    const gone = `gone-${id}`;
    await client.query(`UPDATE "${schema}".agent_runs SET run_by = $2 WHERE id = $1`, [id, gone]);
    Object.assign(session, { user: gone, isAdmin: false });
    expect(await CHANGES[what].change()).toEqual({ ok: false, error: "forbidden" });
    expect(await owners()).toEqual([first, second, third, gone].sort());
  });

  it("the role of an administrator is read alike before and in the change, whatever blanks are around it", async () => {
    const { readUserIsPlatformAdminStrict } = await import("@/lib/better-auth-db");
    Object.assign(session, { user: administrator, isAdmin: true });
    // Every blank that `trim` takes away, and two signs that it keeps.
    const blanks = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((sign) => sign.trim() === "");
    expect(blanks.length).toBeGreaterThan(20);
    for (const around of [...blanks, blanks.join(""), "\u200b", "v"]) {
      await client.query(`UPDATE public."user" SET role = $2 WHERE id = $1`, [administrator, `user,${around}admin${around}`]);
      const may = await readUserIsPlatformAdminStrict(administrator);
      expect(may, JSON.stringify(around)).toBe(around.trim() === "");
      expect(await add("agent_run", id, newcomer), JSON.stringify(around)).toEqual(may ? { ok: true } : { ok: false, error: "forbidden" });
    }
  });

  it.each(ALL.flatMap((what) => [[what, "the starter", starter], [what, "an administrator", administrator]] as const))("%s, for %s, says so when the run is deleted at the same time, and changes nothing", async (what, _who, user) => {
    Object.assign(session, { user, isAdmin: user === administrator });
    const answer = await whileTheRunIsHeld(`DELETE FROM "${schema}".agent_runs WHERE id = $1`, [id], CHANGES[what].change);
    expect(answer).toEqual({ ok: false, error: "not_found" });
    expect(await owners()).toEqual([first, second, third].sort());
  });

  it("a change that waits too long for the run stores nothing and says so", async () => {
    Object.assign(session, { user: starter, isAdmin: false });
    const before = await owners();
    await other.query("BEGIN");
    await other.query(`SELECT id FROM "${schema}".agent_runs WHERE id = $1 FOR UPDATE`, [id]);
    try {
      for (const what of ALL) expect(await CHANGES[what].change()).toEqual({ ok: false, error: "access_not_saved" });
    } finally {
      await other.query("ROLLBACK");
    }
    expect(await owners()).toEqual(before);
  }, 60_000);

  it("each wait has its own limit: a change that waits for two others, longer than five seconds in all, is saved", async () => {
    Object.assign(session, { user: starter, isAdmin: false });
    const lock = `SELECT pg_backend_pid() AS pid FROM "${schema}".agent_runs WHERE id = $1 FOR NO KEY UPDATE`;
    const next = new Client({ connectionString: url });
    await next.connect();
    try {
      await other.query("BEGIN");
      await next.query("BEGIN");
      const { pid } = (await other.query(lock, [id])).rows[0];
      const queued = next.query(lock, [id]);
      const nextPid = await waitsFor(pid);
      const started = Date.now();
      const change = add("agent_run", id, newcomer);
      const changePid = await waitsFor(nextPid);
      await pause(3_000);
      await other.query("COMMIT");
      await queued;
      // The other session has the run now, and the change waits again.
      expect(await waitsFor(nextPid)).toBe(changePid);
      await pause(3_000);
      expect(await waitsFor(nextPid)).toBe(changePid);
      await next.query("COMMIT");
      expect(await change).toEqual({ ok: true });
      expect(Date.now() - started).toBeGreaterThan(5_000);
    } finally {
      await other.query("ROLLBACK");
      await next.end();
    }
    expect(await owners()).toContain(newcomer);
  }, 60_000);

  describe("with a database timeout of five seconds", () => {
    beforeAll(async () => {
      // The runner reads its timeout once, and one address has one pool.
      vi.resetModules();
      vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", "5000");
      used.url = `${url}${url.includes("?") ? "&" : "?"}application_name=short-timeout`;
      await loadTheActions();
    }, 90_000);

    afterAll(async () => {
      const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
      await getPostgresAsyncPool(used.url).end();
      used.url = url;
      vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", undefined);
      vi.resetModules();
      await loadTheActions();
    });

    it("changes that wait too long, one behind the other, store nothing and say so", async () => {
      Object.assign(session, { user: starter, isAdmin: false });
      const before = await owners();
      await other.query("BEGIN");
      const { pid } = (await other.query(`SELECT pg_backend_pid() AS pid FROM "${schema}".agent_runs WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      try {
        for (const what of ALL) expect(await CHANGES[what].change()).toEqual({ ok: false, error: "access_not_saved" });
        // The second waits for the first, and when that one has given up, for the other session.
        const one = add("agent_run", id, newcomer);
        const onePid = await waitsFor(pid);
        const two = remove("agent_run", id, second);
        const twoPid = await waitsFor(onePid);
        expect(await one).toEqual({ ok: false, error: "access_not_saved" });
        expect(await waitsFor(pid)).toBe(twoPid);
        expect(await two).toEqual({ ok: false, error: "access_not_saved" });
      } finally {
        await other.query("ROLLBACK");
      }
      expect(await owners()).toEqual(before);
    }, 60_000);

    it("a change that is slow for another reason fails with the error of the database and stores nothing", async () => {
      Object.assign(session, { user: starter, isAdmin: false });
      const before = await owners();
      await client.query(`CREATE FUNCTION "${schema}".slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(20); RETURN NEW; END $$`);
      await client.query(`CREATE TRIGGER slow BEFORE INSERT ON "${schema}".extension_co_owners FOR EACH ROW EXECUTE FUNCTION "${schema}".slow()`);
      try {
        await expect(add("agent_run", id, newcomer)).rejects.toMatchObject({ code: "57014" });
      } finally {
        await client.query(`DROP FUNCTION "${schema}".slow() CASCADE`);
      }
      expect(await owners()).toEqual(before);
    }, 60_000);
  });
});
