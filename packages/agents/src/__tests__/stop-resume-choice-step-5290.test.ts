/**
 * cinatra#5290 — the resume of a stopped run does not answer a paused choice step.
 *
 * A run stopped while it waited at a step that declares a choice still sits at
 * that step in its context. The former resume sent its fixed text
 * into that context, which would answer the step with no pick. The resume reads
 * the paused step the way every answer road does and, as the publish gate's
 * refusal on the same road, leaves the run stopped and sends nothing. A
 * run with no recorded pause cannot reopen one. Setup follows answer-marker-orchestrator-resume-5989.test.ts; the
 * flow and its step are made up.
 */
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
  readAgentRunsByParent: vi.fn(async (): Promise<{ status: string }[]> => []),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  transitionRunStatus: vi.fn(async () => undefined),
  setAgentRunTokenHash: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
vi.mock("../store", () => storeMock);
vi.mock("../orchestrator-execution", () => ({ cancelOrchestratorRun: vi.fn() }));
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
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ readLatestAgUiInterrupt: vi.fn(async () => null), publishAgUiEvent: vi.fn(), appendAgUiEvent: vi.fn(async () => undefined) }));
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

vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn(), assertResumeBindingCurrent: vi.fn() }));
vi.mock("../artifact-review-gate-store", () => ({ listReviewGatesForRun: vi.fn(async () => []) }));
vi.mock("@/lib/lifecycle/lifecycle-card-ref", () => ({ encodeLifecycleGateRef: vi.fn(() => "ref") }));
import { assertAgentRunDispatchAuthorized } from "../agent-run-serde";
import { listReviewGatesForRun } from "../artifact-review-gate-store";
import { readLatestDecisionForRun } from "../publish-decision-store";
import { humanGateMismatch, parkRunOnHumanGate } from "../human-gate-park";
import { appendAgUiEvent, readLatestAgUiInterrupt } from "@cinatra-ai/agent-ui-protocol/server";
import { createExternalA2AClient } from "@cinatra-ai/a2a";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID } from "../agent-builder-ids";
import { canResumeStoppedOrchestratorAction, resumeStoppedOrchestratorAction } from "../orchestrator-actions";

function useSteps(steps: unknown[]) {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1",
    packageName: "@example-org/made-up-agent",
    approvalPolicy: { steps },
  });
}

