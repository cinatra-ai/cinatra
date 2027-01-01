// A stored chat keeps the assistant it was opened with (cinatra#7877): its first save
// stores it, and the thread list hands it back, so a chat that is opened from the list
// is the same chat after a reload.
import { beforeEach, describe, expect, it, vi } from "vitest";

const CHAT = "6f1f2c0e-5b1a-4c58-9a51-0c6a4f0f7877";
const upsert = vi.fn();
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
  // The real rule of which chat can get a home, and the real statement that gives it one.
  ...(await importOriginal<typeof import("@/lib/assistant-thread-store")>()),
  listAssistantThreadIdsWithDurableContent: () => [CHAT],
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
  isActorTeamMemberForChat: (teamId: string) => teamId === "team-1",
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

/** What each save stores as the assistant of the chat, in its own transaction. */
const homes = () => upsert.mock.calls.map(([, options]) => (options as { home?: { values: unknown[] } }).home?.values ?? null);
const HOME = [CONTAINER.assistantPackage, CONTAINER.instanceId, CHAT, "user-1", "org-1"];

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockReturnValue(false);
  stored.mockReturnValue(null);
  resolveContainer.mockResolvedValue({ ok: true, container: CONTAINER });
  listed.mockReturnValue({
    id: CHAT, title: "T", ownerUserId: "user-1", teamId: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
  });
});

describe("the save of a chat", () => {
  const place = { id: CHAT, messages: [], chatContainer: CONTAINER };

  it("stores the assistant it was opened with, looked up for this person", async () => {
    // red-first-expect: to deeply equal
    expect((await save(place)).status).toBe(200);
    expect([resolveContainer.mock.calls, homes()]).toEqual([[[CONTAINER]], [HOME]]);
    expect(upsert.mock.calls[0]?.[0]).not.toHaveProperty("chatContainer");
  });

  it.each([
    ["the person may not use it", () => resolveContainer.mockResolvedValue({ ok: false, code: "unknown-assistant" }), 1, {}],
    ["the chat has one already", () => stored.mockReturnValue({ id: CHAT, ownerUserId: "user-1", assistantPackage: "@acme/stored" }), 0, {}],
    ["it is the chat of a team, although the site of the page is not confirmed", () => {
      stored.mockReturnValue({ id: CHAT, ownerUserId: null, teamId: "team-1", assistantPackage: null });
      resolveContainer.mockResolvedValue({ ok: false, code: "unauthorized-instance" });
    }, 0, {}],
    ["it is a new chat of a team, although the site of the page is not confirmed", () => resolveContainer.mockResolvedValue({ ok: false, code: "unauthorized-instance" }), 0, { teamId: "team-1" }],
  ])("is stored without an assistant when %s", async (_why, given, lookups, more) => {
    // red-first-expect: to deeply equal
    given();
    const res = await save({ ...place, ...more });
    const saved = upsert.mock.calls.map(([chat]) => Object.keys(chat as object).includes("chatContainer"));
    expect([res.status, saved, resolveContainer.mock.calls.length, homes()]).toEqual([200, [false], lookups, [null]]);
  });

  it("stores the assistant too when the chat of this person is stored without one", async () => {
    // red-first-expect: to deeply equal
    stored.mockReturnValue({ id: CHAT, ownerUserId: "user-1", orgId: "org-1", assistantPackage: null });
    expect((await save(place)).status).toBe(200);
    expect(homes()).toEqual([HOME]);
  });

  it.each([
    ["the assistant can not be looked up", () => resolveContainer.mockRejectedValueOnce(new Error("offline"))],
    ["the access to its site is not confirmed", () => resolveContainer.mockResolvedValueOnce({ ok: false, code: "unauthorized-instance" })],
  ])("fails and stores nothing when %s, and stores both when it is sent again", async (_why, given) => {
    // red-first-expect: to deeply equal
    given();
    const failed = await save(place).then(() => "saved", () => "failed");
    expect([failed, homes()]).toEqual(["failed", []]);
    expect((await save(place)).status).toBe(200);
    expect(homes()).toEqual([HOME]);
  });
});

describe("the thread list", () => {
  it("hands back the assistant of each chat", async () => {
    // red-first-expect: to deeply equal
    const rows = await (await handleListAssistantThreads()).json();
    expect(rows).toEqual([expect.objectContaining({ id: CHAT, ...CONTAINER })]);
  });
});
