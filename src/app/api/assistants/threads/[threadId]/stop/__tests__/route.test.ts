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
  hold: vi.fn(),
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
vi.mock("@/lib/assistant-waiting-store", () => ({ holdAfterStop: (input: unknown) => seen.hold(input) }));
vi.mock("@/lib/widget-conversation-door", () => ({
  isWidgetBranchRequest: (request: Request) => request.headers.has("X-Cinatra-Widget-User-Token"),
  authenticateWidgetConversationRequest: async (_request: Request, grant: unknown) => {
    seen.door(grant);
    return seen.window;
  },
}));

// Loaded here, so a missing route is a failed test and not a file that does not load.
const { POST } = (await import("../route").catch(() => ({}))) as typeof import("../route");

async function stop(options: { body?: unknown; window?: boolean } = {}): Promise<number> {
  expect(POST, "the route exists").toBeTypeOf("function");
  const response = await POST(
    new Request("https://app.test/api/assistants/threads/t-1/stop", {
      method: "POST",
      headers: options.window ? { "X-Cinatra-Widget-User-Token": "cwu_x" } : {},
      body: JSON.stringify("body" in options ? options.body : { answer: "m-2" }),
    }),
    { params: Promise.resolve({ threadId: "t-1" }) },
  );
  return response.status;
}
const signIn = (id: string) => { seen.session = { user: { id } }; };

describe("POST /api/assistants/threads/[threadId]/stop", () => {
  beforeEach(() => {
    Object.assign(seen, {
      session: null, admin: false, window: null,
      owner: { ownerUserId: "u-owner", teamId: null }, row: { orgId: "org-1", ownerUserId: "u-owner" },
    });
    seen.stopAnswer.mockReset().mockResolvedValue(true);
    seen.hold.mockReset().mockResolvedValue(undefined);
    seen.door.mockReset();
  });

  it("stops for the owner, for a platform administrator and for a member of the team", async () => {
    signIn("u-owner");
    expect(await stop()).toBe(204);
    signIn("u-admin");
    seen.admin = true;
    expect(await stop()).toBe(204);
    seen.admin = false;
    seen.owner = { ownerUserId: null, teamId: "team-1" };
    signIn("u-member");
    expect(await stop()).toBe(204);
    expect(seen.stopAnswer.mock.calls).toEqual(Array(3).fill([{ threadId: "t-1", answer: "m-2" }]));
  });

  it("gives everybody else the reply for an answer that is not there, and does not look for it", async () => {
    signIn("u-other");
    expect(await stop()).toBe(404);
    seen.owner = { ownerUserId: null, teamId: "team-1" };
    expect(await stop()).toBe(404);
    seen.owner = null; // Stored, but not yet by the page.
    expect(await stop()).toBe(404);
    expect(seen.stopAnswer).not.toHaveBeenCalled();

    signIn("u-owner");
    seen.stopAnswer.mockResolvedValue(false);
    expect(await stop()).toBe(404);
  });

  it("keeps the messages that wait behind that answer, and only when it stopped one", async () => {
    signIn("u-owner");
    seen.hold.mockImplementation(async () => { expect(seen.stopAnswer).toHaveBeenCalledTimes(1); });
    expect(await stop()).toBe(204);
    expect(seen.hold.mock.calls).toEqual([[{ threadId: "t-1", answer: "m-2" }]]);
    seen.stopAnswer.mockResolvedValue(false);
    expect(await stop()).toBe(404);
    signIn("u-other");
    expect(await stop()).toBe(404);
    expect(seen.hold).toHaveBeenCalledTimes(1);
    // The page asks again after an error of the server.
    signIn("u-owner");
    seen.stopAnswer.mockResolvedValue(true);
    seen.hold.mockRejectedValue(new Error("the database is away"));
    await expect(stop()).rejects.toThrow("the database is away");
  });

  it("asks for a sign-in, and for the name of the answer", async () => {
    expect(await stop()).toBe(401);
    signIn("u-owner");
    for (const body of [null, {}, { answer: "" }, { answer: 7 }, { answer: "x".repeat(201) }]) {
      expect(await stop({ body }), JSON.stringify(body)?.slice(0, 20)).toBe(400);
    }
    expect(seen.stopAnswer).not.toHaveBeenCalled();
  });

  it("stops for the person in the window on a public site, in the organization of the token", async () => {
    seen.window = { claims: { userId: "u-owner", orgId: "org-1" } };
    expect(await stop({ window: true })).toBe(204);
    expect(seen.door).toHaveBeenCalledWith(expect.objectContaining({ requiredScopes: ["conversation.write"] }));
    seen.window = { claims: { userId: "u-owner", orgId: "org-2" } };
    expect(await stop({ window: true })).toBe(404);
    seen.window = { claims: { userId: "u-other", orgId: "org-1" } };
    expect(await stop({ window: true })).toBe(404);
    expect(seen.stopAnswer).toHaveBeenCalledTimes(1);
  });

  it("never takes the cookie for a window whose token is not valid", async () => {
    signIn("u-owner");
    expect(await stop({ window: true })).toBe(401);
    expect(seen.stopAnswer).not.toHaveBeenCalled();
  });
});
