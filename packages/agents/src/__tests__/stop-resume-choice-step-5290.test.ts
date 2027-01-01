/**
 * cinatra#5290 — the resume of a stopped run does not answer a paused choice step.
 *
 * A run stopped while it waited at a step that declares a choice still sits at
 * that step in its context, and the resume after a stop sends its fixed text
 * into that context, which would answer the step with no pick. The resume reads
 * the paused step the way every answer road does and, as the publish gate's
 * refusal on the same road, puts the run back to stopped and sends nothing. A
 * run stopped at a step with no choice, or not at a recorded pause, is resumed
 * as before. Setup follows answer-marker-orchestrator-resume-5989.test.ts; the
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
  readAgentRunsByParent: vi.fn(async () => []),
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
// The handling of the runtime's answer: resume-ends-after-review-6469.integration.test.ts.
vi.mock("../execution", () => ({ handleWayflowTaskState: vi.fn(async () => undefined) }));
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
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ publishAgUiEvent: vi.fn(async () => undefined) }));
const sendTask = vi.hoisted(() => vi.fn(async () => ({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } })));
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
const pause = vi.hoisted(() => ({ gate: null as { values: Record<string, unknown> } | null, answered: false }));
vi.mock("../agent-run-hitl-prompts", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readDurableHitlGateForContinue: async () => pause.gate,
  hasHitlPromptForStep: async () => pause.answered,
}));

import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";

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
  storeMock.transitionRunStatus.mockImplementation((async (_id: string, _from: string, to: string, meta?: { dispatch?: { attemptId?: string } }) => {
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
  pause.answered = false;
});

describe("cinatra#5290 — the resume after a stop and a paused choice step", () => {
  it("refuses a run stopped at a step that asks for at least one pick, puts it back to stopped and sends nothing", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = { values: { stepNumber: 2 } };
    const outcome = await resumeStoppedOrchestratorAction("run-1");
    expect(outcome.ok).toBe(false);
    expect(String((outcome as { error?: string }).error)).toBe(
      "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.",
    );
    expect(sendTask).not.toHaveBeenCalled();
    const moves = storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(1, 3));
    expect(moves.at(-1)).toEqual(["queued", "stopped"]);
  });

  it("resumes a run stopped after its choice step was answered (its last task is still the answered gate's)", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = { values: { stepNumber: 2 } };
    pause.answered = true;
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("resumes a run stopped at a step that declares no choice", async () => {
    useSteps([choiceStep(2), { stepNumber: 3 }]);
    pause.gate = { values: { stepNumber: 3 } };
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("resumes a run whose task recorded no pause", async () => {
    useSteps([choiceStep(2)]);
    pause.gate = null;
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});
