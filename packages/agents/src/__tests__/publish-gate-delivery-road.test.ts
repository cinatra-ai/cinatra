// cinatra#4150 (A5): the artifact-review resume delivery refuses a run held at a publish
// decision. The intent stays pending ("retryable"); nothing is sent into the held
// context and nothing is marked delivered. The harness is the one of
// artifact-review-resume-delivery.test.ts. Since cinatra#4245 the worker takes the pause
// claim, and since cinatra#3745 its fence is its claim of the run (`pending_approval ->
// running`, so the run is `running` while it sends); the hold is read before the claim
// and, on a publishing template or for a run with a decision, again under the claim and
// before the fence. A run this gate's delivery already claimed goes back on its gate
// before any hold read, so a refusal never leaves it `running`.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";

import { buildReviewApproveEnvelope } from "@/lib/artifacts/artifact-review-rejection";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  setAgentRunTokenHash: vi.fn(async () => {}),
  readAgentTemplateById: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
// cinatra#4245: the worker's pause claim always wins here unless a case says otherwise.
vi.mock("../run-pause-claim", async () => ({
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  PauseClaimReleaseError: class extends Error {},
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
  listReviewGatesForRun: vi.fn(async (): Promise<unknown[]> => []),
  markResumeIntentDelivered: vi.fn(async () => true),
  // cinatra#3745: the delivery's claim row, its lease keeper, its task record and its deferral.
  readResumeIntentClaim: vi.fn(async (): Promise<unknown> => ({ runClaimed: false, result: null })),
  renewResumeIntentLease: vi.fn(async () => true),
  recordResumeTaskResult: vi.fn(async () => true),
  deferResumeIntent: vi.fn(async () => true),
}));
// cinatra#6846: the decisions on the step's artifacts, read from the store. Real-store
// proof: review-decision-per-artifact-6846.integration.test.ts.
vi.mock("../declared-review-decisions", () => ({ readReviewedArtifacts: vi.fn(async () => []) }));
vi.mock("../artifact-review-gate-store", () => gateStoreMock);
// cinatra#3745: the delivery moves the run through ./run-transition; the moves are read from the store mock.
vi.mock("../run-transition", () => ({ transitionRunStatus: storeMock.transitionRunStatus }));

const decisions = vi.hoisted(() => ({
  readLatestDecisionForRun: vi.fn(async (): Promise<unknown> => null),
  listParkedOfEndedRuns: vi.fn(async (): Promise<unknown[]> => []),
  listSettledWithWaitingRun: vi.fn(async (): Promise<unknown[]> => []),
  decide: vi.fn(),
}));
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: decisions.readLatestDecisionForRun,
  listParkedOfEndedRuns: decisions.listParkedOfEndedRuns,
  listSettledWithWaitingRun: decisions.listSettledWithWaitingRun,
  decide: decisions.decide,
}));

const { sendTaskSpy, handleWayflowTaskStateSpy } = vi.hoisted(() => ({
  sendTaskSpy: vi.fn(async (_req: unknown) => ({ id: "task-x", status: { state: "completed" } })),
  handleWayflowTaskStateSpy: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskSpy })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
}));
vi.mock("../execution", () => ({ handleWayflowTaskState: handleWayflowTaskStateSpy }));

import { deliverArtifactReviewResumeIntent, sweepPublishDecisionsOnce } from "../artifact-review-resume-delivery";
import type { ResumeIntentRow } from "../artifact-review-gate-store";

function intent(): ResumeIntentRow {
  return {
    gateId: "gate-1",
    runId: "run-1",
    reviewTaskId: "wayflow-task-1",
    kind: "approve",
    responseText: JSON.stringify(
      buildReviewApproveEnvelope({ reviewTaskId: "wayflow-task-1", comment: null, targets: [] }),
    ),
    status: "delivering",
    attempts: 1,
    leaseToken: "lease-abc",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    // cinatra#3745: an intent this delivery has not claimed the run for, with nothing recorded.
    runClaimedAt: null,
    resumeTaskResult: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  storeMock.readAgentRunByTaskId.mockResolvedValue({
    id: "run-1",
    templateId: "tmpl-1",
    status: "pending_approval",
    a2aTaskId: "task-1",
    a2aContextId: "ctx-1",
    orgId: "org-1",
  });
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1",
    packageName: "@cinatra-ai/web-research-agent",
    sourceType: "internal",
  });
  gateStoreMock.markResumeIntentDelivered.mockResolvedValue(true);
  gateStoreMock.readResumeIntentClaim.mockResolvedValue({ runClaimed: false, result: null });
  gateStoreMock.renewResumeIntentLease.mockResolvedValue(true);
  gateStoreMock.recordResumeTaskResult.mockResolvedValue(true);
  gateStoreMock.deferResumeIntent.mockResolvedValue(true);
  gateStoreMock.listReviewGatesForRun.mockResolvedValue([
    { runId: "run-1", orgId: "org-1", reviewTaskId: "wayflow-task-1", status: "resolved",
      pinnedTargets: [{ artifactId: "post", representationRevisionId: "r1" }] },
  ]);
  decisions.readLatestDecisionForRun.mockResolvedValue(null);
  decisions.listParkedOfEndedRuns.mockResolvedValue([]);
  decisions.listSettledWithWaitingRun.mockResolvedValue([]);
  storeMock.transitionRunStatus.mockResolvedValue(undefined);
});

