// cinatra#5983 step 2: the ordinary approve keeps its sender's alive time, as the publish card's Allow does
// (publish-decision-approve.test.ts). Its fence starts the time (`keepsSenderAlive`), its keeper starts right after the
// fence that won, with the claim's token, and stops before every settle. A send that throws is settled with
// `sendFailed`, which hands the run to the dead-sender sweep (dead-sender-sweep-5983.integration.test.ts shows what the
// sweep then does with it); a send that was answered is settled as before. The harness is the one of
// publish-gate-approve-road.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";

import { RunTransitionError } from "../run-status";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  readRunPauseSteps: vi.fn(async () => null),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);
vi.mock("../run-pause-claim", async () => ({
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  PauseClaimReleaseError: class extends Error {},
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async () => "captured-prompt",
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: { select: () => query },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
  };
});
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: vi.fn(async () => null),
}));
vi.mock("../resume-run-from-setup-approval", () => ({
  resumeRunFromSetupApproval: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
const sendTask = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState, handleResumedLegTaskState: handleWayflowTaskState }));

import { approveReviewTaskInternal } from "../review-task-actions";

const RUN = {
  id: "run-5983",
  templateId: "tpl-5983",
  orgId: "org-1",
  runBy: "reader-a",
  authPolicy: null,
  a2aContextId: "ctx-5983",
  a2aTaskId: "task-5983",
};
const keeperStop = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  row.status = "pending_approval";
  storeMock.readAgentRunByTaskId.mockImplementation(async () => ({ ...RUN, status: row.status }));
  storeMock.readAgentRunById.mockImplementation(async () => ({ ...RUN, status: row.status }));
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tpl-5983",
    packageName: "@cinatra-ai/blog-idea-generator",
    sourceType: "internal",
    agentAuthPolicy: null,
  });
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockResolvedValue({ id: "task-next", contextId: "ctx-5983", status: { state: "input-required" } });
  pauseClaimFake.claimPause.mockImplementation(async () => ({ kind: "claimed", token: "tok-fake", generation: 1, expiresAt: new Date(0) }));
  pauseClaimFake.settlePauseSend.mockImplementation(async () => "settled");
  pauseClaimFake.keepSenderAlive.mockImplementation(() => ({ stop: keeperStop }));
});

const order = (...mocks: Array<{ mock: { invocationCallOrder: number[] } }>) => mocks.map((m) => m.mock.invocationCallOrder[0]!);

describe("cinatra#5983 the ordinary approve keeps its sender's alive time", () => {
  it("the fence starts the time; the keeper starts right after it with the claim's token and stops before the settle", async () => {
    await approveReviewTaskInternal("wayflow-task-5983", "reader-a");
    const fence = storeMock.transitionRunStatus.mock.calls[0] as unknown[];
    expect(fence.slice(0, 3)).toEqual([RUN.id, "pending_approval", "running"]);
    expect(fence[3]).toMatchObject({ pauseFence: { token: "tok-fake", generation: 1, keepsSenderAlive: true } });
    expect(pauseClaimFake.keepSenderAlive).toHaveBeenCalledTimes(1);
    expect((pauseClaimFake.keepSenderAlive.mock.calls[0] as unknown[])[0]).toEqual({ runId: RUN.id, orgId: "org-1", token: "tok-fake" });
    expect(keeperStop).toHaveBeenCalled();
    const seen = order(storeMock.transitionRunStatus, pauseClaimFake.keepSenderAlive, sendTask, keeperStop, pauseClaimFake.settlePauseSend);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    // A send that was answered clears the time: no sweep reads the run.
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });

  it("a send that throws after the person's answer is settled with sendFailed, so the sweep ends the run", async () => {
    sendTask.mockRejectedValueOnce(new Error("the flow runtime timed out"));
    await expect(approveReviewTaskInternal("wayflow-task-5983", "reader-a")).rejects.toThrow("the flow runtime timed out");
    expect(row.status, "the fence moved the run to running").toBe("running");
    expect(pauseClaimFake.settlePauseSend).toHaveBeenCalledTimes(1);
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[0]).toEqual({ runId: RUN.id, orgId: "org-1", token: "tok-fake" });
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toEqual({ sendFailed: true });
    const seen = order(pauseClaimFake.keepSenderAlive, sendTask, keeperStop, pauseClaimFake.settlePauseSend);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it("a fence lost to a stop starts no keeper and sends nothing", async () => {
    storeMock.transitionRunStatus.mockImplementationOnce(async (runId: string, from: string, to: string) => {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    });
    await expect(approveReviewTaskInternal("wayflow-task-5983", "reader-a")).rejects.toThrow();
    expect(pauseClaimFake.keepSenderAlive).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });
});
