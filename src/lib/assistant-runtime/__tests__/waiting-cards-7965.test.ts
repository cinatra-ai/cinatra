// cinatra#7965: who may answer an open card, and what happens when nobody knows. Which rows
// are an open card is asked in `src/lib/__tests__/waiting-cards-7965.integration.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuthzError } from "@/lib/authz/errors";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
const enforceReviewRunAccess = vi.hoisted(() => vi.fn());
const enforcePublishDecisionAccess = vi.hoisted(() => vi.fn());
const resolveBoundTurnActor = vi.hoisted(() => vi.fn());
const resolveProposalForReader = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({ enforceReviewRunAccess }));
// By its file: the name in the package is new.
vi.mock("../../../../packages/agents/src/publish-decision-actions", () => ({ enforcePublishDecisionAccess }));
vi.mock("@cinatra-ai/agents/trigger-schedule-proposal-service", () => ({ resolveProposalForReader }));
vi.mock("@/lib/lifecycle/bound-turn-actor", () => ({ resolveBoundTurnActor }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: async () => [] }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { cardWaitsFor, cardsFromBefore, stillWaits } = (await import("@/lib/assistant-runtime/waiting-cards")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/waiting-cards");

const person = { userId: "u-1", orgId: "org-1" };
const messages = [{ id: "a-1", role: "assistant", parts: [{ kind: "tool_call", id: "c", name: "agent_run", runId: "run-1" }] }];
const proposal = [{ id: "a-1", role: "assistant", dataParts: [{ viewType: "trigger_schedule_proposal", ref: "proposal.of-a-schedule" }] }];
const rows = (...kinds: string[]) =>
  runPostgresQueriesAsync.mockResolvedValue([{ rows: kinds.map((kind) => ({ name: `${kind}:1`, of: `run-of-${kind}`, kind, before: false })) }]);
const card = (known: string[] = [], shown: Record<string, unknown>[] = messages) => {
  expect(cardWaitsFor, "the server knows the open cards").toBeTypeOf("function");
  return cardWaitsFor({ ...person, threadId: "t-1", messages: shown, known });
};
const waits = async (...of: Parameters<typeof card>) => (await card(...of)) !== null;
/** Which right on which run was asked. */
const asked = () => enforceReviewRunAccess.mock.calls.map(([runId, , right]) => `${right} ${runId}`);

describe("the person and an open card", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBoundTurnActor.mockResolvedValue({ actor: { userId: "u-1" }, orgId: "org-1", roleHints: { orgRole: "member" } });
    enforceReviewRunAccess.mockResolvedValue({ ok: true });
    enforcePublishDecisionAccess.mockResolvedValue({});
    runPostgresQueriesAsync.mockResolvedValue([{ rows: [] }]);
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

  it("asks the rule of the publish card itself, as this person at the button", async () => {
    rows("publish");
    resolveBoundTurnActor.mockResolvedValue({ actor: { userId: "u-1", source: "agent" }, orgId: "org-1", roleHints: { orgRole: "member" } });
    expect(await waits()).toBe(true);
    expect(enforcePublishDecisionAccess).toHaveBeenCalledWith({
      runId: "run-of-publish", actorContext: { userId: "u-1", source: "route" }, roleHints: { orgRole: "member" },
    });
    enforcePublishDecisionAccess.mockRejectedValue(new AuthzError({ statusCode: 403, reason: "forbidden", message: "No." }));
    expect(await waits()).toBe(false);
    expect(asked()).toEqual([]);
  });

  it.each([["org-1 u-1", true], ["org-1 u-2", false], ["org-2 u-1", false]])("a tool of %s waits for this person: %s", async (of, holds) => {
    runPostgresQueriesAsync.mockResolvedValue([{ rows: [{ name: "tool:1", of, kind: "tool", before: false }] }]);
    expect(await waits()).toBe(holds);
    expect(await waits(["tool:1"])).toBe(false);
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
    ["the run whose question it is", () => rows("publish") && enforcePublishDecisionAccess.mockRejectedValue(new Error("no reply"))],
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

  it("asks for the same proposal again, for this person", async () => {
    resolveProposalForReader.mockResolvedValue({ phase: "proposal", canConfirm: true });
    const found = await card([], proposal);
    expect(stillWaits, "the server can ask for one card").toBeTypeOf("function");
    expect(await stillWaits(found!, person)).toBe(true);
    expect(resolveProposalForReader).toHaveBeenLastCalledWith("proposal.of-a-schedule", expect.objectContaining(person));
    resolveProposalForReader.mockResolvedValue({ phase: "settled" });
    expect(await stillWaits(found!, person)).toBe(false);
  });

  it("looks for the agents that an assistant shows, and not for those that a person names", async () => {
    await waits([], [{ id: "q-1", role: "user", parts: messages[0]!.parts }]);
    await waits();
    expect(runPostgresQueriesAsync.mock.calls.map(([{ queries }]) => queries[0].values[2])).toEqual([[], ["run-1"]]);
  });
});
