// The routing action asks the STORED conversation whose chat it is
// (cinatra#7877), and looks that assistant up among the ones this person may use.
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAssistantThread = vi.fn();
const listChats = vi.fn();
const visible = vi.fn();
/** Whether this person may use the chat that is asked about, its site included. */
const mayUse = vi.fn();
let delivery = "host-runtime";
/** Who is paused in the stored conversation. */
let storedPause: string[] = [];

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  upsertChatThreadInDatabase: vi.fn(),
  deleteChatThreadFromDatabase: vi.fn(),
  deleteAllChatThreadsFromDatabase: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } }),
  requireActorContext: vi.fn(),
  resolveOrgRoleForSession: vi.fn(),
  resolveOrgRoleForUser: vi.fn(),
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/authz/enforce", () => ({ canDo: vi.fn() }));
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: (id: string) => getAssistantThread(id),
  isActorTeamMemberForChat: (teamId: string) => teamId === "team-1",
}));
vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ subscribeToAgUiEventsWithId: vi.fn() }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, resolveAssistantHandles: vi.fn() }));
vi.mock("@/lib/assistant-selector-audience", () => ({}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async (container: unknown) =>
    mayUse(container) ? { ok: true, container: container ?? { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null } } : { ok: false },
}));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  getAssistantThread: (id: string) => getAssistantThread(id),
  getAssistantThreadByTeamId: vi.fn(),
  setAssistantThreadPauseParticipant: vi.fn(),
  listPausedParticipants: (id: string) => (id === "th-1" ? storedPause : []),
  listAssistantThreadSummariesForOwnerInOrg: (...asked: unknown[]) => listChats(...asked),
  reconstructThreadPayload: vi.fn(),
  classifyThreadContainerBind: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).classifyThreadContainerBind,
}));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: async () => ({
    resolver: {
      byPackageRef: async (ref: string) => (visible() as { packageName: string }[]).find((a) => a.packageName === ref) ?? null,
      byHandle: async (handle: string) => (visible() as { handle: string }[]).find((a) => a.handle === handle) ?? null,
    },
    deliveryFor: () => delivery,
    cinatraHostId: "id-host",
  }),
}));

import { fetchChatThreads, resolveMessageRouting } from "../../../packages/chat/src/actions";

const OWN = { assistantUserId: "id-own", handle: "acme", packageName: "@acme/own-assistant" };
const OTHER = { assistantUserId: "id-other", handle: "other", packageName: "@acme/other-assistant" };
const asserted = (a: { packageName: string }) => ({ assistantPackage: a.packageName, instanceId: null });
const stored = (assistantPackage: string | null, instanceId: string | null = null) => ({
  id: "th-1", ownerUserId: "user-1", orgId: "org-1", teamId: null, assistantPackage, instanceId,
});

beforeEach(() => {
  getAssistantThread.mockReset().mockReturnValue(null);
  visible.mockReset().mockReturnValue([OWN, OTHER]);
  mayUse.mockReset().mockReturnValue(true);
  delivery = "host-runtime";
  storedPause = [];
});

