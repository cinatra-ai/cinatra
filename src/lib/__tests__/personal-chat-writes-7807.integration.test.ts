/**
 * A CHAT IS SAVED AND RENAMED FOR THE PERSON WHO WAS CHECKED, ON A REAL DATABASE
 * (cinatra#7807).
 *
 * Every refused write compares the whole stored chat before and after. In the
 * second half the stored chat is replaced while the request is answered: by another
 * person's, by one of another team or organization, or by none.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { randomUUID } from "node:crypto";
import Module from "node:module";

import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Named in front of every import: the writer reads its schema when it is loaded.
const lane = vi.hoisted(() => {
  const before = process.env.SUPABASE_SCHEMA;
  const schema = `cinatra_x7807w_${Math.random().toString(36).slice(2, 10)}`;
  process.env.SUPABASE_SCHEMA = schema;
  return { before, schema };
});
const signedIn = vi.hoisted(() => ({ session: null as unknown }));
/** Runs once, between the check of a save and its write. */
const between = vi.hoisted(() => ({ checkAndWrite: null as (() => void) | null, sent: [] as string[] }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      // In front of the transaction of a save, which is after its check.
      const meanwhile = input.transaction ? between.checkAndWrite : null;
      if (meanwhile) {
        between.checkAndWrite = null;
        meanwhile();
      }
      between.sent.push(...input.queries.map((query) => query.text));
      return actual.runPostgresQueriesSync(input);
    },
  };
});
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => signedIn.session,
  requireAuthSession: async () => signedIn.session,
}));
vi.mock("@/lib/database", () => vi.importActual("../database"));
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#7807 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const suffix = randomUUID().slice(0, 8);
const { schema } = lane;
const org = `org-7807w-${suffix}`;
const otherOrg = `org-7807w-other-${suffix}`;
const team = `team-7807w-${suffix}`;
const otherTeam = `team-7807w-other-${suffix}`;

const people = {
  owner: { org, orgRole: "member", role: "user" },
  member: { org, orgRole: "member", role: "user" },
  "organization administrator": { org, orgRole: "admin", role: "user" },
  "workspace administrator": { org: otherOrg, orgRole: "member", role: "user,admin" },
  outsider: { org: otherOrg, orgRole: "owner", role: "user" },
} as const;
type Person = keyof typeof people;
const idOf = (person: Person) => `${person.replace(" ", "-")}-7807w-${suffix}`;

type Way = "save" | "save from a widget" | "rename";
type Chat = "personal" | "personal, with a team" | "team" | "of nobody" | "personal, in no organization" | "of nobody, in no organization";
const cases: Array<{ way: Way; chat: Chat; person: Person; allowed: boolean }> = [];
for (const way of ["save", "save from a widget", "rename"] as const) {
  for (const chat of ["personal", "personal, with a team", "team", "of nobody", "personal, in no organization", "of nobody, in no organization"] as const) {
    for (const person of Object.keys(people) as Person[]) {
      cases.push({
        way, chat, person,
        allowed:
          way === "save from a widget" ? chat === "personal" && person === "owner"
          : chat === "team" ? person !== "outsider"
          : chat.startsWith("of nobody") || person === "owner",
      });
    }
  }
}

