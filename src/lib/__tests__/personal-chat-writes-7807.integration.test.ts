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

import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
/** Runs once, between the check of a save and its write. */
const between = vi.hoisted(() => ({ checkAndWrite: null as (() => void) | null }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => signedIn.session,
  requireAuthSession: async () => signedIn.session,
}));
// The writer loads its query builders with a `require("@/lib/...")` that only the
// bundler resolves. Here the same builders run against the same database, and the
// writer's own reading of a conflict (`isStatementAbort`) decides the answer.
vi.mock("@/lib/database", async (importOriginal) => {
  const sync = await import("@/lib/postgres-sync");
  const { buildAssistantThreadMirrorQueries } = await import("@/lib/project-inheritance");
  type Options = { assistantMirrorOrgId?: string | null; actorUserId?: string | null; checked?: never };
  return {
    ...(await importOriginal<typeof import("@/lib/database")>()),
    upsertChatThreadInDatabase: (thread: { id: string }, options?: Options) => {
      const meanwhile = between.checkAndWrite;
      between.checkAndWrite = null;
      meanwhile?.();
      try {
        sync.runPostgresQueriesSync({
          connectionString: process.env.SUPABASE_DB_URL ?? "",
          transaction: true,
          queries: buildAssistantThreadMirrorQueries({
            schemaName: process.env.SUPABASE_SCHEMA!, thread,
            explicitMirrorOrgId: options?.assistantMirrorOrgId ?? null,
            actorUserId: options?.actorUserId ?? null,
            checked: options?.checked,
          }),
        });
      } catch (error) {
        if (options?.checked !== undefined && sync.isStatementAbort(error)) return "conflict";
        throw error;
      }
      return "saved";
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#7807 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const suffix = randomUUID().slice(0, 8);
const schema = `cinatra_x7807w_${suffix}`;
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
type Chat = "personal" | "personal, with a team" | "team" | "of nobody";
const cases: Array<{ way: Way; chat: Chat; person: Person; allowed: boolean }> = [];
for (const way of ["save", "save from a widget", "rename"] as const) {
  for (const chat of ["personal", "personal, with a team", "team", "of nobody"] as const) {
    for (const person of Object.keys(people) as Person[]) {
      cases.push({
        way, chat, person,
        allowed:
          way === "save from a widget" ? chat === "personal" && person === "owner"
          : chat === "team" ? person !== "outsider"
          : chat === "of nobody" || person === "owner",
      });
    }
  }
}

describe.skipIf(!HAS_DB)("who changes a chat (cinatra#7807)", () => {
  let db: Client;
  const before = { schema: process.env.SUPABASE_SCHEMA, ready: globalThis.__cinatraPostgresSchemaInitialized };

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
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
    const turns = await db.query(`SELECT id, content FROM "${schema}".assistant_turns WHERE thread_id = $1 ORDER BY id`, [id]);
    return { thread: thread.rows, turns: turns.rows };
  }

  async function change(way: Way, id: string, person: Person): Promise<number | null> {
    signIn(person);
    if (way === "rename") {
      await (await import("../../../packages/chat/src/actions")).renameChatThread(id, "changed");
      return null;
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
    (await upsert())({ ...payload(id, "original"), ...ownedBy(chat) }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    const status = await change(way, id, person);
    const now = await stored(id);
    if (!allowed) {
      expect(now).toEqual(original);
      if (status) expect(status).toBe(way === "save" ? 403 : 404);
      return;
    }
    if (status) expect(status).toBe(200);
    // Whose chat it is stays; a chat of nobody takes the organization of its writer, as before.
    expect(now.thread).toEqual([
      { ...original.thread[0], title: "changed", ...(way === "save" ? { org_id: now.thread[0].org_id } : {}) },
    ]);
    if (way === "rename") expect(now.turns).toEqual(original.turns);
    else expect(JSON.stringify(now.turns)).toContain("changed");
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
        queries: ["assistant_threads WHERE id", "assistant_turns WHERE thread_id"].map((from) => ({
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
    if (status !== 200) return expect(read()).toEqual(meanwhile);
    const now = await stored(id);
    expect(now.thread).toMatchObject([{ title: "changed", owner_user_id: idOf("owner"), org_id: org }]);
    expect(now.turns).toHaveLength(1);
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

  it("a rename changes the title of the chat as it is by then, and nothing else", async () => {
    const id = randomUUID();
    const save = await upsert();
    save({ ...payload(id, "original"), ...own }, { assistantMirrorOrgId: org });
    // A message that arrives while the rename is on its way stays.
    save({ ...payload(id, "newer message"), ...own }, { assistantMirrorOrgId: org });
    const original = await stored(id);
    await change("rename", id, "owner");
    expect(await stored(id)).toEqual({ ...original, thread: [{ ...original.thread[0], title: "changed" }] });
  });
});
