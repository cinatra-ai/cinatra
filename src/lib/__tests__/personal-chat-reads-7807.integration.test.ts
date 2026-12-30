/**
 * A PERSONAL CHAT IS READ BY ITS OWNER ALONE, ON A REAL DATABASE (cinatra#7807).
 *
 * One case per way of reading, chat and person, and one per way in which the chat
 * is replaced by another person's while the request is being answered. The people,
 * their memberships and the chats are rows; only the session is handed in. Every
 * refused case also compares the answer with the one for a chat that does not exist.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { randomUUID } from "node:crypto";
import Module from "node:module";

import { Client } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
/** Counts the request's own database calls; `meanwhile` runs once, in front of the one with number `at`. */
const between = vi.hoisted(() => ({ calls: 0, at: 0, meanwhile: null as (() => void) | null, sent: [] as string[] }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      const { meanwhile } = between;
      if (++between.calls === between.at && meanwhile) {
        between.meanwhile = null;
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
// The writer loads its query builders with a `require("@/lib/...")` that only the
// bundler resolves. Here the same builders run against the same database.
vi.mock("@/lib/database", async (importOriginal) => {
  const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
  const { buildAssistantThreadMirrorQueries } = await import("@/lib/project-inheritance");
  return {
    ...(await importOriginal<typeof import("@/lib/database")>()),
    upsertChatThreadInDatabase: (thread: { id: string }, options?: { assistantMirrorOrgId?: string | null }) =>
      runPostgresQueriesSync({
        connectionString: process.env.SUPABASE_DB_URL ?? "",
        transaction: true,
        queries: buildAssistantThreadMirrorQueries({
          schemaName: process.env.SUPABASE_SCHEMA!, thread,
          explicitMirrorOrgId: options?.assistantMirrorOrgId ?? null, actorUserId: null,
        }),
      }),
  };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1" && !HAS_DB) {
  throw new Error("The cinatra#7807 leg of the lifecycle-moment lane needs SUPABASE_DB_URL to name a scratch database.");
}

const suffix = randomUUID().slice(0, 8);
const schema = `cinatra_x7807r_${suffix}`;
const org = `org-7807r-${suffix}`;
const otherOrg = `org-7807r-other-${suffix}`;
const team = `team-7807r-${suffix}`;

/** `role` is the workspace role, `orgRole` the one in the organization of the chats. */
const people = {
  owner: { org, orgRole: "member", role: "user" },
  member: { org, orgRole: "member", role: "user" },
  "organization administrator": { org, orgRole: "admin", role: "user" },
  "workspace administrator": { org: otherOrg, orgRole: "member", role: "user,admin" },
  outsider: { org: otherOrg, orgRole: "owner", role: "user" },
} as const;
type Person = keyof typeof people;
const idOf = (person: Person) => `${person.replace(" ", "-")}-7807r-${suffix}`;

const ways = ["page", "widget", "name in the page", "list", "list route", "profile"] as const;
type Way = (typeof ways)[number];
type Chat = "personal" | "personal, with a team" | "team";

const cases: Array<{ way: Way; chat: Chat; person: Person; allowed: boolean }> = [];
for (const way of ways) {
  for (const person of Object.keys(people) as Person[]) {
    cases.push({ way, chat: "personal", person, allowed: person === "owner" });
    // A chat that names a team carries no organization of its own. A widget reads only a chat
    // with one, and the profile leaves out a chat that names a team.
    cases.push({
      way, chat: "personal, with a team", person,
      allowed: person === "owner" && way !== "widget" && way !== "profile",
    });
    cases.push({
      way, chat: "team", person,
      allowed: (way === "page" || way === "name in the page") && person !== "outsider",
    });
  }
}

describe.skipIf(!HAS_DB)("who reads a chat (cinatra#7807)", () => {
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

  function signIn(person: Person, activeOrganizationId = org) {
    signedIn.session = { user: { id: idOf(person), role: people[person].role }, session: { activeOrganizationId } };
  }

  type Owned = { ownerUserId?: string; teamId?: string };
  const ownedBy = (chat: Chat): Owned => ({
    ...(chat === "team" ? {} : { ownerUserId: idOf("owner") }),
    ...(chat === "personal" ? {} : { teamId: team }),
  });
  async function write(id: string, title: string, owned: Owned) {
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    const at = "2026-01-01T00:00:00.000Z";
    upsertChatThreadInDatabase(
      { id, title, createdAt: at, updatedAt: at, messages: [{ id: `m-${id}`, role: "user", content: `${title} message`, createdAt: at }], ...owned },
      { assistantMirrorOrgId: org },
    );
  }

  let writeNow: (id: string, title: string, owned: Owned) => void;
  beforeAll(async () => {
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    const at = "2026-01-01T00:00:00.000Z";
    writeNow = (id, title, owned) =>
      upsertChatThreadInDatabase(
        { id, title, createdAt: at, updatedAt: at, messages: [{ id: `m-${id}`, role: "user", content: `${title} message`, createdAt: at }], ...owned },
        { assistantMirrorOrgId: org },
      );
  });

  /** Takes the way and gives its whole answer back, with the id of the chat taken out. */
  async function take(way: Way, id: string, person: Person): Promise<string> {
    const http = await import("@/lib/assistant-thread-http");
    const said = async (res: Response) => [res.status, await res.json()];
    const answer = await (async (): Promise<unknown> => {
      switch (way) {
        case "page":
          return said(await http.handleGetAssistantThreadById(id));
        case "widget":
          return said(await http.handleGetAssistantThreadByIdForWidget(id, { userId: idOf(person), orgId: org }));
        case "name in the page":
          return (await import("@/lib/chat-route-resolver")).readChatThreadNameForCurrentActor(id);
        case "list":
          return (await (await import("../../../packages/chat/src/actions")).fetchChatThreads()).filter((t) => t.id === id);
        case "list route": {
          const [status, threads] = await said(await http.handleListAssistantThreads());
          return [status, (threads as Array<{ id: string }>).filter((t) => t.id === id)];
        }
        case "profile": {
          const { default: Profile } = await import("@/app/users/[userId]/page");
          const html = renderToStaticMarkup(await Profile({ params: Promise.resolve({ userId: idOf("owner") }) }));
          return html.match(/Recent Conversations.*/)?.[0] ?? "no conversations";
        }
      }
    })();
    return JSON.stringify(answer ?? null).replaceAll(id, "<chat>");
  }

  it.each(cases)("$way / $chat / $person: allowed $allowed", async ({ way, chat, person, allowed }) => {
    await db.query(`DELETE FROM "${schema}".assistant_threads`);
    const id = randomUUID();
    await write(id, "original", ownedBy(chat));
    signIn(person);
    between.sent.length = 0;
    const answer = await take(way, id, person);
    // The read of one chat answers with its messages, the other ways with its title.
    if (allowed) return expect(answer).toContain(way === "page" || way === "widget" ? "original message" : "original");
    // A way that reads one chat by its id reads no message of a chat it refuses.
    if (way === "page" || way === "widget" || way === "name in the page") {
      expect(between.sent.filter((text) => /SELECT[^;]*\bcontent\b[^;]*"assistant_turns"/i.test(text))).toEqual([]);
    }
    expect(answer).not.toContain("original");
    await db.query(`DELETE FROM "${schema}".assistant_threads`);
    expect(answer).toBe(await take(way, id, person));
  });

  /** How many database calls each way makes: for a chat its reader may read, and for one they may not. */
  const calls: Record<Way, { readable: number; refused: number }> = {
    page: { readable: 2, refused: 1 },
    widget: { readable: 2, refused: 1 },
    "name in the page": { readable: 2, refused: 1 },
    list: { readable: 1, refused: 1 },
    "list route": { readable: 1, refused: 1 },
    profile: { readable: 1, refused: 1 },
  };

  const changes = ["the owner's chat becomes another person's", "another person's chat becomes the reader's"] as const;
  const requests = ways.flatMap((way) =>
    (["personal", "team"] as const).flatMap((chat) =>
      changes.map((change) => {
        const reader: Person = chat === "personal" ? "owner" : "member";
        const startsReadable =
          change === changes[0] && cases.some((c) => c.way === way && c.chat === chat && c.person === reader && c.allowed);
        // The profile asks for no chats when it is another person's.
        const count = way === "profile" && reader !== "owner" ? 0 : calls[way][startsReadable ? "readable" : "refused"];
        return { way, chat, change, reader, count };
      }),
    ),
  );

  /** Writes the chat a request starts with and gives the replacement of it by the other one. */
  async function prepare({ chat, change, reader }: (typeof requests)[number]) {
    await db.query(`DELETE FROM "${schema}".assistant_threads`);
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    const id = randomUUID();
    const at = "2026-01-01T00:00:00.000Z";
    const mine = { title: "readable", owned: ownedBy(chat) };
    const theirs = { title: "secret", owned: { ownerUserId: idOf("outsider") } };
    const [first, then] = change === changes[0] ? [mine, theirs] : [theirs, mine];
    await write(id, first.title, first.owned);
    signIn(reader);
    const replace = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
      });
      upsertChatThreadInDatabase(
        { id, title: then.title, createdAt: at, updatedAt: at, ...then.owned,
          messages: [{ id: `m-${id}`, role: "user", content: `${then.title} message`, createdAt: at }] },
        { assistantMirrorOrgId: org },
      );
    };
    return { id, replace };
  }

  it.each(requests)("$way / $chat: makes $count database calls before $change", async (request) => {
    const { id } = await prepare(request);
    between.calls = 0;
    between.at = 0;
    await take(request.way, id, request.reader);
    expect(between.calls).toBe(request.count);
  });

  const replaced = requests.flatMap((request) => Array.from({ length: request.count }, (_, n) => ({ ...request, call: n + 1 })));
  it.each(replaced)("$way / $chat: $change in front of database call $call", async (request) => {
    const { id, replace } = await prepare(request);
    between.calls = 0;
    between.at = request.call;
    between.meanwhile = replace;
    try {
      expect(await take(request.way, id, request.reader)).not.toContain("secret");
      expect(between.meanwhile).toBeNull();
    } finally {
      between.meanwhile = null;
    }
  });

  // A widget reads only the person's own chat, so no other chat it may read can take the place.
  const byId = (["page", "name in the page"] as const).flatMap((way) =>
    (["personal", "team"] as const).map((chat) => ({ way, chat })),
  );
  it.each(byId)("$way / $chat: another chat the reader may read takes its place between the two reads", async ({ way, chat }) => {
    const reader: Person = chat === "personal" ? "owner" : "member";
    const { id } = await prepare({ way, chat, change: changes[0], reader, count: 2 });
    // The other one under the same id: a team chat for a personal one, the reader's own for a team chat.
    const other: Owned = chat === "personal" ? { teamId: team } : { ownerUserId: idOf(reader) };
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    between.calls = 0;
    between.at = 2;
    between.meanwhile = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
      });
      writeNow(id, "replacement", other);
    };
    try {
      expect(await take(way, id, reader)).not.toContain("replacement");
      expect(between.meanwhile).toBeNull();
    } finally {
      between.meanwhile = null;
    }
    // Read from the start, the chat that is there now is the reader's to read.
    between.at = 0;
    expect(await take(way, id, reader)).toContain("replacement");
  });

  it("the profile leaves out a chat that was saved first without a team and then with one", async () => {
    await db.query(`DELETE FROM "${schema}".assistant_threads`);
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    signIn("owner");
    expect(await take("profile", id, "owner")).toContain("original");
    await write(id, "original", ownedBy("personal, with a team"));
    const { rows } = await db.query(`SELECT org_id, team_id FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
    expect(rows).toEqual([{ org_id: org, team_id: team }]);
    expect(await take("profile", id, "owner")).not.toContain("original");
    // The owner's own list still has it.
    expect(await take("list", id, "owner")).toContain("original");
  });

  it("the list action takes no person from its caller", async () => {
    const { fetchChatThreads } = await import("../../../packages/chat/src/actions");
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    signIn("member");
    const asked = await (fetchChatThreads as (userId?: string) => Promise<Array<{ id: string }>>)(idOf("owner"));
    expect(asked.map((thread) => thread.id)).not.toContain(id);
  });

  // The classifier loads the store and its stripper with a `require` that only the
  // bundler resolves. Here the same modules are handed to it.
  describe("the reading for the classifier", () => {
    const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    const onTeam = () => db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $1, now())`, [idOf("member"), team]);

    beforeAll(async () => {
      const handed: Record<string, unknown> = {
        "@/lib/assistant-thread-store": await import("@/lib/assistant-thread-store"),
        "@cinatra-ai/objects/classifier-signals": await import("@cinatra-ai/objects/classifier-signals"),
      };
      loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
        return handed[request] ?? load.call(this, request, ...rest);
      };
    });
    afterAll(async () => {
      loader._load = load;
      await db.query(`DELETE FROM public."teamMember" WHERE id = $1`, [idOf("member")]);
    });

    async function read(id: string) {
      const { readChatThreadForClassifier } = await vi.importActual<typeof import("@/lib/database")>("@/lib/database");
      return readChatThreadForClassifier({ threadId: id, actorUserId: idOf("member"), activeOrgId: org });
    }

    it.each([2, 3])("gives no message when the person leaves the team in front of database call %i", async (call) => {
      await db.query(`DELETE FROM "${schema}".assistant_threads`);
      await db.query(`DELETE FROM public."teamMember" WHERE id = $1`, [idOf("member")]);
      await onTeam();
      const id = randomUUID();
      await write(id, "original", ownedBy("team"));
      expect((await read(id))?.messages).toEqual([{ role: "user", content: "original message" }]);
      const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
      between.calls = 0;
      between.at = call;
      between.meanwhile = () => {
        runPostgresQueriesSync({
          connectionString: DB_URL,
          queries: [{ text: `DELETE FROM public."teamMember" WHERE id = $1`, values: [idOf("member")] }],
        });
      };
      try {
        expect((await read(id))?.messages ?? []).toEqual([]);
        expect(between.meanwhile).toBeNull();
      } finally {
        between.meanwhile = null;
      }
    });
  });

  it("a widget reads no chat that is anchored in another organization", async () => {
    const { handleGetAssistantThreadByIdForWidget } = await import("@/lib/assistant-thread-http");
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    const status = async (orgId: string) =>
      (await handleGetAssistantThreadByIdForWidget(id, { userId: idOf("owner"), orgId })).status;
    expect([await status(org), await status(otherOrg)]).toEqual([200, 404]);
  });

  it("the list of own chats leaves out one that names a team of another organization", async () => {
    const { fetchChatThreads } = await import("../../../packages/chat/src/actions");
    const id = randomUUID();
    await write(id, "original", ownedBy("personal, with a team"));
    signIn("owner");
    expect((await fetchChatThreads()).map((thread) => thread.id)).toContain(id);
    signIn("owner", otherOrg);
    expect((await fetchChatThreads()).map((thread) => thread.id)).not.toContain(id);
  });

  it.each([
    ["with a chat of its own", true],
    ["without one", false],
  ])("opening a team %s never opens a person's chat that names it", async (_what, hasChat) => {
    const { ensureTeamThread } = await import("../../../packages/chat/src/actions");
    const other = `team-7807r-${randomUUID().slice(0, 8)}`;
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [other, org]);
    try {
      const [teams, personal] = [randomUUID(), randomUUID()];
      if (hasChat) await write(teams, "the team's", { teamId: other });
      await write(personal, "a person's", { teamId: other, ownerUserId: idOf("owner") });
      await db.query(`UPDATE "${schema}".assistant_threads SET updated_at = now() WHERE id = $1`, [personal]);
      signIn("member");
      const opened = await ensureTeamThread(other, "Team");
      if (hasChat) expect(opened).toBe(teams);
      const { rows } = await db.query(`SELECT owner_user_id, team_id FROM "${schema}".assistant_threads WHERE id = $1`, [opened]);
      expect(rows).toEqual([{ owner_user_id: null, team_id: other }]);
    } finally {
      await db.query(`DELETE FROM public."team" WHERE id = $1`, [other]);
    }
  });
});
