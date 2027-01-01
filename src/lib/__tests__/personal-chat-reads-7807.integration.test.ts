/**
 * A PERSONAL CHAT IS READ BY ITS OWNER ALONE, ON A REAL DATABASE (cinatra#7807).
 *
 * One case per way of reading, chat and person. For the owner of a personal chat and
 * a member of a team chat the chat is also replaced, in front of each counted step of a
 * request (the administrator's list route has no such case). The people, their
 * memberships and the chats are rows; only the session is handed in. A list is compared
 * complete, the profile by the titles of the entries of its lists, a read by id as a
 * whole answer. In the matrix a refused case also compares the answer with the one for
 * a chat that does not exist.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { randomUUID } from "node:crypto";
import Module from "node:module";

import { Client } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
/** Counts the request's own database steps; `meanwhile` runs once, in front of the one with number `at`. */
const between = vi.hoisted(() => ({ calls: 0, at: 0, meanwhile: null as (() => void) | null, sent: [] as string[] }));
const step = vi.hoisted(() => (texts: string[]) => {
  const { meanwhile } = between;
  if (++between.calls === between.at && meanwhile) {
    between.meanwhile = null;
    meanwhile();
  }
  between.sent.push(...texts);
});
// A step is one call of the synchronous or of the awaited runner, or one statement on a pooled client.
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      step(input.queries.map((query) => query.text));
      return actual.runPostgresQueriesSync(input);
    },
  };
});
vi.mock("@/lib/postgres-async", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-async")>();
  return {
    ...actual,
    runPostgresQueriesAsync: (input: Parameters<typeof actual.runPostgresQueriesAsync>[0]) => {
      step(input.queries.map((query) => query.text));
      return actual.runPostgresQueriesAsync(input);
    },
    getPostgresAsyncPool: (connectionString: string) => ({
      connect: async () => {
        const client = await actual.getPostgresAsyncPool(connectionString).connect();
        return {
          query: (text: string, values?: unknown[]) => {
            step([text]);
            return client.query(text, values);
          },
          release: (destroy?: boolean) => client.release(destroy),
        };
      },
    }),
  };
});
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => signedIn.session,
  requireAuthSession: async () => signedIn.session,
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/agent-ui-protocol/server")>()),
  // A resumed stream ends at once here: only who gets one is asked.
  subscribeToAgUiEventsWithId: async function* () {},
}));
vi.mock("@/lib/chat-capture/enqueue", () => ({ maybeEnqueueChatCaptureForThread: async () => {} }));

// The writer loads two modules with a `require("@/lib/...")` that only the bundler
// resolves. Here Node's loader answers those two requests with the same modules.
const nodeModule = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const nodeLoad = nodeModule._load;
async function resolveLazyRequires() {
  const lazy = new Map<string, unknown>([
    ["@/lib/project-inheritance", await import("@/lib/project-inheritance")],
    ["@/lib/artifacts/artifact-refs-store", await import("@/lib/artifacts/artifact-refs-store")],
  ]);
  nodeModule._load = function (this: unknown, request: string, ...rest: unknown[]) {
    return lazy.get(request) ?? nodeLoad.call(this, request, ...rest);
  };
}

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
const teamElsewhere = `team-7807r-elsewhere-${suffix}`;
/** The id of the signed-in person's own chat, where a case writes one. */
const ownId = randomUUID();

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

const at = "2026-01-01T00:00:00.000Z";
type Owned = { ownerUserId?: string; teamId?: string };

/** The messages of the chat with this title: two, so a shortened chat shows. */
const messagesOf = (id: string, title: string) => [
  { id: `m-${id}`, role: "user", content: `${title} message`, createdAt: at },
  { id: `r-${id}`, role: "assistant", content: `${title} reply`, createdAt: at },
];

const summaryOf = (id: string, title: string) => ({ id, title, createdAt: at, updatedAt: at, assistantPackage: null, instanceId: null });

/** The whole answer of a way that gives the chat: everything it shows, and nothing of another chat. */
function whole(way: Way, title: string, owned: Owned): unknown {
  const payload = {
    id: "<chat>", title, createdAt: at, updatedAt: at, pausedParticipants: [`${title} paused`], ...owned,
    messages: messagesOf("<chat>", title),
  };
  const summary = summaryOf("<chat>", title);
  switch (way) {
    case "page":
    case "widget":
      return [200, payload];
    case "name in the page":
      return { state: "named", name: title };
    case "list":
      return [summary];
    case "list route":
      return [200, [summary]];
    case "profile":
      return [title];
  }
}

