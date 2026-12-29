// A stored conversation keeps the assistant it was opened with (cinatra#7877):
// its first save binds it, and the thread list hands it back, so a chat opened
// from the list is the same chat after a reload.
import { beforeEach, describe, expect, it, vi } from "vitest";

/** A real id: the store takes no other. */
const THREAD = vi.hoisted(() => "cc862657-cbad-4aa9-b815-36eb839510da");

const upsert = vi.fn();
const bind = vi.fn();
const resolveContainer = vi.fn();
const listed = vi.fn();
const isAdmin = vi.fn(() => false);
const stored = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } }),
  isPlatformAdmin: () => isAdmin(),
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));
vi.mock("@/lib/database", () => ({ upsertChatThreadInDatabase: (...a: unknown[]) => upsert(...a) }));
vi.mock("@/lib/assistant-thread-store", () => ({
  bindThreadContainerIfUnbound: (...a: unknown[]) => bind(...a),
  listAssistantThreadIdsWithDurableContent: () => [THREAD],
  listAssistantThreadSummariesForOwnerInOrg: () => [listed()],
  getAssistantThread: () => listed(),
  reconstructThreadPayload: vi.fn(),
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: (...a: unknown[]) => resolveContainer(...a),
}));
vi.mock("@/lib/chat-thread-store", () => ({
  isActorTeamMemberForChat: () => false,
  readChatThreadOwnershipById: () => stored(),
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
    id: THREAD, title: "T", ownerUserId: "user-1", teamId: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
  });
});

describe("the first save of a conversation", () => {
  it("stores it with the assistant it was opened with, in the same write, after the lookup for this person", async () => {
    // red-first-expect: to deeply equal
    const res = await save({ id: THREAD, messages: [], chatContainer: CONTAINER });
    expect(res.status).toBe(200);
    expect(resolveContainer).toHaveBeenCalledWith(CONTAINER);
    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert.mock.calls[0]?.[1]).toMatchObject({ creationHome: CONTAINER });
    expect(upsert.mock.calls[0]?.[0]).not.toHaveProperty("chatContainer");
    expect(bind).not.toHaveBeenCalled();
  });

  it("gives a stored conversation without an assistant the one it was opened with", async () => {
    stored.mockReturnValue({ ownerUserId: "user-1", teamId: null });
    expect((await save({ id: THREAD, messages: [], chatContainer: CONTAINER })).status).toBe(200);
    expect(bind).toHaveBeenCalledWith(THREAD, CONTAINER, { userId: "user-1", orgId: "org-1" });
  });

  it("is refused for an assistant this person may not use, and nothing is stored", async () => {
    // red-first-expect: to be 404
    resolveContainer.mockResolvedValue({ ok: false });
    const res = await save({ id: THREAD, messages: [], chatContainer: CONTAINER });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Assistant not found", code: "assistant_not_available" });
    expect(upsert).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it("stores nothing when the assistant could not be looked up", async () => {
    resolveContainer.mockRejectedValue(new Error("offline"));
    await expect(save({ id: THREAD, messages: [], chatContainer: CONTAINER })).rejects.toThrow("offline");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("keeps a stored conversation, also when its assistant is not available any more", async () => {
    stored.mockReturnValue({ ownerUserId: "user-1", teamId: null });
    resolveContainer.mockResolvedValue({ ok: false });
    expect((await save({ id: THREAD, messages: [], chatContainer: CONTAINER })).status).toBe(200);
    expect(upsert).toHaveBeenCalledOnce();
    expect(bind).not.toHaveBeenCalled();
  });

  it("binds nothing when the save names no assistant", async () => {
    await save({ id: THREAD, messages: [] });
    expect(resolveContainer).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });
});

describe("the thread list", () => {
  it.each([false, true])("hands back the assistant of each conversation (administrator: %s)", async (admin) => {
    isAdmin.mockReturnValue(admin);
    const rows = await (await handleListAssistantThreads()).json();
    expect(rows).toEqual([expect.objectContaining({ id: THREAD, ...CONTAINER })]);
  });
});
