// cinatra#5983: the resume tool keeps its sender's alive time, as the publish card's Allow
// (publish-decision-approve.test.ts) and Continue (approve-sender-alive-5983.test.ts) do. Its fence starts the time
// (`keepsSenderAlive`), its keeper starts right after the fence that won, with the claim's token, and stops before the
// settle. A send that throws, or a handling of the reply that throws, is settled with `sendFailed`, which hands the run
// to the dead-sender sweep (dead-sender-sweep-5983.integration.test.ts shows what the sweep then does with it); a send
// that was answered is settled as before. The harness is the one of resume-message-before-fence-4245.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RunTransitionError } from "../run-status";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  readRunCoOwners: vi.fn(async () => []),
  readRunPauseSteps: vi.fn(async () => null),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async () => "captured-prompt",
  readDurableHitlGateForContinue: async () => null,
  hasHitlPromptForStep: async () => false,
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
const handleResumedLegTaskState = vi.hoisted(() => vi.fn<(args: { onAnswerNotApplied?: () => void }) => Promise<undefined>>(async () => undefined));
vi.mock("../execution", () => ({ handleResumedLegTaskState, handleWayflowTaskState: handleResumedLegTaskState }));

import { resumeWayflowUnderPauseClaim } from "../run-resume-under-claim";
import * as claimModule from "../run-pause-claim";

const pauseClaimFake = claimModule as unknown as Record<"claimPause" | "keepSenderAlive" | "settlePauseSend" | "releasePauseClaim", ReturnType<typeof vi.fn>>;

const RUN = {
  id: "run-5983-tool",
  templateId: "tpl-5983-tool",
  orgId: "org-1",
  runBy: "reader-a",
  authPolicy: null,
  a2aContextId: "ctx-5983-tool",
  a2aTaskId: "task-5983-tool",
  pauseGeneration: 1,
};
const sendTask = vi.fn();
const keeperStop = vi.fn();

const resume = () =>
  resumeWayflowUnderPauseClaim({
    run: { ...RUN, status: "pending_approval" } as never,
    client: { sendTask } as never,
    resumeText: "go on",
    prompt: { agentId: "@cinatra-ai/blog-idea-generator", message: "go on", submittedValues: null },
    authority: { orgId: RUN.orgId } as never,
    readRun: async () => ({ ...RUN, status: row.status }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  row.status = "pending_approval";
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockResolvedValue({ id: "task-next", contextId: RUN.a2aContextId, status: { state: "input-required" } });
  pauseClaimFake.claimPause.mockImplementation(async () => ({ kind: "claimed", token: "tok-fake", generation: 1, expiresAt: new Date(0) }));
  pauseClaimFake.settlePauseSend.mockImplementation(async () => "settled");
  pauseClaimFake.releasePauseClaim.mockImplementation(async () => "released");
  pauseClaimFake.keepSenderAlive.mockImplementation(() => ({ stop: keeperStop }));
});

const order = (...mocks: Array<{ mock: { invocationCallOrder: number[] } }>) => mocks.map((m) => m.mock.invocationCallOrder[0]!);
const REF = { runId: RUN.id, orgId: RUN.orgId, token: "tok-fake" };

describe("cinatra#5983 the resume tool keeps its sender's alive time", () => {
  it("the fence starts the time; the keeper starts right after it with the claim's token and stops before the settle", async () => {
    const answer = await resume();
    expect(answer.error).toBeUndefined();
    const fence = storeMock.transitionRunStatus.mock.calls[0] as unknown[];
    expect(fence.slice(0, 3)).toEqual([RUN.id, "pending_approval", "running"]);
    expect(fence[3]).toMatchObject({ pauseFence: { token: "tok-fake", generation: 1, keepsSenderAlive: true } });
    expect(pauseClaimFake.keepSenderAlive).toHaveBeenCalledTimes(1);
    expect((pauseClaimFake.keepSenderAlive.mock.calls[0] as unknown[])[0]).toEqual(REF);
    expect(keeperStop).toHaveBeenCalledTimes(1);
    const seen = order(storeMock.transitionRunStatus, pauseClaimFake.keepSenderAlive, sendTask, handleResumedLegTaskState, keeperStop, pauseClaimFake.settlePauseSend);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    // A send that was answered clears the time: no sweep reads the run.
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });

  it("a send that throws after the person's answer is settled with sendFailed, so the sweep ends the run", async () => {
    sendTask.mockRejectedValueOnce(new Error("the flow runtime timed out"));
    await expect(resume()).rejects.toThrow("the flow runtime timed out");
    expect(row.status, "the fence moved the run to running").toBe("running");
    expect(handleResumedLegTaskState).not.toHaveBeenCalled();
    expect(pauseClaimFake.settlePauseSend).toHaveBeenCalledTimes(1);
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[0]).toEqual(REF);
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toEqual({ sendFailed: true });
    const seen = order(pauseClaimFake.keepSenderAlive, sendTask, keeperStop, pauseClaimFake.settlePauseSend);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it("a handling of the reply that throws is settled with sendFailed too", async () => {
    handleResumedLegTaskState.mockRejectedValueOnce(new Error("the handling failed"));
    await expect(resume()).rejects.toThrow("the handling failed");
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toEqual({ sendFailed: true });
    const seen = order(pauseClaimFake.keepSenderAlive, handleResumedLegTaskState, keeperStop, pauseClaimFake.settlePauseSend);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it("a reply the handler did not apply (the run moved on) answers with the run's real status, not the reply's", async () => {
    // The dead-sender sweep took the send over and ended the run before the reply came back: the handler applies
    // nothing and says so. The reply would read as a pause at the next gate.
    handleResumedLegTaskState.mockImplementationOnce(async (args) => {
      row.status = "failed";
      args.onAnswerNotApplied?.();
    });
    const answer = await resume();
    expect(answer).toMatchObject({ runId: RUN.id, status: "failed" });
    expect(answer.error).toBe("The answer was sent, but the run had moved on before its reply came back, so the reply was not applied.");
    expect(answer.message).toBeUndefined();
    // The send itself returned: the settle is an ordinary one.
    expect((pauseClaimFake.settlePauseSend.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });

  it("a fence lost to a stop starts no keeper and sends nothing", async () => {
    storeMock.transitionRunStatus.mockImplementationOnce(async (runId: string, from: string, to: string) => {
      row.status = "stopped";
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    });
    const answer = await resume();
    expect(answer.error).toBe("Run was stopped before the answer was sent; nothing was sent.");
    expect(pauseClaimFake.keepSenderAlive).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
    expect(pauseClaimFake.settlePauseSend).not.toHaveBeenCalled();
  });
});
