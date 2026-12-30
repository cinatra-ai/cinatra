// The routing action asks the STORED conversation whose chat it is
// (cinatra#7877), and looks that assistant up among the ones this person may use.
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAssistantThread = vi.fn();
const visible = vi.fn();
let delivery = "host-runtime";
/** The homes that were stored for a chat, and those that this person may not use. */
const bound: unknown[] = [];
let closed: string[] = [];
/** Who is paused in the stored conversation. */
let storedPause: string[] = [];
/** Who takes part in the stored conversation. */
let storedParticipants: string[] | undefined;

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
  loadChatThreadForActorAccess: ({ threadId }: { threadId: string }) => {
    const chat = getAssistantThread(threadId);
    return chat && { ownerUserId: chat.ownerUserId, teamId: chat.teamId, isActorTeamMember: chat.teamId === "team-1" };
  },
}));
vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ subscribeToAgUiEventsWithId: vi.fn() }));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: {},
  resolveAssistantHandles: vi.fn(),
  lookupAssistantHandlesByIds: async (ids: string[]) => new Map(ids.map((id) => [id, id.replace("id-", "")])),
}));
vi.mock("@/lib/assistant-selector-audience", () => ({}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async (home: { assistantPackage: string }) =>
    closed.includes(home.assistantPackage) ? { ok: false } : { ok: true, container: home },
}));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/assistant-thread-store")>();
  return {
  getAssistantThread: (id: string) => getAssistantThread(id),
  getAssistantThreadByTeamId: vi.fn(),
  setAssistantThreadPauseParticipant: vi.fn(),
  listAssistantThreadSummariesForOwnerInOrg: vi.fn(),
  reconstructThreadPayload: (id: string) => (id === "th-1" ? { id, taggedAssistantUserIds: storedParticipants, pausedParticipants: storedPause } : null),
  bindThreadContainerIfUnbound: (id: string, home: { assistantPackage: string; instanceId: string | null }, actor: { userId: string; orgId: string | null }) => {
    const chat = getAssistantThread(id);
    if (real.classifyThreadContainerBind(chat, home, actor) !== "bindable") return;
    bound.push([id, home]);
    getAssistantThread.mockReturnValue({ ...chat, ...home });
  },
  };
});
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

import { resolveMessageRouting } from "../../../packages/chat/src/actions";

const OWN = { assistantUserId: "id-own", handle: "acme", packageName: "@acme/own-assistant" };
const OTHER = { assistantUserId: "id-other", handle: "other", packageName: "@acme/other-assistant" };
const asserted = (a: { packageName: string }) => ({ assistantPackage: a.packageName, instanceId: null });
const stored = (assistantPackage: string | null, instanceId: string | null = null) => ({
  id: "th-1", ownerUserId: "user-1", orgId: "org-1", teamId: null, assistantPackage, instanceId,
});

beforeEach(() => {
  getAssistantThread.mockReset().mockReturnValue(null);
  visible.mockReset().mockReturnValue([OWN, OTHER]);
  delivery = "host-runtime";
  bound.length = 0;
  closed = [];
  storedPause = [];
  storedParticipants = undefined;
});

