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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
type Statement = { text: string; values?: unknown[] };
/** `meanwhile` runs once, in front of the transaction that deletes a chat; `sent` is that transaction. */
const between = vi.hoisted(() => ({ meanwhile: null as (() => void) | null, sent: [] as Statement[] }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      if (input.queries.some(({ text }) => /DELETE FROM "[^"]+"\."assistant_threads"/.test(text))) {
        const { meanwhile } = between;
        between.meanwhile = null;
        meanwhile?.();
        between.sent = input.queries;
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

  /** The statements of a delete by the owner, for a chat like the given one. The delete itself runs on another chat. */
  async function statementsFor(id: string): Promise<Statement[]> {
    const other = await stored("personal");
    await take("delete", other.id, "owner");
    return between.sent.map(({ text, values }) => ({ text, values: values?.map((value) => (value === other.id ? id : value)) }));
  }
  /** Two sessions of their own, each in a transaction. */
  async function withTwo(work: (first: Client, second: Client) => Promise<void>) {
    const clients = [new Client({ connectionString: DB_URL }), new Client({ connectionString: DB_URL })] as const;
    try {
      for (const client of clients) {
        await client.connect();
        await client.query("BEGIN");
      }
      await work(...clients);
    } finally {
      for (const client of clients) await client.end();
    }
  }

  it("a delete holds the chat before the first row of it is gone", async () => {
    const { id } = await stored("personal");
    const statements = await statementsFor(id);
    const firstDelete = statements.findIndex(({ text }) => /^delete/i.test(text));
    await withTwo(async (deleting, other) => {
      for (const { text, values } of statements.slice(0, firstDelete)) await deleting.query(text, values);
      await other.query("SET LOCAL lock_timeout = '300ms'");
      const change = other.query(`UPDATE "${schema}".assistant_threads SET owner_user_id = $2 WHERE id = $1`, [id, idOf("member")]);
      await expect(change).rejects.toMatchObject({ code: "55P03" });
    });
  });

  it("a delete and a save that takes a pin away at the same moment both end", async () => {
    const { id } = await stored("personal");
    const statements = await statementsFor(id);
    await withTwo(async (saving, deleting) => {
      // A save changes the pins first and the chat after them.
      await saving.query(`DELETE FROM "${schema}".artifact_refs WHERE referrer_id = $1 AND org_id = $2`, [id, org]);
      const pid = (await deleting.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const deleted = (async () => {
        for (const { text, values } of statements) await deleting.query(text, values);
        await deleting.query("COMMIT");
      })().then(() => "deleted", (error: Error) => error.message);
      await vi.waitFor(async () => {
        expect((await db.query("SELECT cardinality(pg_blocking_pids($1)) AS n", [pid])).rows[0].n).toBe(1);
      }, { timeout: 10_000 });
      await saving.query(`UPDATE "${schema}".assistant_threads SET title = 'saved' WHERE id = $1`, [id]);
      await saving.query("COMMIT");
      expect(await deleted).toBe("deleted");
    });
    expect(await rowsOf(id)).toEqual(NOTHING);
  });
});
