/**
 * cinatra#5995 — a repair resumed through the review gate records the end of its leg.
 *
 * The review-gate resume delivery is the fourth resume road. Its fence starts a leg of the run's execution, and it
 * records the end of that leg by the rule of the other three roads (cinatra#6074, execution.ts
 * `handleResumedLegTaskState`): the leg before it had recorded its end, and the answer was applied in a final state.
 * On this road the same answer can be delivered twice: a delivery whose lease lapsed can still be in its handler when
 * a later claim replays the recorded task. So the end is recorded only AFTER the intent was marked done under this
 * delivery's own lease token: that mark proves no replay has started, and a done intent is never leased again. A
 * replay, a delivery that lost its lease and a re-send record nothing.
 *
 * Harness: artifact-review-resume-delivery-claim.test.ts (the delivery with its stores and the A2A client mocked).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildReviewApproveEnvelope } from "@/lib/artifacts/artifact-review-rejection";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  setAgentRunTokenHash: vi.fn(async () => {}),
  readAgentTemplateById: vi.fn(),
  updateAgentRunA2ATaskId: vi.fn(async () => ({ written: true })),
}));
vi.mock("../store", () => storeMock);
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
const claims = vi.hoisted(() => ({
  claimPause: vi.fn(),
  fencePauseInPlace: vi.fn(),
  releasePauseClaim: vi.fn(),
  settlePauseSend: vi.fn(),
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...claims,
}));
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
const gateStoreMock = vi.hoisted(() => ({
  claimPendingResumeIntents: vi.fn(),
  listReviewGatesForRun: vi.fn(async () => []),
  markResumeIntentDelivered: vi.fn(async () => true),
  readResumeIntentClaim: vi.fn(async () => ({ runClaimed: false, result: null as unknown })),
  renewResumeIntentLease: vi.fn(async () => true),
  recordResumeTaskResult: vi.fn(async () => true),
  deferResumeIntent: vi.fn(async () => true),
}));
// cinatra#6846: the decisions on the step's artifacts, read from the store. Real-store
// proof: review-decision-per-artifact-6846.integration.test.ts.
vi.mock("../declared-review-decisions", () => ({ readReviewedArtifacts: vi.fn(async () => []) }));
vi.mock("../artifact-review-gate-store", () => gateStoreMock);

type HandlerInput = { onAnswerNotApplied?: () => void; onSegmentReceiptNotStored?: () => void };
const { sendTask, handle, answer } = vi.hoisted(() => {
  const answer = { state: "completed" as string };
  return {
    answer,
    sendTask: vi.fn(async () => ({ id: "task-x", status: { state: answer.state } })),
    handle: vi.fn(async (_input: HandlerInput) => undefined),
  };
});
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({ mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })) }));
vi.mock("../execution", () => ({ handleWayflowTaskState: handle }));

// The fence starts leg 4 of the run's execution; the end record is the real road's one writer, mocked here.
const LEG = 4;
const { transition, recordEnd } = vi.hoisted(() => ({
  transition: vi.fn(async (..._args: unknown[]) => undefined),
  recordEnd: vi.fn(async (..._args: unknown[]) => true),
}));
vi.mock("../run-transition", () => ({ transitionRunStatus: transition, recordExecutionLegEnded: recordEnd }));

import { deliverArtifactReviewResumeIntent } from "../artifact-review-resume-delivery";
import type { ResumeIntentRow } from "../artifact-review-gate-store";

const LEASE = "lease-5995";
const intent = {
  gateId: "gate-1",
  runId: "run-1",
  reviewTaskId: "wayflow-task-1",
  kind: "approve",
  responseText: JSON.stringify(buildReviewApproveEnvelope({ reviewTaskId: "wayflow-task-1", comment: null, targets: [] })),
  status: "delivering",
  attempts: 1,
  leaseToken: LEASE,
  leaseExpiresAt: new Date(Date.now() + 60_000),
} as ResumeIntentRow;
const deliver = () => deliverArtifactReviewResumeIntent(intent);
const claimed = (previousLegEnded: boolean) => ({
  kind: "claimed", token: "tok-w", generation: 5, expiresAt: new Date("2026-12-31T00:00:00Z"), previousLegEnded,
});
const pausedRun = (over: Record<string, unknown> = {}) => ({
  id: "run-1", resetGeneration: 2, templateId: "tmpl-1", status: "pending_approval", a2aTaskId: "task-1",
  a2aContextId: "ctx-1", orgId: "org-1", pauseGeneration: 5, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  answer.state = "completed";
  storeMock.readAgentRunByTaskId.mockResolvedValue(pausedRun());
  storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@example/review-resume-agent", sourceType: "internal" });
  claims.claimPause.mockResolvedValue(claimed(true));
  transition.mockImplementation(async (...args: unknown[]) => {
    const meta = args[3] as { onLegStarted?: (n: number) => void } | undefined;
    if (args[1] === "pending_approval" && args[2] === "running") meta?.onLegStarted?.(LEG);
    return undefined;
  });
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
  handle.mockImplementation(async () => undefined);
  gateStoreMock.markResumeIntentDelivered.mockResolvedValue(true);
  gateStoreMock.readResumeIntentClaim.mockResolvedValue({ runClaimed: false, result: null });
  gateStoreMock.renewResumeIntentLease.mockResolvedValue(true);
  gateStoreMock.recordResumeTaskResult.mockResolvedValue(true);
  gateStoreMock.deferResumeIntent.mockResolvedValue(true);
  gateStoreMock.listReviewGatesForRun.mockResolvedValue([
    { runId: "run-1", orgId: "org-1", reviewTaskId: "wayflow-task-1", status: "resolved", pinnedTargets: [{ artifactId: "post", representationRevisionId: "r1" }] },
  ] as never);
});

describe("cinatra#5995 — the review-gate resume delivery records the end of the leg it started", () => {
  it("a delivery whose answer was taken once records the end of its leg, after the intent was marked done under its lease", async () => {
    expect(await deliver()).toBe("delivered");
    expect(handle).toHaveBeenCalledTimes(1);
    expect(recordEnd).toHaveBeenCalledTimes(1);
    expect(recordEnd.mock.calls[0]![0]).toEqual({ runId: "run-1", orgId: "org-1", leg: LEG, attemptGeneration: 2 });
    expect(gateStoreMock.markResumeIntentDelivered).toHaveBeenCalledWith("gate-1", LEASE);
    expect(gateStoreMock.markResumeIntentDelivered.mock.invocationCallOrder[0]!).toBeLessThan(recordEnd.mock.invocationCallOrder[0]!);
  });

  it("a delivery paused again at its next gate records the end of its leg too", async () => {
    answer.state = "input-required";
    expect(await deliver()).toBe("delivered");
    expect(recordEnd).toHaveBeenCalledTimes(1);
    expect(recordEnd.mock.calls[0]![0]).toEqual({ runId: "run-1", orgId: "org-1", leg: LEG, attemptGeneration: 2 });
  });

  // red-first-pin: a delivery whose leg before had not recorded its end records nothing
  it("a delivery whose leg before had not recorded its end records nothing", async () => {
    claims.claimPause.mockResolvedValue(claimed(false));
    expect(await deliver()).toBe("delivered");
    expect(handle).toHaveBeenCalledTimes(1);
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: an answer the handler did not apply records nothing
  it("an answer the handler did not apply records nothing", async () => {
    handle.mockImplementation(async (input: HandlerInput) => { input.onAnswerNotApplied?.(); });
    expect(await deliver()).toBe("delivered");
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: work whose receipt could not be stored records nothing
  it("work whose receipt could not be stored records nothing", async () => {
    handle.mockImplementation(async (input: HandlerInput) => { input.onSegmentReceiptNotStored?.(); });
    expect(await deliver()).toBe("delivered");
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: an answer in a state that is not final records nothing
  it("an answer in a state that is not final records nothing", async () => {
    answer.state = "working";
    expect(await deliver()).toBe("delivered");
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: a delivery whose lease a later claim took records nothing, because a replay may overlap its handler
  it("a delivery whose lease a later claim took records nothing, because a replay may overlap its handler", async () => {
    gateStoreMock.markResumeIntentDelivered.mockResolvedValue(false);
    expect(await deliver()).toBe("lease-lost");
    expect(handle).toHaveBeenCalledTimes(1);
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: a handler that throws records nothing
  it("a handler that throws records nothing", async () => {
    handle.mockRejectedValueOnce(new Error("status write failed"));
    await expect(deliver()).rejects.toThrow("status write failed");
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: a pause lease that could not be settled leaves the intent open and records nothing
  it("a pause lease that could not be settled leaves the intent open and records nothing", async () => {
    claims.settlePauseSend.mockRejectedValue(new Error("settle down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await deliver()).toBe("retryable");
    } finally {
      err.mockRestore();
    }
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
    expect(recordEnd).not.toHaveBeenCalled();
  });

  // red-first-pin: the second delivery of the same answer, a replay of the recorded task, records nothing and sends nothing
  it("the second delivery of the same answer, a replay of the recorded task, records nothing and sends nothing", async () => {
    storeMock.readAgentRunByTaskId.mockResolvedValue(pausedRun({ status: "running" }));
    gateStoreMock.readResumeIntentClaim.mockResolvedValue({ runClaimed: true, result: { id: "task-x", status: { state: "completed" } } });
    expect(await deliver()).toBe("delivered");
    expect(handle).toHaveBeenCalledTimes(1);
    expect(sendTask).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
    expect(recordEnd).not.toHaveBeenCalled();
  });
});
