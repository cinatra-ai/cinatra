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
        // The pair tests send these statements in one transaction, so the writer has to do so too.
        if (between.kept.length > 0) throw new Error("a writer sends more than one batch");
        if (input.queries.length > 1 && !input.transaction) throw new Error("a writer sends its statements without a transaction");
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
  let now: (text: string, values: unknown[]) => unknown[];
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
    now = (text, values) => runPostgresQueriesSync({ connectionString: DB_URL, queries: [{ text, values }] })[0].rows;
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

  const TABLES = {
    thread: ["assistant_threads", "id"],
    turns: ["assistant_turns", "thread_id"],
    paused: ["assistant_thread_pause_state", "thread_id"],
    pins: ["artifact_refs", "referrer_id"],
    leftover: ["chat_threads", "id"],
  } as const;
  type Rows = Record<keyof typeof TABLES, Record<string, unknown>[]>;
  /** Every stored row of the chat, whole: all columns, the timestamps too. */
  const ALL_ROWS = () =>
    `SELECT ${Object.entries(TABLES).map(([name, [table, column]]) =>
      `(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text), '[]') FROM "${schema}".${table} r WHERE ${column} = $1) AS ${name}`).join(", ")}`;
  const rowsOf = async (id: string) => (await db.query(ALL_ROWS(), [id])).rows[0] as Rows;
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
    let replacement: Rows | null = null;
    between.meanwhile = () => {
      now(`DELETE FROM "${schema}".assistant_threads WHERE id = $1`, [id]);
      write(id, "replacement", owned());
      replacement = now(ALL_ROWS(), [id])[0] as Rows;
    };
    const heard = await take("delete", id, person);
    // The new chat has its own owner, message and pause; the pins and the old row are the ones from before.
    expect(replacement).toEqual({
      thread: [expect.objectContaining({ title: "replacement", owner_user_id: owned().ownerUserId ?? null, team_id: owned().teamId ?? null })],
      turns: [expect.objectContaining({ content: expect.objectContaining({ content: "replacement message" }) })],
      paused: [expect.objectContaining({ participant_id: "replacement paused" })],
      pins: rows.pins,
      leftover: rows.leftover,
    });
    expect(await rowsOf(id)).toEqual(replacement);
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

    const save = (title: string, files: string[], orgId: string) => (id: string) =>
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
    /** Writers of one chat. */
    const WRITERS: Record<string, (id: string) => unknown> = {
      "a delete": (id) => database.deleteChatThreadFromDatabase(id, mine()),
      "a delete of all own chats": () => database.deleteAllChatThreadsFromDatabase(idOf("owner")),
      "a save that adds a pin": save("adds", ["first", "second"], org),
      "a save that takes the pins away": save("takes away", [], org),
      "a save in another organization": save("elsewhere", ["second"], otherOrg),
      "a pause": (id) => store.setAssistantThreadPauseParticipant(id, "somebody", true, mine()),
      "a new turn": (id) => store.appendAssistantTurn({ threadId: id, runId: "a run" }),
      "the answer to a mention": (id) =>
        store.answerWaitingMention({ threadId: id, messageId: "question", question: store.questionOf({ role: "user", content: "a question" })!, assistantUserId: "helper", text: "an answer", orgId: org }),
    };

    /** The two deletes, each with the number of its statement that takes the chat. */
    const TAKES_THE_CHAT: Record<string, number> = { "a delete": 4, "a delete of all own chats": 3 };
    /** The foreign key refuses a message for a chat that is gone. */
    const REFUSED = "23503 assistant_turns_thread_id_fkey";
    /**
     * How the second writer ends when it starts behind this many statements of the first one. A new
     * turn is refused when a delete has the chat by then. Everything else is committed, a writer that
     * finds the chat gone included: a save stores it again, the others change no row.
     */
    const endOfSecond = (first: string, second: string, behind: number) =>
      second === "a new turn" && first in TAKES_THE_CHAT && behind >= TAKES_THE_CHAT[first] ? REFUSED : "committed";

    /** What a writer sends for this chat. */
    function statementsOf(writer: string | ((id: string) => unknown), id: string): Statement[] {
      const kept: Statement[] = (between.kept = []);
      let error: unknown = null;
      try {
        (typeof writer === "string" ? WRITERS[writer] : writer)(id);
      } catch (thrown) {
        error = thrown;
      } finally {
        between.kept = null;
      }
      // Nothing is sent here, so the new turn does not get its own row back.
      expect(error).toEqual(writer === "a new turn" ? new Error("appendAssistantTurn: insert returned no row") : null);
      expect(kept.length).toBeGreaterThan(0);
      return kept;
    }

    /** The pinned files of a chat in the one organization and in the other. */
    type Pinned = { here: string[]; elsewhere: string[] };
    const ONE_EACH: Pinned = { here: ["first"], elsewhere: ["first"] };
    const NO_PIN: Pinned = { here: [], elsewhere: [] };

    /** A chat with exactly these pins, and a row of the old table that is left of it. */
    async function start(pinned: Pinned): Promise<string> {
      for (const table of ["assistant_threads", "artifact_refs", "chat_threads"]) await db.query(`DELETE FROM "${schema}".${table}`);
      const id = randomUUID();
      for (const before of [save("before", pinned.here, org), save("before", pinned.elsewhere, otherOrg)]) {
        for (const { text, values } of statementsOf(before, id)) await db.query(text, values);
      }
      await db.query(`INSERT INTO "${schema}".chat_threads (id, payload) VALUES ($1, '{}')`, [id]);
      const rows = await rowsOf(id);
      expect(Object.fromEntries(Object.entries(rows).map(([table, all]) => [table, all.length]))).toEqual({
        thread: 1, turns: 1, paused: 1, pins: pinned.here.length + pinned.elsewhere.length, leftover: 1,
      });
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
        })().catch((error: { code?: string; constraint?: string; message: string }) =>
          [error.code ?? error.message, error.constraint].filter(Boolean).join(" "),
        ).finally(() => { this.done = true; });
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

    /** The rows that the writers leave when each one waits for the one before it. */
    const ends = new Map<string, Promise<Record<string, unknown[]>>>();
    function inTurn(writers: string[], pinned: Pinned) {
      const key = JSON.stringify([writers, pinned]);
      if (!ends.has(key)) ends.set(key, runInTurn(writers, pinned));
      return ends.get(key)!;
    }
    async function runInTurn(writers: string[], pinned: Pinned) {
      const id = await start(pinned);
      for (const [place, writer] of writers.entries()) {
        const session = await Session.open(statementsOf(writer, id));
        await session.finish();
        const before = writers[place - 1];
        expect(await session.result()).toBe(before ? endOfSecond(before, writer, Infinity) : "committed");
      }
      return end(id);
    }
    const orders = (all: string[]): string[][] =>
      all.length < 2 ? [all] : all.flatMap((one, i) => orders(all.filter((_, j) => j !== i)).map((rest) => [one, ...rest]));

    /** Runs the two with the second one behind each statement of the first, and hands over the rows. */
    async function besideEachOther(first: string, second: string, pinned: Pinned, check: (rows: Record<string, unknown[]>, behind: number) => void) {
      const length = statementsOf(first, randomUUID()).length;
      // Behind the statement that takes the chat the new turn is refused, so that one has to be there.
      if (second === "a new turn") expect(length).toBeGreaterThanOrEqual(TAKES_THE_CHAT[first]);
      for (let behind = 1; behind <= length; behind++) {
        const id = await start(pinned);
        const one = await Session.open(statementsOf(first, id));
        const two = await Session.open(statementsOf(second, id));
        await one.take(behind);
        await two.finish();
        await one.finish();
        expect({ behind, first: await one.result(), second: await two.result() }).toEqual({
          behind, first: "committed", second: endOfSecond(first, second, behind),
        });
        check(await end(id), behind);
      }
    }

    const ALL = "a delete of all own chats";
    // Without these a pair could be green because its second writer changes nothing.
    it.each(["a pause", "a new turn", "the answer to a mention"])("%s alone changes the stored rows", async (writer) => {
      const untouched = await end(await start(ONE_EACH));
      expect(await inTurn([writer], ONE_EACH)).not.toEqual(untouched);
    });

    /** Each pair with the one thing in the product that decides it: without that, the pair is red. */
    const PAIRS = [
      ["a delete", "a save that adds a pin", "the lock of the chat, taken by the delete"],
      ["a save that adds a pin", "a delete", "the lock of the chat, taken by the delete"],
      ["a save that adds a pin", "a save that takes the pins away", "the lock of the chat, taken by the save"],
      ["a delete", ALL, "the pins, locked by the delete before the chat"],
      [ALL, "a delete", "the pins, locked by the delete before the chat"],
      ["a delete", "a new turn", "the chat, locked by the delete before its first row goes"],
      ["a delete", "a pause", "the chat, locked by the pause"],
      [ALL, "a pause", "the chat, locked by the pause"],
      ["a delete", "the answer to a mention", "the chat, locked by the answer"],
      [ALL, "a new turn", "the chat, deleted by the delete of all"],
    ] as const;
    /** The saves behind which a delete of all own chats is not serial, each with the statement from which it finds the chat and deletes it. */
    const KNOWN_FAULT: Record<string, number> = { "a save that adds a pin": 5, "a save in another organization": 3 };

    it.each(PAIRS)("%s and %s: as if one had waited for the other (%s)", async (first, second) => {
      const allowed = [await inTurn([first, second], ONE_EACH), await inTurn([second, first], ONE_EACH)];
      await besideEachOther(first, second, ONE_EACH, (rows) => expect(allowed).toContainEqual(rows));
    });

    // The delete of all own chats takes no lock of a chat. It misses the pin that the save adds, and it can take
    // an older pin that the save counts on. A repair of it turns these two red: they then belong to the pairs above.
    it.each(Object.entries(KNOWN_FAULT))("known fault, older than this change (cinatra#9031): delete-all behind a save is not serial: %s", async (first, goneFrom) => {
      const saved = await inTurn([ALL, first], ONE_EACH);
      await besideEachOther(first, ALL, ONE_EACH, (rows, behind) => {
        // The save adds the pin of the second file. The pin of the first file was there before it.
        const pins = saved.pins.filter((pin) => behind === 1 || String(pin).includes('"artifact_id":"second"'));
        expect(pins).toHaveLength(behind === 1 ? saved.pins.length : 1);
        expect({ behind, rows }).toEqual({ behind, rows: { ...(behind < goneFrom ? saved : NOTHING), pins } });
      });
    });

    it.each([["a delete", ALL], [ALL, "a delete"]])("%s and %s of a chat without a pin: nothing is left", async (first, second) => {
      await besideEachOther(first, second, NO_PIN, (rows) => expect(rows).toEqual(NOTHING));
    });

    it("a delete, a save that adds pins and a save that takes them away: as if each had waited", async () => {
      const all = ["a delete", "a save that adds a pin", "a save that takes the pins away"];
      const allowed: unknown[] = [];
      for (const order of orders(all)) allowed.push(await inTurn(order, NO_PIN));
      const length = statementsOf(all[0], randomUUID()).length;
      // Each save starts behind every statement of the delete, the one that adds first.
      for (let adds = 1; adds <= length; adds++) {
        for (let takes = adds; takes <= length; takes++) {
          // No pin is there at first, so the delete finds none before the save adds them.
          const id = await start(NO_PIN);
          const [deleting, adding, taking] = [
            await Session.open(statementsOf(all[0], id)), await Session.open(statementsOf(all[1], id)), await Session.open(statementsOf(all[2], id)),
          ];
          await deleting.take(adds);
          await adding.finish();
          await deleting.take(takes - adds);
          await taking.finish();
          await deleting.finish();
          expect({ adds, takes, ends: [await deleting.result(), await adding.result(), await taking.result()] }).toEqual({
            adds, takes, ends: ["committed", "committed", "committed"],
          });
          expect(allowed).toContainEqual(await end(id));
        }
      }
    });

    it("a delete holds the chat before the first row of it is gone", async () => {
      // red-first-expect: instead of rejecting
      const id = await start(ONE_EACH);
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
        expect(await deleting.result()).toBe("committed");
      }
      expect(await rowsOf(id)).toEqual(NOTHING);
    });
  });
});
