// Every chat action answers for the signed-in person, and renaming and pausing work
// only on a chat that this person may use (cinatra#7807). The list below names every exported action, so a new one
// needs its line, and its line runs the same questions.
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
/** The stored chats, one for each kind of owner. `ABSENT` is not among them. */
const MINE = "chat-mine", OF_MY_TEAM = "chat-my-team", OF_ANOTHER = "chat-another", OF_ANOTHER_TEAM = "chat-another-team";
/** Of another person in the same organization, and one that stores neither an owner nor a team. */
const OF_A_COLLEAGUE = "chat-colleague", OF_NOBODY = "chat-nobody";
const ABSENT = "chat-absent";
/** Who is a member of the organization that a team belongs to. */
const MEMBERS = [
  { team: "team-1", org: "org-1", user: "user-1" },
  { team: "team-2", org: "org-2", user: "user-2" },
  { team: "team-3", org: "org-3", user: "user-1" },
];

const { VISIBLE, session, stored, writes, listOf, teamChat, execute, query, reads, read } = vi.hoisted(() => {
  /** Every stand-in below that answers something, the sign-in itself left out. */
  const reads: Record<string, ReturnType<typeof vi.fn>> = {};
  const read = <F extends (...args: never[]) => unknown>(name: string, answer: F) => (reads[name] = vi.fn(answer)) as unknown as F;
  return {
  reads,
  read,
  VISIBLE: ["acme", "beta", "inside"].map((handle) => ({ handle, assistantUserId: `id-${handle}`, packageName: `@test/${handle}` })),
  session: vi.fn(),
  stored: vi.fn(),
  teamChat: vi.fn(),
  writes: { upsert: vi.fn(), delete: vi.fn(), deleteAll: vi.fn(), pause: vi.fn(), rename: vi.fn(), tell: vi.fn(() => true) },
  listOf: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  upsertChatThreadInDatabase: writes.upsert,
  deleteChatThreadFromDatabase: writes.delete,
  deleteAllChatThreadsFromDatabase: writes.deleteAll,
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => {
    const current = session();
    if (!current) throw new Error("no session");
    return current;
  },
  getAuthSession: async () => session(),
  requireActorContext: read("requireActorContext", () => undefined),
  resolveOrgRoleForSession: read("resolveOrgRoleForSession", async () => "member"),
  resolveOrgRoleForUser: read("resolveOrgRoleForUser", async () => "member"),
  isPlatformAdmin: read("isPlatformAdmin", () => false),
}));
vi.mock("@/lib/authz/enforce", () => ({ canDo: read("canDo", () => false) }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute: read("execute", (q: unknown) => execute(q)) } }));
// The access rule and its membership query are the real ones; the rows are above.
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: read("query", (q: unknown) => query(q)) }));
vi.mock("@/lib/postgres-config", () => ({ getPostgresConnectionString: () => "", postgresSchema: "app" }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: read("ensurePostgresSchema", () => undefined) }));
vi.mock("@/lib/assistant-thread-store", () => ({
  getAssistantThread: read("getAssistantThread", (id: string) => stored(id)),
  getAssistantThreadByTeamId: read("getAssistantThreadByTeamId", (id: string) => teamChat(id)),
  setAssistantThreadPauseParticipant: writes.pause,
  renameAssistantThread: writes.rename,
  tellOutsideAssistants: writes.tell,
  listAssistantThreadSummariesForOwnerInOrg: read("listAssistantThreadSummariesForOwnerInOrg", (...args: unknown[]) => listOf(...args)),
  reconstructThreadPayload: read("reconstructThreadPayload", (id: string) => (stored(id) ? { id, title: "before", messages: [] } : null)),
}));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: read("buildAudienceRoutingContext", async () => ({
    // The assistants that this person may see: two behind an outside service, and one that answers in the chat.
    resolver: { byPackageRef: async () => null, byHandle: async (handle: string) => VISIBLE.find((a) => a.handle === handle) ?? null },
    deliveryFor: ({ assistantUserId }: { assistantUserId: string }) => (assistantUserId === "id-inside" ? "host-runtime" : "mcp-poll"),
    handleById: new Map(VISIBLE.map((a) => [a.assistantUserId, a.handle])),
    cinatraHostId: "id-host",
  })),
}));

