/**
 * cinatra#6455 — every road that answers a paused step runs the one decision
 * check, the resume of a stopped run included.
 *
 * A run stopped while it waited at a step that declares a decision still sits
 * at that step in its context, and the resume after a stop sends its fixed
 * text into that context, which answers no decision. The resume reads the
 * paused step through the same check the other roads call and, as for a
 * declared choice, leaves the run stopped and sends nothing. The same
 * check refuses an answer that changes a fact shown read-only, names a
 * property the step does not declare, or answers a declaration that cannot be
 * read, with its reason. Setup follows stop-resume-choice-step-5290.test.ts;
 * the agent, its flow and its step are made up.
 *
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
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn(), assertResumeBindingCurrent: vi.fn() }));
vi.mock("../artifact-review-gate-store", () => ({ listReviewGatesForRun: vi.fn(async () => []) }));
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
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ readLatestAgUiInterrupt: vi.fn(async () => null), appendAgUiEvent: vi.fn(async () => undefined), publishAgUiEvent: vi.fn(async () => undefined) }));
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
const pause = vi.hoisted(() => ({
  gate: null as { inputSchema: unknown; values: Record<string, unknown> } | null,
  answered: false,
}));
vi.mock("../agent-run-hitl-prompts", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readDurableHitlGateForContinue: async () => pause.gate && ({
    reviewTaskId: "wayflow-task-1", xRenderer: "question", ...pause.gate,
  }),
  hasHitlPromptForStep: async () => pause.answered,
}));

import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";
import * as resumeChecks from "../run-resume-under-claim";

/** A made-up review step: two facts shown read-only, a required decision and a note. */
function reviewSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      quillCount: { type: "string", title: "Quills found", readOnly: true },
      inkColour: { type: "string", title: "Ink colour", readOnly: true },
      verdict: {
        type: "string",
        title: "Your decision",
        oneOf: [
          { const: "keep", title: "Keep the quills" },
          { const: "discard", title: "Discard them" },
        ],
        "x-required": true,
      },
      note: { type: "string", title: "Note", "x-multiline": true },
    },
  };
}
/** The values the gate gave the step's facts when it paused. */
const GIVEN = { quillCount: "12", inkColour: "sepia" };

/** A decision declaration whose answer's value is not a text. */
function unreadableSchema(): Record<string, unknown> {
  const schema = reviewSchema();
  (schema.properties as Record<string, Record<string, unknown>>).verdict!.oneOf = [
    { const: "keep", title: "Keep the quills" },
    { const: 2, title: "Discard them" },
  ];
  return schema;
}

function useSteps(schema: Record<string, unknown>) {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1",
    packageName: "@example-org/made-up-quill-agent",
    approvalPolicy: { steps: [{ stepNumber: 1 }, { stepNumber: 2, schema }] },
  });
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

const lastMove = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(1, 3)).at(-1);

describe("cinatra#6455 — the resume after a stop runs the decision check", () => {
  it("refuses a run stopped at a step that still waits for its decision, leaves it stopped and sends nothing", async () => {
    useSteps(reviewSchema());
    pause.gate = { inputSchema: reviewSchema(), values: { ...GIVEN, stepNumber: 2 } };
    const outcome = await resumeStoppedOrchestratorAction("run-1");
    expect(outcome.ok).toBe(false);
    expect((outcome as { error?: string }).error).toBe('Decision answer rejected: "verdict" has no answer');
    expect(sendTask).not.toHaveBeenCalled();
    expect(lastMove()).toBeUndefined();
  });

  it("refuses a run stopped at a step whose decision cannot be read, with the reason", async () => {
    useSteps(unreadableSchema());
    pause.gate = { inputSchema: unreadableSchema(), values: { ...GIVEN } };
    const outcome = await resumeStoppedOrchestratorAction("run-1");
    expect(outcome.ok).toBe(false);
    expect((outcome as { error?: string }).error).toBe(
      'Decision answer rejected: the step\'s decision cannot be read: "verdict" declares an answer whose value is not a text',
    );
    expect(sendTask).not.toHaveBeenCalled();
    expect(lastMove()).toBeUndefined();
  });

  it("puts the run back if its decision is discovered under the claim", async () => {
    useSteps(reviewSchema());
    pause.gate = { inputSchema: {}, values: {} };
    storeMock.transitionRunStatus.mockImplementationOnce((async () => {
      pause.gate = { inputSchema: reviewSchema(), values: { ...GIVEN, stepNumber: 2 } };
      const run = await storeMock.readAgentRunById();
      storeMock.readAgentRunById.mockResolvedValue({ ...run, status: "queued" });
    }) as never);
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({
      ok: false, error: 'Decision answer rejected: "verdict" has no answer',
    });
    expect(lastMove()).toEqual(["queued", "stopped"]);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("refuses a run stopped after its decision was answered", async () => {
    useSteps(reviewSchema());
    pause.gate = { inputSchema: reviewSchema(), values: { ...GIVEN } };
    pause.answered = true;
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "no-context" });
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("refuses a run whose last task recorded no pause", async () => {
    useSteps(reviewSchema());
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "no-context" });
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("resumes a run stopped at a step of a flow that declares no decision", async () => {
    useSteps({ type: "object", properties: { note: { type: "string", title: "Note" } } });
    pause.gate = { inputSchema: { type: "object", properties: { note: { type: "string" } } }, values: {} };
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).not.toHaveBeenCalled();
  });
});

describe("cinatra#6455 — the one decision check every road calls reads the facts the gate gave", () => {
  const run = { id: "run-1", orgId: "org-1", templateId: "tmpl-1" };
  const check = (answer: Record<string, unknown>) =>
    resumeChecks.decisionAnswerRefusalForPause({ run, taskId: "task-1", resumeText: JSON.stringify(answer) });

  beforeEach(() => {
    useSteps(reviewSchema());
    pause.gate = { inputSchema: reviewSchema(), values: { ...GIVEN } };
  });

  it("accepts a declared answer, with or without the facts sent back unchanged", async () => {
    expect(await check({ verdict: "keep", note: "fine" })).toBeNull();
    expect(await check({ ...GIVEN, verdict: "discard" })).toBeNull();
  });

  it("refuses an answer that changes a fact shown read-only", async () => {
    expect(await check({ quillCount: "13", verdict: "keep" })).toBe('"quillCount" is shown read-only and cannot be changed');
    expect(await check({ inkColour: "", verdict: "keep" })).toBe('"inkColour" is shown read-only and cannot be changed');
  });

  it("refuses an answer that names a property the step does not declare", async () => {
    expect(await check({ verdict: "keep", approvedBy: "someone" })).toBe('"approvedBy" is not a declared property of this step');
  });

  it("refuses every answer to a declaration that cannot be read, with the reason", async () => {
    useSteps(unreadableSchema());
    pause.gate = { inputSchema: unreadableSchema(), values: { ...GIVEN } };
    expect(await check({ verdict: "keep" })).toBe(
      'the step\'s decision cannot be read: "verdict" declares an answer whose value is not a text',
    );
  });
});
