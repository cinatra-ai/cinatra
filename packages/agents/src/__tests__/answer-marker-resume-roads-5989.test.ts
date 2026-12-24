/**
 * cinatra#5989 — every answer the host sends into a waiting run is marked as an answer.
 *
 * The runtime refuses an answer for a context it has no conversation for (it restarted, or the agent was installed
 * again, while the run waited) instead of starting the flow from its beginning. It can only do so when the message says
 * it is an answer. This suite drives two answer roads through their own call sites, with the REAL metadata carrier
 * (wayflow-run-token-carrier.ts), and reads what reaches the wire: the resume tool (agent_run_resume,
 * run-resume-under-claim.ts) and Continue (review-task-actions.ts, whose resume builder the publish card's Allow
 * shares). The review-gate delivery and the operator's orchestrator resume are read the same way in
 * artifact-review-resume-delivery.test.ts and answer-marker-orchestrator-resume-5989.test.ts; a first dispatch, which
 * is no answer, in execution-first-dispatch-binds-source-3745.test.ts.
 *
 * Setup follows resume-message-before-fence-4245.test.ts, without its carrier double.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

import { RunTransitionError } from "../run-status";
import { CINATRA_ANSWER_MESSAGE_KEY, CINATRA_PUBLISH_DECISION_MESSAGE_KEY, CINATRA_RUN_TOKEN_MESSAGE_KEY } from "@/lib/agent-run-token";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  // cinatra#5290: the choice check reads the steps bound to the run; none here.
  readRunPauseSteps: vi.fn(async () => null),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
  // The real carrier records the minted credential's hash here.
  setAgentRunTokenHash: vi.fn(async () => undefined),
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../store", () => storeMock);
// The carrier's two reads of the run's template and repair: neither applies to this run.
vi.mock("../regenerate-segment", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  refuseRegenerateSegmentResume: async () => undefined,
}));
vi.mock("../step-snapshots", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readSnapshotNodesMetadataForRun: async () => ({}),
}));
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
  readUnusedReleasedDecisionId: async (runId: string) => released.read(runId),
}));
// cinatra#6042: the released decision the real carrier reads for the run.
const released = vi.hoisted(() => ({ read: vi.fn(async (_runId: string): Promise<string | null> => null) }));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async () => "captured-prompt",
  readDurableHitlGateForContinue: async () => null,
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
import { resumeWayflowUnderPauseClaim } from "../run-resume-under-claim";

const RUN = {
  id: "run-answer-5989",
  templateId: "tpl-answer-5989",
  orgId: "org-1",
  runBy: "reader-answer",
  authPolicy: null,
  a2aContextId: "ctx-answer-5989",
  a2aTaskId: "task-answer-5989",
  pauseGeneration: 1,
};
const liveRun = () => ({ ...RUN, status: row.status });

function arrange() {
  row.status = "pending_approval";
  storeMock.readAgentRunByTaskId.mockImplementation(async () => liveRun());
  storeMock.readAgentRunById.mockImplementation(async () => liveRun());
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: RUN.templateId,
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
  sendTask.mockImplementation(async () => ({ id: "task-next", contextId: RUN.a2aContextId, status: { state: "input-required" } }));
}

/** The metadata of the one message the road sent. */
function sentMetadata(): Record<string, unknown> {
  expect(sendTask).toHaveBeenCalledTimes(1);
  const request = sendTask.mock.calls[0]![0] as { message: { metadata?: Record<string, unknown> } };
  return request.message.metadata ?? {};
}

beforeAll(async () => {
  arrange();
  await approveReviewTaskInternal("wayflow-gate-answer-5989", RUN.runBy).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
});

