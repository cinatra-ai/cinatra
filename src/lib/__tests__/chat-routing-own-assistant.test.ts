// The routing action reads from the STORED chat whose chat it is (cinatra#7877), for a
// person who may use it, and looks that assistant up among the ones this person may use.
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAssistantThread = vi.fn();
const visible = vi.fn();
let delivery = "host-runtime";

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
// The access rule itself is the real one.
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: vi.fn(),
  loadChatThreadForActorAccess: ({ threadId, actorUserId }: { threadId: string; actorUserId: string }) => {
    const chat = getAssistantThread(threadId) as { ownerUserId: string | null; teamId: string | null } | null;
    return chat && { ownerUserId: chat.ownerUserId, teamId: chat.teamId, isActorTeamMember: chat.teamId !== null && actorUserId === "user-1" };
  },
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, readTeamsForUser: vi.fn(), readProjectGrantsForUser: vi.fn() }));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  // The real rule of which assistant a chat belongs to.
  ownAssistantPackageOfChat: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).ownAssistantPackageOfChat,
  getAssistantThread: (id: string) => getAssistantThread(id),
  getAssistantThreadByTeamId: vi.fn(),
  setAssistantThreadPauseParticipant: vi.fn(),
  reconstructThreadPayload: vi.fn(),
}));
const listed = vi.fn();
vi.mock("@/lib/assistant-thread-snapshot", () => ({ listAssistantThreadSummariesForOwnerInOrg: async () => listed() }));
vi.mock("../../../packages/chat/src/server-audience-resolver", () => ({
  buildAudienceRoutingContext: async () => ({
    resolver: {
      byPackageRef: async (ref: string) => (visible() as { packageName: string }[]).find((a) => a.packageName === ref) ?? null,
      byHandle: async () => null,
    },
    deliveryFor: () => delivery,
    cinatraHostId: "id-host",
  }),
}));

import { fetchChatThreads, resolveMessageRouting } from "../../../packages/chat/src/actions";

const OWN = { assistantUserId: "id-own", handle: "acme", packageName: "@acme/own-assistant" };
const OTHER = { assistantUserId: "id-other", handle: "other", packageName: "@acme/other-assistant" };
const asserted = (a: { packageName: string }) => ({ assistantPackage: a.packageName, instanceId: null });
const stored = (assistantPackage: string | null) => ({
  id: "th-1", ownerUserId: "user-1", orgId: "org-1", teamId: null, assistantPackage, instanceId: null,
});

beforeEach(() => {
  delivery = "host-runtime";
  getAssistantThread.mockReset().mockReturnValue(null);
  visible.mockReset().mockReturnValue([OWN, OTHER]);
});

/** Who answers a message without a name. The person who asks is on every answer. */
async function whoAnswers(place: { packageName: string } = { packageName: "@cinatra-ai/cinatra-assistant" }) {
  const { askedBy, ...answer } = await resolveMessageRouting("hi", "th-1", undefined, undefined, asserted(place));
  expect(askedBy).toBe("user-1");
  return answer;
}
const CINATRA = { shouldCallLlm: true, hostAssistantUserId: "id-host" };
const own = (a: typeof OWN) => ({
  shouldCallLlm: true, chatEndpoint: "/api/assistants/chat",
  hostRuntimeMention: { handle: a.handle, assistantUserId: a.assistantUserId, offset: 0, length: 0 },
  answersForChat: a.assistantUserId,
});

describe("who answers a message without a name", () => {
  it("is the assistant that a new chat was opened with", async () => {
    // red-first-expect: to deeply equal
    expect(await whoAnswers(OWN)).toEqual(own(OWN));
  });

  it("is the stored assistant, although the page names another", async () => {
    // red-first-expect: to deeply equal
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    expect(await whoAnswers(OTHER)).toEqual(own(OWN));
  });

  it("is Cinatra where the chat has no assistant of its own, whatever the page names", async () => {
    // red-first-pin: is Cinatra where the chat has no assistant of its own
    const answers: Record<string, unknown> = {};
    for (const [which, chat, place] of [
      ["a chat without an assistant of its own", stored(null), undefined],
      ["a stored chat of Cinatra, although the page names another", stored("@cinatra-ai/cinatra-assistant"), OTHER],
      ["a stored chat of Cinatra in another spelling", stored("@Cinatra-AI/Cinatra-Assistant"), OTHER],
      ["the chat of a team, although the page names another", { ...stored(null), ownerUserId: null, teamId: "team-1" }, OTHER],
    ] as const) {
      getAssistantThread.mockReturnValue(chat);
      answers[which] = await whoAnswers(place);
    }
    expect(Object.values(answers)).toEqual([CINATRA, CINATRA, CINATRA, CINATRA]);
  });

  it("is who it is in a chat of Cinatra when the page does not say whose chat it is in, as for an edited message", async () => {
    // red-first-pin: is who it is in a chat of Cinatra when the page does not say
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    const room = { taggedAssistantUserIds: ["id-other"], pausedParticipants: ["cinatra"], handleMap: { "id-other": "other" } };
    const answers: unknown[] = [];
    for (const there of [[OWN, OTHER], [OTHER]]) {
      visible.mockReturnValue(there);
      answers.push(await resolveMessageRouting("hi", "th-1", undefined, room));
    }
    const asBefore = { shouldCallLlm: false, isBroadcast: true, externalMentions: [{ handle: "other", assistantUserId: "id-other", offset: 0, length: 0 }] };
    expect(answers).toEqual([expect.objectContaining(asBefore), expect.objectContaining(asBefore)]);
  });

  it("tells nothing about the chat of another person", async () => {
    // red-first-pin: tells nothing about the chat of another person
    getAssistantThread.mockReturnValue({ ...stored(OWN.packageName), ownerUserId: "user-2" });
    expect(await whoAnswers()).toEqual(CINATRA);
  });

  it("is nobody when the stored assistant is not available, whatever the page names", async () => {
    // red-first-expect: to deeply equal
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    visible.mockReturnValue([OTHER]);
    expect(await whoAnswers(OTHER)).toEqual({ shouldCallLlm: true });
  });

  it("is Cinatra where the assistant of the chat answers through an outside service", async () => {
    // red-first-pin: is Cinatra where the assistant of the chat answers through an outside service
    delivery = "webhook";
    getAssistantThread.mockReturnValue(stored(OWN.packageName));
    expect(await whoAnswers()).toEqual(CINATRA);
  });
});

it("the turn looks the assistant up among the ones this person may use, whatever the case of its name", async () => {
  // red-first-expect: to deeply equal
  const audience = await vi.importActual<typeof import("@/lib/assistant-selector-audience")>("@/lib/assistant-selector-audience");
  const asked: unknown[] = [];
  const caller = { userId: "user-1", orgId: "org-1", platformRole: "member" as const };
  const deps = {
    resolveContext: async (who: unknown) => { asked.push(who); return {}; },
    readVisibleRegistry: async () => [OWN, { ...OTHER, assistantUserId: null }],
  } as never;
  const found = await Promise.all(["@Acme/Own-Assistant", OTHER.packageName, "@acme/unknown"].map((name) => audience.findVisibleAssistantByPackage?.(name, caller, deps)));
  expect(found).toEqual([OWN, null, null]);
  expect(asked).toEqual([caller, caller, caller]);
});

it("the list of all chats says whose chat each one is", async () => {
  // red-first-expect: to deeply equal
  listed.mockReturnValue([{ ...stored(OWN.packageName), title: "T", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }]);
  expect(await fetchChatThreads()).toEqual([expect.objectContaining({ id: "th-1", ...asserted(OWN) })]);
});
