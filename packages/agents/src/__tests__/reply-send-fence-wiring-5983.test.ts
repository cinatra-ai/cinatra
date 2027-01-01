import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#5983 — the reply a sender with a pause claim gets (the publish card's Allow, the ordinary approve) is handled
// only while the run still holds that sender's token. This suite drives the REAL handler and pins the wiring:
//   1. the normal reply hands the sender's token to every durable write it makes (the terminal move, the final
//      transcript message, the artifact writes' transaction guard) and still writes everything;
//   2. a handler with no sender's token (the worker's first dispatch) passes no fence;
//   3. a reply whose terminal move finds the token gone (the run was stopped, or a newer send fenced it again) is not
//      applied: the handler records no end of its leg for it;
//   4. a fenced write that refuses ends the handling without an error to the sender.
// The SQL of each fenced write is proven against a real database in reply-send-fence-5983.integration.test.ts.
// Harness mirrors wayflow-run-transcript-receipt.test.ts.

const { materializeRunArtifactsSpy, recordRunFinalResponseMessageSpy, recordExecutionLegEndedSpy } = vi.hoisted(() => ({
  materializeRunArtifactsSpy: vi.fn(async () => [] as Array<Record<string, unknown>>),
  recordRunFinalResponseMessageSpy: vi.fn(async () => null),
  recordExecutionLegEndedSpy: vi.fn(async () => true),
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: vi.fn(async () => undefined),
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = vi.fn();
      onText = vi.fn();
      onTextChunk = vi.fn();
      onToolCall = vi.fn();
      onState = vi.fn();
      onError = vi.fn();
      onFinish = vi.fn();
      onResume = vi.fn();
    },
  };
});
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({ materializeRunArtifacts: materializeRunArtifactsSpy }));
vi.mock("../run-final-response-receipt", () => ({ recordRunFinalResponseMessage: recordRunFinalResponseMessageSpy }));
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));
vi.mock("../run-transition", () => ({
  bindResumeLegToTask: vi.fn(async () => true),
  recordExecutionLegEnded: recordExecutionLegEndedSpy,
}));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(args: { code: string }) {
      super(args.code);
      this.code = args.code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => ({ written: true })),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    rememberLatestWayflowGateTask: vi.fn(async () => undefined),
    rememberWayflowGateTask: vi.fn(async () => undefined),
    getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
  };
});
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(async () => undefined) }));

import { handleResumedLegTaskState, handleWayflowTaskState } from "../execution";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-5983", can: () => true };

function makeRun(): AgentRunRecord {
  return {
    id: "run-5983",
    templateId: "tmpl-5983",
    runBy: "user-a",
    status: "running",
    inputParams: {},
    stepResults: null,
    sourceType: "agent_builder",
    packageVersion: "1.0.0",
    a2aTaskId: "task-5983",
    a2aContextId: "ctx-5983",
    orgId: "org-5983",
  } as unknown as AgentRunRecord;
}

const completedTask = {
  id: "task-5983",
  contextId: "ctx-5983",
  status: { state: "completed", message: { parts: [] } },
  metadata: {},
  history: [{ role: "agent", parts: [{ kind: "text", text: "published, and here is the answer" }] }],
};

const reply = (extra: Record<string, unknown> = {}) => ({
  authority: TEST_AUTHORITY,
  runId: "run-5983",
  run: makeRun(),
  fromStatus: "running" as const,
  task: completedTask,
  ...extra,
});

/** The first argument of a spy's first call. */
const firstArg = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;

/** The meta of the handler's terminal move to `completed`. */
function completedMoveMeta(): Record<string, unknown> | undefined {
  const call = (storeMock.transitionRunStatus.mock.calls as unknown[][]).find((c) => c[2] === "completed");
  return call?.[3] as Record<string, unknown> | undefined;
}

/** The status seam on a move whose fence no longer holds: it reports the skip (onLost) and loses its CAS. */
async function loseFencedMove(...args: unknown[]): Promise<never> {
  const meta = args[3] as { sendFence?: { onLost?: () => void } } | undefined;
  meta?.sendFence?.onLost?.();
  throw new storeMock.RunTransitionError({ code: "stale_from_status" });
}

describe("cinatra#5983 — the reply's writes carry the sender's token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    materializeRunArtifactsSpy.mockResolvedValue([]);
    storeMock.updateAgentRunA2ATaskId.mockResolvedValue({ written: true });
    storeMock.transitionRunStatus.mockResolvedValue(undefined);
  });

  it("the normal reply hands the sender's token to every write and still writes everything", async () => {
    await handleWayflowTaskState(reply({ pauseClaimToken: "tok-a" }));

    expect(completedMoveMeta()).toMatchObject({ sendFence: { token: "tok-a" } });
    expect(recordRunFinalResponseMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-5983", text: "published, and here is the answer", sendFence: expect.objectContaining({ token: "tok-a" }) }),
    );
    const guard = firstArg(materializeRunArtifactsSpy)?.writeGuard as { values: unknown[] } | undefined;
    expect(guard?.values).toEqual(["run-5983", "tok-a"]);
  });

  it("a handler with no sender's token passes no fence", async () => {
    await handleWayflowTaskState(reply());

    expect(completedMoveMeta()).toBeDefined();
    expect(completedMoveMeta()).not.toHaveProperty("sendFence");
    expect(firstArg(recordRunFinalResponseMessageSpy)).not.toHaveProperty("sendFence");
    expect(firstArg(materializeRunArtifactsSpy)).not.toHaveProperty("writeGuard");
  });

  it("the normal reply on a resumed leg records the end of its leg", async () => {
    await handleResumedLegTaskState({ ...reply({ pauseClaimToken: "tok-a" }), resumed: { leg: 7, previousLegEnded: true } });
    expect(recordExecutionLegEndedSpy).toHaveBeenCalledWith({ runId: "run-5983", orgId: "org-5983", leg: 7, attemptGeneration: 0 }, TEST_AUTHORITY);
  });

  it("a reply whose terminal move finds the token gone is not applied, and no end of its leg is recorded", async () => {
    storeMock.transitionRunStatus.mockImplementation(loseFencedMove as never);
    await handleResumedLegTaskState({ ...reply({ pauseClaimToken: "tok-old" }), resumed: { leg: 7, previousLegEnded: true } });
    expect(completedMoveMeta()).toMatchObject({ sendFence: { token: "tok-old" } });
    expect(recordExecutionLegEndedSpy).not.toHaveBeenCalled();
  });

  it("a fenced write that refuses ends the handling without an error to the sender", async () => {
    const { SendFenceLostError } = await import("../run-send-fence");
    materializeRunArtifactsSpy.mockRejectedValueOnce(new SendFenceLostError("run-5983", "an artifact"));
    recordRunFinalResponseMessageSpy.mockRejectedValueOnce(new SendFenceLostError("run-5983", "the final transcript message"));
    storeMock.transitionRunStatus.mockImplementation(loseFencedMove as never);
    await expect(
      handleResumedLegTaskState({ ...reply({ pauseClaimToken: "tok-a" }), resumed: { leg: 7, previousLegEnded: true } }),
    ).resolves.toBeUndefined();
    expect(recordExecutionLegEndedSpy).not.toHaveBeenCalled();
  });
});
