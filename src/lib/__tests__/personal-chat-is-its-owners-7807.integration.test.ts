/**
 * A PERSONAL CHAT IS ITS OWNER'S ALONE, ON A REAL DATABASE (cinatra#7807).
 *
 * One case per way, chat and person. The people, their memberships and the chats
 * are rows; only the session is handed in. Every refused case also compares the
 * answer with the one for a chat that does not exist.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => signedIn.session,
  requireAuthSession: async () => signedIn.session,
}));
// The two writers load their query builders with a `require("@/lib/...")` that only
// the bundler resolves. Here the same builders run against the same database.
vi.mock("@/lib/database", async (importOriginal) => {
  const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
  const { buildAssistantThreadMirrorQueries, buildAssistantThreadMirrorDeleteQuery } = await import("@/lib/project-inheritance");
  const run = (queries: Parameters<typeof runPostgresQueriesSync>[0]["queries"]) =>
    runPostgresQueriesSync({ connectionString: process.env.SUPABASE_DB_URL ?? "", transaction: true, queries });
  return {
    ...(await importOriginal<typeof import("@/lib/database")>()),
    upsertChatThreadInDatabase: (
      thread: { id: string },
      options?: { assistantMirrorOrgId?: string | null; actorUserId?: string | null },
    ) => {
      run(buildAssistantThreadMirrorQueries({
        schemaName: process.env.SUPABASE_SCHEMA!, thread,
        explicitMirrorOrgId: options?.assistantMirrorOrgId ?? null, actorUserId: options?.actorUserId ?? null,
      }));
    },
    deleteChatThreadFromDatabase: (id: string) => {
      run([buildAssistantThreadMirrorDeleteQuery(process.env.SUPABASE_SCHEMA!, id)]);
    },
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#7807 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const suffix = randomUUID().slice(0, 8);
const schema = `cinatra_x7807_${suffix}`;
const org = `org-7807-${suffix}`;
const otherOrg = `org-7807-other-${suffix}`;
const team = `team-7807-${suffix}`;

/** `role` is the workspace role, `orgRole` the one in the organization of the chats. */
const people = {
  owner: { org, orgRole: "member", role: "user" },
  member: { org, orgRole: "member", role: "user" },
  "organization administrator": { org, orgRole: "admin", role: "user" },
  "organization owner": { org, orgRole: "owner", role: "user" },
  "workspace administrator": { org: otherOrg, orgRole: "member", role: "user,admin" },
  outsider: { org: otherOrg, orgRole: "owner", role: "user" },
} as const;
type Person = keyof typeof people;
const idOf = (person: Person) => `${person.replace(" ", "-")}-7807-${suffix}`;

const ways = ["read", "name in the page", "list", "rename", "save", "continue", "pause an assistant", "delete"] as const;
type Way = (typeof ways)[number];
type Case = { way: Way; chat: "personal" | "personal, with a team" | "team"; person: Person; allowed: boolean };

const cases: Case[] = [];
for (const way of ways) {
  for (const person of Object.keys(people) as Person[]) {
    cases.push({ way, chat: "personal", person, allowed: person === "owner" });
  }
  cases.push({ way, chat: "personal, with a team", person: "member", allowed: false });
  cases.push({ way, chat: "personal, with a team", person: "workspace administrator", allowed: false });
  // The list of a person's own chats never holds a team's chat.
  if (way === "list") continue;
  for (const person of Object.keys(people) as Person[]) {
    const allowed = person !== "outsider" && (way !== "delete" || person.includes("organization") || person.includes("workspace"));
    if (person !== "owner") cases.push({ way, chat: "team", person, allowed });
  }
}

