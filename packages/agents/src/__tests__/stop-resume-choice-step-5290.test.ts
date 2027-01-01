/** Stop at a choice leaves the run stopped, even if the choice was optional. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const session = vi.hoisted(() => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-a" } }) as unknown),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(async () => "member" as string | undefined),
}));
vi.mock("@/lib/auth-session", () => session);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  childStatuses: vi.fn(async (): Promise<{ status: string }[]> => []),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  transitionRunStatus: vi.fn(async () => undefined),
  resumeStoppedRun: vi.fn(async () => true),
  setAgentRunTokenHash: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
vi.mock("../db", () => ({
  db: { execute: async () => ({ rows: [{ archivedAt: null }] }), select: () => ({ from: () => ({ where: storeMock.childStatuses }) }) },
}));
vi.mock("../store", () => storeMock);
vi.mock("../orchestrator-execution", () => ({ cancelOrchestratorRun: vi.fn() }));
vi.mock("../regenerate-segment", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  refuseRegenerateSegmentResume: vi.fn(async () => undefined),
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
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveWayflowGateNodeClaim: vi.fn(async () => null),
}));
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: vi.fn(async () => null),
  readOpenDecisionForRun: vi.fn(async () => null),
  insertParkedDecision: vi.fn(),
  decide: vi.fn(),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
  readUnusedReleasedDecisionId: async () => null,
}));
/** The gate the run's paused task recorded, or none. */
const pause = vi.hoisted(() => ({ gate: null as { values: Record<string, unknown>; inputSchema?: Record<string, unknown> } | null, answered: false }));
vi.mock("../agent-run-hitl-prompts", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readDurableHitlGateForContinue: async () => pause.gate && ({
    reviewTaskId: "wayflow-task-1", xRenderer: "question", inputSchema: {}, ...pause.gate,
  }),
  hasHitlPromptForStep: async () => pause.answered,
}));

vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn(), isResumeBindingCurrent: vi.fn(async () => true) }));
vi.mock("../artifact-review-gate-store", () => ({ listReviewGatesForRun: vi.fn(async () => []) }));
vi.mock("@/lib/lifecycle/lifecycle-card-ref", () => ({ encodeLifecycleGateRef: vi.fn(() => crypto.randomUUID()) }));
import { assertAgentRunDispatchAuthorized } from "../agent-run-serde";
import { listReviewGatesForRun } from "../artifact-review-gate-store";
import { readLatestDecisionForRun } from "../publish-decision-store";
import { createExternalA2AClient } from "@cinatra-ai/a2a";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID } from "../agent-builder-ids";
import { canResumeStoppedOrchestratorAction, resumeStoppedOrchestratorAction } from "../orchestrator-actions";

function useSteps(steps: unknown[]) {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1",
    packageName: "@example/made-up-agent",
    approvalPolicy: { steps },
  });
}

function choiceStep(stepNumber: number, minSelected = 1) {
  return {
    stepNumber,
    choiceGateNode: "pick-quills",
    choice: {
      rowsFrom: "quills",
      selection: "one",
      minSelected,
      question: "Which quills?",
      submitLabel: "Continue",
      emptyText: "Nothing to pick yet.",
      errorText: "The list could not be read.",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  storeMock.readAgentRunById.mockImplementation(async () => ({
    id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: "stopped", a2aContextId: "ctx-1",
    a2aTaskId: "task-1", error: "stopped by operator", executionAttemptId: "attempt-1",
  }));
  storeMock.readRunPauseSteps.mockResolvedValue(null);
  pause.gate = null;
  pause.answered = false;
});

describe("cinatra#5290 — the resume after a stop and a paused choice step", () => {
  it.each([0, 1])("refuses a declared choice with minSelected %i and sends nothing", async minSelected => {
    useSteps([choiceStep(2, minSelected)]);
    pause.gate = { values: { stepNumber: 2 } };
    const outcome = await resumeStoppedOrchestratorAction("run-1");
    expect(outcome.ok).toBe(false);
    expect(String((outcome as { error?: string }).error)).toBe(
      "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.",
    );
    expect(sendTask).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(storeMock.resumeStoppedRun).not.toHaveBeenCalled();
  });

  it("refuses a run stopped after its choice step was answered (its last task is still the answered gate's)", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = { values: { stepNumber: 2 } };
    pause.answered = true;
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "no-context" });
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("resumes a run stopped at a step that declares no choice", async () => {
    useSteps([choiceStep(2), { stepNumber: 3 }]);
    pause.gate = { values: { stepNumber: 3 } };
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("refuses a run whose task recorded no pause", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = null;
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "no-context" });
    expect(sendTask).not.toHaveBeenCalled();
  });
});

