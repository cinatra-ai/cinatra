// cinatra#7965: who may answer an open card, and what happens when nobody knows. Which rows
// are an open card is asked in `src/lib/__tests__/waiting-cards-7965.integration.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
const enforceReviewRunAccess = vi.hoisted(() => vi.fn());
const resolveBoundTurnActor = vi.hoisted(() => vi.fn());
const resolveProposalForReader = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({ enforceReviewRunAccess }));
vi.mock("@cinatra-ai/agents/trigger-schedule-proposal-service", () => ({ resolveProposalForReader }));
vi.mock("@/lib/lifecycle/bound-turn-actor", () => ({ resolveBoundTurnActor }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: async () => [] }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { cardWaitsFor, cardsFromBefore } = (await import("@/lib/assistant-runtime/waiting-cards")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/waiting-cards");

const person = { userId: "u-1", orgId: "org-1" };
const messages = [{ id: "a-1", role: "assistant", parts: [{ kind: "tool_call", id: "c", name: "agent_run", runId: "run-1" }] }];
const proposal = [{ id: "a-1", role: "assistant", dataParts: [{ viewType: "trigger_schedule_proposal", ref: "proposal.of-a-schedule" }] }];
const rows = (...kinds: string[]) =>
  runPostgresQueriesAsync.mockResolvedValue([{ rows: kinds.map((kind) => ({ name: `${kind}:1`, runId: `run-of-${kind}`, kind, before: false })) }]);
const waits = (known: string[] = [], shown: Record<string, unknown>[] = messages) => {
  expect(cardWaitsFor, "the server knows the open cards").toBeTypeOf("function");
  return cardWaitsFor({ ...person, threadId: "t-1", messages: shown, known });
};
/** Which right on which run was asked. */
const asked = () => enforceReviewRunAccess.mock.calls.map(([runId, , right]) => `${right} ${runId}`);

describe("the person and an open card", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBoundTurnActor.mockResolvedValue({ actor: { userId: "u-1" }, orgId: "org-1", roleHints: { orgRole: "member" } });
    enforceReviewRunAccess.mockResolvedValue({ ok: true });
  });

  it.each([
    ["question", ["execute run-of-question", "approveHitl run-of-question"]],
    ["start", ["execute run-of-start"]],
    ["review", ["approveHitl run-of-review"]],
  ])("a %s waits for who has the rights of its button, as this person", async (kind, rights) => {
    rows(kind);
    expect(await waits()).toBe(true);
    expect(asked()).toEqual(rights);
    expect(resolveBoundTurnActor).toHaveBeenCalledWith(expect.objectContaining(person));
    expect(enforceReviewRunAccess).toHaveBeenCalledWith(expect.any(String), { userId: "u-1" }, expect.any(String), { orgRole: "member" });
    enforceReviewRunAccess.mockResolvedValue({ ok: false, status: 403 });
    expect(await waits()).toBe(false);
  });

  it("needs both rights for a question", async () => {
    rows("question");
    enforceReviewRunAccess.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, status: 403 });
    expect(await waits()).toBe(false);
  });

  it("looks at the next card when one is known, or for somebody else", async () => {
    rows("review", "question", "start");
    enforceReviewRunAccess.mockImplementation(async (runId: string) => ({ ok: runId === "run-of-start" }));
    expect(await waits(["review:1"])).toBe(true);
    expect(await waits(["review:1", "start:1"])).toBe(false);
    expect(asked()).not.toContain("approveHitl run-of-review");
  });

  it.each([
    ["the cards", () => runPostgresQueriesAsync.mockRejectedValue(new Error("no reply"))],
    ["the person", () => resolveBoundTurnActor.mockResolvedValue(null)],
    ["the run", () => enforceReviewRunAccess.mockRejectedValue(new Error("no reply"))],
  ])("does not say that no card waits when %s cannot be read", async (_what, given) => {
    rows("start");
    given();
    await expect(waits()).rejects.toThrow();
  });

  it("holds for a proposal of a schedule only when this person can confirm it", async () => {
    resolveProposalForReader.mockResolvedValue({ phase: "proposal", canConfirm: true });
    expect(await waits([], proposal)).toBe(true);
    expect(resolveProposalForReader).toHaveBeenCalledWith("proposal.of-a-schedule", expect.objectContaining(person));
    const [name] = await cardsFromBefore({ threadId: "t-1", messages: proposal, behind: null });
    expect(name).not.toContain("proposal");
    expect(await waits([name!], proposal)).toBe(false);
    for (const other of [{ phase: "proposal", canConfirm: false }, { phase: "settled" }, { phase: "expired", canConfirm: true }, { phase: "absent" }]) {
      resolveProposalForReader.mockResolvedValue(other);
      expect(await waits([], proposal), other.phase).toBe(false);
    }
    resolveProposalForReader.mockRejectedValue(new Error("no reply"));
    await expect(waits([], proposal)).rejects.toThrow("no reply");
  });

  it("asks nothing of the database when no message shows a card", async () => {
    expect(await waits([], [{ id: "q-1", role: "user", parts: messages[0]!.parts }, { id: "a-2", role: "assistant", content: "Hi" }])).toBe(false);
    expect(runPostgresQueriesAsync).not.toHaveBeenCalled();
  });
});