import * as actions from "../../../packages/chat/src/actions";

type Action = (...args: unknown[]) => Promise<unknown>;
/** Renaming, pausing and ending a pause: the call, and what it writes. */
const CHANGES: Record<string, { name: string; args: (id: string) => unknown[]; write: "rename" | "pause"; values: unknown[] }> = {
  "a rename": { name: "renameChatThread", args: (id) => [id, "after"], write: "rename", values: ["after"] },
  "a pause": { name: "setAssistantPauseState", args: (id) => [id, "cinatra", true], write: "pause", values: ["cinatra", true] },
  "the end of a pause": { name: "setAssistantPauseState", args: (id) => [id, "helper", false], write: "pause", values: ["helper", false] },
};
/** Every call on a chat. */
const CALLS: (readonly [string, string, (id: string) => unknown[]])[] = [
  ...Object.entries(CHANGES).map(([title, { name, args }]) => [title, name, args] as const),
  ["deleteChatThread", "deleteChatThread", (id) => [id]],
  ["resolveMessageRouting", "resolveMessageRouting", (id) => ["hi", id]],
];
/** The actions for a person, without the id of a chat. */
const FOR_A_PERSON: Record<string, unknown[]> = {
  fetchChatThreads: [],
  fetchUserTeams: [],
  ensureTeamThread: ["team-1", "Team"],
  deleteAllChatThreads: [],
};
const run = (name: string, args: unknown[]) => (actions as unknown as Record<string, Action>)[name]!(...args);
const nothingWritten = () => Object.values(writes).every((write) => write.mock.calls.length === 0);
/** This write once, with these arguments, and no other one. */
function expectOneWrite(write: keyof typeof writes, ...args: unknown[]) {
  expect(writes[write]).toHaveBeenCalledExactlyOnceWith(...args);
  expect(Object.values(writes).flatMap((w) => w.mock.calls)).toHaveLength(1);
}
const chat = (id: string, over: Record<string, unknown>) => ({
  id, ownerUserId: null, teamId: null, orgId: ORG, assistantPackage: null, instanceId: null, ...over,
});
const CHATS = new Map([
  chat(MINE, { ownerUserId: "user-1" }),
  chat(OF_MY_TEAM, { teamId: "team-1" }),
  chat(OF_ANOTHER, { ownerUserId: "user-2", orgId: "org-2" }),
  chat(OF_ANOTHER_TEAM, { teamId: "team-2" }),
  chat(OF_A_COLLEAGUE, { ownerUserId: "user-2" }),
  chat(OF_NOBODY, {}),
].map((row) => [row.id, row]));

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** Whether a person is a member of the organization of a team. */
const MEMBER_OF_THE_TEAM =
  'SELECT 1 FROM public."team" t JOIN public."member" m ON m."organizationId" = t."organizationId" ' +
  'WHERE t.id = $1 AND m."userId" = $2 LIMIT 1';
/** The same in one organization. */
const MEMBER_IN_THE_ORGANIZATION =
  'SELECT 1 FROM public.team t JOIN public.member m ON m."organizationId" = t."organizationId" ' +
  'WHERE t.id = $1 AND t."organizationId" = $2 AND m."userId" = $3 LIMIT 1';
const ORGANIZATION_OF_THE_TEAM = 'SELECT "organizationId" FROM public.team WHERE id = $1 LIMIT 1';
const TEAMS_OF_THE_PERSON =
  'SELECT DISTINCT t.id, t.name, o.name as "orgName" FROM public.team t JOIN public.organization o ON o.id = t."organizationId" ' +
  'WHERE EXISTS ( SELECT 1 FROM public."teamMember" tm WHERE tm."teamId" = t.id AND tm."userId" = $1 ) ' +
  'OR EXISTS ( SELECT 1 FROM public.member m WHERE m."organizationId" = t."organizationId" AND m."userId" = $2 ) ' +
  'ORDER BY "orgName", t.name';
