// Every chat action answers for the signed-in person and a chat that this person
// may use (cinatra#7807). The list below names every exported action, so a new one
// needs its line, and its line runs the same questions.
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
/** The stored chats, one for each kind of owner. `ABSENT` is not among them. */
const MINE = "chat-mine", OF_MY_TEAM = "chat-my-team", OF_ANOTHER = "chat-another", OF_ANOTHER_TEAM = "chat-another-team";
const ABSENT = "chat-absent";
/** Who is a member of the organization that a team belongs to. */
const MEMBERS = [
  { team: "team-1", org: "org-1", user: "user-1" },
  { team: "team-2", org: "org-2", user: "user-2" },
  { team: "team-3", org: "org-3", user: "user-1" },
];

const { session, stored, writes, listOf, execute, query } = vi.hoisted(() => ({
  session: vi.fn(),
  stored: vi.fn(),
  writes: { upsert: vi.fn(), delete: vi.fn(), deleteAll: vi.fn(), pause: vi.fn(), rename: vi.fn() },
  listOf: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
}));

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
  requireActorContext: vi.fn(),
  resolveOrgRoleForSession: async () => "member",
  resolveOrgRoleForUser: async () => "member",
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/authz/enforce", () => ({ canDo: () => false }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute } }));
// The access rule and its membership query are the real ones; the rows are above.
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: query }));
vi.mock("@/lib/postgres-config", () => ({ getPostgresConnectionString: () => "", postgresSchema: "app" }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => undefined }));
vi.mock("@/lib/assistant-thread-store", () => ({
  getAssistantThread: (id: string) => stored(id),
  getAssistantThreadByTeamId: () => null,
  setAssistantThreadPauseParticipant: writes.pause,
  renameAssistantThread: writes.rename,
  listAssistantThreadSummariesForOwnerInOrg: listOf,
  reconstructThreadPayload: (id: string) => (stored(id) ? { id, title: "before", messages: [] } : null),
}));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: async () => ({
    resolver: { byPackageRef: async () => null, byHandle: async () => null },
    deliveryFor: () => "host-runtime",
    cinatraHostId: "id-host",
  }),
}));

import * as actions from "../../../packages/chat/src/actions";

type Action = (...args: unknown[]) => Promise<unknown>;
/** The actions on one chat: the arguments after its id, and the write that each does. */
const ON_A_CHAT: Record<string, { args: (id: string) => unknown[]; write: keyof typeof writes | null; values?: unknown[] }> = {
  deleteChatThread: { args: (id) => [id], write: "delete" },
  renameChatThread: { args: (id) => [id, "after"], write: "rename", values: ["after"] },
  setAssistantPauseState: { args: (id) => [id, "cinatra", true], write: "pause", values: ["cinatra", true] },
  resolveMessageRouting: { args: (id) => ["hi", id], write: null },
};
/** The actions for a person, without the id of a chat. */
const FOR_A_PERSON: Record<string, unknown[]> = {
  fetchChatThreads: [],
  fetchUserTeams: [],
  ensureTeamThread: ["team-1", "Team"],
  deleteAllChatThreads: [],
};
const run = (name: string, args: unknown[]) => (actions as unknown as Record<string, Action>)[name]!(...args);
const nothingWritten = () => Object.values(writes).every((write) => write.mock.calls.length === 0);
const chat = (id: string, over: Record<string, unknown>) => ({
  id, ownerUserId: null, teamId: null, orgId: ORG, assistantPackage: null, instanceId: null, ...over,
});
const CHATS = new Map([
  chat(MINE, { ownerUserId: "user-1" }),
  chat(OF_MY_TEAM, { teamId: "team-1" }),
  chat(OF_ANOTHER, { ownerUserId: "user-2" }),
  chat(OF_ANOTHER_TEAM, { teamId: "team-2" }),
].map((row) => [row.id, row]));

/** The membership rows that a query selects by its own conditions: one that asks for no
 *  person, or for no organization, gets the rows of all of them. */
function membersSelectedBy(text: string, values: unknown[]) {
  const asked = (column: string) => {
    const at = text.match(new RegExp(`${column} = \\$(\\d+)`));
    return at ? values[Number(at[1]) - 1] : undefined;
  };
  const [team, org, user] = [asked("t\\.id"), asked('t\\."organizationId"'), asked('m\\."userId"')];
  return MEMBERS.filter((m) => (team ?? m.team) === m.team && (org ?? m.org) === m.org && (user ?? m.user) === m.user);
}
const rendered = (q: unknown) => new PgDialect().sqlToQuery(q as SQL);

beforeEach(() => {
  vi.clearAllMocks();
  session.mockReturnValue({ user: { id: "user-1" }, session: { activeOrganizationId: ORG } });
  stored.mockReset().mockImplementation((id: string) => CHATS.get(id) ?? null);
  listOf.mockReturnValue([]);
  execute.mockImplementation(async (q: unknown) => ({ rows: membersSelectedBy(rendered(q).sql, rendered(q).params) }));
  query.mockImplementation(({ queries }: { queries: { text: string; values: unknown[] }[] }) =>
    queries.map((q) => ({ rows: membersSelectedBy(q.text, q.values) })));
});

