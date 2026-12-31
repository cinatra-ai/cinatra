/**
 * A PERSONAL CHAT IS RENAMED AND DELETED BY ITS PERSON ALONE, ON A REAL DATABASE (cinatra#7807).
 *
 * One case per action, chat and person, and for a delete also a chat that changes between
 * the check and the write. The actions of the chat page and the writers are the real ones;
 * only the session is handed in. Every case compares the stored rows of the chat, its
 * messages, its pauses and its pins, as a whole.
 *
 * DB-gated exactly as its siblings in this tier are. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { randomUUID } from "node:crypto";
import Module from "node:module";

import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
type Statement = { text: string; values?: unknown[] };
/** `meanwhile` runs once, in front of the transaction that deletes a chat. With `kept`, the
 *  statements of a writer are kept there and not sent. */
const between = vi.hoisted(() => ({ meanwhile: null as (() => void) | null, kept: null as Statement[] | null }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      if (between.kept) {
        between.kept.push(...input.queries);
        return input.queries.map(() => ({ rows: [], rowCount: 0 }));
      }
      const { meanwhile } = between;
      if (meanwhile && input.queries.some(({ text }) => /DELETE FROM "[^"]+"\."assistant_threads"/.test(text))) {
        between.meanwhile = null;
        meanwhile();
      }
      return actual.runPostgresQueriesSync(input);
    },
  };
});
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => signedIn.session,
  requireAuthSession: async () => signedIn.session,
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
const schema = `cinatra_x7807d_${suffix}`;
const org = `org-7807d-${suffix}`;
const otherOrg = `org-7807d-other-${suffix}`;
const team = `team-7807d-${suffix}`;

/** `role` is the workspace role, `orgRole` the one in the organization `org`. */
const people = {
  owner: { org, orgRole: "member", role: "user" },
  member: { org, orgRole: "member", role: "user" },
  "organization administrator": { org, orgRole: "admin", role: "user" },
  "workspace administrator": { org: otherOrg, orgRole: "member", role: "user,admin" },
  outsider: { org: otherOrg, orgRole: "owner", role: "user" },
} as const;
type Person = keyof typeof people;
const everyone = Object.keys(people) as Person[];
const idOf = (person: Person) => `${person.replace(" ", "-")}-7807d-${suffix}`;

type Chat = "personal" | "personal, with a team" | "team" | "of nobody";
type Owned = { ownerUserId?: string; teamId?: string };
const ownedBy = (chat: Chat): Owned => ({
  ...(chat.startsWith("personal") ? { ownerUserId: idOf("owner") } : {}),
  ...(chat === "team" || chat === "personal, with a team" ? { teamId: team } : {}),
});

type Action = "rename" | "delete";
/** Who may take the action, and what a refused person hears. */
const MAY: Record<Action, Record<Chat, { who: readonly Person[]; refusal: "silent" | "Forbidden" }>> = {
  rename: {
    personal: { who: ["owner"], refusal: "silent" },
    "personal, with a team": { who: ["owner"], refusal: "silent" },
    team: { who: ["owner", "member", "organization administrator", "workspace administrator"], refusal: "silent" },
    "of nobody": { who: everyone, refusal: "silent" },
  },
  delete: {
    personal: { who: ["owner"], refusal: "silent" },
    "personal, with a team": { who: ["owner"], refusal: "silent" },
    team: { who: ["organization administrator", "workspace administrator"], refusal: "Forbidden" },
    "of nobody": { who: ["workspace administrator"], refusal: "Forbidden" },
  },
};
const cases = (Object.keys(MAY) as Action[]).flatMap((action) =>
  (Object.keys(MAY[action]) as Chat[]).flatMap((chat) =>
    everyone.map((person) => ({ action, chat, person, allowed: MAY[action][chat].who.includes(person) }))));

const at = "2026-01-01T00:00:00.000Z";