describe("7462 stopped flow eligibility", () => {
  // red-first-expect: canResumeStoppedOrchestratorAction is not a function
  it.each([
    ["a question", true], ["b choice", false], ["b decision", false],
    ["c review", true], ["d parked", false], ["d declined", false],
    ["d missing review", false], ["e armed then stopped", false],
    ["f working", false], ["f already answered", false], ["g stopped child", false],
    ["unauthorized", false], ["outside scope", false], ["regenerate segment", false],
  ] as const)("%s — button and action agree", async (kind, allowed) => {
    const question = {
      runId: "run-1", reviewTaskId: "wayflow-task-1", xRenderer: "question",
      inputSchema: { type: "object", title: "Which colour?" }, values: { stepNumber: 2 },
    };
    const reviews = [
      { reviewTaskId: "wayflow-task-1", status: "resolved", disposition: "approved" },
      { reviewTaskId: "wayflow-task-1#2", status: "pending", pinnedTargets: [{ representationRevisionId: "rev-2" }] },
    ];
    const original = structuredClone(reviews);
    useSteps(kind === "b choice" ? [choiceStep(2)] : []);
    pause.gate = kind === "f working" || kind === "c review" ? null : question;
    pause.answered = kind === "f already answered";
    if (kind === "b decision") {
      const schema = { type: "object", properties: { verdict: { type: "string", "x-required": true,
        oneOf: [{ const: "yes", title: "Yes" }, { const: "no", title: "No" }] } } };
      useSteps([{ stepNumber: 2, schema }]);
      pause.gate = { ...question, inputSchema: schema };
    }
    vi.mocked(listReviewGatesForRun).mockResolvedValue(kind === "c review" ? reviews as never : []);
    vi.mocked(readLatestDecisionForRun).mockResolvedValue(
      kind === "d parked" || kind === "d declined" ? { status: kind.slice(2) } as never : null);
    storeMock.childStatuses.mockResolvedValue(kind === "g stopped child" ? [{ status: "stopped" }] : []);
    const run = await storeMock.readAgentRunById();
    if (kind === "e armed then stopped") {
      const { __LEGAL_TRANSITIONS__ } = await import("../run-status");
      expect(__LEGAL_TRANSITIONS__.has("armed->stopped")).toBe(true);
      Object.assign(run, { executionAttemptId: null, startedAt: null });
    }
    if (kind === "unauthorized") run.runBy = "another-user";
    if (kind === "regenerate segment") {
      const { refuseRegenerateSegmentResume } = await import("../regenerate-segment");
      const error = new Error("Cannot resume this segment");
      vi.mocked(refuseRegenerateSegmentResume).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    }
    if (kind === "outside scope") {
      const denied = { code: "AGENT_TEMPLATE_SCOPE_DENIED" };
      vi.mocked(assertAgentRunDispatchAuthorized).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
    }
    if (kind === "d missing review") run.error = "No approved review came before this change outside Cinatra.";
    storeMock.readAgentRunById.mockResolvedValue(run);
    const shown = await canResumeStoppedOrchestratorAction(run.id);
    expect(shown).toBe(allowed);
    expect(storeMock.resumeStoppedRun).not.toHaveBeenCalled();
    expect((await resumeStoppedOrchestratorAction(run.id)).ok).toBe(shown);
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
    expect(storeMock.setAgentRunTokenHash).not.toHaveBeenCalled();
    expect(storeMock.resumeStoppedRun).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) return;
    const [, gate, , actor, readQuestion] = storeMock.resumeStoppedRun.mock.calls[0]! as unknown as
      Parameters<typeof import("../run-transition").resumeStoppedRun>;
    expect(gate).toEqual({ a2aTaskId: "task-1", executionAttemptId: "attempt-1" });
    expect(actor).toBe("user-a");
    const tx = { select: () => ({ from: () => ({ where: () => ({ for: storeMock.childStatuses }) }) }) };
    expect(await readQuestion(tx as never)).toMatchObject(kind === "c review"
      ? { reviewTaskId: "wayflow-task-1#2", xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
          values: { lifecycleCardRef: expect.any(String), reviewTaskId: "wayflow-task-1#2" } }
      : { reviewTaskId: question.reviewTaskId, schema: question.inputSchema, values: question.values, xRenderer: question.xRenderer });
    expect(reviews).toEqual(original);
    const { hasWaitingConversation } = await import("../waiting-conversation-store");
    vi.mocked(hasWaitingConversation).mockResolvedValueOnce(false);
    expect(await readQuestion(tx as never)).toBeNull();
  });
});
