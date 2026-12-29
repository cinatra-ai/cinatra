// The routing action asks the STORED conversation whose chat it is
// (cinatra#7877), and looks that assistant up among the ones this person may use.
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAssistantThread = vi.fn();
const visible = vi.fn();
/** Whether this person may use the chat that is asked about, its site included. */
const mayUse = vi.fn();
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
vi.mock("@/lib/chat-thread-store", () => ({ readChatThreadOwnershipById: vi.fn() }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, resolveAssistantHandles: vi.fn() }));
vi.mock("@/lib/assistant-selector-audience", () => ({}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async (container: unknown) => (mayUse(container) ? { ok: true, container } : { ok: false }),
}));
vi.mock("@/lib/assistant-thread-store", () => ({
  getAssistantThread: (id: string) => getAssistantThread(id),
  getAssistantThreadByTeamId: vi.fn(),
  setAssistantThreadPauseParticipant: vi.fn(),
  listAssistantThreadSummariesForOwnerInOrg: vi.fn(),
  reconstructThreadPayload: vi.fn(),
  classifyThreadContainerBind: (thread: { assistantPackage: string | null }) =>
    thread.assistantPackage ? "bound-elsewhere" : "bindable",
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
  mayUse.mockReset().mockReturnValue(true);
  delivery = "host-runtime";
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