describe("who answers a message without a name", () => {
  it("is the assistant the new chat was opened with", async () => {
    // red-first-expect: expected undefined to be 'id-own'
    const r = await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN));
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("is the stored assistant, although the page names another", async () => {
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    const r = await resolveMessageRouting("hi", "th-1", undefined, asserted(OTHER));
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("is Cinatra in a chat without an assistant of its own", async () => {
    getAssistantThread.mockReturnValue(stored(null));
    expect(await resolveMessageRouting("hi", "th-1")).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("is Cinatra when the assistant of the chat answers through an outside service", async () => {
    // red-first-pin: is Cinatra when the assistant of the chat answers through an outside service
    delivery = "webhook";
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    expect(await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN))).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("is not the one the page names when the stored assistant is not available", async () => {
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    visible.mockReturnValue([OTHER]);
    expect(await resolveMessageRouting("hi", "th-1", undefined, asserted(OTHER))).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("is Cinatra in the chat of a team, whatever the page names", async () => {
    getAssistantThread.mockReturnValue({ ...stored(null), ownerUserId: null, teamId: "team-1" });
    expect(await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN))).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("is the one the page names in a stored chat that takes it as its home", async () => {
    // red-first-expect: expected undefined to be 'id-own'
    getAssistantThread.mockReturnValue(stored(null));
    expect((await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN))).hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("stays the same for the next message, also when an outside assistant answered the first one and the page lost the place", async () => {
    // red-first-expect: to deeply equal
    delivery = "webhook";
    getAssistantThread.mockReturnValue(stored(null));
    await resolveMessageRouting("@other hi", "th-1", undefined, asserted(OWN));
    expect(bound).toEqual([["th-1", asserted(OWN)]]);
    delivery = "host-runtime";
    const cinatra = { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null };
    expect((await resolveMessageRouting("hi", "th-1", undefined, cinatra)).hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(bound).toHaveLength(1);
  });

  it("is not the one the page names when this person may not use it", async () => {
    closed = [OWN.packageName];
    for (const chat of [null, stored(null)]) {
      getAssistantThread.mockReturnValue(chat);
      expect(await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN))).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
    }
    expect(bound).toEqual([]);
  });

  it("is not the one the page names in a stored chat of another organization", async () => {
    getAssistantThread.mockReturnValue({ ...stored(null), orgId: "org-2" });
    expect((await resolveMessageRouting("hi", "th-1", undefined, asserted(OWN))).hostRuntimeMention).toBeUndefined();
  });
});

it("Cinatra answers a message that is sent while a card waits, also where the assistant of the chat is paused", async () => {
  // red-first-pin: Cinatra answers a message that is sent while a card waits, also where
  getAssistantThread.mockReturnValue(stored(OWN.packageName));
  for (const pause of [[], ["id-own"]]) {
    storedPause = pause;
    expect(await resolveMessageRouting("yes", "th-1", undefined, asserted(OWN), true)).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  }
});

describe("who takes part and who is paused is read from the stored conversation", () => {
  it("the paused assistant of the chat does not answer, unless it is named", async () => {
    // red-first-expect: expected true to be false
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    storedPause = ["id-own"];
    const r = await resolveMessageRouting("hi", "th-1");
    expect(r.shouldCallLlm).toBe(false);
    expect(r.hostRuntimeMention).toBeUndefined();
    expect((await resolveMessageRouting("@acme hi", "th-1")).hostRuntimeMention?.assistantUserId).toBe("id-own");
  });

  it("a message is quiet and told to the others where Cinatra is paused", async () => {
    // red-first-expect: expected true to be false
    getAssistantThread.mockReturnValue(stored(null));
    storedParticipants = ["id-other"];
    storedPause = ["id-host"];
    const r = await resolveMessageRouting("hi", "th-1");
    expect(r.shouldCallLlm).toBe(false);
    expect(r.externalMentions?.map((m) => [m.assistantUserId, m.handle])).toEqual([["id-other", "other"]]);
  });

  it("a paused one of the others is not told", async () => {
    // red-first-expect: to deeply equal
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    storedParticipants = ["id-other", "id-third"];
    storedPause = ["id-other"];
    const r = await resolveMessageRouting("hi", "th-1");
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(r.externalMentions?.map((m) => m.assistantUserId)).toEqual(["id-third"]);
  });
});

describe("a chat that this person may not read", () => {
  it.each([
    ["another person", { ownerUserId: "user-2" }],
    ["a team this person is not in", { ownerUserId: null, teamId: "team-2" }],
  ])("of %s gets the same answer as a chat that does not exist", async (_whose, over) => {
    // red-first-expect: to have property
    storedParticipants = ["id-other"];
    storedPause = ["id-host"];
    for (const home of [undefined, asserted(OWN)]) {
      getAssistantThread.mockReturnValue(null);
      const absent = await resolveMessageRouting("hi", "th-1", undefined, home);
      expect(absent).toHaveProperty(home ? "hostRuntimeMention" : "hostAssistantUserId");
      getAssistantThread.mockReturnValue({ ...stored(OTHER.packageName), ...over });
      expect(await resolveMessageRouting("hi", "th-1", undefined, home)).toEqual(absent);
    }
  });
});
