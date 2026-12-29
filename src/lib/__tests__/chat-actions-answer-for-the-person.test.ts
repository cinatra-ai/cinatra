// Every chat action answers for the signed-in person and a chat that this person
// may use (cinatra#7807). The list below names every exported action, so a new one
// needs its line, and its line runs the same questions.
import { beforeEach, describe, expect, it, vi } from "vitest";

const CHAT = "cc862657-cbad-4aa9-b815-36eb839510da";
const ORG = "org-1";

const { session, stored, writes, listOf, execute } = vi.hoisted(() => ({
  session: vi.fn(),
  stored: vi.fn(),
  writes: { upsert: vi.fn(), delete: vi.fn(), deleteAll: vi.fn(), pause: vi.fn() },
  listOf: vi.fn(),
  execute: vi.fn(),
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
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute }, resolveAssistantHandles: vi.fn() }));
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: (id: string) => stored(id),
  isActorTeamMemberForChat: (teamId: string, userId: string) => teamId === "team-1" && userId === "user-1",
}));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  classifyThreadContainerBind: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).classifyThreadContainerBind,
  getAssistantThread: (id: string) => stored(id),
  getAssistantThreadByTeamId: () => null,
  setAssistantThreadPauseParticipant: writes.pause,
  listAssistantThreadSummariesForOwnerInOrg: listOf,
  reconstructThreadPayload: (id: string) => (stored(id) ? { id, title: "before", messages: [] } : null),
}));
vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ subscribeToAgUiEventsWithId: vi.fn() }));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: async () => ({
    resolver: { byPackageRef: async () => null, byHandle: async () => null },
    deliveryFor: () => "host-runtime",
    cinatraHostId: "id-host",
  }),
}));

import * as actions from "../../../packages/chat/src/actions";

type Action = (...args: unknown[]) => Promise<unknown>;
/** The actions on one chat, with the write that each of them does. */
const ON_A_CHAT: Record<string, { args: unknown[]; write: keyof typeof writes | null }> = {
  deleteChatThread: { args: [CHAT], write: "delete" },
  renameChatThread: { args: [CHAT, "after"], write: "upsert" },
  setAssistantPauseState: { args: [CHAT, "cinatra", true], write: "pause" },
  resolveMessageRouting: { args: ["hi", CHAT], write: null },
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
const chat = (over: Record<string, unknown>) => ({
  id: CHAT, ownerUserId: null, teamId: null, orgId: ORG, assistantPackage: null, instanceId: null, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  session.mockReturnValue({ user: { id: "user-1" }, session: { activeOrganizationId: ORG } });
  stored.mockReturnValue(null);
  listOf.mockReturnValue([]);
  execute.mockResolvedValue({ rows: [] });
});

it("names every action that the file exports", () => {
  // red-first-expect: to deeply equal
  expect(Object.keys(actions).sort()).toEqual([...Object.keys(ON_A_CHAT), ...Object.keys(FOR_A_PERSON)].sort());
});

describe("without a signed-in person", () => {
  it.each([...Object.entries(ON_A_CHAT).map(([name, { args }]) => [name, args] as const), ...Object.entries(FOR_A_PERSON)])(
    "%s answers nothing and reads nothing",
    async (name, args) => {
      // red-first-expect: promise resolved
      session.mockReturnValue(null);
      stored.mockReturnValue(chat({ ownerUserId: "user-1" }));
      await expect(run(name, [...args])).rejects.toThrow("no session");
      expect(stored).not.toHaveBeenCalled();
      expect(listOf).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(nothingWritten()).toBe(true);
    },
  );
});

describe("a chat that this person may not use", () => {
  const cases = Object.entries(ON_A_CHAT).flatMap(([name, { args }]) => [
    [name, "another person", { ownerUserId: "user-2" }, args] as const,
    [name, "a team the person is not in", { teamId: "team-2" }, args] as const,
  ]);
  it.each(cases)("%s leaves a chat of %s as it is", async (name, _whose, over, args) => {
    // red-first-expect: expected false to be true
    const absent = await run(name, [...args]);
    stored.mockReturnValue(chat(over));
    if (name === "deleteChatThread") await expect(run(name, [...args])).rejects.toThrow("Forbidden");
    else expect(await run(name, [...args])).toEqual(absent);
    expect(nothingWritten()).toBe(true);
  });
});

describe("a chat that this person may use", () => {
  const writing = Object.entries(ON_A_CHAT).flatMap(([name, { args, write }]) => (write ? [[name, args, write] as const] : []));
  it.each(writing)("%s works on the person's own chat", async (name, args, write) => {
    stored.mockReturnValue(chat({ ownerUserId: "user-1" }));
    await run(name, [...args]);
    expect(writes[write]).toHaveBeenCalledOnce();
  });

  it.each(writing.filter(([name]) => name !== "deleteChatThread"))("%s works on a chat of the person's team", async (name, args, write) => {
    stored.mockReturnValue(chat({ teamId: "team-1" }));
    await run(name, [...args]);
    expect(writes[write]).toHaveBeenCalledOnce();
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
    const asked = JSON.stringify(execute.mock.calls);
    expect(asked).toContain("user-1");
    expect(asked).not.toContain("user-2");
  });

  it("opens no chat of a team that the person is not in", async () => {
    await expect(run("ensureTeamThread", ["team-2", "Team"])).rejects.toThrow("Forbidden");
    expect(nothingWritten()).toBe(true);
  });
});