describe("who answers a message without a name", () => {
  it("is the assistant the new chat was opened with", async () => {
    // red-first-expect: expected undefined to be 'id-own'
    const r = await resolveMessageRouting("hi", "th-1", undefined, undefined, asserted(OWN));
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("is the stored assistant, although the page names another", async () => {
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    const r = await resolveMessageRouting("hi", "th-1", undefined, undefined, asserted(OTHER));
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("is Cinatra in a chat without an assistant of its own", async () => {
    getAssistantThread.mockReturnValue(stored(null));
    expect(await resolveMessageRouting("hi", "th-1")).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("is nobody the page could name when the stored assistant is not available", async () => {
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    visible.mockReturnValue([OTHER]);
    expect(await resolveMessageRouting("hi", "th-1", undefined, undefined, asserted(OTHER))).toEqual({ shouldCallLlm: true });
  });
});

describe("a pause that is stored counts, whatever the caller says", () => {
  const nobodySays = { taggedAssistantUserIds: ["id-other"], pausedParticipants: [], handleMap: { "id-other": "other" } };

  it("the paused assistant of the chat does not answer", async () => {
    // red-first-expect: expected true to be false
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    storedPause = ["id-own"];
    for (const said of [undefined, nobodySays]) {
      const r = await resolveMessageRouting("hi", "th-1", undefined, said);
      expect(r.shouldCallLlm).toBe(false);
      expect(r.hostRuntimeMention).toBeUndefined();
    }
    expect((await resolveMessageRouting("@acme hi", "th-1")).hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("the paused Cinatra does not answer where another assistant takes part", async () => {
    getAssistantThread.mockReturnValue(stored(null));
    storedPause = ["id-host"];
    expect((await resolveMessageRouting("hi", "th-1", undefined, nobodySays)).shouldCallLlm).toBe(false);
  });

  it("a paused outside assistant is not told", async () => {
    getAssistantThread.mockReturnValue(stored(null));
    storedPause = ["id-other"];
    expect((await resolveMessageRouting("hi", "th-1", undefined, nobodySays)).externalMentions).toBeUndefined();
  });
});

describe("in a stored chat whose site this person may not use any more", () => {
  beforeEach(() => {
    getAssistantThread.mockReturnValue(stored(OWN.packageName, "site-1"));
    mayUse.mockImplementation((container: { instanceId: string | null }) => container.instanceId !== "site-1");
  });

  it.each(["host-runtime", "webhook"])("nobody is told about a message that names nobody (%s)", async (channel) => {
    // red-first-expect: to deeply equal
    delivery = channel;
    const tagged = { taggedAssistantUserIds: ["id-other"], pausedParticipants: [], handleMap: { "id-other": "other" } };
    expect(await resolveMessageRouting("hi", "th-1", undefined, tagged, asserted(OTHER))).toEqual({ shouldCallLlm: true });
  });

  it.each(["host-runtime", "webhook"])("nobody is told about one that names the assistant of the chat (%s)", async (channel) => {
    delivery = channel;
    expect(await resolveMessageRouting("@acme and @other hi", "th-1")).toEqual({ shouldCallLlm: true });
  });

  it("another assistant that is named answers", async () => {
    expect((await resolveMessageRouting("@other hi", "th-1")).hostRuntimeMention?.assistantUserId).toBe("id-other");
  });
});

describe("when the assistant that the page names as the home of the chat is closed to this person", () => {
  const tagged = { taggedAssistantUserIds: ["id-other"], pausedParticipants: [], handleMap: { "id-other": "other" } };
  beforeEach(() => {
    mayUse.mockImplementation((home: { assistantPackage: string } | null) => home?.assistantPackage !== OWN.packageName);
  });

  it("a team chat goes on with Cinatra: that assistant is not its home", async () => {
    getAssistantThread.mockReturnValue({ ...stored(null), ownerUserId: null, teamId: "team-1" });
    expect(await resolveMessageRouting("hi", "th-1", undefined, undefined, asserted(OWN))).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it.each(["hi", "@other hi", "@acme hi"])("a stored chat that would take it as its home tells nobody about '%s'", async (text) => {
    // red-first-expect: to deeply equal
    delivery = "webhook";
    getAssistantThread.mockReturnValue(stored(null));
    expect(await resolveMessageRouting(text, "th-1", undefined, tagged, asserted(OWN))).toEqual({ shouldCallLlm: true });
  });

  it("a member of the team in a chat that is stored with it tells nobody either", async () => {
    delivery = "webhook";
    getAssistantThread.mockReturnValue({ ...stored(OWN.packageName), ownerUserId: null, teamId: "team-1" });
    expect(await resolveMessageRouting("hi", "th-1", undefined, tagged)).toEqual({ shouldCallLlm: true });
  });
});

describe("a chat that this person may not read", () => {
  it.each([
    ["another person", { ownerUserId: "user-2" }],
    ["a team this person is not in", { ownerUserId: null, teamId: "team-2" }],
  ])("of %s gets the same answer as a chat that does not exist", async (_whose, over) => {
    // red-first-expect: to deeply equal
    mayUse.mockImplementation((home: { assistantPackage: string } | null) => home?.assistantPackage !== OTHER.packageName);
    for (const home of [undefined, asserted(OWN)]) {
      getAssistantThread.mockReturnValue(null);
      const absent = await resolveMessageRouting("hi", "th-1", undefined, undefined, home);
      expect(absent).toHaveProperty(home ? "hostRuntimeMention" : "hostAssistantUserId");
      getAssistantThread.mockReturnValue({ ...stored(OTHER.packageName), ...over });
      expect(await resolveMessageRouting("hi", "th-1", undefined, undefined, home)).toEqual(absent);
    }
  });
});

it("the list of chats is that of the signed-in person, and names the assistant of each", async () => {
  // red-first-expect: to deeply equal
  const chat = { id: "th-1", title: "One", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...asserted(OWN) };
  listChats.mockReturnValue([chat]);
  const call = fetchChatThreads as (...given: unknown[]) => Promise<unknown>;
  expect(await call("user-2")).toEqual([chat]);
  expect(listChats.mock.calls).toEqual([["org-1", "user-1"]]);
});
