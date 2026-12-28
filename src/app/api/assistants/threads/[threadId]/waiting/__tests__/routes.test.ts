// cinatra#7965: who may do something with the messages that wait. The rule for who may write
// in a conversation is the real one; only its rows, the sign-in and the store are stand-ins.
// What each action does is asked in `src/lib/__tests__/waiting-actions-7965.integration.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  session: null as unknown,
  admin: false,
  owner: null as { ownerUserId: string | null; teamId: string | null } | null,
  row: null as { orgId: string | null; ownerUserId: string | null } | null,
  read: vi.fn(), add: vi.fn(), change: vi.fn(), stop: vi.fn(), look: vi.fn(), answerInPlace: vi.fn(), conversation: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => seen.session, isPlatformAdmin: () => seen.admin }));
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: () => seen.owner,
  isActorTeamMemberForChat: (_team: string, person: string) => person === "u-member",
}));
vi.mock("@/lib/assistant-thread-store", () => ({
  getAssistantThread: () => seen.row, reconstructThreadPayload: (id: string) => seen.conversation(id),
}));
vi.mock("@/lib/assistant-answer-store", () => ({ CONVERSATION_SLOT: "conversation", answerInPlace: seen.answerInPlace }));
vi.mock("@/lib/assistant-runtime/answer-run", () => ({ stopAnswer: seen.stop, startAnswer: vi.fn(), answerClosed: vi.fn() }));
vi.mock("@/lib/assistant-runtime/waiting-cards", () => ({ cardsFromBefore: async () => ["card-1"], cardWaitsFor: vi.fn() }));
vi.mock("@/lib/assistant-runtime/watch-waiting-messages", () => ({ lookSoon: seen.look }));
vi.mock("@/lib/assistant-waiting-store", () => ({
  MAX_WAITING_MESSAGES: 50, readWaiting: seen.read, addWaitingMessage: seen.add, changeWaitingMessage: seen.change,
  readLane: vi.fn(), waitedBefore: vi.fn(),
}));
vi.mock("@/lib/lifecycle/bound-card-binding", () => ({ issueTurnLentActionGrant: vi.fn() }));
vi.mock("@/lib/widget-conversation-door", () => ({
  isWidgetBranchRequest: (request: Request) => request.headers.has("X-Cinatra-Widget-User-Token"),
}));

// Loaded here, so a missing route is a failed test and not a file that does not load.
const all = (await import("../route").catch(() => ({}))) as typeof import("../route");
const one = (await import("../[messageId]/route").catch(() => ({}))) as typeof import("../[messageId]/route");
const now = (await import("../[messageId]/send/route").catch(() => ({}))) as typeof import("../[messageId]/send/route");

const message = { id: "m-1", content: "Hello" };
/** Each action, with a body that is right. */
const ACTIONS = {
  read: () => [all.GET, "GET"],
  add: () => [all.POST, "POST", { message }],
  "begin a change": () => [one.PATCH, "PATCH", { editing: true, page: "page-a" }],
  "leave a change": () => [one.PATCH, "PATCH", { editing: false, page: "page-a" }],
  save: () => [one.PATCH, "PATCH", { text: "Other", page: "page-a" }],
  delete: () => [one.DELETE, "DELETE"],
  "send now": () => [now.POST, "POST"],
} as const;
type Action = keyof typeof ACTIONS;
const names = Object.keys(ACTIONS) as Action[];

async function act(action: Action, over: { body?: unknown; window?: boolean } = {}): Promise<{ status: number; text: string }> {
  const [route, method, right] = ACTIONS[action]() as [typeof one.PATCH, string, unknown];
  expect(route, `there is a way to ${action}`).toBeTypeOf("function");
  const body = "body" in over ? over.body : right;
  const response = await route(
    new Request("https://app.test/api/assistants/threads/t-1/waiting/m-1", {
      method,
      headers: over.window ? { "X-Cinatra-Widget-User-Token": "cwu_x" } : {},
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ threadId: "t-1", messageId: "m-1" }) },
  );
  return { status: response.status, text: await response.text() };
}
const signIn = (id: string, orgId: string | null = "org-1") => {
  seen.session = { user: { id }, session: { activeOrganizationId: orgId } };
};
const touched = () => [seen.read, seen.add, seen.change, seen.stop, seen.look].flatMap((done) => done.mock.calls);
const DONE: Record<Action, number> = {
  read: 200, add: 202, "begin a change": 204, "leave a change": 204, save: 204, delete: 204, "send now": 204,
};