describe.skipIf(!HAS_DB)("who may use a chat (cinatra#7807)", () => {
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
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [team, org]);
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
      await db.query(`DELETE FROM public."team" WHERE id = $1`, [team]);
      await db.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[org, otherOrg]]);
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      globalThis.__cinatraPostgresSchemaInitialized = before.ready;
      if (before.schema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = before.schema;
      await db.end();
    }
  });

  function signIn(person: Person) {
    signedIn.session = {
      user: { id: idOf(person), role: people[person].role },
      // Everybody works in the organization of the chats, the way a page sends it.
      session: { activeOrganizationId: org },
    };
  }

  /** What the database holds of one chat: its title, its messages, its pauses. */
  async function stored(id: string) {
    const [thread, turns, pauses] = await Promise.all([
      db.query(`SELECT title, owner_user_id, team_id FROM "${schema}".assistant_threads WHERE id = $1`, [id]),
      db.query(`SELECT content FROM "${schema}".assistant_turns WHERE thread_id = $1 ORDER BY id`, [id]),
      db.query(`SELECT * FROM "${schema}".assistant_thread_pause_state WHERE thread_id = $1`, [id]),
    ]);
    return { thread: thread.rows, turns: turns.rows, pauses: pauses.rows };
  }

  const payload = (id: string, title: string) => ({
    id, title, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    messages: [{ id: `m-${id}`, role: "user", content: title, createdAt: "2026-01-01T00:00:00.000Z" }],
  });

  /** Takes the way and gives its whole answer back, with the id of the chat taken out. */
  async function take(way: Way, id: string): Promise<string> {
    const actions = await import("../../../packages/chat/src/actions");
    const http = await import("@/lib/assistant-thread-http");
    const answer = await (async (): Promise<unknown> => {
      switch (way) {
        case "read": {
          const res = await http.handleGetAssistantThreadById(id);
          return [res.status, await res.json()];
        }
        case "name in the page":
          return (await import("@/lib/chat-route-resolver")).readChatThreadNameForCurrentActor(id);
        case "list":
          return (await actions.fetchChatThreads()).filter((thread) => thread.id === id);
        case "rename":
          return actions.renameChatThread(id, "changed");
        case "save": {
          const res = await http.handleSaveAssistantThread(
            new Request("https://app.test/api/assistants/threads", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload(id, "changed")),
            }),
          );
          return res.status;
        }
        case "continue": {
          const { authorizeThreadForTurn } = await import("@/lib/assistant-runtime/ag-ui-stream-route");
          const { user } = signedIn.session as { user: { id: string; role: string } };
          return authorizeThreadForTurn({
            threadId: id, callerId: user.id, isAdmin: user.role.includes("admin"), sessionOrgId: org,
          });
        }
        case "pause an assistant":
          return actions.setAssistantPauseState(id, "assistant-7807", true);
        case "delete":
          return actions.deleteChatThread(id);
      }
    })().catch((error: Error) => `threw: ${error.message}`);
    return JSON.stringify(answer ?? null).replaceAll(id, "<chat>");
  }

  it.each(cases)("$way / $chat / $person: allowed $allowed", async ({ way, chat, person, allowed }) => {
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    const id = randomUUID();
    upsertChatThreadInDatabase(
      {
        ...payload(id, "original"),
        ...(chat === "team" ? {} : { ownerUserId: idOf("owner") }),
        ...(chat === "personal" ? {} : { teamId: team }),
      },
      { orgId: org, assistantMirrorOrgId: org, actorUserId: idOf("owner") },
    );
    const original = await stored(id);
    expect(original.thread).toHaveLength(1);
    expect(original.turns).toHaveLength(1);

    signIn(person);
    const answer = await take(way, id);
    const now = await stored(id);

    if (!allowed) {
      expect(now).toEqual(original);
      // A save and a turn CREATE a chat that does not exist, so they have a refusal of their own.
      if (way === "save") expect(answer).toBe("403");
      else if (way === "continue") expect(answer).toContain('"status":403');
      else expect(answer).toBe(await take(way, randomUUID()));
      return;
    }
    switch (way) {
      case "read":
      case "name in the page":
      case "list":
        expect(answer).toContain("original");
        expect(now).toEqual(original);
        break;
      case "rename":
      case "save":
        expect(now.thread[0]).toEqual({ ...original.thread[0], title: "changed" });
        break;
      case "continue":
        expect(answer).toContain('"ok":true');
        break;
      case "pause an assistant":
        expect(now.pauses).toHaveLength(1);
        break;
      case "delete":
        expect(now.thread).toHaveLength(0);
        break;
    }
  });
});
