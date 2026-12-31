import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Route-handler regression test for GET /api/assistants/threads/[threadId]
// (cinatra#1218). The stored thread is mocked; the REAL pure decision (evaluateChatThreadAccess) runs, so these cases exercise
// the actual tenant matrix through the assistants surface exactly as the legacy
// GET /api/chat/thread/[threadId] does. A missing row OR a denial must both
// surface as 404 (existence not disclosed across tenants).
// ---------------------------------------------------------------------------

const getAuthSession = vi.fn();
const isPlatformAdmin = vi.fn();
const storedThread = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: () => getAuthSession(),
  isPlatformAdmin: (s: unknown) => isPlatformAdmin(s),
}));
vi.mock("@/lib/assistant-thread-store", () => ({ getAssistantThread: () => null }));
// The read asks the reader's rule about the row it reads (cinatra#7807); a
// pre-cutover (content-less) thread reads as null → 404.
vi.mock("@/lib/assistant-thread-snapshot", () => ({
  readAssistantThreadSnapshot: async (id: string, reader: { actorUserId: string; admits: (thread: object) => boolean }) => {
    const thread = storedThread(id, reader?.actorUserId);
    return thread && reader.admits({ orgId: null, ...thread }) ? thread.payload : null;
  },
}));

import { GET } from "../route";

function ctx(threadId: string) {
  return { params: Promise.resolve({ threadId }) };
}
function req() {
  return new Request("https://app.test/api/assistants/threads/t1");
}

describe("GET /api/assistants/threads/[threadId]", () => {
  beforeEach(() => {
    isPlatformAdmin.mockReturnValue(false);
    getAuthSession.mockResolvedValue({ user: { id: "user-self" } });
  });
  afterEach(() => vi.clearAllMocks());

  it("401s with no session and never queries", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(401);
    expect(storedThread).not.toHaveBeenCalled();
  });

  it("forwards the caller identity to the store", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1" }, ownerUserId: "user-self", teamId: null, isActorTeamMember: false,
    });
    await GET(req(), ctx("t1"));
    expect(storedThread).toHaveBeenCalledWith("t1", "user-self");
  });

  it("404s when the row does not exist", async () => {
    storedThread.mockReturnValue(null);
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(404);
  });

  it("returns the owner's own thread (200)", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1", title: "mine" }, ownerUserId: "user-self", teamId: null, isActorTeamMember: false,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id: "t1", title: "mine" });
  });

  it("404s a thread owned by another user (cross-user IDOR, real matrix)", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1", secret: "theirs" }, ownerUserId: "user-other", teamId: null, isActorTeamMember: false,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(404);
  });

  it("returns a team thread to a member of the team's org (200)", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1", teamId: "team-1" }, ownerUserId: null, teamId: "team-1", isActorTeamMember: true,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(200);
  });

  it("404s a team thread for a non-member of the team's org", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1", teamId: "team-1" }, ownerUserId: null, teamId: "team-1", isActorTeamMember: false,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(404);
  });

  it("returns a legacy unowned thread to any authenticated caller (200)", async () => {
    storedThread.mockReturnValue({
      payload: { id: "t1" }, ownerUserId: null, teamId: null, isActorTeamMember: false,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(200);
  });

  it("404s another user's personal thread for a platform admin", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "admin-1" } });
    isPlatformAdmin.mockReturnValue(true);
    storedThread.mockReturnValue({
      payload: { id: "t1" }, ownerUserId: "user-other", teamId: null, isActorTeamMember: false,
    });
    const res = await GET(req(), ctx("t1"));
    expect(res.status).toBe(404);
  });
});