it("names every action that the file exports", () => {
  // red-first-expect: to deeply equal
  expect(Object.keys(actions).sort()).toEqual([...Object.keys(ON_A_CHAT), ...Object.keys(FOR_A_PERSON)].sort());
});

describe("without a signed-in person", () => {
  it.each([...Object.entries(ON_A_CHAT).map(([name, { args }]) => [name, args(MINE)] as const), ...Object.entries(FOR_A_PERSON)])(
    "%s answers nothing and reads nothing",
    async (name, args) => {
      // red-first-expect: promise resolved
      session.mockReturnValue(null);
      await expect(run(name, [...args])).rejects.toThrow("no session");
      for (const read of [stored, listOf, execute, query]) expect(read).not.toHaveBeenCalled();
      expect(nothingWritten()).toBe(true);
    },
  );
});

describe("a chat that this person may not use", () => {
  const cases = Object.keys(ON_A_CHAT).flatMap((name) => [[name, OF_ANOTHER] as const, [name, OF_ANOTHER_TEAM] as const]);
  it.each(cases)("%s leaves %s as it is", async (name, id) => {
    // red-first-expect: expected false to be true
    const { args } = ON_A_CHAT[name];
    const absent = await run(name, args(ABSENT));
    if (name === "deleteChatThread") await expect(run(name, args(id))).rejects.toThrow("Forbidden");
    else expect(await run(name, args(id))).toEqual(absent);
    expect(nothingWritten()).toBe(true);
  });

  it.each(["renameChatThread", "setAssistantPauseState"])("%s does nothing for a chat that somebody else stores right after it was asked for", async (name) => {
    // red-first-expect: expected false to be true
    stored.mockReturnValueOnce(null).mockReturnValue(chat(ABSENT, { ownerUserId: "user-2" }));
    await run(name, ON_A_CHAT[name].args(ABSENT));
    expect(nothingWritten()).toBe(true);
  });
});

describe("a chat that this person may use", () => {
  // Each write names the chat, and the owner and the team that were checked.
  const cases = ["renameChatThread", "setAssistantPauseState"].flatMap((name) => [
    [name, MINE, { ownerUserId: "user-1", teamId: null }] as const,
    [name, OF_MY_TEAM, { ownerUserId: null, teamId: "team-1" }] as const,
  ]);
  it.each(cases)("%s changes exactly %s", async (name, id, checked) => {
    // red-first-expect: to be called once with arguments
    const { args, write, values } = ON_A_CHAT[name];
    await run(name, args(id));
    expect(writes[write!]).toHaveBeenCalledExactlyOnceWith(id, ...values!, checked);
    expect(Object.values(writes).flatMap((w) => w.mock.calls)).toHaveLength(1);
  });

  it("deleteChatThread deletes exactly the person's own chat", async () => {
    await run("deleteChatThread", [MINE]);
    expect(writes.delete).toHaveBeenCalledExactlyOnceWith(MINE, { orgId: ORG });
  });
});

describe("the actions without the id of a chat", () => {
  it("lists the chats of the signed-in person", async () => {
    // red-first-expect: to be called once with arguments
    await run("fetchChatThreads", ["user-2"]);
    expect(listOf).toHaveBeenCalledExactlyOnceWith(ORG, "user-1");
  });

  it("deletes the chats of the signed-in person only", async () => {
    await run("deleteAllChatThreads", ["user-2"]);
    expect(writes.deleteAll).toHaveBeenCalledExactlyOnceWith("user-1");
  });

  it("lists the teams of the signed-in person", async () => {
    await run("fetchUserTeams", ["user-2"]);
    const { sql, params } = rendered(execute.mock.calls[0]?.[0]);
    expect(sql).toMatch(/tm\."userId" = \$1[\s\S]*m\."userId" = \$2/);
    expect(params).toEqual(["user-1", "user-1"]);
  });

  it("opens the chat of a team in the person's active organization", async () => {
    await run("ensureTeamThread", ["team-1", "Team"]);
    expect(writes.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ teamId: "team-1" }));
  });

  // Each case fails on one condition of the query alone.
  it.each([
    ["that does not exist", "team-9", ORG],
    ["of another organization of the person", "team-3", ORG],
    ["of an active organization without the person", "team-2", "org-2"],
  ])("opens no chat of a team %s", async (_which, team, activeOrganizationId) => {
    session.mockReturnValue({ user: { id: "user-1" }, session: { activeOrganizationId } });
    await expect(run("ensureTeamThread", [team, "Team"])).rejects.toThrow("Forbidden");
    expect(nothingWritten()).toBe(true);
  });
});
