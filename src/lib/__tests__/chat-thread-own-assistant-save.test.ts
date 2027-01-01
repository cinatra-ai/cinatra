// A stored chat keeps the assistant it was opened with (cinatra#7877): its first save
// stores it, and the thread list hands it back, so a chat that is opened from the list
// is the same chat after a reload.
import { beforeEach, describe, expect, it, vi } from "vitest";

const upsert = vi.fn();
const bind = vi.fn();
const resolveContainer = vi.fn();
const listed = vi.fn();
const stored = vi.fn();
const isAdmin = vi.fn(() => false);

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } }),
  isPlatformAdmin: () => isAdmin(),
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));
vi.mock("@/lib/database", () => ({ upsertChatThreadInDatabase: (...a: unknown[]) => upsert(...a) }));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  // The real rule of which chat can get a home.
  classifyThreadContainerBind: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).classifyThreadContainerBind,
  bindThreadContainerIfUnbound: (...a: unknown[]) => bind(...a),
  listAssistantThreadIdsWithDurableContent: () => ["th-1"],
  getAssistantThread: () => stored(),
  reconstructThreadPayload: vi.fn(),
}));
vi.mock("@/lib/assistant-thread-snapshot", () => ({
  listAssistantThreadSummariesForOwnerInOrg: async () => [listed()],
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: (...a: unknown[]) => resolveContainer(...a),
}));
vi.mock("@/lib/chat-thread-store", () => ({
  isActorTeamMemberForChat: () => false,
  readChatThreadOwnershipById: () => null,
}));
vi.mock("@/lib/projects-store-dao", () => ({ readProjectById: vi.fn() }));
vi.mock("@/lib/sealed-room", () => ({ assertProjectReadAccess: vi.fn() }));
vi.mock("@/lib/assistant-thread-read", () => ({ readAssistantThreadPayloadForActor: vi.fn() }));

import { handleListAssistantThreads, handleSaveAssistantThread } from "../assistant-thread-http";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: "site-1" };

function save(body: Record<string, unknown>) {
  return handleSaveAssistantThread(
    new Request("https://app.test/api/assistants/threads", { method: "POST", body: JSON.stringify(body) }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockReturnValue(false);
  stored.mockReturnValue(null);
  resolveContainer.mockResolvedValue({ ok: true, container: CONTAINER });
  listed.mockReturnValue({
    id: "th-1", title: "T", ownerUserId: "user-1", teamId: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
  });
});

describe("the save of a chat", () => {
  const place = { id: "th-1", messages: [], chatContainer: CONTAINER };

  it("stores the assistant it was opened with, looked up for this person", async () => {
    // red-first-expect: to deeply equal
    expect((await save(place)).status).toBe(200);
    expect([resolveContainer.mock.calls, bind.mock.calls]).toEqual([[[CONTAINER]], [["th-1", CONTAINER, { userId: "user-1", orgId: "org-1" }]]]);
    expect(upsert.mock.invocationCallOrder[0]).toBeLessThan(bind.mock.invocationCallOrder[0]!);
    expect(upsert.mock.calls[0]?.[0]).not.toHaveProperty("chatContainer");
  });

  it.each([
    ["the person may not use it", () => resolveContainer.mockResolvedValue({ ok: false, code: "unknown-assistant" }), 1],
    ["the chat has one already", () => stored.mockReturnValue({ id: "th-1", ownerUserId: "user-1", assistantPackage: "@acme/stored" }), 0],
    ["it is the chat of a team, although the site of the page is not confirmed", () => {
      stored.mockReturnValue({ id: "th-1", ownerUserId: null, teamId: "team-1", assistantPackage: null });
      resolveContainer.mockResolvedValue({ ok: false, code: "unauthorized-instance" });
    }, 0],
  ])("is stored without an assistant when %s", async (_why, given, lookups) => {
    // red-first-expect: to deeply equal
    given();
    const res = await save(place);
    const saved = upsert.mock.calls.map(([chat]) => Object.keys(chat as object).includes("chatContainer"));
    expect([res.status, saved, resolveContainer.mock.calls.length, bind.mock.calls]).toEqual([200, [false], lookups, []]);
  });

  it("stores the assistant too when the chat of this person is stored without one", async () => {
    // red-first-expect: to deeply equal
    stored.mockReturnValue({ id: "th-1", ownerUserId: "user-1", orgId: "org-1", assistantPackage: null });
    expect((await save(place)).status).toBe(200);
    expect(bind.mock.calls).toEqual([["th-1", CONTAINER, { userId: "user-1", orgId: "org-1" }]]);
  });

  it.each([
    ["the assistant can not be looked up", () => resolveContainer.mockRejectedValueOnce(new Error("offline"))],
    ["the access to its site is not confirmed", () => resolveContainer.mockResolvedValueOnce({ ok: false, code: "unauthorized-instance" })],
  ])("fails and stores nothing when %s, and stores both when it is sent again", async (_why, given) => {
    // red-first-expect: to deeply equal
    given();
    const failed = await save(place).then(() => "saved", () => "failed");
    expect([failed, upsert.mock.calls.length, bind.mock.calls.length]).toEqual(["failed", 0, 0]);
    expect((await save(place)).status).toBe(200);
    expect([upsert.mock.calls.length, bind.mock.calls.length]).toEqual([1, 1]);
  });
});

describe("the thread list", () => {
  it("hands back the assistant of each chat", async () => {
    // red-first-expect: to deeply equal
    const rows = await (await handleListAssistantThreads()).json();
    expect(rows).toEqual([expect.objectContaining({ id: "th-1", ...CONTAINER })]);
  });
});