/** The whole answer of a way that refuses. */
const refusal: Record<Way, unknown> = {
  page: [404, { error: "Not found" }],
  widget: [404, { error: "Not found" }],
  "name in the page": { state: "unavailable" },
  list: [],
  "list route": [200, []],
  profile: [],
};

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
    // The bootstrap adds this cascade in a block the replay leaves out: a deleted chat takes its turns with it.
    await db.query(
      `ALTER TABLE "${schema}".assistant_turns ADD CONSTRAINT assistant_turns_thread_id_fkey
       FOREIGN KEY (thread_id) REFERENCES "${schema}".assistant_threads (id) ON DELETE CASCADE`,
    );
    await resolveLazyRequires();
    for (const id of [org, otherOrg]) {
      await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
    }
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [team, org]);
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [teamElsewhere, otherOrg]);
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
    nodeModule._load = nodeLoad;
    try {
      const ids = (Object.keys(people) as Person[]).map(idOf);
      await db.query(`DELETE FROM public."member" WHERE id = ANY($1)`, [ids]);
      await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [ids]);
      await db.query(`DELETE FROM public."team" WHERE id = ANY($1)`, [[team, teamElsewhere]]);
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

  const ownedBy = (chat: Chat): Owned => ({
    ...(chat === "team" ? {} : { ownerUserId: idOf("owner") }),
    ...(chat === "personal" ? {} : { teamId: team }),
  });
  async function write(id: string, title: string, owned: Owned) {
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    upsertChatThreadInDatabase(
      { id, title, createdAt: at, updatedAt: at, messages: messagesOf(id, title), pausedParticipants: [`${title} paused`], ...owned },
      { assistantMirrorOrgId: org },
    );
  }

  let writeNow: (id: string, title: string, owned: Owned) => void;
  beforeAll(async () => {
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    writeNow = (id, title, owned) =>
      upsertChatThreadInDatabase(
        { id, title, createdAt: at, updatedAt: at, messages: messagesOf(id, title), pausedParticipants: [`${title} paused`], ...owned },
        { assistantMirrorOrgId: org },
      );
  });

  /** Every case starts with two private chats of a person who reads in none of them. */
  beforeEach(async () => {
    await db.query(`DELETE FROM "${schema}".assistant_threads`);
    const ownerUserId = `stranger-7807r-${suffix}`;
    await write(randomUUID(), "bystander", { ownerUserId });
    await write(randomUUID(), "bystander with a team", { ownerUserId, teamId: team });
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
          return (await import("../../../packages/chat/src/actions")).fetchChatThreads();
        case "list route":
          return said(await http.handleListAssistantThreads());
        case "profile": {
          const { default: Profile } = await import("@/app/users/[userId]/page");
          const html = renderToStaticMarkup(await Profile({ params: Promise.resolve({ userId: idOf("owner") }) }));
          // Every entry of every list on the page, by its title.
          return [...html.matchAll(/<li\b[^>]*>(.*?)<\/li>/g)].map(([, entry]) => entry.match(/<span[^>]*>(.*?)<\/span>/)?.[1] ?? entry);
        }
      }
    })();
    const byTitle = (entries: Array<{ title: string }>) => entries.sort((a, b) => a.title.localeCompare(b.title));
    if (way === "list") byTitle(answer as Array<{ title: string }>);
    if (way === "list route") byTitle((answer as [number, Array<{ title: string }>])[1]);
    if (way === "profile") (answer as string[]).sort();
    return JSON.stringify(answer ?? null).replaceAll(id, "<chat>").replaceAll(ownId, "<own>");
  }

  /** The same answer as a value, to compare whole. */
  const given = async (way: Way, id: string, person: Person): Promise<unknown> => JSON.parse(await take(way, id, person));

  it.each(cases)("$way / $chat / $person: allowed $allowed", async ({ way, chat, person, allowed }) => {
    const id = randomUUID();
    await write(id, "original", ownedBy(chat));
    await write(ownId, "own", { ownerUserId: idOf(person) });
    signIn(person);
    between.sent.length = 0;
    const answer = await take(way, id, person);
    // What the two lists, and the owner's profile for its owner, hold.
    const titles = [...(allowed ? ["original"] : []), "own"];
    const listed = titles.map((title) => summaryOf(title === "own" ? "<own>" : "<chat>", title));
    const expected =
      way === "list" ? listed
      : way === "list route" ? [200, listed]
      : way === "profile" ? (person === "owner" ? titles : [])
      : allowed ? whole(way, "original", ownedBy(chat))
      : refusal[way];
    expect(JSON.parse(answer)).toEqual(expected);
    // A way that reads one chat by its id reads no turn of a chat it refuses.
    if (way === "page" || way === "widget" || way === "name in the page") {
      expect(between.sent.some((text) => text.includes('."assistant_turns"'))).toBe(allowed);
    }
    if (allowed) return;
    await db.query(`DELETE FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
    expect(answer).toBe(await take(way, id, person));
  });

  /** How many database steps each way takes: for a chat its reader may read, and for one they may not. */
  const calls: Record<Way, { readable: number; refused: number }> = {
    page: { readable: 5, refused: 3 },
    widget: { readable: 5, refused: 3 },
    "name in the page": { readable: 5, refused: 3 },
    list: { readable: 1, refused: 1 },
    "list route": { readable: 1, refused: 1 },
    profile: { readable: 1, refused: 1 },
  };

  const changes = ["the chat becomes another person's", "another person's chat becomes this one"] as const;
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
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    const id = randomUUID();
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
          messages: messagesOf(id, then.title), pausedParticipants: [`${then.title} paused`] },
        { assistantMirrorOrgId: org },
      );
    };
    return { id, replace, first, then };
  }

  /** The step that opens the snapshot: a change in front of it or earlier is what gets read. */
  const opens = (way: Way) => (calls[way].readable > 1 ? 2 : 1);
  /** Whether a way gives the reader the chat of this kind that they belong to. */
  const gives = (way: Way, chat: Chat, reader: Person) =>
    cases.some((c) => c.way === way && c.chat === chat && c.person === reader && c.allowed);

  it.each(requests)("$way / $chat: $count counted steps for the chat as it stands before $change", async (request) => {
    const { id } = await prepare(request);
    between.calls = 0;
    between.at = 0;
    await take(request.way, id, request.reader);
    expect(between.calls).toBe(request.count);
  });

  const replaced = requests.flatMap((request) => Array.from({ length: request.count }, (_, n) => ({ ...request, call: n + 1 })));
  it.each(replaced)("$way / $chat / $reader: $change in front of database step $call", async (request) => {
    const { way, chat, reader, call } = request;
    const { id, replace, first, then } = await prepare(request);
    between.calls = 0;
    between.at = call;
    between.meanwhile = replace;
    try {
      const answer = await given(way, id, reader);
      expect(between.meanwhile).toBeNull();
      const read = call <= opens(way) ? then : first;
      // Another person's chat is never given; the reader's own where the way gives that kind.
      expect(answer).toEqual(read.title === "readable" && gives(way, chat, reader) ? whole(way, read.title, read.owned) : refusal[way]);
    } finally {
      between.meanwhile = null;
    }
  });

  // A widget reads only the person's own chat, so no other chat it may read can take the place.
  const byId = (["page", "name in the page"] as const).flatMap((way) =>
    (["personal", "team"] as const).flatMap((chat) =>
      Array.from({ length: calls[way].readable }, (_, n) => ({ way, chat, call: n + 1 })),
    ),
  );
  it.each(byId)("$way / $chat: a chat the reader may read takes its place in front of step $call", async ({ way, chat, call }) => {
    const reader: Person = chat === "personal" ? "owner" : "member";
    const { id } = await prepare({ way, chat, change: changes[0], reader, count: 0 });
    // The other one under the same id: a team chat for a personal one, the reader's own for a team chat.
    const other: Owned = chat === "personal" ? { teamId: team } : { ownerUserId: idOf(reader) };
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    between.calls = 0;
    between.at = call;
    between.meanwhile = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
      });
      writeNow(id, "replacement", other);
    };
    try {
      const answer = await given(way, id, reader);
      expect(between.meanwhile).toBeNull();
      expect(answer).toEqual(
        call <= opens(way) ? whole(way, "replacement", other) : whole(way, "readable", ownedBy(chat)),
      );
    } finally {
      between.meanwhile = null;
    }
  });

  const saveOf = (id: string, title = "theirs", typed = "typed into an empty page") =>
    new Request("https://app.test/api/assistants/threads", {
      method: "POST",
      body: JSON.stringify({
        id, title, createdAt: at, updatedAt: at,
        messages: [{ id: "typed", role: "user", content: typed, createdAt: at }],
      }),
    });

  it.each(["workspace administrator", "organization administrator"] as const)(
    "the owner's transcript stays as it is when an %s opens its address and sends",
    async (person) => {
      const id = randomUUID();
      await write(id, "original", ownedBy("personal"));
      const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
      const http = await import("@/lib/assistant-thread-http");
      const stored = reconstructThreadPayload(id);
      signIn(person);
      const opened = await http.handleGetAssistantThreadById(id);
      expect([opened.status, await opened.json()]).toEqual([404, { error: "Not found" }]);
      expect((await http.handleSaveAssistantThread(saveOf(id))).status).toBe(403);
      // The start of a turn is refused too, so no turn is appended either.
      const { authorizeThreadForTurn } = await import("@/lib/assistant-runtime/ag-ui-stream-route");
      const isAdmin = people[person].role.includes("admin");
      expect(authorizeThreadForTurn({ threadId: id, callerId: idOf(person), isAdmin, sessionOrgId: people[person].org }))
        .toMatchObject({ ok: false, status: 403 });
      expect(reconstructThreadPayload(id)).toEqual(stored);
    },
  );

  /** A chat (the owner's own, unless said otherwise) with one turn of a run, and the request that resumes that run's stream. */
  async function runInChat(owned: Owned = ownedBy("personal")) {
    const id = randomUUID();
    const runId = `run-${id}`;
    await write(id, "original", owned);
    await db.query(
      `INSERT INTO "${schema}".assistant_turns (id, thread_id, run_id, role) VALUES ($1, $2, $1, 'assistant')`,
      [runId, id],
    );
    const { GET } = await import("@/app/api/assistants/runs/[runId]/stream/route");
    const resume = () =>
      GET(new Request(`https://app.test/api/assistants/runs/${runId}/stream`), { params: Promise.resolve({ runId }) });
    return { id, resume };
  }

  it("the owner resumes a run of the own chat in one database step, and another person does not", async () => {
    const { resume } = await runInChat();
    signIn("owner");
    between.calls = 0;
    between.at = 0;
    expect((await resume()).status).toBe(200);
    expect(between.calls).toBe(1);
    signIn("member");
    expect((await resume()).status).toBe(404);
  });

  it.each([
    { whose: "the team of the reader's organization", owned: { teamId: team }, status: 200 },
    { whose: "a team of another organization", owned: { teamId: teamElsewhere }, status: 404 },
  ])("a member who resumes a run in a chat of $whose gets $status", async ({ owned, status }) => {
    const { resume } = await runInChat(owned);
    signIn("member");
    expect((await resume()).status).toBe(status);
  });

  it("a person gets no stream of a run when its chat is replaced by their own in front of the request's database step", async () => {
    const { id, resume } = await runInChat();
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    signIn("member");
    between.calls = 0;
    between.at = 1;
    between.meanwhile = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
      });
      writeNow(id, "replacement", { ownerUserId: idOf("member") });
    };
    try {
      expect((await resume()).status).toBe(404);
      expect(between.meanwhile).toBeNull();
    } finally {
      between.meanwhile = null;
    }
  });

  it("a save of the owner's own chat and of a new one still lands", async () => {
    const http = await import("@/lib/assistant-thread-http");
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    signIn("owner");
    for (const id of [randomUUID(), randomUUID()]) {
      expect((await http.handleSaveAssistantThread(saveOf(id))).status).toBe(200);
      expect(reconstructThreadPayload(id)).toMatchObject({
        ownerUserId: idOf("owner"), title: "theirs", messages: [{ id: "typed", content: "typed into an empty page" }],
      });
      expect((await http.handleSaveAssistantThread(saveOf(id, "theirs, again", "typed again"))).status).toBe(200);
      expect(reconstructThreadPayload(id)).toMatchObject({
        ownerUserId: idOf("owner"), title: "theirs, again", messages: [{ id: "typed", content: "typed again" }],
      });
    }
  });

  it("a member's save of a team chat lands, and the chat stays the team's", async () => {
    const id = randomUUID();
    await write(id, "original", ownedBy("team"));
    const http = await import("@/lib/assistant-thread-http");
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    signIn("member");
    expect((await http.handleSaveAssistantThread(saveOf(id))).status).toBe(200);
    const stored = reconstructThreadPayload(id);
    expect(stored).toMatchObject({ teamId: team, title: "theirs" });
    expect(stored?.ownerUserId ?? null).toBeNull();
    expect(stored?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: "typed" })]));
  });

  it("a widget's save of the owner's own chat lands", async () => {
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    const http = await import("@/lib/assistant-thread-http");
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    const response = await http.handleSaveAssistantThreadForWidget(saveOf(id), { userId: idOf("owner"), orgId: org });
    expect(response.status).toBe(200);
    const stored = reconstructThreadPayload(id);
    expect(stored).toMatchObject({ ownerUserId: idOf("owner"), title: "theirs" });
    expect(stored?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: "typed" })]));
  });

  it("the read for a reader and the plain reconstruction give the same payload of a personal chat", async () => {
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    const { readAssistantThreadSnapshot } = await import("@/lib/assistant-thread-snapshot");
    const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
    const snapshot = await readAssistantThreadSnapshot(id, { actorUserId: idOf("owner"), admits: () => true });
    const stored = reconstructThreadPayload(id);
    expect(JSON.parse(JSON.stringify(snapshot).replaceAll(id, "<chat>"))).toEqual(
      (whole("page", "original", ownedBy("personal")) as unknown[])[1],
    );
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(stored);
  });

  it("the profile leaves out a chat that was saved first without a team and then with one", async () => {
    const id = randomUUID();
    await write(id, "original", ownedBy("personal"));
    signIn("owner");
    expect(await given("profile", id, "owner")).toEqual(whole("profile", "original", ownedBy("personal")));
    await write(id, "original", ownedBy("personal, with a team"));
    const { rows } = await db.query(`SELECT org_id, team_id FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
    expect(rows).toEqual([{ org_id: org, team_id: team }]);
    expect(await given("profile", id, "owner")).toEqual(refusal.profile);
    // The owner's own list still has it.
    expect(await given("list", id, "owner")).toEqual(whole("list", "original", ownedBy("personal, with a team")));
  });

  it("the list action takes no person from its caller", async () => {
    const { fetchChatThreads } = await import("../../../packages/chat/src/actions");
    await write(randomUUID(), "original", ownedBy("personal"));
    await write(ownId, "own", { ownerUserId: idOf("member") });
    signIn("member");
    const asked = await (fetchChatThreads as (userId?: string) => Promise<unknown[]>)(idOf("owner"));
    expect(asked).toEqual([summaryOf(ownId, "own")]);
  });

  describe("the reading for the classifier", () => {
    const second = `team-7807r-second-${suffix}`;
    const join = (person: Person, teamId: string) =>
      db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $3, now())`, [`${teamId}-${idOf(person)}`, teamId, idOf(person)]);
    const leave = () => `DELETE FROM public."teamMember" WHERE "teamId" = $1 AND "userId" = $2`;

    // The team of the chat keeps another member, and the reader is on a second team.
    beforeAll(async () => {
      await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [second, org]);
      await join("owner", team);
      await join("member", second);
    });
    afterAll(async () => {
      await db.query(`DELETE FROM public."teamMember" WHERE "teamId" = ANY($1)`, [[team, second]]);
      await db.query(`DELETE FROM public."team" WHERE id = $1`, [second]);
    });

    async function read(id: string, activeOrgId: string = org) {
      const { readChatThreadForClassifier } = await vi.importActual<typeof import("@/lib/database")>("@/lib/database");
      const { readAssistantThreadSnapshot } = await import("@/lib/assistant-thread-snapshot");
      return readChatThreadForClassifier({ threadId: id, actorUserId: idOf("member"), activeOrgId, readSnapshot: readAssistantThreadSnapshot });
    }

    // The row and the memberships are read by step 2, which opens the snapshot.
    const moments = (["the person leaves the team", "the chat becomes another person's"] as const).flatMap((what) =>
      [1, 2, 3, 4, 5].map((call) => ({ what, call })),
    );
    it.each(moments)("answers as of one moment when $what in front of database step $call", async ({ what, call }) => {
      await db.query(leave(), [team, idOf("member")]);
      await join("member", team);
      const id = randomUUID();
      await write(id, "original", ownedBy("team"));
      const captured = { threadId: id, messages: messagesOf(id, "original").map(({ role, content }) => ({ role, content })) };
      between.calls = 0;
      between.at = 0;
      expect(await read(id)).toEqual(captured);
      expect(between.calls).toBe(5);
      expect(await read(id, otherOrg)).toBeNull();
      const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
      between.calls = 0;
      between.at = call;
      between.meanwhile = () => {
        if (what === "the person leaves the team") {
          runPostgresQueriesSync({ connectionString: DB_URL, queries: [{ text: leave(), values: [team, idOf("member")] }] });
          return;
        }
        runPostgresQueriesSync({
          connectionString: DB_URL,
          queries: [{ text: `DELETE FROM "${schema}".assistant_threads WHERE id = $1`, values: [id] }],
        });
        writeNow(id, "secret", { ownerUserId: idOf("outsider") });
      };
      try {
        expect(await read(id)).toEqual(call <= 2 ? null : captured);
        expect(between.meanwhile).toBeNull();
      } finally {
        between.meanwhile = null;
      }
    });
  });

  it("a widget reads no chat that is anchored in another organization", async () => {
    const { handleGetAssistantThreadByIdForWidget } = await import("@/lib/assistant-thread-http");
    const id = randomUUID();
    const owned = { ownerUserId: idOf("outsider") };
    await write(id, "original", owned);
    const answer = async (orgId: string) => {
      const res = await handleGetAssistantThreadByIdForWidget(id, { userId: idOf("outsider"), orgId });
      return JSON.parse(JSON.stringify([res.status, await res.json()]).replaceAll(id, "<chat>"));
    };
    expect(await answer(org)).toEqual(whole("widget", "original", owned));
    expect(await answer(otherOrg)).toEqual(refusal.widget);
  });

  it("the list of own chats leaves out those of another organization, with and without a team", async () => {
    const { fetchChatThreads } = await import("../../../packages/chat/src/actions");
    const id = randomUUID();
    await write(id, "original", ownedBy("personal, with a team"));
    await write(ownId, "own", ownedBy("personal"));
    // A chat in a project is listed for its owner alone, like any other chat.
    const theirs = randomUUID();
    await write(theirs, "a member's, in the same project", { ownerUserId: idOf("member") });
    await db.query(`UPDATE "${schema}".assistant_threads SET project_id = 'project-1' WHERE id = ANY($1)`, [[ownId, theirs]]);
    signIn("owner");
    expect(await given("list", id, "owner")).toEqual([summaryOf("<chat>", "original"), summaryOf("<own>", "own")]);
    signIn("owner", otherOrg);
    expect(await fetchChatThreads()).toEqual([]);
  });

  it("an administrator's list holds the same chats as the rule read chat by chat, newest first", async () => {
    const me = idOf("workspace administrator");
    const chats: Array<[string, Owned, string | null, string?]> = [
      ["mine, in a project", { ownerUserId: me }, org, "project-1"],
      ["another person's, in a project", { ownerUserId: idOf("owner") }, org, "project-1"],
      ["mine", { ownerUserId: me }, org],
      ["mine, of another organization", { ownerUserId: me }, otherOrg],
      ["mine, of no organization", { ownerUserId: me }, null],
      ["mine, with a team", { ownerUserId: me, teamId: team }, org],
      ["nobody's", {}, null],
      ["nobody's, of an organization", {}, otherOrg],
      ["a team's", { teamId: team }, org],
      ["another person's", { ownerUserId: idOf("owner") }, org],
      ["mine, without a stored message", { ownerUserId: me }, org],
    ];
    for (const [n, [title, owned, orgId, projectId = null]] of chats.entries()) {
      const id = randomUUID();
      await write(id, title, owned);
      await db.query(`UPDATE "${schema}".assistant_threads SET org_id = $2, created_at = $3, project_id = $4, assistant_package = $5, instance_id = $6 WHERE id = $1`, [id, orgId, `2026-02-${10 + n}T00:00:00Z`, projectId, ...(title === "mine" ? ["@example/helper", "site-1"] : [null, null])]);
      if (title.endsWith("message")) await db.query(`DELETE FROM "${schema}".assistant_turns WHERE thread_id = $1`, [id]);
    }
    // Every stored form of no owner and of no team: null and the empty string mean none, blanks count as somebody.
    const forms = [null, "", "  "];
    for (const [n, [owner, ofTeam]] of forms.flatMap((o) => [...forms, team].map((t) => [o, t] as const)).entries()) {
      const id = randomUUID();
      await write(id, `owner ${JSON.stringify(owner)}, team ${ofTeam === team ? "named" : JSON.stringify(ofTeam)}`, {});
      await db.query(
        `UPDATE "${schema}".assistant_threads SET owner_user_id = $2, team_id = $3, created_at = $4 WHERE id = $1`,
        [id, owner, ofTeam, `2026-01-${10 + n}T00:00:00Z`],
      );
    }

    const { getAssistantThread, listAssistantThreadIdsWithDurableContent } = await import("@/lib/assistant-thread-store");
    const oneByOne = [...listAssistantThreadIdsWithDurableContent()]
      .map((id) => getAssistantThread(id)!)
      .filter((t) => (t.ownerUserId ? t.ownerUserId === me : !t.teamId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ id, title, createdAt, updatedAt, assistantPackage, instanceId }) => ({ id, title, createdAt, updatedAt, assistantPackage, instanceId }));

    signIn("workspace administrator");
    const { handleListAssistantThreads } = await import("@/lib/assistant-thread-http");
    const listed = (await (await handleListAssistantThreads()).json()) as Array<{ title: string }>;
    expect(listed).toEqual(oneByOne);
    expect(listed.find((t) => t.title === "mine")).toMatchObject({ assistantPackage: "@example/helper", instanceId: "site-1" });
    expect(listed.map((t) => t.title)).toEqual([
      "nobody's, of an organization", "nobody's", "mine, with a team", "mine, of no organization", "mine, of another organization", "mine", "mine, in a project",
      'owner "", team ""', 'owner "", team null', 'owner null, team ""', "owner null, team null",
    ]);
  });

  it.each([
    ["an administrator's list", "workspace administrator"],
    ["another person's list", "owner"],
    ["the page's read of a chat by its id", "owner"],
    ["the page's read of a chat by its title", "owner"],
    ["the page's read of a chat without an assistant, by its id", "owner"],
    ["the page's read of a chat without an assistant, by its title", "owner"],
    ["the autosave setting", "owner"],
    ["the notifications", "owner"],
  ] as const)("%s waits for a locked table, and the server goes on meanwhile (cinatra#9008)", async (what, person) => {
    const id = randomUUID();
    const slug = `title-${id.slice(0, 8)}`;
    const table = what === "the autosave setting" ? "metadata" : what === "the notifications" ? "notifications" : "assistant_threads";
    await write(id, "original", { ownerUserId: idOf(person) });
    // The page records an assistant for a chat without one, so this is said again before each read.
    const asWritten = () =>
      db.query(`UPDATE "${schema}".assistant_threads SET assistant_package = $2, title_slug = $3 WHERE id = $1`, [
        id, what.includes("without an assistant") ? null : "@example/helper", slug,
      ]);
    await asWritten();
    await db.query(
      `INSERT INTO "${schema}".notifications (id, user_id, kind, title, body) VALUES ($1, $2, 'success', $1, 'a body')`,
      [id, idOf(person)],
    );
    await db.query(
      `INSERT INTO "${schema}".metadata (key, value) VALUES ('connector_config:skill_autosave', '{"enabled":true}'), ($1, '{"chatCaptureEnabled":false}')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`connector_config:skill_autosave_user:${idOf(person)}`],
    );
    signIn(person);
    const { handleListAssistantThreads } = await import("@/lib/assistant-thread-http");
    const { DEFAULT_CHAT_ROUTE_RESOLVER_DEPS } = await import("@/lib/chat-route-resolver");
    const { fetchUserTeams } = await import("../../../packages/chat/src/actions");
    const { GET: notifications } = await import("@/app/api/notifications/route");
    const { handleGetChatCaptureConfig } = await import("@/lib/assistant-chat-capture-http");
    const page = DEFAULT_CHAT_ROUTE_RESOLVER_DEPS;
    const list = async () => ((await (await handleListAssistantThreads()).json()) as Array<{ id: string }>)[0]?.id;
    const read: () => Promise<unknown> = {
      "an administrator's list": list,
      "another person's list": list,
      "the page's read of a chat by its id": () => page.resolveThreadIdById("@example/helper", null, id),
      "the page's read of a chat by its title": () => page.resolveThreadIdBySlug("@example/helper", null, slug),
      "the page's read of a chat without an assistant, by its id": () => page.resolveUnboundThreadIdById!(id),
      "the page's read of a chat without an assistant, by its title": () => page.resolveUnboundThreadIdBySlug!(slug),
      "the autosave setting": async () =>
        (await handleGetChatCaptureConfig({ principalId: idOf(person) } as Parameters<typeof handleGetChatCaptureConfig>[0])).json(),
      "the notifications": async () =>
        ((await (await notifications()).json()) as { notifications: Array<{ id: string }> }).notifications.map((n) => n.id),
    }[what];
    const given =
      table === "metadata"
        ? { enabled: true, userCanConfigure: false, userCanSeeIndicator: true, userChatCaptureEnabled: false }
        : table === "notifications" ? [id] : id;
    // Once without the lock, so every module is loaded.
    expect(await read()).toEqual(given);
    await asWritten();
    await fetchUserTeams();

    const other = new Client({ connectionString: DB_URL });
    await other.connect();
    try {
      // The database itself lets go after three seconds, also when this process stands still.
      const locked = other.query(`BEGIN; LOCK TABLE "${schema}"."${table}" IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(3); COMMIT`);
      await vi.waitFor(async () => {
        const { rows } = await db.query(
          `SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND mode = 'AccessExclusiveLock' AND granted`,
          [`"${schema}"."${table}"`],
        );
        expect(rows).toHaveLength(1);
      }, 2_000);
      const finished: string[] = [];
      const [answer] = await Promise.all([
        read().finally(() => finished.push("the read")),
        new Promise((done) => setTimeout(done, 50)).then(() => finished.push("a timer")),
        fetchUserTeams().then(() => finished.push("another request")),
      ]);
      expect(answer).toEqual(given);
      expect(finished.toSorted()).toEqual(["a timer", "another request", "the read"]);
      expect(finished.at(-1)).toBe("the read");
      await locked;
    } finally {
      await other.end();
      await db.query(`DELETE FROM "${schema}".notifications`);
      await db.query(`DELETE FROM "${schema}".metadata WHERE key LIKE 'connector_config:skill_autosave%'`);
    }
  });

  it.each([
    ["with a chat of its own", true, "member"],
    ["with a chat of its own", true, "owner"],
    ["without one", false, "member"],
    ["without one", false, "owner"],
  ] as const)("opening a team %s opens no personal chat that names it (own chat there: %s, signed in: %s)", async (_what, hasChat, person) => {
    const { ensureTeamThread } = await import("../../../packages/chat/src/actions");
    const other = `team-7807r-${randomUUID().slice(0, 8)}`;
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [other, org]);
    try {
      const [teams, personal] = [randomUUID(), randomUUID()];
      if (hasChat) await write(teams, "the team's", { teamId: other });
      await write(personal, "a person's", { teamId: other, ownerUserId: idOf("owner") });
      await db.query(`UPDATE "${schema}".assistant_threads SET updated_at = now() WHERE id = $1`, [personal]);
      signIn(person);
      const opened = await ensureTeamThread(other, "Team");
      if (hasChat) expect(opened).toBe(teams);
      const { rows } = await db.query(`SELECT owner_user_id, team_id FROM "${schema}".assistant_threads WHERE id = $1`, [opened]);
      expect(rows).toEqual([{ owner_user_id: null, team_id: other }]);
    } finally {
      await db.query(`DELETE FROM public."team" WHERE id = $1`, [other]);
    }
  });
});