describe("the resume delivery and a publish decision", () => {
  it.each(["parked", "declined", "expired", "run_ended"])(
    "a run whose newest decision is %s keeps its intent pending and is sent nothing",
    async (status) => {
      decisions.readLatestDecisionForRun.mockResolvedValue({ id: "d1", runId: "run-1", status });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
        const refused = warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("publish_decision_required"));
        expect(refused).toHaveLength(1);
        expect(refused[0]).not.toMatch(/gate-1|run-1/);
      } finally {
        warn.mockRestore();
      }
      expect(decisions.readLatestDecisionForRun).toHaveBeenCalledWith("run-1", { orEarlierAttempt: true });
      expect(sendTaskSpy).not.toHaveBeenCalled();
      expect(handleWayflowTaskStateSpy).not.toHaveBeenCalled();
      expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
    },
  );

  it("an unreadable decision record sends nothing either: the intent stays pending, and no id or store error is logged", async () => {
    decisions.readLatestDecisionForRun.mockRejectedValue(new Error("db down: run-1"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
      const lines = warn.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(lines).toContain("the publish hold could not be checked");
      expect(lines).not.toMatch(/db down|gate-1|run-1/);
    } finally {
      warn.mockRestore();
    }
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
  });

  it.each([
    ["parked", { id: "d1", runId: "run-1", status: "parked" }],
    ["unreadable", new Error("db down: run-1")],
  ] as const)("RED F1 a claimed run with nothing recorded whose hold is %s goes back on its gate before the refusal: never left running", async (_case, hold) => {
    storeMock.readAgentRunByTaskId
      .mockResolvedValueOnce({ id: "run-1", templateId: "tmpl-1", status: "running", a2aTaskId: "task-1", a2aContextId: "ctx-1", orgId: "org-1", executionAttemptId: "att-1" })
      .mockResolvedValue({ id: "run-1", templateId: "tmpl-1", status: "pending_approval", a2aTaskId: "task-1", a2aContextId: "ctx-1", orgId: "org-1", executionAttemptId: "att-1" });
    gateStoreMock.readResumeIntentClaim.mockResolvedValueOnce({ runClaimed: true, result: null });
    if (hold instanceof Error) decisions.readLatestDecisionForRun.mockRejectedValue(hold);
    else decisions.readLatestDecisionForRun.mockResolvedValue(hold);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
    } finally {
      warn.mockRestore();
    }
    expect(storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3))).toEqual([["run-1", "running", "pending_approval"]]);
    expect((storeMock.transitionRunStatus.mock.calls[0] as unknown[])[3]).toEqual({
      resumeIntentLease: { gateId: "gate-1", leaseToken: "lease-abc" },
      resumeGate: { a2aTaskId: "task-1", executionAttemptId: "att-1" },
    });
    expect(storeMock.transitionRunStatus.mock.invocationCallOrder[0]!).toBeLessThan(decisions.readLatestDecisionForRun.mock.invocationCallOrder[0]!);
    expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
  });

  it("a run with no decision, or a released one, is delivered as before", async () => {
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("delivered");
    decisions.readLatestDecisionForRun.mockResolvedValue({ id: "d1", runId: "run-1", status: "released" });
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("delivered");
    expect(sendTaskSpy).toHaveBeenCalledTimes(2);
  });
});

