/** cinatra#7462 — only the person's answer after reopening is marked and sent. */
import { describe, it, expect, vi, beforeEach } from "vitest";

import { CINATRA_ANSWER_MESSAGE_KEY, CINATRA_RUN_TOKEN_MESSAGE_KEY } from "@/lib/agent-run-token";

const session = vi.hoisted(() => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-a" } }) as unknown),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(async () => "member" as string | undefined),
}));
vi.mock("@/lib/auth-session", () => session);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readRunPauseSteps: vi.fn(async () => null),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(async () => undefined),
  resumeStoppedRun: vi.fn(async () => true),
  // The real carrier records the minted credential's hash here.
  setAgentRunTokenHash: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn(), isResumeBindingCurrent: vi.fn(async () => true) }));
vi.mock("../run-pause-claim", async orig => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  hasHitlPromptForStep: async () => false,
  readDurableHitlGateForContinue: async () => ({ reviewTaskId: "wayflow-task-1", inputSchema: {}, values: {}, xRenderer: "question" }),
  captureHitlPromptForContinue: async () => "captured",
}));
vi.mock("../execution", () => ({ handleResumedLegTaskState: vi.fn() }));
vi.mock("../db", () => ({
  db: { execute: async () => ({ rows: [{ archivedAt: null }] }), select: () => ({ from: () => ({ where: async () => [] }) }) },
}));
vi.mock("../store", () => storeMock);
vi.mock("../orchestrator-execution", () => ({ cancelOrchestratorRun: vi.fn() }));
// The carrier's two reads of the run's template and repair: neither applies to this run.
vi.mock("../regenerate-segment", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  refuseRegenerateSegmentResume: async () => undefined,
}));
vi.mock("../step-snapshots", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readSnapshotNodesMetadataForRun: async () => ({}),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
}));
vi.mock("../run-transition", () => ({ resumeStoppedRun: storeMock.resumeStoppedRun }));
vi.mock("../waiting-conversation-store", () => ({ hasWaitingConversation: vi.fn(async () => true) }));
const sendTask = vi.hoisted(() => vi.fn(async () => ({ id: "task-2", status: { state: "working" } })));
vi.mock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: vi.fn(async () => ({ sendTask })) }));
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: vi.fn(async () => null),
  readOpenDecisionForRun: vi.fn(async () => null),
  insertParkedDecision: vi.fn(),
  decide: vi.fn(),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
  readUnusedReleasedDecisionId: async () => released.decisionId,
}));
// cinatra#6042: the released decision the real carrier reads for the run.
const released = vi.hoisted(() => ({ decisionId: null as string | null }));

import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";

import { resumeWayflowUnderPauseClaim } from "../run-resume-under-claim";
import { handleResumedLegTaskState } from "../execution";
import { refusedAnswerReason } from "@/lib/agent-run-token";

async function reopenAndAnswer() {
  expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
  expect(sendTask).not.toHaveBeenCalled();
  expect(storeMock.setAgentRunTokenHash).not.toHaveBeenCalled();
  const run = await storeMock.readAgentRunById();
  expect(run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1", a2aContextId: "ctx-1" });
  await resumeWayflowUnderPauseClaim({
    run, client: { sendTask } as never, resumeText: "blue",
    prompt: { agentId: "@example/made-up-agent", message: "blue", submittedValues: null },
    authority: { orgId: run.orgId } as never, readRun: storeMock.readAgentRunById,
  });
  expect(sendTask).toHaveBeenCalledWith(expect.objectContaining({
    message: expect.objectContaining({ contextId: "ctx-1", parts: [{ kind: "text", text: "blue" }] }),
  }));
}

describe("cinatra#5989 — the answer following Resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const row = { status: "stopped", executionAttemptId: "attempt-1" };
    storeMock.resumeStoppedRun.mockImplementation(async () => {
      row.status = "pending_approval";
      row.executionAttemptId = crypto.randomUUID();
      return true;
    });
    storeMock.readAgentRunById.mockImplementation(async () => ({
      id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: row.status, a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 1,
      error: "stopped by operator", executionAttemptId: row.executionAttemptId,
    }));
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@example/made-up-agent" });
  });

  it("sends nothing when the waiting conversation is gone", async () => {
    const { hasWaitingConversation } = await import("../waiting-conversation-store");
    vi.mocked(hasWaitingConversation).mockResolvedValueOnce(false);
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "no-context" });
    expect(storeMock.resumeStoppedRun).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("marks its message, beside the run token the real carrier minted", async () => {
    await reopenAndAnswer();
    expect(sendTask).toHaveBeenCalledTimes(1);
    const request = (sendTask.mock.calls[0] as unknown[])[0] as { message: { metadata?: Record<string, unknown> } };
    expect(request.message.metadata?.[CINATRA_ANSWER_MESSAGE_KEY]).toBe(true);
    expect(typeof request.message.metadata?.[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });

  it("cinatra#6042: names the run's released decision, and none once a publishing call was started under it", async () => {
    const { CINATRA_PUBLISH_DECISION_MESSAGE_KEY } = await import("@/lib/agent-run-token");
    const named = async () => {
      vi.clearAllMocks();
      storeMock.readAgentRunById.mockResolvedValueOnce({ id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a",
        status: "stopped", a2aContextId: "ctx-1", a2aTaskId: "task-1", error: "stopped by operator", executionAttemptId: "attempt-1" });
      await reopenAndAnswer();
      const request = (sendTask.mock.calls[0] as unknown[])[0] as { message: { metadata?: Record<string, unknown> } };
      return request.message.metadata?.[CINATRA_PUBLISH_DECISION_MESSAGE_KEY];
    };
    released.decisionId = "decision-2";
    expect(await named()).toBe("decision-2");
    // The run was stopped again while its publishing call ran: the store names none (publish-decision-store.test.ts).
    released.decisionId = null;
    expect(await named()).toBeUndefined();
  });

  // red-first-expect: to deeply equal
  it.each([
    ["no conversation", "conversation_unknown", "The agent was restarted while this run was waiting. Start the run again."],
    ["the flow was changed", "flow_changed", "The agent was changed while this run was waiting. Start the run again."],
  ])("the handler receives the refused human answer (%s) with its plain reason", async (_case, code, reason) => {
    sendTask.mockResolvedValueOnce({
      id: "task-2", kind: "task", status: { state: "failed" },
      history: [
        { role: "user", parts: [{ kind: "text", text: "blue" }] },
        { role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: code } }] },
      ],
    } as never);
    await reopenAndAnswer();
    const [leg] = vi.mocked(handleResumedLegTaskState).mock.calls[0]!;
    expect(leg.fromStatus).toBe("running");
    expect(refusedAnswerReason(leg.task.history as never)).toBe(reason);
  });
});
