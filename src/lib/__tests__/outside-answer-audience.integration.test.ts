// The marks and the participants of a save (cinatra#7877) go by whom the person may see
// when the save is written. The routes, the reader of the assistants and the save are the
// real ones, on a database of their own.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { randomUUID } from "node:crypto";
import Module from "node:module";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `changes` are committed one by one, each just before a save of messages is written.
 * `afterCheck` is run in the transaction of the save, behind its check of whom the person may
 * see: what follows there sees it as it sees what others commit then.
 * `asRead` is committed as the assistants are read, after what a save notes before that.
 */
const h = vi.hoisted(() => ({ user: "bea", admin: false, changes: [] as string[], afterCheck: undefined as string | undefined, asRead: undefined as (() => void) | undefined, saves: 0 }));
vi.mock("@/lib/postgres-sync", async (original) => {
  const real = await original<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      if (input.queries.some((q) => /^INSERT INTO "\w+"\."assistant_turns"/.test(q.text))) {
        h.saves++;
        const text = h.changes.shift();
        if (text) real.runPostgresQueriesSync({ connectionString: input.connectionString, queries: [{ text }] });
        const check = input.queries.findIndex((q) => q.text.includes("cinatra.audience_moved', CASE"));
        if (h.afterCheck && check >= 0) {
          const queries = input.queries.toSpliced(check + 1, 0, { text: h.afterCheck });
          h.afterCheck = undefined;
          return real.runPostgresQueriesSync({ ...input, queries }).toSpliced(check + 1, 1);
        }
      }
      return real.runPostgresQueriesSync(input);
    },
  };
});
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: h.user }, session: { activeOrganizationId: "studio" } }),
  isPlatformAdmin: () => h.admin,
}));
vi.mock("@/lib/chat-capture/enqueue", () => ({ maybeEnqueueChatCaptureForThread: async () => undefined }));

// The save loads two modules with a `require("@/lib/...")` that only the bundler resolves.
const nodeModule = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const nodeLoad = nodeModule._load;

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "";
const lane = `audience_7877_${randomUUID().replaceAll("-", "")}`;

const people = `
  CREATE TABLE public."user" (id text PRIMARY KEY, username text, name text, email text, role text, "assistantHandle" text);
  CREATE TABLE public.organization (id text PRIMARY KEY, name text, slug text, metadata text);
  CREATE TABLE public.member (id text PRIMARY KEY, "userId" text, "organizationId" text, role text, "createdAt" timestamptz);
  CREATE TABLE public.team (id text PRIMARY KEY, name text, "organizationId" text);
  CREATE TABLE public."teamMember" (id text PRIMARY KEY, "teamId" text, "userId" text, role text);
  INSERT INTO public."user" (id, name, role) VALUES ('bea', 'B', 'user'), ('cy', 'C', 'user');
  INSERT INTO public.organization VALUES ('studio', 'S', 'studio'), ('office', 'O', 'office');
  INSERT INTO public.team VALUES ('crew', 'C', 'studio'), ('others', 'O', 'studio');
`;
/** Each assistant is seen for one reason, and its id says which. */
const AUDIENCE = {
  workspace: ["workspace", null], organization: ["organization", "studio"], team: ["team", "crew"],
  "project by access": ["project", "atlas"], "project as co-owner": ["project", "borneo"], "project of the team": ["project", "ceres"], admin: ["admin", null],
} as const;
type Assistant = keyof typeof AUDIENCE;
const declaration = (kind: string) => JSON.stringify({ formatVersion: 1, block: { delivery: { kind } } });
const rows = `
  TRUNCATE public.member, public."teamMember", cinatra.assistant_threads, cinatra.assistant_pause, cinatra.assistant_audience,
    cinatra.assistant_handles, cinatra.installed_extension, cinatra.agent_templates, cinatra.projects, cinatra.project_access,
    cinatra.project_co_owners CASCADE;
  UPDATE public.team SET "organizationId" = 'studio';
  UPDATE public."user" SET role = 'admin';
  INSERT INTO public.member (id, "userId", "organizationId", role) VALUES ('1', 'bea', 'studio', 'member'), ('2', 'cy', 'studio', 'member');
  INSERT INTO public."teamMember" VALUES ('1', 'crew', 'bea', 'member');
  INSERT INTO cinatra.projects (id, name, slug, owner_level, owner_id, organization_id) VALUES
    ('atlas', 'A', 'a', 'user', 'cy', 'studio'), ('borneo', 'B', 'b', 'user', 'cy', 'studio'), ('ceres', 'C', 'c', 'team', 'crew', 'studio');
  INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES ('atlas', 'user', 'bea', 'read', 'cy');
  INSERT INTO cinatra.project_co_owners (project_id, user_id, granted_by) VALUES ('borneo', 'bea', 'cy');
  ${Object.entries(AUDIENCE).map(([id, [kind, subject]]) => `
  INSERT INTO cinatra.installed_extension (id, package_name, owner_level, owner_id, kind, status, version, source, assistant_declaration)
    VALUES ('${id}', '@x/${id}', 'workspace', '__platform__', 'agent', 'active', '1.0.0', '{}', '${declaration("mcp-poll")}');
  INSERT INTO cinatra.agent_templates (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_kind, assistant_config, assistant_user_id)
    VALUES ('${id}', '${id}', '', '', '', '', '@x/${id}', 'assistant', '{}', '${id}');
  INSERT INTO cinatra.assistant_handles (handle, assistant_user_id) VALUES ('${id}', '${id}');
  INSERT INTO cinatra.assistant_audience (package_name, subject_kind, subject_id) VALUES ('@x/${id}', '${kind}', ${subject ? `'${subject}'` : "NULL"});`).join("")}
`;

