import { describe, it, expect, vi, beforeEach } from "vitest";

// Tenant-safety of the chat-thread reader of the classifier signal intake. It
// denies by default:
//   - a global row without owner and team -> null;
//   - an owner other than the actor, or an anchor other than the active org -> null;
//   - a chat that names a team the actor is not on in the active org -> null.
// The reader's rule is asked about the row whose messages are returned
// (cinatra#7807): the snapshot read is stood in for and runs the real rule.

const stored = vi.hoisted(() => ({ axes: vi.fn(), asked: vi.fn() }));
vi.mock("@/lib/assistant-thread-snapshot", () => ({
  readAssistantThreadSnapshot: async (
    id: string,
    reader: { actorUserId: string; activeOrgId?: string; admits: (thread: object) => boolean },
  ) => {
    stored.asked(id, reader.actorUserId, reader.activeOrgId);
    const axes = stored.axes();
    return axes && reader.admits(axes)
      ? { messages: [{ id: "m1", role: "user", content: "hello", createdAt: "2026-01-01T00:00:00.000Z" }] }
      : null;
  },
}));

// Every statement of the module's own finds nothing: the rows come from the read above.
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: () => [{ rows: [] }] }));

// Relative import bypasses the root vitest stub alias for `@/lib/database`.
import { readChatThreadForClassifier } from "../database";

const ACTOR = "user-actor-1";
const ORG = "org-x";
const TID = "thread-1";

const read = () => readChatThreadForClassifier({ threadId: TID, actorUserId: ACTOR, activeOrgId: ORG });
const row = (axes: { ownerUserId?: string; teamId?: string; orgId?: string; isActorOnTeamInActiveOrg?: boolean }) => ({
  ownerUserId: null,
  teamId: null,
  orgId: null,
  isActorTeamMember: false,
  isActorOnTeamInActiveOrg: false,
  ...axes,
});

describe("readChatThreadForClassifier tenant-safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["a row that does not exist", null],
    ["a global row without owner and team", row({ orgId: ORG })],
    ["another person's chat", row({ ownerUserId: "user-different", orgId: ORG })],
    ["an own chat of another org", row({ ownerUserId: ACTOR, orgId: "org-OTHER" })],
    ["an own chat without an org anchor", row({ ownerUserId: ACTOR })],
    ["a chat of a team the actor is not on", row({ teamId: "team-x" })],
    ["an own chat naming a team the actor is not on", row({ ownerUserId: ACTOR, orgId: ORG, teamId: "team-x" })],
  ])("returns null for %s", async (_what, axes) => {
    stored.axes.mockReturnValue(axes);
    expect(await read()).toBeNull();
    expect(stored.asked).toHaveBeenCalledWith(TID, ACTOR, ORG);
  });

  it.each([
    ["an own chat of the active org", row({ ownerUserId: ACTOR, orgId: ORG })],
    ["a chat of the actor's team", row({ teamId: "team-x", isActorOnTeamInActiveOrg: true })],
  ])("gives the stripped messages of %s", async (_what, axes) => {
    stored.axes.mockReturnValue(axes);
    expect(await read()).toEqual({ threadId: TID, messages: [{ role: "user", content: "hello" }] });
  });
});
