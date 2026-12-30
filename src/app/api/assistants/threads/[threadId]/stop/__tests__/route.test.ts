// cinatra#7964: who may stop an answer. The rule for who may write in a conversation
// is the real one; only its rows and the sign-in are stand-ins.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  session: null as unknown,
  admin: false,
  window: null as unknown,
  owner: null as { ownerUserId: string | null; teamId: string | null } | null,
  row: null as { orgId: string | null; ownerUserId: string | null } | null,
  stopAnswer: vi.fn(),
  door: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => seen.session, isPlatformAdmin: () => seen.admin }));
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: () => seen.owner,
  isActorTeamMemberForChat: (_team: string, person: string) => person === "u-member",
}));
vi.mock("@/lib/assistant-thread-store", () => ({ getAssistantThread: () => seen.row }));
vi.mock("@/lib/assistant-runtime/answer-run", () => ({
  stopAnswer: (input: unknown) => seen.stopAnswer(input), startAnswer: vi.fn(), readFromElsewhere: vi.fn(),
}));
vi.mock("@/lib/widget-conversation-door", () => ({
  isWidgetBranchRequest: (request: Request) => request.headers.has("X-Cinatra-Widget-User-Token"),
  authenticateWidgetConversationRequest: async (_request: Request, grant: unknown) => {
    seen.door(grant);
    return seen.window;
  },
}));

// Loaded here, so a missing route is a failed test and not a file that does not load.
const { POST } = (await import("../route").catch(() => ({}))) as typeof import("../route");

/** The whole reply. */
async function stop(options: { body?: unknown; window?: boolean } = {}): Promise<string> {
  expect(POST, "the route exists").toBeTypeOf("function");
  const response = await POST(
    new Request("https://app.test/api/assistants/threads/t-1/stop", {
      method: "POST",
      headers: options.window ? { "X-Cinatra-Widget-User-Token": "cwu_x" } : {},
      body: JSON.stringify("body" in options ? options.body : { answer: "m-2" }),
    }),
    { params: Promise.resolve({ threadId: "t-1" }) },
  );
  return `${response.status} ${await response.text()}`;
}
const [TOLD, NO_NAME, NOBODY, NOT_FOUND] = ["204 ", '400 {"error":"Missing answer"}', '401 {"error":"Unauthorized"}', '404 {"error":"Not found"}'];
const ASKED = [{ threadId: "t-1", answer: "m-2" }];
const signIn = (id: string) => { seen.session = { user: { id } }; };

describe("POST /api/assistants/threads/[threadId]/stop", () => {
  beforeEach(() => {
    Object.assign(seen, {
      session: null, admin: false, window: null,
      owner: { ownerUserId: "u-owner", teamId: null }, row: { orgId: "org-1", ownerUserId: "u-owner" },
    });
    seen.stopAnswer.mockReset().mockResolvedValue(true);
    seen.door.mockReset();
  });

  // Whoever may ask a question in a conversation may stop its answer. Everybody else gets the
  // reply for an answer that is not there, and nobody looks for it.
  it("stops for the persons who may write in the conversation, and for nobody else", async () => {
    const conversations = {
      "of a person": { owner: { ownerUserId: "u-owner", teamId: null } },
      "of a team": { owner: { ownerUserId: null, teamId: "team-1" } },
      "of nobody": { owner: { ownerUserId: null, teamId: null } },
      "of a person, before the page has saved it": { owner: null, row: { orgId: "org-1", ownerUserId: "u-owner" } },
      "of nobody, before the page has saved it": { owner: null, row: { orgId: "org-1", ownerUserId: null } },
      "that is not stored yet": { owner: null, row: null },
    };
    const replies: Record<string, Record<string, string>> = {};
    for (const [conversation, stored] of Object.entries(conversations)) {
      Object.assign(seen, stored);
      replies[conversation] = {};
      for (const person of ["owner", "admin", "member", "other"]) {
        signIn(`u-${person}`);
        seen.admin = person === "admin";
        seen.stopAnswer.mockClear();
        const reply = await stop();
        expect(seen.stopAnswer.mock.calls, `${conversation}, ${person}`).toEqual(reply === TOLD ? [ASKED] : []);
        replies[conversation][person] = reply;
      }
    }
    expect(replies).toEqual({
      "of a person": { owner: TOLD, admin: NOT_FOUND, member: NOT_FOUND, other: NOT_FOUND },
      "of a team": { owner: NOT_FOUND, admin: TOLD, member: TOLD, other: NOT_FOUND },
      "of nobody": { owner: TOLD, admin: TOLD, member: TOLD, other: TOLD },
      "of a person, before the page has saved it": { owner: TOLD, admin: NOT_FOUND, member: NOT_FOUND, other: NOT_FOUND },
      "of nobody, before the page has saved it": { owner: NOT_FOUND, admin: TOLD, member: NOT_FOUND, other: NOT_FOUND },
      "that is not stored yet": { owner: TOLD, admin: TOLD, member: TOLD, other: TOLD },
    });
  });

  it("gives the same reply when the conversation has no such answer", async () => {
    signIn("u-owner");
    seen.stopAnswer.mockResolvedValue(false);
    expect(await stop()).toBe(NOT_FOUND);
    expect(seen.stopAnswer.mock.calls).toEqual([ASKED]);
  });

  it("asks for a sign-in, and for the name of the answer", async () => {
    expect(await stop()).toBe(NOBODY);
    signIn("u-owner");
    for (const body of [null, {}, { answer: "" }, { answer: 7 }, { answer: "x".repeat(201) }]) {
      expect(await stop({ body }), JSON.stringify(body)?.slice(0, 20)).toBe(NO_NAME);
    }
    expect(seen.stopAnswer).not.toHaveBeenCalled();
  });

  it("stops for the person in the window on a public site, in the organization of the token", async () => {
    seen.window = { claims: { userId: "u-owner", orgId: "org-1" } };
    expect(await stop({ window: true })).toBe(TOLD);
    expect(seen.door.mock.calls).toEqual([[{
      routePath: "/api/assistants/threads", requiredScopes: ["conversation.write"],
      auditAuthorized: "widget_conversation_write_authorized", auditRejected: "widget_conversation_write_rejected",
    }]]);
    seen.window = { claims: { userId: "u-owner", orgId: "org-2" } };
    expect(await stop({ window: true })).toBe(NOT_FOUND);
    seen.window = { claims: { userId: "u-other", orgId: "org-1" } };
    expect(await stop({ window: true })).toBe(NOT_FOUND);
    expect(seen.stopAnswer.mock.calls).toEqual([ASKED]);
  });

  it("never takes the cookie for a window whose token is not valid", async () => {
    signIn("u-owner");
    expect(await stop({ window: true })).toBe(NOBODY);
    expect(seen.stopAnswer).not.toHaveBeenCalled();
  });
});