describe("the messages that wait", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(seen, {
      session: null, admin: false,
      owner: { ownerUserId: "u-owner", teamId: null }, row: { orgId: "org-1", ownerUserId: "u-owner" },
    });
    seen.read.mockResolvedValue({ messages: [], hold: null, sendNext: null });
    seen.add.mockResolvedValue("added");
    seen.change.mockResolvedValue("done");
    seen.stop.mockResolvedValue(true);
    seen.answerInPlace.mockResolvedValue("run-1");
    seen.conversation.mockReturnValue({ messages: [] });
  });

  it.each(names)("the owner, a member of the team and a platform administrator can %s", async (action) => {
    signIn("u-owner");
    expect((await act(action)).status).toBe(DONE[action]);
    seen.owner = { ownerUserId: null, teamId: "team-1" };
    signIn("u-member");
    expect((await act(action)).status).toBe(DONE[action]);
    signIn("u-admin");
    seen.admin = true;
    expect((await act(action)).status).toBe(DONE[action]);
  });

  it.each(names)("another person, a conversation that is not there and a message that does not wait get one reply: %s", async (action) => {
    signIn("u-other");
    const other = await act(action);
    expect(other.status).toBe(404);
    seen.owner = { ownerUserId: null, teamId: "team-1" };
    expect(await act(action)).toEqual(other);
    [seen.owner, seen.row] = [null, null];
    seen.admin = true;
    expect(await act(action)).toEqual(other);
    expect(touched()).toEqual([]);

    // It was there a moment ago.
    [seen.owner, seen.row] = [{ ownerUserId: "u-owner", teamId: null }, { orgId: "org-1", ownerUserId: "u-owner" }];
    signIn("u-owner");
    seen.admin = false;
    seen.add.mockResolvedValue("gone");
    seen.change.mockResolvedValue("not-waiting");
    if (action !== "read") expect(await act(action)).toEqual(other);
    expect([...seen.stop.mock.calls, ...seen.look.mock.calls]).toEqual([]);
  });

  it.each(names)("nobody, and the window on a public site also with a cookie, cannot %s", async (action) => {
    expect((await act(action)).status).toBe(401);
    signIn("u-owner");
    expect((await act(action, { window: true })).status).toBe(401);
    expect(touched()).toEqual([]);
  });

  it("takes the person and the organization from the session, whatever the page says", async () => {
    signIn("u-owner", "org-1");
    await act("add", { body: { message, assistant: "  Writer ", behind: "a-1" } });
    expect(seen.add.mock.calls).toEqual([[{
      threadId: "t-1", place: "conversation", id: "m-1", content: message, behind: "a-1",
      askedByUserId: "u-owner", askedInOrgId: "org-1", assistant: "writer", knownCards: ["card-1"],
    }]]);
    for (const more of [{ askedByUserId: "u-2" }, { orgId: "org-2" }, { knownCards: [] }]) {
      expect((await act("add", { body: { message, ...more } })).status).toBe(400);
    }
    await act("save");
    expect(seen.change.mock.calls).toEqual([[{
      threadId: "t-1", place: "conversation", id: "m-1", page: "page-a",
      change: { kind: "save", text: "Other", userId: "u-owner", orgId: "org-1" },
    }]]);
    expect(seen.add).toHaveBeenCalledOnce();
  });

  it("looks at them after each action, but not when a change begins or nothing was done", async () => {
    signIn("u-owner");
    for (const action of names) {
      seen.look.mockClear();
      await act(action);
      expect(seen.look.mock.calls, action).toEqual(
        action === "read" || action === "begin a change" ? [] : [[{ threadId: "t-1", place: "conversation" }]]);
    }
    seen.look.mockClear();
    seen.change.mockResolvedValue("already-sent");
    seen.add.mockResolvedValue("too-many");
    for (const action of names) await act(action);
    expect(seen.look).not.toHaveBeenCalled();
  });

  it.each([
    ["being-edited", "send now"], ["already-sent", "save"], ["edit-lost", "save"], ["no-organization", "save"],
  ] as const)("says why it cannot be done: %s", async (code, action) => {
    signIn("u-owner");
    seen.change.mockResolvedValue(code);
    const { status, text } = await act(action);
    expect([status, JSON.parse(text).code]).toEqual([409, code]);
    // No answer stops for an order that was not taken.
    expect(seen.stop).not.toHaveBeenCalled();
  });

  it("stores the order first, and then stops the answer that ran before it", async () => {
    signIn("u-owner");
    seen.answerInPlace.mockImplementation(async () => { expect(seen.change).not.toHaveBeenCalled(); return "run-1"; });
    seen.stop.mockImplementation(async () => { expect(seen.change).toHaveBeenCalledOnce(); return true; });
    expect((await act("send now")).status).toBe(204);
    expect(seen.stop.mock.calls).toEqual([[{ threadId: "t-1", answer: "run-1", waitMs: 0 }]]);
    seen.answerInPlace.mockResolvedValue(null);
    seen.answerInPlace.mockImplementation(async () => null);
    seen.stop.mockClear();
    expect((await act("send now")).status).toBe(204);
    expect(seen.stop).not.toHaveBeenCalled();
  });

  it.each<[Action, unknown[]]>([
    ["add", [
      "no JSON", null, {}, { message: { content: "x" } }, { message: { id: "", content: "x" } }, { message: { id: "x".repeat(201), content: "x" } },
      { message: { id: "m-1" } }, { message: { ...message, role: "assistant" } }, { message: { ...message, mentionState: {} } },
      { message: { ...message, attachments: Array(21).fill({ artifactId: "a", representationRevisionId: "r", digest: "d", mime: "m", originKind: "upload" }) } },
      { message, assistant: "x".repeat(201) }, { message, behind: "" }, { message, behind: "x".repeat(201) },
    ]],
    ["save", ["no JSON", null, {}, { text: "x" }, { editing: true }, { editing: true, text: "x", page: "p" }, { text: 7, page: "p" }, { text: "x", page: "" }, { text: "x", page: "x".repeat(201) }]],
  ])("takes no body of another shape: %s", async (action, bodies) => {
    signIn("u-owner");
    for (const body of bodies) expect((await act(action, { body })).status, JSON.stringify(body)?.slice(0, 60)).toBe(400);
    expect(touched()).toEqual([]);
  });
});