/** The answer to each whole statement, by its values. Any other statement fails the test. */
const ANSWERS: Record<string, (values: unknown[]) => unknown[]> = {
  [MEMBER_OF_THE_TEAM]: ([team, user]) => MEMBERS.filter((m) => m.team === team && m.user === user),
  [MEMBER_IN_THE_ORGANIZATION]: ([team, org, user]) => MEMBERS.filter((m) => m.team === team && m.org === org && m.user === user),
  [ORGANIZATION_OF_THE_TEAM]: ([team]) => MEMBERS.filter((m) => m.team === team).map((m) => ({ organizationId: m.org })),
  [TEAMS_OF_THE_PERSON]: () => [],
};
function answer(text: string, values: unknown[]) {
  const rows = ANSWERS[oneLine(text)];
  if (!rows) throw new Error(`a statement that this test does not know: ${oneLine(text)}`);
  return { rows: rows(values) };
}
const rendered = (q: unknown) => new PgDialect().sqlToQuery(q as SQL);

beforeEach(() => {
  vi.clearAllMocks();
  session.mockReturnValue({ user: { id: "user-1" }, session: { activeOrganizationId: ORG } });
  reads.isPlatformAdmin.mockReturnValue(false);
  reads.canDo.mockReturnValue(false);
  reads.resolveOrgRoleForSession.mockResolvedValue("member");
  // The role in one organization: none without a membership there.
  reads.resolveOrgRoleForUser.mockImplementation(async (org: string, user: string) =>
    MEMBERS.some((m) => m.org === org && m.user === user) ? "member" : undefined);
  stored.mockReset().mockImplementation((id: string) => CHATS.get(id) ?? null);
  listOf.mockReturnValue([]);
  teamChat.mockReset().mockReturnValue(null);
  execute.mockImplementation(async (q: unknown) => {
    const { sql, params } = rendered(q);
    return answer(sql, params);
  });
  query.mockImplementation(({ queries }: { queries: { text: string; values: unknown[] }[] }) => queries.map((q) => answer(q.text, q.values)));
});

it("names every action that the file exports", () => {
  // red-first-expect: to deeply equal
  expect(Object.keys(actions).sort()).toEqual([...new Set(CALLS.map(([, name]) => name)), ...Object.keys(FOR_A_PERSON)].sort());
});

describe("without a signed-in person", () => {
  it.each([
    ...CALLS.map(([title, name, args]) => [title, name, args(MINE)] as const),
    ...Object.entries(FOR_A_PERSON).map(([name, args]) => [name, name, args] as const),
  ])(
    "%s answers nothing and reads nothing",
    async (_title, name, args) => {
      // red-first-expect: promise resolved
      session.mockReturnValue(null);
      await expect(run(name, [...args])).rejects.toThrow("no session");
      expect(Object.keys(reads).filter((name) => reads[name].mock.calls.length > 0)).toEqual([]);
      expect(nothingWritten()).toBe(true);
    },
  );
});

describe("another person's chat and an administrator of the platform", () => {
  it.each(Object.entries(CHANGES))("%s writes nothing", async (_title, { name, args }) => {
    // red-first-expect: to be
    reads.isPlatformAdmin.mockReturnValue(true);
    await run(name, args(OF_ANOTHER));
    expect(nothingWritten()).toBe(true);
  });
});