describe.skipIf(!HAS_DB)("who renames and deletes a chat (cinatra#7807)", () => {
  let db: Client;
  /** Stores a chat, its messages and a pause. */
  let write: (id: string, title: string, owned: Owned) => void;
  /** One statement at once, for a change in front of a write. */
  let now: (text: string, values: unknown[]) => void;
  const before = { schema: process.env.SUPABASE_SCHEMA, ready: globalThis.__cinatraPostgresSchemaInitialized };

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    // The bootstrap adds these cascades in a block the replay leaves out.
    for (const table of ["assistant_turns", "assistant_thread_pause_state"]) {
      await db.query(
        `ALTER TABLE "${schema}".${table} ADD CONSTRAINT ${table}_thread_id_fkey
         FOREIGN KEY (thread_id) REFERENCES "${schema}".assistant_threads (id) ON DELETE CASCADE`,
      );
    }
    await resolveLazyRequires();
    for (const id of [org, otherOrg]) {
      await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
    }
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [team, org]);
    for (const person of everyone) {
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
    const { upsertChatThreadInDatabase } = await import("@/lib/database");
    write = (id, title, owned) =>
      upsertChatThreadInDatabase(
        {
          id, title, createdAt: at, updatedAt: at, pausedParticipants: [`${title} paused`], ...owned,
          messages: [{ id: `m-${id}`, role: "user", content: `${title} message`, createdAt: at }],
        },
        { assistantMirrorOrgId: org },
      );
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    now = (text, values) => void runPostgresQueriesSync({ connectionString: DB_URL, queries: [{ text, values }] });
  }, 300_000);

  afterAll(async () => {
    nodeModule._load = nodeLoad;
    try {
      const ids = everyone.map(idOf);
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

  beforeEach(() => {
    between.meanwhile = null;
    between.kept = null;
  });

  /** A pin of the chat in each of two organizations, and a row of the old store. */
  async function pin(id: string) {
    await db.query(`INSERT INTO "${schema}".chat_threads (id, payload) VALUES ($1, '{}')`, [id]);
    for (const orgId of [org, otherOrg]) {
      await db.query(
        `INSERT INTO "${schema}".artifact_refs
           (id, org_id, artifact_id, representation_revision_id, digest, mime, origin_kind, referrer_kind, referrer_id)
         VALUES ($1, $2, 'file', 'revision', 'digest', 'text/plain', 'upload', 'chat_thread', $3)`,
        [randomUUID(), orgId, id],
      );
    }
  }

  /** Every stored row of the chat, whole. */
  async function rowsOf(id: string) {
    const rows = async (table: string, column: string) =>
      (await db.query(`SELECT to_jsonb(r) AS row FROM "${schema}".${table} r WHERE ${column} = $1 ORDER BY to_jsonb(r)::text`, [id]))
        .rows.map(({ row }) => row as Record<string, unknown>);
    return {
      thread: await rows("assistant_threads", "id"),
      turns: await rows("assistant_turns", "thread_id"),
      paused: await rows("assistant_thread_pause_state", "thread_id"),
      pins: await rows("artifact_refs", "referrer_id"),
      leftover: await rows("chat_threads", "id"),
    };
  }
  const NOTHING = { thread: [], turns: [], paused: [], pins: [], leftover: [] };

  async function stored(chat: Chat) {
    const id = randomUUID();
    write(id, "before", ownedBy(chat));
    await pin(id);
    const rows = await rowsOf(id);
    expect(Object.values(rows).map((all) => all.length)).toEqual([1, 1, 1, 2, 1]);
    return { id, rows };
  }

  /** Takes the action as this person and gives back what they hear. */
  async function take(action: Action, id: string, person: Person): Promise<unknown> {
    // The active organization is the one of the chats: a role there is asked where it counts.
    signedIn.session = { user: { id: idOf(person), role: people[person].role }, session: { activeOrganizationId: org } };
    const { renameChatThread, deleteChatThread } = await import("../../../packages/chat/src/actions");
    return (action === "rename" ? renameChatThread(id, "after") : deleteChatThread(id)).then(
      (answer) => ({ answer }),
      (error: Error) => ({ error: error.message }),
    );
  }

  it.each(cases)("$action / $chat / $person: allowed $allowed", async ({ action, chat, person, allowed }) => {
    // red-first-expect: to deeply equal
    const { id, rows } = await stored(chat);
    const bystander = await stored("personal");
    const heard = await take(action, id, person);
    const changed = action === "delete" ? NOTHING : { ...rows, thread: [{ ...rows.thread[0], title: "after" }] };
    expect(await rowsOf(id)).toEqual(allowed ? changed : rows);
    expect(await rowsOf(bystander.id)).toEqual(bystander.rows);
    // A silent refusal is the answer for a chat that does not exist.
    if (allowed || MAY[action][chat].refusal === "silent") expect(heard).toEqual(await take(action, randomUUID(), person));
    else expect(heard).toEqual({ error: expect.stringContaining("Forbidden") });
  });

  /** A person who may delete the chat, and what the chat is by the time of the write. */
  const changes: Array<{ chat: Chat; person: Person; then: string; owned: () => Owned }> = [
    { chat: "personal", person: "owner", then: "another person's", owned: () => ({ ownerUserId: idOf("member") }) },
    { chat: "personal", person: "owner", then: "a team's", owned: () => ({ teamId: team }) },
    { chat: "personal", person: "owner", then: "the same person's, with a team", owned: () => ({ ownerUserId: idOf("owner"), teamId: team }) },
    { chat: "team", person: "organization administrator", then: "a person's", owned: () => ({ ownerUserId: idOf("member") }) },
    { chat: "of nobody", person: "workspace administrator", then: "a person's", owned: () => ({ ownerUserId: idOf("member") }) },
  ];
  it.each(changes)("a delete leaves a chat ($chat) that is $then by the time of the write", async ({ chat, person, owned }) => {
    // red-first-expect: to deeply equal
    const { id, rows } = await stored(chat);
    let changed = false;
    between.meanwhile = () => {
      now(`DELETE FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
      write(id, "replacement", owned());
      changed = true;
    };
    const heard = await take("delete", id, person);
    expect(changed).toBe(true);
    const left = await rowsOf(id);
    expect(left.thread).toEqual([expect.objectContaining({ title: "replacement" })]);
    expect(left.turns).toEqual([expect.objectContaining({ content: expect.objectContaining({ content: "replacement message" }) })]);
    expect(left.paused).toEqual([expect.objectContaining({ participant_id: "replacement paused" })]);
    expect(left.pins).toEqual(rows.pins);
    expect(left.leftover).toEqual(rows.leftover);
    expect(heard).toEqual({ answer: undefined });
  });

  describe("two writers of one chat at the same moment", () => {
    const mine = () => ({ ownerUserId: idOf("owner"), teamId: null });
    const file = (artifactId: string) =>
      ({ artifactId, representationRevisionId: `${artifactId}-revision`, digest: "digest", mime: "text/plain", originKind: "upload" });
    let database: typeof import("@/lib/database");
    let store: typeof import("@/lib/assistant-thread-store");

    beforeAll(async () => {
      database = await import("@/lib/database");
      store = await import("@/lib/assistant-thread-store");
      // The two files that a save can pin, in both organizations.
      for (const orgId of [org, otherOrg]) {
        for (const name of ["first", "second"]) {
          const resource = `${name}-${orgId}`;
          await db.query(
            `INSERT INTO "${schema}".resource (id, org_id, kind, substance_key, mime) VALUES ($1, $2, 'blob', $1, 'text/plain')`,
            [resource, orgId],
          );
          await db.query(
            `INSERT INTO "${schema}".representation (id, org_id, artifact_id, resource_id, revision, form) VALUES ($1, $2, $3, $4, 1, 'file')`,
            [`${name}-revision${orgId === org ? "" : "-other"}`, orgId, name, resource],
          );
        }
      }
    });

    const save = (title: string, files: string[], orgId = org) => (id: string) =>
      database.upsertChatThreadInDatabase(
        {
          id, title, createdAt: at, updatedAt: at, pausedParticipants: [`${title} paused`], ownerUserId: idOf("owner"),
          messages: [{
            id: "question", role: "user", content: "a question", createdAt: at, mentionState: { helper: "pending" },
            attachments: files.map((name) => ({ ...file(name), ...(orgId === org ? {} : { representationRevisionId: `${name}-revision-other` }) })),
          }],
        },
        { orgId, assistantMirrorOrgId: org, actorUserId: idOf("owner") },
      );
    /** Every writer that takes more than one lock of a chat, and one of each that takes a single row. */
    const WRITERS: Record<string, (id: string) => unknown> = {
      "a delete": (id) => database.deleteChatThreadFromDatabase(id, mine()),
      "a delete of all own chats": () => database.deleteAllChatThreadsFromDatabase(idOf("owner")),
      "a save that adds a pin": save("adds", ["first", "second"]),
      "a save that takes the pins away": save("takes away", []),
      "a save in another organization": save("elsewhere", ["second"], otherOrg),
      "a save without an organization": (id) =>
        database.upsertChatThreadInDatabase({
          id, title: "of a team", createdAt: at, updatedAt: at, ownerUserId: idOf("owner"),
          messages: [{ id: "question", role: "user", content: "another question", createdAt: at }],
        }),
      "a rename": (id) => store.renameAssistantThread(id, "renamed", mine()),
      "a pause": (id) => store.setAssistantThreadPauseParticipant(id, "somebody", true, mine()),
      "a new turn": (id) => store.appendAssistantTurn({ threadId: id, runId: "a run" }),
      "the answer to a mention": (id) =>
        store.answerWaitingMention({ threadId: id, messageId: "question", question: store.questionOf({ role: "user", content: "a question" })!, assistantUserId: "helper", text: "an answer", orgId: org }),
    };

    /** What a writer sends for this chat. */
    function statementsOf(writer: string | ((id: string) => unknown), id: string): Statement[] {
      const kept: Statement[] = (between.kept = []);
      try {
        (typeof writer === "string" ? WRITERS[writer] : writer)(id);
      } catch {
        // A writer that asks for the row it has written finds none here.
      } finally {
        between.kept = null;
      }
      expect(kept.length).toBeGreaterThan(0);
      return kept;
    }

    /** A chat with these pinned files, and `elsewhere` in the other organization. A row of the old table is left of it. */
    async function start(files: string[], elsewhere = ["first"]): Promise<string> {
      for (const table of ["assistant_threads", "artifact_refs", "chat_threads"]) await db.query(`DELETE FROM "${schema}".${table}`);
      const id = randomUUID();
      for (const before of [save("before", files), save("before", elsewhere, otherOrg)]) {
        for (const { text, values } of statementsOf(before, id)) await db.query(text, values);
      }
      await db.query(`INSERT INTO "${schema}".chat_threads (id, payload) VALUES ($1, '{}')`, [id]);
      return id;
    }

    /** The stored rows without what differs from one run to the next. */
    async function end(id: string) {
      const plain = JSON.stringify(await rowsOf(id), (key, value) => (/^(created|updated)_?at$/i.test(key) ? undefined : value))
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
      const rows = JSON.parse(plain) as Record<string, unknown[]>;
      return Object.fromEntries(Object.entries(rows).map(([table, all]) => [table, all.map((row) => JSON.stringify(row)).sort()]));
    }

    /** A failed test leaves its sessions open: they end here, and with them their locks. */
    const open = new Set<Client>();
    afterEach(async () => {
      for (const client of open) await client.end();
      open.clear();
    });

    /** One transaction in a session of its own. */
    class Session {
      private ended: Promise<string> | null = null;
      private done = false;
      private constructor(private client: Client, private pid: number, private left: Statement[]) {}
      static async open(statements: Statement[]) {
        const client = new Client({ connectionString: DB_URL });
        open.add(client);
        await client.connect();
        const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await client.query("BEGIN");
        return new Session(client, pid, [...statements]);
      }
      async take(count: number) {
        for (const { text, values } of this.left.splice(0, count)) await this.client.query(text, values);
      }
      /** Sends the rest. Resolves when the transaction has ended or waits for another one. */
      async finish() {
        this.ended = (async () => {
          await this.take(this.left.length);
          await this.client.query("COMMIT");
          return "committed";
        })().catch(async (error: { code?: string }) => {
          await this.client.query("ROLLBACK");
          return String(error.code);
        }).finally(() => { this.done = true; });
        await vi.waitFor(async () => {
          const { n } = (await db.query("SELECT cardinality(pg_blocking_pids($1)) AS n", [this.pid])).rows[0];
          expect(this.done || n > 0).toBe(true);
        }, { timeout: 10_000, interval: 5 });
      }
      async result() {
        const result = await this.ended;
        open.delete(this.client);
        await this.client.end();
        return result;
      }
    }

    /** What the writers leave when each one waits for the one before it. */
    const ends = new Map<string, Promise<unknown>>();
    function inTurn(writers: string[], files: string[]) {
      const key = JSON.stringify([writers, files]);
      if (!ends.has(key)) ends.set(key, runInTurn(writers, files));
      return ends.get(key);
    }
    async function runInTurn(writers: string[], files: string[]) {
      const id = await start(files);
      const results: Record<string, unknown> = {};
      for (const writer of writers) {
        const session = await Session.open(statementsOf(writer, id));
        await session.finish();
        results[writer] = await session.result();
      }
      return { results, rows: await end(id) };
    }
    const orders = (all: string[]): string[][] =>
      all.length < 2 ? [all] : all.flatMap((one, i) => orders(all.filter((_, j) => j !== i)).map((rest) => [one, ...rest]));

    /** It takes no lock of a chat, and only tests call it: beside a save it ends, but not always as if in turn. */
    const NOT_IN_TURN = "a delete of all own chats";
    const names = Object.keys(WRITERS);
    const pairs = names.flatMap((first) => names.filter((second) => second !== first).map((second) => [first, second] as const));
    it.each(pairs)("%s and %s: both end, and as if one had waited for the other", async (first, second) => {
      const allowed = [await inTurn([first, second], ["first"]), await inTurn([second, first], ["first"])];
      const length = statementsOf(first, randomUUID()).length;
      // The second one starts behind every statement of the first one.
      for (let at = 1; at <= length; at++) {
        const id = await start(["first"]);
        const one = await Session.open(statementsOf(first, id));
        const two = await Session.open(statementsOf(second, id));
        await one.take(at);
        await two.finish();
        await one.finish();
        const results = { [first]: await one.result(), [second]: await two.result() };
        expect(Object.values(results)).not.toContain("40P01");
        if (first !== NOT_IN_TURN && second !== NOT_IN_TURN) expect(allowed).toContainEqual({ results, rows: await end(id) });
      }
    });

    it.each([["a delete", NOT_IN_TURN], [NOT_IN_TURN, "a delete"]])("%s and %s of a chat without a pin: both end", async (first, second) => {
      const length = statementsOf(first, randomUUID()).length;
      for (let at = 1; at <= length; at++) {
        const id = await start([], []);
        const one = await Session.open(statementsOf(first, id));
        const two = await Session.open(statementsOf(second, id));
        await one.take(at);
        await two.finish();
        await one.finish();
        expect([await one.result(), await two.result()]).toEqual(["committed", "committed"]);
        expect(await rowsOf(id)).toEqual(NOTHING);
      }
    });

    it("a delete, a save that adds a pin and a save that takes it away: all three end", async () => {
      // red-first-expect: to not include '40P01'
      const all = ["a delete", "a save that adds a pin", "a save that takes the pins away"];
      const allowed: unknown[] = [];
      for (const order of orders(all)) allowed.push(await inTurn(order, []));
      const length = statementsOf(all[0], randomUUID()).length;
      // Each save starts behind every statement of the delete, the one that adds first.
      for (let adds = 1; adds <= length; adds++) {
        for (let takes = adds; takes <= length; takes++) {
          // No pin is there at first, so the delete finds none before the save adds them.
          const id = await start([]);
          const [deleting, adding, taking] = [
            await Session.open(statementsOf(all[0], id)), await Session.open(statementsOf(all[1], id)), await Session.open(statementsOf(all[2], id)),
          ];
          await deleting.take(adds);
          await adding.finish();
          await deleting.take(takes - adds);
          await taking.finish();
          await deleting.finish();
          const results = { [all[0]]: await deleting.result(), [all[1]]: await adding.result(), [all[2]]: await taking.result() };
          expect(Object.values(results)).not.toContain("40P01");
          expect(allowed).toContainEqual({ results, rows: await end(id) });
        }
      }
    });

    it("a delete holds the chat before the first row of it is gone", async () => {
      // red-first-expect: instead of rejecting
      const id = await start(["first"]);
      const statements = statementsOf("a delete", id);
      const deleting = await Session.open(statements);
      await deleting.take(statements.findIndex(({ text }) => /^delete/i.test(text)));
      const other = new Client({ connectionString: DB_URL });
      await other.connect();
      try {
        await other.query("SET lock_timeout = '300ms'");
        const change = other.query(`UPDATE "${schema}".assistant_threads SET owner_user_id = $2 WHERE id = $1`, [id, idOf("member")]);
        await expect(change).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await other.end();
        await deleting.finish();
        await deleting.result();
      }
      expect(await rowsOf(id)).toEqual(NOTHING);
    });
  });
});