function choiceStep(stepNumber: number) {
  return {
    stepNumber,
    choiceGateNode: "pick-quills",
    choice: {
      rowsFrom: "quills",
      selection: "one",
      minSelected: 1,
      question: "Which quills?",
      submitLabel: "Continue",
      emptyText: "Nothing to pick yet.",
      errorText: "The list could not be read.",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  const row = { status: "stopped", executionAttemptId: null as string | null };
  storeMock.transitionRunStatus.mockImplementation((async (_id: string, _from: string, to: string, meta?: { beforeCommit?: () => Promise<void>; dispatch?: { attemptId?: string } }) => {
    await meta?.beforeCommit?.();
    row.status = to;
    if (meta?.dispatch?.attemptId) row.executionAttemptId = meta.dispatch.attemptId;
    return undefined;
  }) as never);
  storeMock.readAgentRunById.mockImplementation(async () => ({
    id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: row.status, a2aContextId: "ctx-1",
    a2aTaskId: "task-1", error: "stopped by operator", executionAttemptId: row.executionAttemptId,
  }));
  storeMock.readRunPauseSteps.mockResolvedValue(null);
  pause.gate = null;
  vi.mocked(readLatestAgUiInterrupt).mockResolvedValue(null);
  pause.answered = false;
});

describe("cinatra#5290 — the resume after a stop and a paused choice step", () => {
  it("refuses a run stopped at a step that asks for at least one pick, leaves it stopped and sends nothing", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = { values: { stepNumber: 2 } };
    const outcome = await resumeStoppedOrchestratorAction("run-1");
    expect(outcome.ok).toBe(false);
    expect(String((outcome as { error?: string }).error)).toBe(
      "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.",
    );
    expect(sendTask).not.toHaveBeenCalled();
    const moves = storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(1, 3));
    expect(moves).toEqual([]);
  });

  it("rechecks the choice under the claim and puts the run back if it appeared", async () => {
    useSteps([choiceStep(2), { stepNumber: 3 }]);
    pause.gate = { values: { stepNumber: 3 } };
    storeMock.transitionRunStatus.mockImplementationOnce((async () => {
      pause.gate = { values: { stepNumber: 2 } };
      const run = await storeMock.readAgentRunById();
      storeMock.readAgentRunById.mockResolvedValue({ ...run, status: "queued" });
    }) as never);
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({
      ok: false, error: "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.",
    });
    expect(storeMock.transitionRunStatus.mock.calls.map(c => (c as unknown[]).slice(1, 3))).toEqual([
      ["stopped", "queued"], ["queued", "stopped"],
    ]);
    expect(sendTask).not.toHaveBeenCalled();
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
  it.each([
    ["a question", true], ["b choice", false], ["b decision", false],
    ["c review", true], ["d parked", false], ["d declined", false],
    ["d missing review", false], ["e armed then stopped", false],
    ["f working", false], ["f already answered", false], ["g stopped child", false],
    ["unauthorized", false], ["outside scope", false],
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
    storeMock.readAgentRunsByParent.mockResolvedValue(kind === "g stopped child" ? [{ status: "stopped" }] : []);
    const run = await storeMock.readAgentRunById();
    if (kind === "e armed then stopped") {
      const { __LEGAL_TRANSITIONS__ } = await import("../run-status");
      expect(__LEGAL_TRANSITIONS__.has("armed->stopped")).toBe(true);
      Object.assign(run, { a2aContextId: null, a2aTaskId: null, startedAt: null });
    }
    if (kind === "unauthorized") run.runBy = "another-user";
    if (kind === "outside scope") {
      const denied = { code: "AGENT_TEMPLATE_SCOPE_DENIED" };
      vi.mocked(assertAgentRunDispatchAuthorized).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
    }
    if (kind === "d missing review") run.error = "No approved review came before this change outside Cinatra.";
    storeMock.readAgentRunById.mockResolvedValue(run);
    storeMock.transitionRunStatus.mockImplementation((async (_id: string, from: string, to: string, meta?: { beforeCommit?: () => Promise<void> }) => {
      expect(run.status).toBe(from);
      await meta?.beforeCommit?.();
      run.status = to;
    }) as never);

    const shown = await canResumeStoppedOrchestratorAction(run.id);
    expect(shown).toBe(allowed);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(appendAgUiEvent).not.toHaveBeenCalled();
    expect((await resumeStoppedOrchestratorAction(run.id)).ok).toBe(shown);
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
    expect(storeMock.setAgentRunTokenHash).not.toHaveBeenCalled();
    if (!allowed) {
      expect(run.status).toBe("stopped");
      expect(appendAgUiEvent).not.toHaveBeenCalled();
      expect(storeMock.transitionRunStatus.mock.calls.some(c => (c as unknown[])[2] === "running")).toBe(false);
      return;
    }
    expect(storeMock.transitionRunStatus.mock.calls.map(c => (c as unknown[]).slice(1, 3))).toEqual([
      ["stopped", "queued"], ["queued", "running"], ["running", "pending_approval"],
    ]);
    expect(run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1", a2aContextId: "ctx-1" });
    expect(appendAgUiEvent).toHaveBeenCalledTimes(1);
    expect(appendAgUiEvent).toHaveBeenLastCalledWith(run.id, expect.objectContaining({
      type: "INTERRUPT",
      ...(kind === "c review"
        ? { reviewTaskId: "wayflow-task-1#2", xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
            values: expect.objectContaining({ lifecycleCardRef: "ref", reviewTaskId: "wayflow-task-1#2" }) }
        : { reviewTaskId: question.reviewTaskId, schema: question.inputSchema, values: question.values, xRenderer: question.xRenderer }),
    }));
    if (kind === "c review") {
      expect(listReviewGatesForRun).toHaveBeenCalledWith(run.id);
      expect(reviews).toEqual(original);
    }
    expect(storeMock.transitionRunStatus).toHaveBeenLastCalledWith(
      run.id, "running", "pending_approval",
      { resumeReopen: { a2aTaskId: "task-1", executionAttemptId: expect.any(String) },
        pauseTaskId: "task-1", beforeCommit: expect.any(Function) }, expect.anything(),
    );
  });
});

describe("plain question eligibility", () => {
  it.each([
    ["wayflow-task-1", "question", true],
    ["wayflow-other", "question", false],
    ["wayflow-task-1", "", false],
  ] as const)("park and Resume agree for %s with renderer '%s'", async (reviewTaskId, xRenderer, allowed) => {
    useSteps([]);
    vi.mocked(listReviewGatesForRun).mockResolvedValue([]);
    vi.mocked(readLatestDecisionForRun).mockResolvedValue(null);
    storeMock.readAgentRunsByParent.mockResolvedValue([]);
    const key = "wayflow-task-1";
    const seen = { reviewTaskId, xRenderer, values: {}, schema: {} };
    const miss = humanGateMismatch(seen, key);
    expect(miss === null).toBe(allowed);
    const parked = await parkRunOnHumanGate({
      runId: "run-1", gateLabel: "question", alreadyParked: false, attempts: 1,
      buildArtifact: async () => ({ ...seen, reviewTaskId: key, xRenderer: "question" }),
      emitInterrupt: vi.fn(), readBackGate: async () => seen, parkRun: vi.fn(), failRun: vi.fn(),
    });
    expect(parked.outcome).toBe(allowed ? "parked" : "failed");
    if (parked.outcome === "failed") expect(parked.error).toContain(miss);
    vi.mocked(readLatestAgUiInterrupt).mockResolvedValue(seen);
    expect(await canResumeStoppedOrchestratorAction("run-1")).toBe(allowed);
    pause.gate = { ...seen, inputSchema: {} };
    vi.mocked(readLatestAgUiInterrupt).mockResolvedValue({ ...seen, reviewTaskId: key, xRenderer: "question" });
    expect(await canResumeStoppedOrchestratorAction("run-1")).toBe(allowed);
  });
});