describe("a chat that this person may not use", () => {
  const cases = CALLS.flatMap(([title, name, args]) => [OF_ANOTHER, OF_A_COLLEAGUE, OF_ANOTHER_TEAM].map((id) => [title, id, name, args] as const));
  it.each(cases)("%s leaves %s as it is", async (_title, id, name, args) => {
    // red-first-expect: expected false to be true
    const absent = await run(name, args(ABSENT));
    if (name === "deleteChatThread") await expect(run(name, args(id))).rejects.toThrow("Forbidden");
    else expect(await run(name, args(id))).toEqual(absent);
    expect(nothingWritten()).toBe(true);
  });

  // Only an administrator of the platform may change the chat of somebody else.
  const refused = ["org_owner", "org_admin"].flatMap((role) =>
    Object.keys(CHANGES).flatMap((title) => [OF_ANOTHER, OF_A_COLLEAGUE, OF_ANOTHER_TEAM].map((id) => [role, title, id] as const)));
  it.each(refused)("the role %s in an organization does not allow %s of %s", async (role, title, id) => {
    // red-first-expect: expected false to be true
    reads.canDo.mockReturnValue(true);
    reads.resolveOrgRoleForSession.mockResolvedValue(role);
    reads.resolveOrgRoleForUser.mockResolvedValue(role);
    await run(CHANGES[title].name, CHANGES[title].args(id));
    expect(nothingWritten()).toBe(true);
  });

  it.each([[OF_ANOTHER, "org-2"], [OF_A_COLLEAGUE, ORG]])("deleteChatThread asks for the right to delete %s in its organization", async (id, org) => {
    await expect(run("deleteChatThread", [id])).rejects.toThrow("Forbidden");
    const chatAsked = { resourceType: "object", resourceId: id, organizationId: org };
    expect(reads.canDo).toHaveBeenCalledExactlyOnceWith(session(), "object.delete", chatAsked, { orgRole: "member" });
    expect(nothingWritten()).toBe(true);
  });

  // A plain member may not delete the chat of a team, the person's own team included.
  it.each([[OF_MY_TEAM, "org-1"], [OF_ANOTHER_TEAM, "org-2"]])("deleteChatThread asks for the role in the organization of the team of %s", async (id, org) => {
    await expect(run("deleteChatThread", [id])).rejects.toThrow("Forbidden");
    expect(reads.resolveOrgRoleForUser).toHaveBeenCalledExactlyOnceWith(org, "user-1");
    expect(nothingWritten()).toBe(true);
  });

  it("deleteChatThread leaves a chat that has neither an owner nor a team", async () => {
    await expect(run("deleteChatThread", [OF_NOBODY])).rejects.toThrow("Forbidden");
    expect(nothingWritten()).toBe(true);
  });

  it.each(Object.keys(CHANGES))("%s does nothing for a chat that somebody else stores right after it was asked for", async (title) => {
    stored.mockReturnValueOnce(null).mockReturnValue(chat(ABSENT, { ownerUserId: "user-2" }));
    await run(CHANGES[title].name, CHANGES[title].args(ABSENT));
    expect(stored).toHaveBeenCalledExactlyOnceWith(ABSENT);
    expect(nothingWritten()).toBe(true);
  });
});

describe("a chat that this person may use", () => {
  it.each(Object.keys(CHANGES))(
    "%s asks whether the person is a member of the organization of the team",
    async (title) => {
      // red-first-expect: to deeply equal
      await run(CHANGES[title].name, CHANGES[title].args(OF_MY_TEAM));
      const asked = query.mock.calls.flatMap(([{ queries }]) => queries as { text: string; values: unknown[] }[]);
      expect(asked.map((q) => [oneLine(q.text), q.values])).toEqual([[MEMBER_OF_THE_TEAM, ["team-1", "user-1"]]]);
    },
  );

  // Each write names the chat, and the owner and the team that were checked.
  const cases = Object.keys(CHANGES).flatMap((title) => [
    [title, MINE, "the person", { ownerUserId: "user-1", teamId: null }] as const,
    [title, OF_MY_TEAM, "the person", { ownerUserId: null, teamId: "team-1" }] as const,
    [title, OF_NOBODY, "the person", { ownerUserId: null, teamId: null }] as const,
    [title, OF_ANOTHER_TEAM, "an administrator of the platform", { ownerUserId: null, teamId: "team-2" }] as const,
  ]);
  it.each(cases)("%s changes exactly %s for %s", async (title, id, person, checked) => {
    // red-first-expect: to be called once with arguments
    const { name, args, write, values } = CHANGES[title];
    reads.isPlatformAdmin.mockReturnValue(person !== "the person");
    // Read again, the chat has another owner: the write names what was checked.
    stored.mockReturnValueOnce(CHATS.get(id)).mockReturnValue(chat(id, { ownerUserId: "user-3" }));
    await run(name, args(id));
    // One read, of this chat: what it answered is what was checked.
    expect(stored).toHaveBeenCalledExactlyOnceWith(id);
    expectOneWrite(write, id, ...values, checked);
  });

  it("deleteChatThread deletes exactly the person's own chat", async () => {
    await run("deleteChatThread", [MINE]);
    expectOneWrite("delete", MINE, { orgId: ORG });
  });
});