describe.skipIf(!HAS_DB)("who changes a chat (cinatra#7807)", () => {
  let db: Client;
  const before = { schema: lane.before, ready: globalThis.__cinatraPostgresSchemaInitialized };

  // The writer loads its query builders with a `require` that only the bundler
  // resolves. Here the same modules are handed to it, so the writer itself runs.
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;

  beforeAll(async () => {
    const handed: Record<string, unknown> = {
      "@/lib/project-inheritance": await import("@/lib/project-inheritance"),
      "@/lib/artifacts/artifact-refs-store": await import("@/lib/artifacts/artifact-refs-store"),
    };
    loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
      return handed[request] ?? load.call(this, request, ...rest);
    };
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    for (const id of [org, otherOrg]) {
      await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
    }
    for (const id of [team, otherTeam]) {
      await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [id, org]);
    }
    for (const person of Object.keys(people) as Person[]) {
      const id = idOf(person);
      await db.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $1 || '@example.test', true, now(), now())`,
        [id],
      );
      await db.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $1, $3, now())`,
        [id, people[person].org, people[person].orgRole],
      );
    }
  }, 300_000);

  afterAll(async () => {
    loader._load = load;
    try {
      const ids = (Object.keys(people) as Person[]).map(idOf);
      await db.query(`DELETE FROM public."member" WHERE id = ANY($1)`, [ids]);
      await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [ids]);
      await db.query(`DELETE FROM public."team" WHERE id = ANY($1)`, [[team, otherTeam]]);
      await db.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[org, otherOrg]]);
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      globalThis.__cinatraPostgresSchemaInitialized = before.ready;
      if (before.schema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = before.schema;
      await db.end();
    }
  });

  beforeEach(() => {
    between.checkAndWrite = null;
  });

  function signIn(person: Person) {
    signedIn.session = {
      user: { id: idOf(person), role: people[person].role },
      session: { activeOrganizationId: people[person].org },
    };
  }

  type Owned = { ownerUserId?: string; teamId?: string };
  const ownedBy = (chat: Chat): Owned => ({
    ...(chat.startsWith("personal") ? { ownerUserId: idOf("owner") } : {}),
    ...(chat === "team" || chat === "personal, with a team" ? { teamId: team } : {}),
  });
  const payload = (id: string, title: string) => {
    const at = "2026-01-01T00:00:00.000Z";
    return { id, title, createdAt: at, updatedAt: at, messages: [{ id: `m-${title}`, role: "user", content: title, createdAt: at }] };
  };
  const upsert = async () => (await import("@/lib/database")).upsertChatThreadInDatabase;

  async function stored(id: string) {
    const thread = await db.query(`SELECT * FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
    const turns = await db.query(`SELECT * FROM "${schema}".assistant_turns WHERE thread_id = $1 ORDER BY id`, [id]);
    const paused = await db.query(`SELECT * FROM "${schema}".assistant_thread_pause_state WHERE thread_id = $1 ORDER BY participant_id`, [id]);
    return { thread: thread.rows, turns: turns.rows, paused: paused.rows };
  }
  const pause = (id: string) =>
    db.query(`INSERT INTO "${schema}".assistant_thread_pause_state (thread_id, participant_id) VALUES ($1, 'paused-7807')`, [id]);

  /** The status of a save, or what a rename answers. */
  async function change(way: Way, id: string, person: Person): Promise<number | boolean> {
    signIn(person);
    between.sent.length = 0;
    if (way === "rename") {
      const { renameAssistantThread } = await import("@/lib/assistant-thread-store");
      return renameAssistantThread({
        threadId: id, title: "changed", actorUserId: idOf(person), isPlatformAdmin: people[person].role.includes("admin"),
      });
    }
    const http = await import("@/lib/assistant-thread-http");
    const request = new Request("https://app.test/api/assistants/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload(id, "changed")),
    });
    const res = way === "save"
      ? await http.handleSaveAssistantThread(request)
      : await http.handleSaveAssistantThreadForWidget(request, { userId: idOf(person), orgId: people[person].org });
    return res.status;
  }

  it.each(cases)("$way / $chat / $person: allowed $allowed", async ({ way, chat, person, allowed }) => {
    const id = randomUUID();
    const anchor = chat.endsWith("in no organization") ? null : org;
    (await upsert())({ ...payload(id, "original"), ...ownedBy(chat) }, { assistantMirrorOrgId: anchor });
    await pause(id);
    const original = await stored(id);
    // A chat that names a team is stored without an organization.
    const anchored = ownedBy(chat).teamId ? null : anchor;
    expect(original.thread).toMatchObject([{ org_id: anchored }]);
    const status = await change(way, id, person);
    const now = await stored(id);
    if (!allowed) {
      expect(now).toEqual(original);
      expect(status).toBe(way === "rename" ? false : way === "save" ? 403 : 404);
      return;
    }
    expect(status).toBe(way === "rename" ? true : 200);
    // Whose chat it is stays. A save gives a chat without a team and without an
    // organization the one its writer acts in, as before.
    const then = way === "save" && !ownedBy(chat).teamId ? (anchor ?? people[person].org) : anchored;
    expect(now.thread).toEqual([{ ...original.thread[0], title: "changed", org_id: then }]);
    if (way === "rename") expect(now).toMatchObject({ turns: original.turns, paused: original.paused });
    else expect(now.turns.map((turn) => turn.content.content)).toEqual(["changed"]);
  });

  type Stored = Owned & { org?: string };
  const own: Stored = { ownerUserId: idOf("owner"), org };
  const others: Stored = { ownerUserId: idOf("member"), org };
  it.each<[string, Exclude<Way, "rename">, Stored | null, Stored | null, number]>([
    ["a new chat, which another person saves meanwhile", "save", null, others, 409],
    ["a new chat, which a team gets meanwhile", "save", null, { teamId: team }, 409],
    ["a new chat, which the same person starts in another organization meanwhile", "save", null, { ...own, org: otherOrg }, 409],
    ["a new chat, which the same person starts meanwhile", "save", null, own, 200],
    ["a chat that another person's replaces meanwhile", "save", own, others, 409],
    ["a chat that gets a team meanwhile", "save", own, { ...own, teamId: team }, 409],
    ["a chat that one in another organization replaces meanwhile", "save", own, { ...own, org: otherOrg }, 409],
    ["a chat that is deleted meanwhile", "save", own, null, 409],
    ["a team's chat that another team's replaces meanwhile", "save", { teamId: team }, { teamId: otherTeam }, 409],
    ["a chat that another person's replaces meanwhile", "save from a widget", own, others, 404],
    ["a chat that one in another organization replaces meanwhile", "save from a widget", own, { ...own, org: otherOrg }, 404],
    ["a chat that is deleted meanwhile", "save from a widget", own, null, 404],
  ])("%s (%s)", async (_what, way, first, then, status) => {
    const save = await upsert();
    const id = randomUUID();
    const write = ({ org: anchor, ...owned }: Stored, title: string) =>
      save({ ...payload(id, title), ...owned }, { assistantMirrorOrgId: anchor ?? null });
    if (first) write(first, "original");
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const read = () =>
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: ["assistant_threads WHERE id", "assistant_turns WHERE thread_id", "assistant_thread_pause_state WHERE thread_id"].map((from) => ({
          text: `SELECT to_jsonb(t) AS row FROM (SELECT * FROM "${schema}".${from} = $1) t`, values: [id],
        })),
      }).map((result) => result.rows);
    let meanwhile: unknown;
    between.checkAndWrite = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
      });
      if (then) write(then, "meanwhile");
      meanwhile = read();
    };
    expect(await change(way, id, first?.teamId ? "member" : "owner")).toBe(status);
    // The other write happened between the check and the save.
    expect(meanwhile).toBeDefined();
    if (status !== 200) return expect(read()).toEqual(meanwhile);
    const now = await stored(id);
    expect(now.thread).toMatchObject([{ title: "changed", owner_user_id: idOf("owner"), org_id: org }]);
    expect(now.turns.map((turn) => turn.content.content)).toEqual(["changed"]);
  });

  it("a save that fails for another reason fails, and is no conflict", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), ...own }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    await db.query(`ALTER TABLE "${schema}".assistant_turns ADD CONSTRAINT no_changes CHECK (content::text NOT LIKE '%changed%') NOT VALID`);
    try {
      await expect(change("save", id, "owner")).rejects.toThrow("no_changes");
    } finally {
      await db.query(`ALTER TABLE "${schema}".assistant_turns DROP CONSTRAINT no_changes`);
    }
    expect(await stored(id)).toEqual(original);
  });

  it("a save that divides by zero for another reason fails, and is no conflict", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), ...own }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    await db.query(
      `ALTER TABLE "${schema}".assistant_turns ADD CONSTRAINT no_changes
       CHECK (1 / (CASE WHEN content::text LIKE '%changed%' THEN 0 ELSE 1 END) = 1) NOT VALID`,
    );
    try {
      await expect(change("save", id, "owner")).rejects.toThrow("division by zero");
    } finally {
      await db.query(`ALTER TABLE "${schema}".assistant_turns DROP CONSTRAINT no_changes`);
    }
    expect(await stored(id)).toEqual(original);
  });

  /** In a block that the database runs: go on once `seen` has a row. */
  const until = (seen: string) => `WHILE NOT EXISTS (${seen}) LOOP
      IF clock_timestamp() > statement_timestamp() + interval '15 seconds' THEN RAISE EXCEPTION 'waited too long'; END IF;
      PERFORM pg_sleep(0.05); PERFORM pg_stat_clear_snapshot();
    END LOOP;`;

  it("a rename of a team's chat writes nothing when the membership is withdrawn at the same time", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), teamId: team }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    const member = idOf("member");
    const other = new Client({ connectionString: DB_URL });
    await other.connect();
    try {
      // The database runs this by itself: the withdrawal is committed only once the rename is seen waiting for it,
      // and fails when nothing waits.
      const withdrawal = other.query(
        `BEGIN; DELETE FROM public."member" WHERE id = '${member}';
         DO $$ BEGIN ${until(`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`)} END $$; COMMIT`,
      );
      await vi.waitFor(async () => {
        const asleep = await db.query(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND datname = current_database() AND query LIKE '%' || $1 || '%'`,
          [member],
        );
        expect(asleep.rowCount).toBe(1);
      });
      expect(await change("rename", id, "member")).toBe(false);
      await withdrawal;
      expect((await db.query(`SELECT 1 FROM public."member" WHERE id = $1`, [member])).rowCount).toBe(0);
      expect(await stored(id)).toEqual(original);
    } finally {
      await other.end();
      await db.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $1, 'member', now())
         ON CONFLICT DO NOTHING`,
        [member, org],
      );
    }
  });

  it("a rename goes by the membership of the team the chat has when it is written", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), teamId: team }, { assistantMirrorOrgId: org });
    const member = idOf("member");
    const second = `${member}-second`;
    const elsewhere = `team-7807w-elsewhere-${suffix}`;
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [elsewhere, otherOrg]);
    await db.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`, [second, otherOrg, member]);
    const holding = new Client({ connectionString: DB_URL });
    const replacing = new Client({ connectionString: DB_URL });
    await Promise.all([holding.connect(), replacing.connect()]);
    try {
      // Both run in the database by themselves, each waiting for what it sees there and not for a time.
      const [holder, replacer] = await Promise.all(
        [holding, replacing].map(async (client) => Number((await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid)),
      );
      // The first membership is held until the other transaction has switched the team and is withdrawing the second.
      const held = holding.query(
        `BEGIN; UPDATE public."member" SET role = role WHERE id = '${member}';
         DO $$ BEGIN ${until(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = ${replacer}`)} END $$; COMMIT`,
      );
      // Once the rename waits for that membership: the chat becomes one of the other team, and the membership
      // there is withdrawn, not yet committed while the rename goes on.
      const replaced = replacing.query(
        `DO $$ BEGIN
           ${until(`SELECT 1 FROM pg_stat_activity WHERE ${holder} = ANY(pg_blocking_pids(pid))`)}
           UPDATE "${schema}".assistant_threads SET team_id = '${elsewhere}' WHERE id = '${id}';
           COMMIT;
           DELETE FROM public."member" WHERE id = '${second}';
           PERFORM pg_advisory_xact_lock(7807);
           PERFORM pg_sleep(3);
         END $$`,
      );
      await vi.waitFor(async () => {
        const waiting = await db.query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'PgSleep'`, [holder]);
        expect(waiting.rowCount).toBe(1);
      });
      expect(await change("rename", id, "member")).toBe(false);
      await Promise.all([held, replaced]);
      expect((await stored(id)).thread).toMatchObject([{ title: "original", team_id: elsewhere }]);
    } finally {
      await Promise.all([holding.end(), replacing.end()]);
      await db.query(`DELETE FROM public."member" WHERE id = $1`, [second]);
      await db.query(`DELETE FROM public."team" WHERE id = $1`, [elsewhere]);
    }
  });

  it("a failure that only carries a similar name is no conflict", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), ...own }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    await db.query(`ALTER TABLE "${schema}".assistant_turns ADD CONSTRAINT "cinatra-thread-guard-other" CHECK (content::text NOT LIKE '%changed%') NOT VALID`);
    try {
      await expect(change("save", id, "owner")).rejects.toThrow("cinatra-thread-guard-other");
    } finally {
      await db.query(`ALTER TABLE "${schema}".assistant_turns DROP CONSTRAINT "cinatra-thread-guard-other"`);
    }
    expect(await stored(id)).toEqual(original);
  });

  it("a rename writes the title alone, and never a message", async () => {
    const id = randomUUID();
    (await upsert())({ ...payload(id, "original"), ...own }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    await change("rename", id, "owner");
    // One writing statement, so no message that arrives meanwhile can be written over.
    const writes = between.sent.filter((text) => /\b(INSERT INTO|UPDATE|DELETE FROM)\s+"/.test(text));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^UPDATE "[^"]+"\."assistant_threads" AS at SET title = \$2\s+WHERE/);
    expect(await stored(id)).toEqual({ ...original, thread: [{ ...original.thread[0], title: "changed" }] });
  });

  it.each([
    ["into a team's chat", true],
    ["that starts a team's chat", false],
  ])("a save %s writes nothing when the person leaves the organization meanwhile", async (_what, exists) => {
    const id = randomUUID();
    if (exists) (await upsert())({ ...payload(id, "original"), teamId: team }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    const member = idOf("member");
    signIn("member");
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    between.checkAndWrite = () => {
      runPostgresQueriesSync({ connectionString: DB_URL, queries: [{ text: `DELETE FROM public."member" WHERE id = $1`, values: [member] }] });
    };
    try {
      const { handleSaveAssistantThread } = await import("@/lib/assistant-thread-http");
      const res = await handleSaveAssistantThread(
        new Request("https://app.test/api/assistants/threads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...payload(id, "changed"), teamId: team }),
        }),
      );
      expect(res.status).toBe(409);
      expect(between.checkAndWrite).toBeNull();
      expect(await stored(id)).toEqual(original);
    } finally {
      await db.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $1, 'member', now())
         ON CONFLICT DO NOTHING`,
        [member, org],
      );
    }
  });
});