// cinatra#4150: the publish-decision pass as the resume-delivery loop runs it (the boot wrapper is driven in
// src/lib/__tests__/publish-expiry-boot-wrapper.test.ts). cinatra#6437: it expires nothing; it closes the open decisions
// of ended runs and finishes unmade stops.
// red-first-expect: sweepPublishDecisionsOnce is not a function
describe("the publish-decision pass of the resume-delivery loop", () => {
  const passLines = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("[publish-decision-sweep]"));

  it("reads both lists, with no clock, and logs nothing when no decision is left behind and no stop is unmade", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await sweepPublishDecisionsOnce();
      expect(passLines(log)).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(decisions.listParkedOfEndedRuns).toHaveBeenCalledWith(50, undefined);
    expect(decisions.listSettledWithWaitingRun).toHaveBeenCalledWith(50, undefined);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("closes an ended run's decision run_ended, stops a declined run under the loop's dispatch authority, and logs counts only", async () => {
    decisions.listParkedOfEndedRuns.mockResolvedValueOnce([{ id: "d1", runId: "run-1", status: "parked" }]);
    decisions.listSettledWithWaitingRun.mockResolvedValueOnce([{ id: "d2", runId: "run-2", status: "declined" }]);
    storeMock.readAgentRunById
      .mockResolvedValueOnce({ id: "run-1", orgId: "org-1", status: "stopped" })
      .mockResolvedValueOnce({ id: "run-2", orgId: "org-2", status: "pending_approval" });
    decisions.decide.mockResolvedValueOnce({ outcome: "won", decision: { id: "d1", status: "run_ended" } });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await sweepPublishDecisionsOnce();
      expect(passLines(log)).toEqual(["[publish-decision-sweep] ended=1 run_ended=1 lost=0 failed=0 stopped=1"]);
    } finally {
      log.mockRestore();
    }
    expect(decisions.decide).toHaveBeenCalledWith("d1", { from: "parked", to: "run_ended", actor: null });
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
    const [runId, from, to, , authority] = storeMock.transitionRunStatus.mock.calls[0] as unknown as [
      string, string, string, unknown, { orgId?: string },
    ];
    expect([runId, from, to]).toEqual(["run-2", "pending_approval", "stopped"]);
    expect(authority.orgId).toBe("org-2");
  });

  it("a pass whose list cannot be read rejects (the boot wrapper logs it and drains the intents)", async () => {
    decisions.listParkedOfEndedRuns.mockRejectedValueOnce(new Error("db down"));
    await expect(sweepPublishDecisionsOnce()).rejects.toThrow("db down");
  });
});