describe("the actions without the id of a chat", () => {
  it("lists the chats of the signed-in person", async () => {
    // red-first-expect: to be called once with arguments
    const row = { id: MINE, title: "Mine", createdAt: "2026-01-01", updatedAt: "2026-01-02" };
    listOf.mockReturnValue([{ ...row, ownerUserId: "user-1" }]);
    expect(await run("fetchChatThreads", ["user-2"])).toEqual([row]);
    expect(listOf).toHaveBeenCalledExactlyOnceWith(ORG, "user-1", 200, { forOwner: true });
  });

  it("deletes the chats of the signed-in person only", async () => {
    await run("deleteAllChatThreads", ["user-2"]);
    expectOneWrite("deleteAll", "user-1");
  });

  it("lists the teams of the signed-in person", async () => {
    await run("fetchUserTeams", ["user-2"]);
    const { sql, params } = rendered(execute.mock.calls[0]?.[0]);
    expect(execute).toHaveBeenCalledOnce();
    expect(oneLine(sql)).toBe(TEAMS_OF_THE_PERSON);
    expect(params).toEqual(["user-1", "user-1"]);
  });

  it("opens the chat of a team in the person's active organization", async () => {
    const id = await run("ensureTeamThread", ["team-1", "Team"]);
    const at = expect.any(String);
    expect(execute).toHaveBeenCalledOnce();
    const { sql, params } = rendered(execute.mock.calls[0]?.[0]);
    expect(oneLine(sql)).toBe(MEMBER_IN_THE_ORGANIZATION);
    expect(params).toEqual(["team-1", ORG, "user-1"]);
    expectOneWrite("upsert", { id, title: "#Team", messages: [], createdAt: at, updatedAt: at, teamId: "team-1" });
  });

  it("opens the chat that the team already has", async () => {
    teamChat.mockImplementation((team: string) => (team === "team-1" ? CHATS.get(OF_MY_TEAM) : CHATS.get(OF_ANOTHER_TEAM)));
    expect(await run("ensureTeamThread", ["team-1", "Team"])).toBe(OF_MY_TEAM);
    expect(nothingWritten()).toBe(true);
  });

  // Each case fails on one condition of the query alone.
  it.each([
    ["that does not exist", "team-9", ORG],
    ["of another organization of the person", "team-3", ORG],
    ["of an active organization without the person", "team-2", "org-2"],
  ])("opens no chat of a team %s", async (_which, team, activeOrganizationId) => {
    session.mockReturnValue({ user: { id: "user-1" }, session: { activeOrganizationId } });
    await expect(run("ensureTeamThread", [team, "Team"])).rejects.toThrow("Forbidden");
    expect(teamChat).not.toHaveBeenCalled();
    expect(nothingWritten()).toBe(true);
  });
});