describe("cinatra#5989 — an answer is marked as an answer on the wire", () => {
  it("the resume tool (agent_run_resume) marks its message, beside the run token the real carrier minted", async () => {
    const answer = await resumeWayflowUnderPauseClaim({
      run: { ...RUN, status: "pending_approval" } as never,
      client: { sendTask } as never,
      resumeText: "go on",
      prompt: { agentId: "@cinatra-ai/blog-idea-generator", message: "go on", submittedValues: null },
      authority: { orgId: RUN.orgId } as never,
      readRun: async () => liveRun(),
    });
    expect(answer.error).toBeUndefined();
    const metadata = sentMetadata();
    expect(metadata[CINATRA_ANSWER_MESSAGE_KEY]).toBe(true);
    expect(typeof metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });

  /** A runtime that refused the answer: it has no conversation for the context. */
  const refusedTask = () => ({
    id: "task-next", contextId: RUN.a2aContextId, kind: "task", status: { state: "failed" },
    history: [
      { role: "user", parts: [{ kind: "text", text: "go on" }] },
      { role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: "conversation_unknown" } }] },
    ],
  });

  // red-first-pin: a refusal reaches the handler on the resume tool, which fails the run with the plain reason
  it("a refusal reaches the handler on the resume tool, which fails the run with the plain reason", async () => {
    sendTask.mockImplementationOnce(async () => refusedTask());
    await resumeWayflowUnderPauseClaim({
      run: { ...RUN, status: "pending_approval" } as never,
      client: { sendTask } as never,
      resumeText: "go on",
      prompt: { agentId: "@cinatra-ai/blog-idea-generator", message: "go on", submittedValues: null },
      authority: { orgId: RUN.orgId } as never,
      readRun: async () => liveRun(),
    });
    // The handler's own failed branch turns the code into the reason (execution-first-dispatch-binds-source-3745.test.ts).
    expect(handleWayflowTaskState).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining(refusedTask()) }));
  });

  // red-first-pin: a refusal reaches the handler on Continue, which fails the run with the plain reason
  it("a refusal reaches the handler on Continue, which fails the run with the plain reason", async () => {
    sendTask.mockImplementationOnce(async () => refusedTask());
    await approveReviewTaskInternal("wayflow-gate-answer-5989", RUN.runBy);
    expect(handleWayflowTaskState).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining(refusedTask()) }));
  });

  it("Continue on a waiting run (and so the publish card's Allow, which sends through the same resume) marks its message", async () => {
    await approveReviewTaskInternal("wayflow-gate-answer-5989", RUN.runBy);
    const metadata = sentMetadata();
    expect(metadata[CINATRA_ANSWER_MESSAGE_KEY]).toBe(true);
    expect(typeof metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });
});

// The stopped run's resume and the review delivery are read the same way in answer-marker-orchestrator-resume-5989.test.ts
// and artifact-review-resume-delivery.test.ts; which decision qualifies, in publish-decision-store.test.ts.
describe("cinatra#6042 — a resume names the run's released decision on the wire", () => {
  const ROADS: Array<[string, () => Promise<unknown>]> = [
    ["the resume tool", () => resumeWayflowUnderPauseClaim({
      run: { ...RUN, status: "pending_approval" } as never,
      client: { sendTask } as never,
      resumeText: "go on",
      prompt: { agentId: "@example-org/made-up-agent", message: "go on", submittedValues: null },
      authority: { orgId: RUN.orgId } as never,
      readRun: async () => liveRun(),
    })],
    ["Continue", () => approveReviewTaskInternal("wayflow-gate-answer-5989", RUN.runBy)],
  ];

  // red-first-expect: expected undefined to be 'decision-2'
  it.each(ROADS)("%s carries it, read for this run", async (_road, resume) => {
    released.read.mockResolvedValueOnce("decision-2");
    await resume();
    expect(sentMetadata()[CINATRA_PUBLISH_DECISION_MESSAGE_KEY]).toBe("decision-2");
    expect(released.read).toHaveBeenCalledWith(RUN.id);
  });

  it.each(ROADS)("%s carries what it carried before when there is none, or it cannot be read", async (_road, resume) => {
    released.read.mockResolvedValueOnce(null);
    await resume();
    expect(sentMetadata()).not.toHaveProperty(CINATRA_PUBLISH_DECISION_MESSAGE_KEY);
    sendTask.mockClear();
    row.status = "pending_approval";
    released.read.mockRejectedValueOnce(new Error("db down"));
    await resume();
    expect(sentMetadata()).not.toHaveProperty(CINATRA_PUBLISH_DECISION_MESSAGE_KEY);
    expect(sentMetadata()[CINATRA_ANSWER_MESSAGE_KEY]).toBe(true);
  });
});