// cinatra#4150 PR 3a, pre-review 2 finding 3, settled with cinatra#4245: on a template that lists publishing steps the
// delivery takes the pause claim, reads the hold again under it, and only then fences and sends, so a decision another
// resume parked after the first read refuses the send and gives the claim back. cinatra#3745: the fence is the
// delivery's claim of the run (pending_approval -> running, the intent's lease on the same edge); a send that fails
// after it puts the gate back under the intent's lease, and the re-claim re-sends.
describe("the resume delivery on a publishing template", () => {
  const moves = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3));

  beforeEach(() => {
    // Once-answers a case leaves (a red run over older code) must not feed the next case.
    storeMock.transitionRunStatus.mockReset().mockResolvedValue(undefined);
    decisions.readLatestDecisionForRun.mockReset().mockResolvedValue(null);
    pauseClaimFake.claimPause.mockReset().mockImplementation(async () => ({ kind: "claimed", token: "tok-fake", generation: 1, expiresAt: new Date(0) }));
    pauseClaimFake.releasePauseClaim.mockReset().mockImplementation(async () => "released");
    storeMock.readAgentTemplateById.mockResolvedValue({
      id: "tmpl-1",
      packageName: "test-publishing-agent",
      sourceType: "internal",
      publishingSteps: ["publish"],
    });
  });

  it("claims the pause, reads the hold again under the claim, fences by its claim of the run, and hands running and its token to the task handler", async () => {
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("delivered");
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect((storeMock.transitionRunStatus.mock.calls[0] as unknown[])[3]).toMatchObject({ pauseFence: { token: "tok-fake", generation: 1 } });
    expect(decisions.readLatestDecisionForRun).toHaveBeenCalledTimes(2);
    expect(pauseClaimFake.claimPause.mock.invocationCallOrder[0]!).toBeLessThan(
      decisions.readLatestDecisionForRun.mock.invocationCallOrder[1]!,
    );
    expect(decisions.readLatestDecisionForRun.mock.invocationCallOrder[1]!).toBeLessThan(
      storeMock.transitionRunStatus.mock.invocationCallOrder[0]!,
    );
    expect(storeMock.transitionRunStatus.mock.invocationCallOrder[0]!).toBeLessThan(sendTaskSpy.mock.invocationCallOrder.at(-1)!);
    expect(handleWayflowTaskStateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ fromStatus: "running", pauseClaimToken: "tok-fake" }),
    );
  });

  it("a decision parked by another resume after the first read keeps the intent pending, sends nothing and gives the claim back", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "d1", runId: "run-1", status: "parked" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
      const refused = warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("publish_decision_required"));
      expect(refused).toHaveLength(1);
      expect(refused[0]).not.toMatch(/gate-1|run-1/);
    } finally {
      warn.mockRestore();
    }
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
    expect(moves()).toEqual([]);
    expect(pauseClaimFake.releasePauseClaim).toHaveBeenCalledTimes(1);
  });

  it("a refusal under the claim whose release fails still keeps the intent pending and logs no gate, run or raw error", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "d1", runId: "run-1", status: "parked" });
    pauseClaimFake.releasePauseClaim.mockRejectedValueOnce(new Error("release failed: run-1"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
      const lines = warn.mock.calls.map((c) => c.map(String).join(" "));
      expect(lines.some((l) => l.includes("could not give the claim back"))).toBe(true);
      expect(lines.join("\n")).not.toMatch(/gate-1|run-1|release failed/);
    } finally {
      warn.mockRestore();
    }
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
  });

  it("a pause another resume holds keeps the intent pending and is sent nothing", async () => {
    pauseClaimFake.claimPause.mockResolvedValueOnce({ kind: "refused", reason: "held", status: "pending_approval", generation: 1 } as never);
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(decisions.readLatestDecisionForRun).toHaveBeenCalledTimes(1);
  });

  it("a send that fails after the fence puts the gate back under the intent's lease (cinatra#3745)", async () => {
    sendTaskSpy.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(deliverArtifactReviewResumeIntent(intent())).rejects.toThrow("socket hang up");
    expect(moves()).toEqual([["run-1", "pending_approval", "running"], ["run-1", "running", "pending_approval"]]);
    expect(pauseClaimFake.releasePauseClaim).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
  });
});

// cinatra#4150 PR 3a, pre-review 3 finding 1: a run that already met a publish gate (it has a decision) reads the hold
// again under the claim whatever the live template lists.
describe("the resume delivery on a template that lists no publishing step, for a run with a decision", () => {
  const moves = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3));

  beforeEach(() => {
    storeMock.transitionRunStatus.mockReset().mockResolvedValue(undefined);
    decisions.readLatestDecisionForRun.mockReset().mockResolvedValue(null);
    pauseClaimFake.claimPause.mockReset().mockImplementation(async () => ({ kind: "claimed", token: "tok-fake", generation: 1, expiresAt: new Date(0) }));
    pauseClaimFake.releasePauseClaim.mockReset().mockImplementation(async () => "released");
  });

  it("a decision parked by another resume after the first read keeps the intent pending, sends nothing and gives the claim back", async () => {
    decisions.readLatestDecisionForRun
      .mockResolvedValueOnce({ id: "d1", runId: "run-1", status: "released" })
      .mockResolvedValueOnce({ id: "d2", runId: "run-1", status: "parked" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await deliverArtifactReviewResumeIntent(intent())).toBe("retryable");
    } finally {
      warn.mockRestore();
    }
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(gateStoreMock.markResumeIntentDelivered).not.toHaveBeenCalled();
    expect(moves()).toEqual([]);
    expect(pauseClaimFake.releasePauseClaim).toHaveBeenCalledTimes(1);
  });

  it("a released decision that is still the newest: the hold is read again under the claim and the run is claimed and handed over from running", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue({ id: "d1", runId: "run-1", status: "released" });
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("delivered");
    expect(decisions.readLatestDecisionForRun).toHaveBeenCalledTimes(2);
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect(handleWayflowTaskStateSpy).toHaveBeenCalledWith(expect.objectContaining({ fromStatus: "running" }));
  });

  it("a run with no decision reads the hold once and is claimed (cinatra#3745: every delivery claims the run)", async () => {
    expect(await deliverArtifactReviewResumeIntent(intent())).toBe("delivered");
    expect(decisions.readLatestDecisionForRun).toHaveBeenCalledTimes(1);
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect(handleWayflowTaskStateSpy).toHaveBeenCalledWith(expect.objectContaining({ fromStatus: "running" }));
  });
});