describe("who answers a message, and which outside assistant is told on it", () => {
  type Who = { shouldCallLlm: boolean; externalMentions?: { assistantUserId: string }[] };
  const who = (text: string, threadId: string | null, asked?: unknown, tagged: string[] = [], paused: string[] = []) =>
    actions.resolveMessageRouting(text, threadId, undefined, { taggedAssistantUserIds: tagged, pausedParticipants: paused }, asked as never) as Promise<Who>;
  const ASKED = { messageId: "m1" };
  const EDITED = { messageId: "m1", edited: true };
  const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
  const told = (threadId: string, owner: object, question: string, ...handles: string[]) => [{
    threadId, ownerUserId: null, teamId: null, ...owner, messageId: "m1", question,
    assistantUserIds: handles.map((h) => `id-${h}`), mentions: handles.map(mention),
  }];

  it.each([["the person", MINE, { ownerUserId: "user-1" }], ["their team", OF_MY_TEAM, { teamId: "team-1" }]])(
    "tells the assistant that is named, in the chat of %s", async (_whose, threadId, owner) => {
      // red-first-expect: to deeply equal
      const routing = await who("@acme what is new?", threadId, ASKED);
      expect(routing).toMatchObject({ shouldCallLlm: false, externalMentions: [mention("acme")] });
      expect(writes.tell.mock.calls).toEqual([told(threadId, owner, "@acme what is new?", "acme")]);
    });

  it("tells those who take part and that the person may see, and no other that the page names", async () => {
    // red-first-expect: to deeply equal
    const routing = await who("what is new?", OF_MY_TEAM, ASKED, ["id-acme", "id-unseen", "id-beta"], ["id-beta"]);
    expect(routing.externalMentions).toEqual([mention("acme")]);
    expect(writes.tell.mock.calls).toEqual([told(OF_MY_TEAM, { teamId: "team-1" }, "what is new?", "acme")]);
    writes.tell.mockClear();
    expect((await who("what is new?", OF_MY_TEAM, ASKED, ["id-unseen"])).externalMentions ?? []).toEqual([]);
    expect((await who("@unseen what is new?", OF_MY_TEAM, ASKED)).externalMentions ?? []).toEqual([]);
    expect(writes.tell).not.toHaveBeenCalled();
  });

  it("tells no assistant that answers in the chat itself, also when it takes part", async () => {
    // red-first-expect: to deeply equal
    const routing = await who("what is new?", MINE, ASKED, ["id-inside", "id-acme"]);
    expect(routing).toMatchObject({ shouldCallLlm: true, externalMentions: [mention("acme")] });
    expect(writes.tell.mock.calls).toEqual([told(MINE, { ownerUserId: "user-1" }, "what is new?", "acme")]);
    writes.tell.mockClear();
    expect(await who("what is new?", MINE, ASKED, ["id-inside"])).toMatchObject({ shouldCallLlm: true, externalMentions: undefined });
    expect(writes.tell).not.toHaveBeenCalled();
  });

  it.each([
    ["the chat is of another person", "@acme hi", OF_ANOTHER, ASKED], ["the chat is of another team", "@acme hi", OF_ANOTHER_TEAM, ASKED],
    ["there is no chat", "@acme hi", null, ASKED], ["the chat is not stored", "@acme hi", "not-stored", ASKED],
    ["no message is named", "@acme hi", MINE, undefined], ["Cinatra answers", "hi", MINE, ASKED], ["an assistant answers in the chat", "@inside hi", MINE, ASKED],
  ])("tells nobody when %s", async (_why, text, threadId, asked) => {
    // red-first-pin: tells nobody when the chat is of another person
    await who(text, threadId, asked);
    expect(writes.tell).not.toHaveBeenCalled();
  });

  it("tells on an edited message only when nobody answers it in the chat", async () => {
    // red-first-expect: to deeply equal
    expect((await who("what is new?", MINE, EDITED, ["id-acme"])).shouldCallLlm).toBe(true);
    expect(writes.tell).not.toHaveBeenCalled();
    await who("@acme what is new?", MINE, EDITED);
    expect(writes.tell.mock.calls).toEqual([told(MINE, { ownerUserId: "user-1" }, "@acme what is new?", "acme")]);
  });

  it.each([["is not stored", () => false], ["cannot be marked", () => { throw new Error("no connection"); }]])(
    "gives the same answer, and says that nobody is told, when the message %s", async (_why, tell) => {
      // red-first-expect: to deeply equal
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const before = await who("@acme what is new?", MINE, ASKED);
      writes.tell.mockImplementationOnce(tell);
      expect(before).not.toHaveProperty("untold");
      expect(await who("@acme what is new?", MINE, ASKED)).toEqual({ ...before, untold: true });
      logged.mockRestore();
    });
});
