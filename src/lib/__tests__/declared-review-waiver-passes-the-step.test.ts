/**
 * A REVIEW WAIVER SET ON THE LIFECYCLE SCREEN TAKES EFFECT AT A DECLARED REVIEW
 * STEP (cinatra#6532).
 *
 * THE RULE. What a person sets on an agent lifecycle screen takes effect for
 * every agent, whatever the agent declares. A person waives the review on the
 * review policy screen: the organization's policy then forbids the review for
 * that work. An agent whose flow declares a review step of its own used to stop
 * there anyway: the review core declined, and the run fell through to the
 * ordinary human gate and waited for a person.
 *
 * WHAT THIS READS. A made-up agent whose one step declares a review
 * (`artifactReviewTargetsInput`), driven through the run executor's real handler
 * of the worker's first dispatch (packages/agents/src/execution.ts
 * `handleFirstDispatchTaskState`, with the attempt that dispatch bound), and
 * through the review-gate resume delivery's replay of a recorded answer
 * (packages/agents/src/artifact-review-resume-delivery.ts). The seam's review
 * decision is the REAL core (`proveReviewBinding`, `decideReviewPolicy`,
 * `decideDeclaredReview`) over an organization rule this suite sets: `forbidden`
 * (the waiver) or `silent` (no rule). The doubles are the leaf reads only: the
 * run store, the gate store, the resume intent store, the flow runtime's client
 * and the run token.
 *
 *   - waived: the step passes with no human gate. The flow runtime receives the
 *     approval marker with `review.decision` "waived", and the run goes on to
 *     its end.
 *     The flow's answer may come back still `working`: the run stays running
 *     until the flow's answer is terminal (the resume road's own wait).
 *   - a stop, or a stop and a new attempt, between the waiver decision and the
 *     resume: nothing is resumed and no credential is minted.
 *   - the resume delivery replays a recorded answer that stops at a waived
 *     step: the waiver is not applied on that road. The run stops at the
 *     ordinary human gate, as before the waiver existed; nothing is sent.
 *   - not waived: the same agent stops for the review (the review surface).
 *   - a decline that is not the person's waiver (an unusable marker) keeps the
 *     ordinary human gate: no silent pass.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  decideDeclaredReview,
  decideReviewPolicy,
  proveReviewBinding,
  DECLARED_REVIEW_DESTINATION_CLASS,
  DECLARED_REVIEW_ORIGIN_KIND,
} from "@/lib/lifecycle/lifecycle-review-core";
import type { PolicyBound } from "@/lib/lifecycle/lifecycle-policy";
import { planPerArtifactReviewGates } from "@/lib/artifacts/artifact-review-target";

const { onInterruptSpy, sendTaskSpy, getTaskSpy, bindResumeLegToTaskSpy, recordLegEndedSpy } = vi.hoisted(() => ({
  recordLegEndedSpy: vi.fn(async () => undefined),
  onInterruptSpy: vi.fn(),
  sendTaskSpy: vi.fn(),
  getTaskSpy: vi.fn(),
  bindResumeLegToTaskSpy: vi.fn(async () => true),
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
    readLatestAgUiInterrupt: async () => {
      const last = onInterruptSpy.mock.calls.at(-1) as
        | [Record<string, unknown>, string, Record<string, unknown>, string, string?]
        | undefined;
      if (!last) return null;
      const [schema, xRenderer, values, reviewTaskId, fieldName] = last;
      return { schema, xRenderer, values, reviewTaskId, fieldName };
    },
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = onInterruptSpy;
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

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(async (): Promise<unknown> => null),
  readAgentTemplateById: vi.fn(),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(code: string, msg: string) {
      super(msg);
      this.code = code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
  updateAgentRunStepResults: vi.fn(async () => undefined),
  readAgentRunByTaskId: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("../../../packages/agents/src/store", () => storeMock);
// The review-gate resume delivery's intent store: a lease that renews, and the
// claim read the test sets.
const intentStoreMock = vi.hoisted(() => ({
  readResumeIntentClaim: vi.fn(async (): Promise<unknown> => null),
  renewResumeIntentLease: vi.fn(async () => true),
  markResumeIntentDelivered: vi.fn(async () => true),
}));
vi.mock("../../../packages/agents/src/artifact-review-gate-store", () => intentStoreMock);
// The publish hold every resume reads before it sends (cinatra#4150): no
// decision is open for this run, unless a test opens one.
const publishHold = vi.hoisted(() => ({ latest: null as unknown }));
vi.mock("../../../packages/agents/src/publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => publishHold.latest,
}));
// The made-up agent declares no artifact output, so its end files none.
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeRunArtifacts: vi.fn(async () => []),
}));
// The flow's end asks whether a produced output holds the run for a review; this
// made-up agent produces none.
vi.mock("../../../packages/agents/src/run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));
vi.mock("../../../packages/agents/src/trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../../../packages/agents/src/skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../../../packages/agents/src/wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => fetch),
  describeWayflowDispatchError: vi.fn(() => "wayflow error"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../../../packages/agents/src/wayflow-run-token-carrier", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, mintResumeRunTokenMetadata: vi.fn(async () => ({ cinatra_run_token: "leg-token" })) };
});
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    rememberLatestWayflowGateTask: vi.fn(async () => undefined),
    rememberWayflowGateTask: vi.fn(async () => undefined),
    getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
    createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskSpy, getTask: getTaskSpy })),
  };
});
// The resumed leg is bound to this step and attempt; the run row is a double.
vi.mock("../../../packages/agents/src/run-transition", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual, bindResumeLegToTask: bindResumeLegToTaskSpy, bindDispatchAnswer: async () => true, recordExecutionLegEnded: recordLegEndedSpy };
});
import { mintResumeRunTokenMetadata } from "../../../packages/agents/src/wayflow-run-token-carrier";

import { handleFirstDispatchTaskState } from "../../../packages/agents/src/execution";
import { deliverArtifactReviewResumeIntent } from "../../../packages/agents/src/artifact-review-resume-delivery";
import type { AgentRunRecord } from "../../../packages/agents/src/store";

const TEST_AUTHORITY = { orgId: "org-made-up", can: () => true };

// THE PERSON'S SETTING on the review policy screen, as the organization rule the
// policy store resolves: `forbidden` is the waiver, `silent` is no rule at all.
let orgBound: PolicyBound = "silent";
// The rule for one artifact, where a test gives a step's artifacts different ones.
const boundOf = new Map<string, PolicyBound>();
// The run each decision may look for a person's waiver of (cinatra#6436).
const askedFor: Array<string | null> = [];

const emitSpy = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: true }>>(async () => ({ ok: true as const }));
const readGateSpy = vi.fn(async (): Promise<{ orgId: string; status: string; targets?: unknown } | null> => null);
function bindSeam() {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    // The real core, over the organization rule this suite sets.
    async decideDeclaredReview(input: { targets: unknown; waivableRunId: string | null }) {
      askedFor.push(input.waivableRunId);
      const binding = proveReviewBinding({ kind: "declared-targets", targets: input.targets });
      if (!binding.bound || binding.kind !== "declared-targets") {
        return decideDeclaredReview({ binding, perTarget: [] });
      }
      return decideDeclaredReview({
        binding,
        perTarget: binding.targets.map((target) =>
          decideReviewPolicy({
            artifactType: "made-up-note",
            destinationClass: DECLARED_REVIEW_DESTINATION_CLASS,
            originKind: DECLARED_REVIEW_ORIGIN_KIND,
            humanPresent: false,
            orgRule: { bound: boundOf.get(target.artifactId) ?? orgBound },
          }),
        ),
      });
    },
    emit: emitSpy,
    emitFamily: async (input: { runId: string; orgId: string; reviewTaskId: string; targets: unknown }) => {
      for (const leg of planPerArtifactReviewGates(input)) {
        await emitSpy({ ...input, reviewTaskId: leg.reviewTaskId, targets: leg.targets });
      }
      return { ok: true as const };
    },
    readGate: readGateSpy,
    listGates: async () => [],
  };
}

// THE MADE-UP AGENT: one step, a review it declares over the flow input `notes`.
const REVIEW_STEP = {
  stepNumber: 1,
  nodeType: "input_message",
  requiresApproval: true,
  hitlOwnedBy: "self",
  xRenderer: "@made-up/notes-agent:review",
  artifactReviewTargetsInput: "notes",
};
function bindMadeUpAgent() {
  const template = {
    id: "tmpl-made-up",
    orgId: null,
    name: "Made-up notes agent",
    packageName: "@made-up/notes-agent",
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "none",
    approvalPolicy: { steps: [REVIEW_STEP] },
  };
  storeMock.readAgentTemplateById.mockResolvedValue(template as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(template.approvalPolicy) });
}

const NOTES = [{ artifactId: "note-1", representationRevisionId: "note-1-rev-1" }];

function makeRun(inputParams: Record<string, unknown>): AgentRunRecord {
  return {
    id: "run-made-up",
    templateId: "tmpl-made-up",
    versionId: null,
    runBy: "user-a",
    status: "running",
    inputParams,
    stepResults: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: "ctx-made-up",
    executionAttemptId: "attempt-1",
    parentRunId: null,
    orgId: "org-made-up",
    projectId: null,
  } as unknown as AgentRunRecord;
}

const REVIEW_PAUSE = {
  id: "task-review",
  contextId: "ctx-made-up",
  status: { state: "input-required", message: { parts: [] } },
  metadata: {},
  history: [{ role: "agent", parts: [{ kind: "text", text: "One note to review." }] }],
};
// The flow's answer to the resume: first still working, then its end.
const FLOW_WORKING = {
  id: "task-next",
  contextId: "ctx-made-up",
  status: { state: "working" },
  metadata: {},
  history: [],
};
const FLOW_DONE = {
  id: "task-next",
  contextId: "ctx-made-up",
  status: { state: "completed", message: { parts: [{ kind: "text", text: "Done." }] } },
  metadata: {},
  history: [],
};

async function runToTheReviewStep(
  inputParams: Record<string, unknown> = { notes: NOTES },
  dispatch: { leg?: number; attemptGeneration?: number } = {},
) {
  const run = makeRun(inputParams);
  // The worker's first dispatch, as it calls the handler: with the attempt it bound.
  await handleFirstDispatchTaskState({
    authority: TEST_AUTHORITY,
    runId: run.id,
    run,
    fromStatus: "running",
    task: REVIEW_PAUSE,
    reviewWaiver: { executionAttemptId: "attempt-1" },
    ...dispatch,
  });
}

// Where the run row stands when the waiver path reads it.
const RUNNING_AT_THE_STEP = { id: "run-made-up", status: "running", executionAttemptId: "attempt-1", a2aTaskId: "task-review" };

const completedCalls = () =>
  storeMock.transitionRunStatus.mock.calls.filter((call) => call[2] === "completed");

const parked = () =>
  storeMock.transitionRunStatus.mock.calls.filter((call) => call[2] === "pending_approval");

describe("a review waived on the lifecycle screen passes a declared review step (cinatra#6532)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendTaskSpy.mockResolvedValue(FLOW_WORKING);
    // The flow runtime's read of the next task: its end.
    getTaskSpy.mockResolvedValue(FLOW_DONE);
    storeMock.readAgentRunById.mockResolvedValue(RUNNING_AT_THE_STEP);
    readGateSpy.mockResolvedValue(null);
    bindMadeUpAgent();
    bindSeam();
  });
  afterEach(() => {
    delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
    orgBound = "silent";
    boundOf.clear();
    publishHold.latest = null;
  });

  it("waived: the run goes past the step with no human gate", async () => {
    orgBound = "forbidden";
    await runToTheReviewStep();

    // No gate of any kind: no review surface, no ordinary human gate, no park.
    expect(onInterruptSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(parked()).toEqual([]);

    // The flow's step got the waiver as its answer, in the run's own context.
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
    const { message } = sendTaskSpy.mock.calls[0]![0] as {
      message: { contextId: string; metadata: unknown; parts: Array<{ text: string }> };
    };
    expect(message.contextId).toBe("ctx-made-up");
    expect(message.metadata).toEqual({ cinatra_run_token: "leg-token" });
    // The credential is the claimed mint, under the attempt this leg runs in.
    expect(mintResumeRunTokenMetadata).toHaveBeenCalledWith("run-made-up", { executionAttemptId: "attempt-1" });
    expect(message.parts[0]!.text).toBe(JSON.stringify({
      approved: true,
      review: {
        envelopeVersion: 1,
        decision: "waived",
        reviewTaskId: "wayflow-task-review",
        comment: null,
        targets: NOTES,
        // cinatra#6846: the decision on each of the step's artifacts.
        artifacts: NOTES.map((note) => ({ ...note, decision: "waived", comment: null })),
      },
    }));

    // And the run reached the flow's end, bound to this step and attempt.
    expect(bindResumeLegToTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({ claimed: { a2aTaskId: "task-review", executionAttemptId: "attempt-1" }, taskId: "task-next" }),
    );
    expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(
      "run-made-up",
      "running",
      "completed",
      expect.anything(),
      TEST_AUTHORITY,
    );
  });

  it("waived: a resume that answers `working` leaves the run running until the terminal answer", async () => {
    orgBound = "forbidden";
    const completedWhilePolled: number[] = [];
    let polls = 0;
    getTaskSpy.mockImplementation(async () => {
      completedWhilePolled.push(completedCalls().length);
      polls += 1;
      return polls === 1 ? FLOW_WORKING : FLOW_DONE;
    });
    await runToTheReviewStep();

    // The flow was asked again while it worked, and the run did not end then.
    const polled = getTaskSpy.mock.calls;
    expect(polled).toHaveLength(2);
    expect(polled.every((call) => call[0] === "task-next")).toBe(true);
    expect(completedWhilePolled).toEqual([0, 0]);
    // Only the terminal answer ends the run.
    expect(completedCalls()).toHaveLength(1);
    expect(parked()).toEqual([]);
  });

  it("waived, but the run was stopped before the resume: no resume and no credential", async () => {
    orgBound = "forbidden";
    storeMock.readAgentRunById.mockResolvedValue({ ...RUNNING_AT_THE_STEP, status: "stopped" });
    await runToTheReviewStep();

    expect(mintResumeRunTokenMetadata).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(bindResumeLegToTaskSpy).not.toHaveBeenCalled();
    expect(completedCalls()).toEqual([]);
    expect(parked()).toEqual([]);
  });

  it("waived, but the run was stopped and started again under a new attempt: the old leg resumes nothing", async () => {
    orgBound = "forbidden";
    storeMock.readAgentRunById.mockResolvedValue({ ...RUNNING_AT_THE_STEP, executionAttemptId: "attempt-2" });
    await runToTheReviewStep();

    expect(mintResumeRunTokenMetadata).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(completedCalls()).toEqual([]);
    expect(parked()).toEqual([]);
  });

  it("waived, but the run was stopped after the credential and before the send: nothing is sent", async () => {
    orgBound = "forbidden";
    storeMock.readAgentRunById
      .mockResolvedValueOnce(RUNNING_AT_THE_STEP)
      .mockResolvedValue({ ...RUNNING_AT_THE_STEP, status: "stopped" });
    await runToTheReviewStep();

    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(completedCalls()).toEqual([]);
  });

  // cinatra#5961: the repair of a stopped run reads this end; no later answer of the leg records it.
  it.each([
    ["before the resume", () => storeMock.readAgentRunById.mockResolvedValue({ ...RUNNING_AT_THE_STEP, status: "stopped" }), 0],
    ["after the credential", () => storeMock.readAgentRunById
      .mockResolvedValueOnce(RUNNING_AT_THE_STEP).mockResolvedValue({ ...RUNNING_AT_THE_STEP, status: "stopped" }), 0],
    ["while the flow worked on the resume", () => bindResumeLegToTaskSpy.mockResolvedValueOnce(false), 1],
  ])("waived, but the run was stopped %s: the end of the leg this dispatch started is recorded", async (_when, stop, sent) => {
    orgBound = "forbidden";
    stop();
    await runToTheReviewStep(undefined, { leg: 7, attemptGeneration: 0 });

    expect(sendTaskSpy).toHaveBeenCalledTimes(sent);
    expect(completedCalls()).toEqual([]);
    expect(recordLegEndedSpy.mock.calls).toEqual([[{ runId: "run-made-up", orgId: "org-made-up", leg: 7 }, TEST_AUTHORITY]]);
  });

  it("waived: the resume delivery's replay of a recorded answer at the waived step stops the run at the human gate, as before the waiver", async () => {
    orgBound = "forbidden";
    // A delivery resumed the run at an earlier gate; the flow answered with the
    // waived review step, the answer was recorded, and the worker died before
    // its handler finished. The run still runs under the delivery's claim.
    const run = { ...makeRun({ notes: NOTES }), a2aTaskId: "task-earlier" } as AgentRunRecord;
    storeMock.readAgentRunByTaskId.mockResolvedValue(run);
    intentStoreMock.readResumeIntentClaim.mockResolvedValue({ runClaimed: true, result: REVIEW_PAUSE });

    const outcome = await deliverArtifactReviewResumeIntent({
      gateId: "gate-earlier",
      runId: run.id,
      reviewTaskId: "wayflow-task-earlier",
      kind: "approve",
      responseText: JSON.stringify({ approved: true }),
      status: "delivering",
      attempts: 1,
      leaseToken: "lease-1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runClaimedAt: new Date(),
      resumeTaskResult: REVIEW_PAUSE,
    } as never);

    // Nothing is sent and no credential is minted: the replay sends nothing.
    expect(mintResumeRunTokenMetadata).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    // The answer is applied bound to the gate the delivery claimed.
    expect(bindResumeLegToTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({ claimed: { a2aTaskId: "task-earlier", executionAttemptId: "attempt-1" }, taskId: "task-review" }),
    );
    // The run stops at the step's ordinary human gate, as it did before the waiver.
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const [, xRenderer] = onInterruptSpy.mock.calls[0]!;
    expect(xRenderer).toBe("@made-up/notes-agent:review");
    expect(parked()).toHaveLength(1);
    expect(parked()[0]!.slice(0, 3)).toEqual(["run-made-up", "running", "pending_approval"]);
    expect(completedCalls()).toEqual([]);
    // And the intent is done: the run is settled at its gate, not left running.
    expect(intentStoreMock.markResumeIntentDelivered).toHaveBeenCalledWith("gate-earlier", "lease-1");
    expect(outcome).toBe("delivered");
  });

  it("waived, but a publish decision of the run is open: nothing is sent and the step keeps the human gate", async () => {
    orgBound = "forbidden";
    publishHold.latest = { id: "decision-1", status: "pending", current: true };
    await runToTheReviewStep();

    expect(mintResumeRunTokenMetadata).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(parked()).toHaveLength(1);
  });

  it("a person's own waiver is looked for on the first dispatch, and on no road that cannot pass a waived step (cinatra#6436)", async () => {
    askedFor.length = 0;
    await runToTheReviewStep();
    const run = makeRun({ notes: NOTES });
    await handleFirstDispatchTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: REVIEW_PAUSE });
    expect(askedFor).toEqual(["run-made-up", null]);
  });

  it("not waived: the same agent still stops for the review", async () => {
    orgBound = "silent";
    await runToTheReviewStep();

    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(parked()).toHaveLength(1);
  });

  // red-first-expect: AssertionError
  it("waived for some artifacts only: the others are reviewed, and their reviews are told what the answer states (cinatra#6846)", async () => {
    const notes = ["note-1", "note-2", "note-3"].map((id) => ({ artifactId: id, representationRevisionId: `${id}-rev-1` }));
    boundOf.set("note-2", "forbidden");
    const order = notes.map((note) => ({ ...note, waived: note === notes[1] }));
    await runToTheReviewStep({ notes });

    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(parked()).toHaveLength(1);
    expect(emitSpy.mock.calls.map(([input]) => [input.reviewTaskId, input.targets, input.answerOrder])).toEqual([
      ["wayflow-task-review", [notes[0]], order],
      ["wayflow-task-review#2", [notes[2]], order],
    ]);
  });

  it("a decline that is not the waiver (an unusable marker) keeps the ordinary human gate", async () => {
    orgBound = "forbidden";
    await runToTheReviewStep({ notes: "not a target set" });

    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const [, xRenderer] = onInterruptSpy.mock.calls[0]!;
    expect(xRenderer).toBe("@made-up/notes-agent:review");
    expect(parked()).toHaveLength(1);
  });

  it("a waiver with a usable pending gate of this run routes to that gate, never past it", async () => {
    orgBound = "forbidden";
    readGateSpy.mockResolvedValue({ orgId: "org-made-up", status: "pending", targets: NOTES });
    await runToTheReviewStep();

    expect(sendTaskSpy).not.toHaveBeenCalled();
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(parked()).toHaveLength(1);
  });
});

describe("the review core tells the person's waiver from every other decline (cinatra#6532)", () => {
  const TWO = [
    { artifactId: "note-1", representationRevisionId: "note-1-rev-1" },
    { artifactId: "note-2", representationRevisionId: "note-2-rev-1" },
  ];
  const decide = (bounds: PolicyBound[], requestedSkips?: Array<"review">) => {
    const binding = proveReviewBinding({ kind: "declared-targets", targets: TWO });
    return decideDeclaredReview({
      binding,
      perTarget: bounds.map((bound) =>
        decideReviewPolicy({
          artifactType: "made-up-note",
          destinationClass: DECLARED_REVIEW_DESTINATION_CLASS,
          originKind: DECLARED_REVIEW_ORIGIN_KIND,
          humanPresent: false,
          orgRule: { bound },
          manifest: requestedSkips ? ({ requestedSkips } as never) : undefined,
        }),
      ),
    });
  };

  it("the organization's policy forbids the review for every target: waived", () => {
    expect(decide(["forbidden", "forbidden"])).toMatchObject({ review: false, waived: true });
  });

  it("the agent's own declared skip is not the person's waiver", () => {
    expect(decide(["silent", "silent"], ["review"])).toMatchObject({ review: false, waived: false });
  });

  it("a set the waiver covers only in part is not a waiver", () => {
    expect(decide(["forbidden", "silent"], ["review"])).toMatchObject({ review: false, waived: false });
  });

  // red-first-expect: AssertionError
  it("a set waived in part states the waived artifact in the step's order (cinatra#6846)", () => {
    expect(decide(["forbidden", "silent"])).toMatchObject({ review: true, targets: [TWO[1]], answerOrder: [{ ...TWO[0], waived: true }, { ...TWO[1], waived: false }] });
    expect(decide(["silent", "forbidden"])).toMatchObject({ review: true, targets: [TWO[0]], answerOrder: [{ ...TWO[0], waived: false }, { ...TWO[1], waived: true }] });
  });

  it("an artifact dropped by the agent's own declared skip is not named as waived, and a set reviewed whole names none (cinatra#6846)", () => {
    for (const decision of [decide(["required", "silent"], ["review"]), decide(["silent", "silent"])]) {
      expect(decision.review).toBe(true);
      expect(decision).not.toHaveProperty("answerOrder");
    }
  });

  it("an unusable marker is not a waiver", () => {
    expect(
      decideDeclaredReview({ binding: proveReviewBinding({ kind: "declared-targets", targets: "x" }), perTarget: [] }),
    ).toMatchObject({ review: false, waived: false });
  });
});