const pause = "INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('workspace')";
const resume = "DELETE FROM cinatra.assistant_pause";

type Message = { id: string; role: string; content: string } & Record<string, unknown>;
const HELLO: Message = { id: "u0", role: "user", content: "hello" };
const named = (assistantUserId: string): Message =>
  ({ id: "u1", role: "user", content: "what is new?", mentions: [{ handle: "x", assistantUserId, offset: 0, length: 0 }] });

describe.skipIf(!enabled)("whom a save marks and adds, when that changes as it is written", () => {
  let db: Client;
  let created = false;
  let http: typeof import("@/lib/assistant-thread-http");
  let store: typeof import("@/lib/assistant-thread-store");
  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${lane}"`);
      created = true;
    } finally {
      await admin.end();
    }
    const url = new URL(base);
    url.pathname = "/" + lane;
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(people);
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    const lazy = new Map<string, unknown>([
      ["@/lib/project-inheritance", await import("@/lib/project-inheritance")],
      ["@/lib/artifacts/artifact-refs-store", await import("@/lib/artifacts/artifact-refs-store")],
    ]);
    nodeModule._load = function (this: unknown, request: string, ...rest: unknown[]) {
      return lazy.get(request) ?? nodeLoad.call(this, request, ...rest);
    };
    const query = Client.prototype.query as (this: unknown, ...a: unknown[]) => unknown;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: unknown, ...a: unknown[]) {
      const change = /from "cinatra"\."installed_extension" inner join/.test((a[0] as { text?: string } | null)?.text ?? "") ? h.asRead : undefined;
      if (change) h.asRead = undefined;
      change?.();
      return query.apply(this, a);
    } as never);
    http = await import("@/lib/assistant-thread-http");
    store = await import("@/lib/assistant-thread-store");
  }, 240_000);

  afterAll(async () => {
    nodeModule._load = nodeLoad;
    if (!created) return;
    await db?.end();
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
    await betterAuthPool.end();
    await __resetPooledDbForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  beforeEach(async () => {
    Object.assign(h, { user: "bea", admin: true, afterCheck: undefined });
    await db.query(rows);
    await save("page", [HELLO]);
  });

  async function save(route: "page" | "widget", messages: Message[], tagged?: string[], changes: string[] = []): Promise<void> {
    Object.assign(h, { changes, saves: 0 });
    const request = new Request("http://localhost/api/assistants/threads", {
      method: "POST", body: JSON.stringify({ id: "chat", title: "T", messages, taggedAssistantUserIds: tagged }),
    });
    const response = await (route === "page"
      ? http.handleSaveAssistantThread(request)
      : http.handleSaveAssistantThreadForWidget(request, { userId: "bea", orgId: "studio" }));
    expect([response.status, h.saves]).toEqual([200, 1]);
  }
  /** What is stored: the messages, the mark of the assistant, and whether it takes part. */
  function stored(assistant: string) {
    const chat = store.reconstructThreadPayload("chat") as { messages: Message[]; taggedAssistantUserIds?: string[] };
    const marks = chat.messages.find((m) => m.id === "u1")?.mentionState as Record<string, string> | undefined;
    return {
      messages: chat.messages.map((m) => m.id), mark: marks?.[assistant] ?? "none",
      takesPart: chat.taggedAssistantUserIds?.includes(assistant) ?? false,
      offered: store.scanPendingMentionsForAssistant(assistant).length,
    };
  }
  const MARKED = { messages: ["u0", "u1"], mark: "pending", offered: 1 };
  const NOT_MARKED = { messages: ["u0", "u1"], mark: "none", takesPart: false, offered: 0 };
  const ROUTES = ["page", "widget"] as const;
  /** A widget never writes as an administrator. */
  const seenBy = (route: "page" | "widget", who: Assistant) => route === "page" || who !== "admin";

  it.each(ROUTES.flatMap((route) => (Object.keys(AUDIENCE) as Assistant[]).map((who) => [route, who] as const)))(
    "a save of the %s marks the assistant that is seen for: %s", async (route, who) => {
      // red-first-pin: marks the assistant that is seen for
      await save(route, [HELLO, named(who)], [who]);
      expect(stored(who)).toEqual(seenBy(route, who) ? { ...MARKED, takesPart: route === "page" } : NOT_MARKED);
    });

  const CHANGES: ReadonlyArray<readonly [string, Assistant, string]> = [
    ["the assistant is paused", "workspace", pause],
    ["its audience is removed", "workspace", "DELETE FROM cinatra.assistant_audience WHERE package_name = '@x/workspace'"],
    ["its audience is another organization", "organization", "UPDATE cinatra.assistant_audience SET subject_id = 'office' WHERE subject_kind = 'organization'"],
    ["the assistant is archived", "workspace", "UPDATE cinatra.installed_extension SET status = 'archived' WHERE id = 'workspace'"],
    ["the assistant is uninstalled", "workspace", "DELETE FROM cinatra.installed_extension WHERE id = 'workspace'"],
    ["its account is another one", "workspace", "UPDATE cinatra.agent_templates SET assistant_user_id = 'new' WHERE id = 'workspace'"],
    ["its handle is gone", "workspace", "DELETE FROM cinatra.assistant_handles WHERE assistant_user_id = 'workspace'"],
    ["the person leaves the organization", "organization", "DELETE FROM public.member WHERE \"userId\" = 'bea'"],
    ["the person leaves the team", "team", "DELETE FROM public.\"teamMember\""],
    ["the team is of another organization", "team", "UPDATE public.team SET \"organizationId\" = 'office' WHERE id = 'crew'"],
    ["the access to the project is removed", "project by access", "DELETE FROM cinatra.project_access"],
    ["the person is a co-owner no longer", "project as co-owner", "DELETE FROM cinatra.project_co_owners"],
    ["the person has no role in the organization any more", "organization", "UPDATE public.member SET role = 'none' WHERE \"userId\" = 'bea'"],
    ["the access to the project is another person's", "project by access", "UPDATE cinatra.project_access SET principal_id = 'cy'"],
    ["the project is of another organization", "project as co-owner", "UPDATE cinatra.projects SET organization_id = 'office' WHERE id = 'borneo'"],
    ["the project belongs to a person", "project of the team", "UPDATE cinatra.projects SET owner_level = 'user' WHERE id = 'ceres'"],
    ["the person administers the platform no longer", "admin", "UPDATE public.\"user\" SET role = 'user' WHERE id = 'bea'"],
    ["the assistant is told in the chat from now on", "workspace", `UPDATE cinatra.installed_extension SET assistant_declaration = '${declaration("host-runtime")}' WHERE id = 'workspace'`],
    ["the project is of another team", "project of the team", "UPDATE cinatra.projects SET owner_id = 'others' WHERE id = 'ceres'"],
  ];
  it.each(ROUTES.flatMap((route) => CHANGES.map(([what, who, change]) => [route, what, who, change] as const)))(
    "a save of the %s, when %s (%s): nobody is marked or added", async (route, _what, who, change) => {
      // red-first-expect: to deeply equal
      await save(route, [HELLO, named(who)], [who], [change]);
      expect(stored(who)).toEqual(NOT_MARKED);
    });

  const removeAudience = "DELETE FROM cinatra.assistant_audience WHERE package_name = '@x/workspace'";
  const addAudience = "INSERT INTO cinatra.assistant_audience (package_name, subject_kind) VALUES ('@x/workspace', 'workspace')";
  /** What stands before and after the save, what stands for a moment as the assistants are read, and whether it is seen. */
  const MOMENTS: ReadonlyArray<readonly [string, string, string, string, boolean]> = [
    ["a paused assistant runs for a moment", pause, resume, pause, false],
    ["an assistant has an audience for a moment", removeAudience, addAudience, removeAudience, false],
    ["an assistant is paused for a moment", resume, pause, resume, true],
  ];
  it.each(ROUTES.flatMap((route) => MOMENTS.map((moment) => [route, ...moment] as const)))(
    "a save of the %s, when %s: what stands at the save counts", async (route, _what, before, moment, after, seen) => {
      // red-first-expect: to deeply equal
      await db.query(before);
      const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
      h.asRead = () => void runPostgresQueriesSync({ connectionString: process.env.SUPABASE_DB_URL!, queries: [{ text: moment }] });
      await save(route, [HELLO, named("workspace")], ["workspace"], [after]);
      expect(h.asRead).toBeUndefined();
      expect(stored("workspace")).toEqual(seen ? { ...MARKED, takesPart: route === "page" } : NOT_MARKED);
    });

  it("does not go by an administrator of the session who is none in the database", async () => {
    // red-first-expect: to deeply equal
    await db.query("UPDATE public.\"user\" SET role = 'user' WHERE id = 'bea'");
    await save("page", [HELLO, named("admin")], ["admin"]);
    expect(stored("admin")).toEqual(NOT_MARKED);
  });

  it.each(ROUTES)("a save of the %s that marks nobody for such a change is made good by the next one", async (route) => {
    // red-first-expect: to deeply equal
    await save(route, [HELLO, named("workspace")], ["workspace"], [pause]);
    expect(stored("workspace")).toEqual(NOT_MARKED);
    await save(route, [HELLO, named("workspace")], ["workspace"], [resume]);
    expect(stored("workspace")).toEqual(NOT_MARKED);
    await save(route, [HELLO, named("workspace")], ["workspace"]);
    expect(stored("workspace")).toEqual({ ...MARKED, takesPart: route === "page" });
  });

  /** The message with its answer, as a page has read them. */
  const ANSWERED = [HELLO, { ...named("workspace"), mentionState: { workspace: "handled" } },
    { id: "a1", role: "assistant", content: "this", authorUserId: "workspace", answerTo: "u1" }];
  it.each(ROUTES)("an answered message that a copy brings to the %s while the assistant is paused stays answered", async (route) => {
    // red-first-expect: to deeply equal
    await db.query(pause);
    const seen = () => ({ mark: stored("workspace").mark, messages: stored("workspace").messages });
    const answered = { mark: "handled", messages: ["u0", "u1", "a1"] };
    await save(route, [HELLO, named("workspace")]);
    for (const messages of [ANSWERED, [HELLO, named("workspace")]]) {
      await save(route, messages);
      expect(seen()).toEqual(answered);
    }
    await db.query(resume);
    await save(route, (store.reconstructThreadPayload("chat") as { messages: Message[] }).messages);
    expect({ ...seen(), offered: stored("workspace").offered }).toEqual({ ...answered, offered: 0 });
  });

  it.each(ROUTES)("an answered message stays answered when a save of the %s asks nobody else", async (route) => {
    // red-first-expect: to deeply equal
    await db.query("INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('team')");
    const both = { ...ANSWERED[1], mentions: ["workspace", "team"].map((assistantUserId) => ({ handle: "x", assistantUserId, offset: 0, length: 0 })), mentionState: { team: "handled" } };
    await save(route, [HELLO, both], undefined, [pause]);
    expect([stored("team").mark, stored("workspace").mark]).toEqual(["handled", "none"]);
  });

  it.each(ROUTES)("a change behind the check of a save of the %s counts as later than the save", async (route) => {
    // red-first-pin: counts as later than the save
    h.afterCheck = pause;
    await save(route, [HELLO, named("workspace")], ["workspace"]);
    expect(h.afterCheck).toBeUndefined();
    expect(stored("workspace")).toEqual({ ...MARKED, takesPart: route === "page" });
    await save(route, [HELLO, { ...named("workspace"), id: "u2" }], ["workspace"]);
    expect(stored("workspace")).toMatchObject({ messages: ["u0", "u2"], mark: "none", offered: 0 });
  });

  it("marks when another person gets access to the project", async () => {
    // red-first-expect: to deeply equal
    await save("page", [HELLO, named("project by access")], ["project by access"],
      ["INSERT INTO cinatra.project_access (project_id, principal_level, principal_id, role, granted_by) VALUES ('atlas', 'user', 'cy', 'read', 'cy')"]);
    expect(stored("project by access")).toEqual({ ...MARKED, takesPart: true });
  });

  it.each(ROUTES)("a save of the %s, when two assistants that it names change places: nobody is marked or added", async (route) => {
    // red-first-expect: to deeply equal
    await db.query(`UPDATE cinatra.installed_extension SET assistant_declaration = '${declaration("host-runtime")}' WHERE id = 'team'`);
    const both = { ...named("workspace"), mentions: ["workspace", "team"].map((assistantUserId) => ({ handle: "x", assistantUserId, offset: 0, length: 0 })) };
    await save(route, [HELLO, both], ["workspace", "team"], [`
      UPDATE cinatra.agent_templates SET assistant_user_id = NULL WHERE id IN ('workspace', 'team');
      UPDATE cinatra.agent_templates SET assistant_user_id = 'team' WHERE id = 'workspace';
      UPDATE cinatra.agent_templates SET assistant_user_id = 'workspace' WHERE id = 'team'`]);
    expect([stored("workspace"), stored("team")]).toEqual([NOT_MARKED, NOT_MARKED]);
    await save(route, [HELLO, both], ["workspace", "team"]);
    expect([stored("workspace").mark, stored("team").mark]).toEqual(["none", "pending"]);
  });

  it("marks the one that is seen when another one that is named is seen from now on", async () => {
    // red-first-pin: marks the one that is seen when another one
    await db.query("INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('team')");
    const both = { ...named("workspace"), mentions: ["workspace", "team"].map((assistantUserId) => ({ handle: "x", assistantUserId, offset: 0, length: 0 })) };
    await save("page", [HELLO, both], ["workspace", "team"], [resume]);
    expect([stored("workspace").mark, stored("team").mark]).toEqual(["pending", "none"]);
    await save("page", [HELLO, both], ["workspace", "team"]);
    expect([stored("workspace").mark, stored("team").mark]).toEqual(["pending", "pending"]);
  });

  it.each(ROUTES)("a save of the %s with another text marks it only for whom that text asks", async (route) => {
    // red-first-expect: to deeply equal
    await save(route, [HELLO, named("workspace")], [], [pause]);
    await db.query(resume);
    const [hello, asked] = ((await (await http.handleGetAssistantThreadById("chat")).json()) as { messages: Message[] }).messages;
    const other = { ...asked, content: "something else" };
    await save(route, [hello, { ...other, askedBy: { workspace: null } }]);
    expect(stored("workspace")).toEqual(NOT_MARKED);
    await save(route, [hello, { ...other, content: "and you?", askedBy: undefined }]);
    expect(stored("workspace")).toEqual({ ...MARKED, takesPart: false });
  });

  it.each(ROUTES)("every message with names that the %s saves says for each name who asked, stored and read", async (route) => {
    // red-first-pin: says for each name who asked
    const names = (...ids: string[]) => ids.map((assistantUserId) => ({ handle: "x", assistantUserId, offset: 0, length: 0 }));
    const first: Message = { ...named("workspace"), mentions: names("workspace", "admin", "unknown") };
    const ALL = { workspace: "bea", admin: "bea", unknown: "bea" };
    const saves: ReadonlyArray<readonly [string, Message, Record<string, string | null>, string?]> = [
      ["a new message", first, ALL],
      ["its copy without names", { ...first, mentions: undefined }, ALL],
      ["its copy with one name more", { ...first, mentions: names("workspace", "admin", "unknown", "team") }, { ...ALL, team: "bea" }],
      ["its copy that another person asked", { ...first, askedBy: { workspace: "cy" } }, { ...ALL, team: "bea" }],
      ["another text", { ...first, content: "and now?", askedBy: { workspace: "cy", admin: null } }, { ...ALL, workspace: null, admin: null }],
      ["another text while the assistant is paused", { ...first, content: "and then?", askedBy: "x" }, ALL, pause],
      ["a new message without names", { ...first, id: "u2", mentions: undefined }, {}],
      ["the names of that message", { ...first, id: "u2" }, ALL],
      ["a message without a text", { ...first, id: "u4", content: "" }, ALL],
      ["a message whose text is none", { ...first, id: "u5", content: null as unknown as string }, ALL],
      ["a message with a mark", { ...first, id: "u3", askedBy: null, mentionState: { workspace: "handled", team: "handled" } }, ALL],
    ];
    for (const [what, message, askedBy, change] of saves) {
      await save(route, [HELLO, message], ["workspace"], change ? [change] : []);
      const [{ rows }, page, widget] = await Promise.all([
        db.query("SELECT content FROM cinatra.assistant_turns WHERE thread_id = 'chat' ORDER BY ordinal"),
        http.handleGetAssistantThreadById("chat").then((r) => r.json() as Promise<{ messages: Message[] }>),
        http.handleGetAssistantThreadByIdForWidget("chat", { userId: "bea", orgId: "studio" }).then((r) => r.json() as Promise<{ messages: Message[] }>),
      ]);
      const asked = [rows.map((row) => row.content as Message), page.messages, widget.messages].map((messages) => ({
        messages: messages.map((m) => m.id),
        names: ((messages[1].mentions ?? []) as Array<{ assistantUserId: string }>).map((name) => name.assistantUserId).sort(),
        askedBy: messages[1].askedBy ?? {},
      }));
      const expected = { messages: ["u0", message.id], names: Object.keys(askedBy).sort(), askedBy };
      expect([what, ...asked]).toEqual([what, expected, expected, expected]);
    }
    await db.query(resume);
    await save(route, [HELLO, named("workspace")], ["workspace"]);
    expect(store.answerWaitingMention({ threadId: "chat", messageId: "u1", question: "what is new?", assistantUserId: "workspace", text: "this", orgId: null })).toBe(true);
    expect((await (await http.handleGetAssistantThreadById("chat")).json() as { messages: Message[] }).messages[1]).toMatchObject({ mentionState: { workspace: "handled" }, askedBy: { workspace: "bea" } });
  });

  describe("every pair of conditions of a save by the person", () => {
    const STATES = ["none", "pending", "handled"] as const;
    type State = (typeof STATES)[number];
    const NAMES = { present: named("workspace").mentions, empty: [], omitted: undefined };
    const ASKED_BY = { "that person": { workspace: "bea" }, "another person": { workspace: "cy" }, "nobody": { workspace: null }, "nobody that is stored": undefined };
    /** What is stored after the save, by the mark that was stored before it, for a copy that does not say "handled". */
    const KEPT = { none: "none", pending: "pending", handled: "handled" };
    const MARKS = { none: "pending", pending: "pending", handled: "handled" };
    const NOBODY = { none: "none", pending: "none", handled: "none" };
    const ASKS = { none: "pending", pending: "pending", handled: "pending" };
    const TABLE: ReadonlyArray<readonly [keyof typeof ASKED_BY, "stored" | "deleted", keyof typeof NAMES, Record<State, string>]> = [
      ["that person", "stored", "present", MARKS], ["that person", "stored", "empty", KEPT], ["that person", "stored", "omitted", KEPT],
      ["that person", "deleted", "present", ASKS], ["that person", "deleted", "empty", NOBODY], ["that person", "deleted", "omitted", NOBODY],
      ["another person", "stored", "present", KEPT], ["another person", "stored", "empty", KEPT], ["another person", "stored", "omitted", KEPT],
      ["another person", "deleted", "present", NOBODY], ["another person", "deleted", "empty", NOBODY], ["another person", "deleted", "omitted", NOBODY],
      ["nobody", "stored", "present", KEPT], ["nobody", "stored", "empty", KEPT], ["nobody", "stored", "omitted", KEPT],
      ["nobody", "deleted", "present", NOBODY], ["nobody", "deleted", "empty", NOBODY], ["nobody", "deleted", "omitted", NOBODY],
      ["nobody that is stored", "stored", "present", KEPT], ["nobody that is stored", "stored", "empty", KEPT], ["nobody that is stored", "stored", "omitted", KEPT],
      ["nobody that is stored", "deleted", "present", ASKS], ["nobody that is stored", "deleted", "empty", NOBODY], ["nobody that is stored", "deleted", "omitted", NOBODY],
    ];
    const CHATS = ["one person", "several people"] as const;

    it.each(CHATS.flatMap((people) => TABLE.map((row) => [people, ...row] as const)))(
      "in a chat of %s, asked by %s, the message is %s, the copy has its names %s", async (people, asker, place, names, expected) => {
        // red-first-expect: to deeply equal
        if (people === "several people") await db.query("UPDATE cinatra.assistant_threads SET owner_user_id = NULL, team_id = 'crew'");
        // A message for each pair of a stored mark and a mark in the copy.
        const pairs = STATES.flatMap((before) => STATES.map((says) => ({ before, says, id: `${before}, the copy says ${says}` })));
        const mark = (state: State) => (state === "none" ? undefined : { workspace: state });
        const messages = pairs.map(({ before, id }) => ({ ...named("workspace"), id, mentionState: mark(before), askedBy: ASKED_BY[asker] }));
        await save("page", messages);
        for (const message of messages) {
          await db.query("UPDATE cinatra.assistant_turns SET content = $1 WHERE thread_id = 'chat' AND content->>'id' = $2", [JSON.stringify(message), message.id]);
        }
        const read = ((await (await http.handleGetAssistantThreadById("chat")).json()) as { messages: Message[] }).messages;
        if (place === "deleted") await save("page", [HELLO]);
        await save("page", read.map((message, n) => ({ ...message, mentions: NAMES[names], mentionState: mark(pairs[n].says) })));
        const after = (store.reconstructThreadPayload("chat") as { messages: Message[] }).messages
          .map((message) => [message.id, (message.mentionState as Record<string, string> | undefined)?.workspace ?? "none"]);
        expect(after).toEqual(pairs.map(({ before, says, id }) => [id, says === "handled" ? "handled" : expected[before]]));
      });
  });

  describe("in a chat of several people", () => {
    const READ = () => (store.reconstructThreadPayload("chat") as { messages: Message[] }).messages;
    const LATER: Message = { id: "u2", role: "user", content: "thanks" };
    beforeEach(async () => {
      await db.query("UPDATE cinatra.assistant_threads SET owner_user_id = NULL, team_id = 'crew'");
      h.admin = false;
      await save("page", [HELLO, named("admin")]);
      expect(stored("admin")).toEqual(NOT_MARKED);
    });

    it.each([["as it was read", (m: Message) => m], ["without who asks", (m: Message) => ({ ...m, askedBy: undefined })]] as const)(
      "a save of another person, with the message %s, does not make it wait", async (_what, copy) => {
        // red-first-expect: to deeply equal
        Object.assign(h, { user: "cy", admin: true });
        await save("page", [...READ().map(copy), LATER]);
        expect(stored("admin")).toEqual({ ...NOT_MARKED, messages: ["u0", "u1", "u2"] });
        await save("page", [...READ(), { ...named("admin"), id: "u3" }]);
        expect([stored("admin").offered, READ().map((m) => m.askedBy)]).toEqual([1, [undefined, { admin: "bea" }, undefined, { admin: "cy" }]]);
      });

    it("nor does it when that save brings the message back", async () => {
      // red-first-expect: to deeply equal
      const read = READ();
      await save("page", [HELLO]);
      Object.assign(h, { user: "cy", admin: true });
      for (const messages of [() => read, READ]) {
        await save("page", messages());
        expect(stored("admin")).toEqual(NOT_MARKED);
      }
    });

    it("a name that another person adds is not asked with the rights of the first one", async () => {
      // red-first-expect: to deeply equal
      Object.assign(h, { user: "cy", admin: true });
      await save("page", [HELLO, named("workspace")]);
      Object.assign(h, { user: "bea", admin: false });
      const name = (assistantUserId: string) => ({ handle: "x", assistantUserId, offset: 0, length: 0 });
      await save("page", [HELLO, { ...READ()[1], mentions: [name("workspace"), name("admin")] }]);
      Object.assign(h, { user: "cy", admin: true });
      await save("page", [...READ(), LATER]);
      expect([stored("workspace").offered, stored("admin").offered, READ()[1].askedBy]).toEqual([1, 0, { workspace: "cy", admin: "bea" }]);
    });

    it("a stored name of which nobody knows who brought it is not asked", async () => {
      // red-first-expect: to deeply equal
      await db.query("UPDATE cinatra.assistant_turns SET content = content - 'askedBy'");
      Object.assign(h, { user: "cy", admin: true });
      await save("page", READ());
      expect(stored("admin")).toEqual(NOT_MARKED);
    });

    it("a save cannot let another person ask", async () => {
      // red-first-expect: to deeply equal
      await save("page", [HELLO, { ...named("admin"), id: "u3", askedBy: { admin: "cy" } }]);
      Object.assign(h, { user: "cy", admin: true });
      await save("page", READ());
      expect([stored("admin").offered, READ().map((m) => m.askedBy)]).toEqual([0, [undefined, { admin: null }]]);
    });
  });

  it.each(ROUTES)("a save of the %s marks and adds when only another assistant changes", async (route) => {
    // red-first-expect: to deeply equal
    await save(route, [HELLO, named("workspace")], ["workspace"], ["INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('team')"]);
    expect(stored("workspace")).toEqual({ ...MARKED, takesPart: route === "page" });
  });

  it.each(ROUTES)("a save of the %s that finds the chat deleted brings back nobody whom the person may not see", async (route) => {
    // red-first-expect: to deeply equal
    await save("page", [HELLO], ["team"]);
    await db.query("INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('team')");
    await save(route, [HELLO, named("workspace")], ["team", "workspace"], ["DELETE FROM cinatra.assistant_threads"]);
    expect(stored("team").takesPart).toEqual(false);
    expect(stored("workspace")).toEqual({ ...MARKED, takesPart: route === "page" });
  });

  it.each(ROUTES)("a save of the %s keeps those who take part, also one whom the person may not see any more", async (route) => {
    // red-first-pin: also one whom the person may not see any more
    await save("page", [HELLO], ["team"]);
    await db.query("INSERT INTO cinatra.assistant_pause (assistant_user_id) VALUES ('team')");
    await save(route, [HELLO, named("workspace")], ["team", "workspace"]);
    expect([stored("team").takesPart, stored("workspace").mark]).toEqual([true, "pending"]);
  });

  it.each(ROUTES)("a save of the %s keeps those who take part, when whom the person may see changes", async (route) => {
    // red-first-expect: to deeply equal
    await save("page", [HELLO], ["team"]);
    await save(route, [HELLO, named("workspace")], ["team", "workspace"], [pause]);
    expect([stored("team").takesPart, stored("workspace").takesPart]).toEqual([true, false]);
  });

  it.each(ROUTES)("a save of the %s that names nobody is written once", async (route) => {
    // red-first-pin: that names nobody is written once
    await save(route, [HELLO, { ...named("workspace"), mentions: undefined }], undefined, [pause]);
    expect(stored("workspace")).toEqual(NOT_MARKED);
  });

  it.each(ROUTES)("a save of the %s keeps a mark that is stored, when the assistant is paused", async (route) => {
    // red-first-pin: keeps a mark that is stored
    await save("page", [HELLO, named("workspace")]);
    await save(route, [HELLO, named("workspace")], undefined, [pause]);
    expect(stored("workspace").mark).toBe("pending");
  });
});
