import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#3007 — the executor asks about the review BEFORE it writes a terminal
// status, and writes none when the answer holds the run.
//
// The ordering itself is proved on the rows in
// `produced-review-ordering.integration.test.ts`. What is proved HERE is the
// WIRING, at the one place the defect lived: `handleWayflowTaskState`'s terminal
// tail used to await materialization and then transition, with no reference to
// any review. Three properties:
//
//   1. The hold is consulted, and it is consulted BEFORE any transitionRunStatus
//      call — on the success edge and on the materialization-FAILURE edge alike,
//      because a failed run's produced output opens a review just the same.
//   2. A held run writes NO terminal status and announces no terminal AG-UI
//      event: the run is waiting, and a run that is waiting has not finished.
//   3. An unheld run is byte-identical to today — same transition, same meta,
//      same events — so a run whose output opens no review pays nothing.
//
// The withheld terminal write handed to the hold is asserted too: it is the
// transition the executor WOULD have made, verdict, error and derivation capture
// included, because that is what the decision later performs.

const { publishAgUiEventSpy, materializeRunArtifactsSpy, holdSpy, readBackSpy } = vi.hoisted(
  () => ({
    publishAgUiEventSpy: vi.fn(async () => undefined),
    materializeRunArtifactsSpy: vi.fn(async () => [] as Array<Record<string, unknown>>),
    holdSpy: vi.fn(async () => ({ held: false, reason: "no-produced-output" }) as {
      held: boolean;
      reason: string;
    }),
    /** The human gate's read-back. `null` is the miss that drives the seam to its
     *  `failRun` callback — the one seam this suite could not previously reach. */
    readBackSpy: vi.fn(
      async () => null as { reviewTaskId: string; xRenderer: string | null } | null,
    ),
  }),
);

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: publishAgUiEventSpy,
    readLatestAgUiInterrupt: readBackSpy,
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

vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeRunArtifacts: materializeRunArtifactsSpy,
}));

vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: holdSpy,
}));

const storeMock = vi.hoisted(() => ({
  appendAgentRunMessage: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  // cinatra#3089: a pause reads the steps its dispatch compiled from the mounted source; none until the test binds them.
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => { throw new Error("no pause steps were compiled from the source bound to the run"); }),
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
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../db", () => ({
  db: {
    select: ({ highWater }: Record<string, unknown>) => ({
      from: () => ({
        where: () => highWater ? [{ highWater: null }] : { limit: async () => [] },
      }),
    }),
  },
}));
// cinatra#3089: the steps the dispatch compiled from the mounted source and bound with it: here the template's policy as
// it was when the test bound it (a copy), never a later template read; with no policy, none compiled (the reader refuses).
function bindTemplate(t: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue(t as never);
  const read = t as { approvalPolicy?: unknown } | null | undefined;
  if (read?.approvalPolicy === undefined || read.approvalPolicy === null) storeMock.readRunPauseSteps.mockRejectedValue(new Error("no pause steps were compiled from the source bound to the run"));
  else storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(read.approvalPolicy) });
}
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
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
const enqueueBackgroundJobSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: enqueueBackgroundJobSpy }));

import {
  handleWayflowTaskState,
  failRunOnWayflowDispatchError,
  finalizeExternalA2ARun,
  recoverProducedReviewHold,
  ProducedReviewHoldUnpersistedError,
  PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES,
  CINATRA_ENDNODE_OUTPUTS_SENTINEL,
} from "../execution";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-3007", can: () => true };

function makeRun(): AgentRunRecord {
  return {
    id: "run-3007",
    templateId: "tmpl-3007",
    versionId: null,
    runBy: "user-a",
    status: "running",
    inputParams: {},
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: "1.0.0",
    a2aTaskId: "task-3007",
    a2aContextId: "ctx-3007",
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    authPolicy: null,
    orgId: "org-3007",
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
  } as unknown as AgentRunRecord;
}

function completedTask(outputs: Record<string, unknown>, text = "here is the draft") {
  return {
    id: "task-3007",
    contextId: "ctx-3007",
    status: { state: "completed", message: { parts: [] } },
    metadata: {},
    history: [
      { role: "agent", parts: [{ kind: "text", text }] },
      {
        role: "agent",
        parts: [{ kind: "data", data: { [CINATRA_ENDNODE_OUTPUTS_SENTINEL]: outputs } }],
      },
    ],
  };
}

function holdInput() {
  const call = holdSpy.mock.calls.at(-1) as unknown as [Record<string, unknown>, unknown];
  return call?.[0];
}

function agUiEventTypes(): string[] {
  return publishAgUiEventSpy.mock.calls.map(
    (c) => (c as unknown as [string, { type?: string }])[1]?.type ?? "",
  );
}

async function run(fromStatus: "running" | "pending_approval" = "running") {
  await handleWayflowTaskState({
    authority: TEST_AUTHORITY,
    runId: "run-3007",
    run: makeRun(),
    fromStatus,
    task: completedTask({ title: "T", content: "C" }),
  });
}

describe("cinatra#3007 — the review question precedes the terminal write", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    materializeRunArtifactsSpy.mockResolvedValue([]);
    holdSpy.mockResolvedValue({ held: false, reason: "no-produced-output" });
    readBackSpy.mockResolvedValue(null);
  });

  it("HELD: no terminal transition, no RUN_FINISHED — the run is waiting, not finished", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      { ok: true, outputId: "draft", nodeId: "end", extension: "@cinatra-ai/blog-post-artifact" },
    ]);
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await run();

    expect(holdSpy).toHaveBeenCalledTimes(1);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_FINISHED");
    expect(enqueueBackgroundJobSpy).not.toHaveBeenCalled();
  });

  it("holds the declared answer after blank text", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });
    await handleWayflowTaskState({
      authority: TEST_AUTHORITY,
      runId: "run-3007",
      run: makeRun(),
      fromStatus: "running",
      task: completedTask({ draft: "Declared" }, "  "),
    });
    expect(holdInput().withheld).toHaveProperty("finalResponse", "Declared");
    expect(storeMock.appendAgentRunMessage).not.toHaveBeenCalled();
  });

  it("HELD carries the terminal write the executor would have made — verdict + derivation", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      { ok: true, outputId: "draft", nodeId: "end", extension: "@cinatra-ai/blog-post-artifact" },
    ]);
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await run();

    const input = holdInput() as {
      runId: string;
      orgId: string;
      fromStatus: string;
      stepResults: Array<Record<string, unknown>>;
      withheld: { status: string; error?: string; derivationOutbox?: Record<string, unknown> };
    };
    expect(input.runId).toBe("run-3007");
    expect(input.orgId).toBe("org-3007");
    expect(input.fromStatus).toBe("running");
    expect(input.withheld.status).toBe("completed");
    expect(input.withheld.error).toBeUndefined();
    expect(input.withheld).toHaveProperty("finalResponse", "here is the draft");
    expect(storeMock.appendAgentRunMessage).not.toHaveBeenCalled();
    // THE WITHHELD WRITE IS THE TERMINAL WRITE, WHOLE. cinatra#3029 (PR 3311)
    // retired the response-text derivation outbox on this path, so there is no
    // outbox left to ride with the hold — and the payload must say so rather
    // than carry a key the terminal write below no longer writes.
    expect(input.withheld.derivationOutbox).toBeUndefined();
    // ...and the payload is the terminal one, materialization outcomes included.
    expect(input.stepResults[0]?.kind).toBe("wayflow_response");
    expect(input.stepResults[0]?.artifact_materializations).toHaveLength(1);
  });

  it("HELD on the materialization-FAILURE edge too, carrying the failure as the withheld write", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      {
        ok: false,
        outputId: "draft",
        nodeId: "end",
        extension: "@cinatra-ai/blog-post-artifact",
        error: 'contentFrom output "content" did not resolve to a string',
      },
    ]);
    holdSpy.mockResolvedValue({ held: true, reason: "awaiting-orchestration" });

    await run();

    const input = holdInput() as { withheld: { status: string; error?: string } };
    expect(input.withheld.status).toBe("failed");
    expect(String(input.withheld.error)).toContain("did not resolve to a string");
    // The run is NOT failed yet — it is parked, and the decision performs that
    // failure. No terminal write, no RUN_ERROR announcement.
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  it("NOT HELD: the success edge is byte-identical to before — same transition, same meta", async () => {
    await run();

    expect(holdSpy).toHaveBeenCalledTimes(1);
    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    const [runId, from, to, meta] = calls[0];
    expect([runId, from, to]).toEqual(["run-3007", "running", "completed"]);
    expect(meta?.completedAt).toBeInstanceOf(Date);
    // No derivation outbox on this edge since cinatra#3029 (PR 3311) retired it.
    expect(meta?.derivationOutbox).toBeUndefined();
    expect(agUiEventTypes()).toContain("RUN_FINISHED");
  });

  it("NOT HELD on the failure edge: the #2486 honesty verdict is unchanged", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      {
        ok: false,
        outputId: "(binding-resolution)",
        nodeId: null,
        extension: null,
        error: "failed to load the run package's artifact bindings",
      },
    ]);

    await run();

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toBe("failed");
    expect(String(calls[0][3]?.error)).toContain("(binding-resolution)");
    expect(agUiEventTypes()).toContain("RUN_ERROR");
  });

  it("the hold is asked BEFORE any terminal transition, never after", async () => {
    const order: string[] = [];
    holdSpy.mockImplementation(async () => {
      order.push("hold");
      return { held: false, reason: "no-produced-output" };
    });
    storeMock.transitionRunStatus.mockImplementation(async () => {
      order.push("transition");
      return undefined;
    });

    await run();

    expect(order).toEqual(["hold", "transition"]);
  });

  it("a resume from pending_approval asks the same question, with its own fromStatus", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      { ok: true, outputId: "draft", nodeId: "end", extension: "@cinatra-ai/blog-post-artifact" },
    ]);
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await run("pending_approval");

    expect((holdInput() as { fromStatus: string }).fromStatus).toBe("pending_approval");
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("a THROWING hold seam FAILS CLOSED — a broken seam cannot prove the run owes no review", async () => {
    // The seam is total by contract, so this is the broken-seam case. It records
    // NOTHING, which is the same state as a failed park: writing a terminal
    // status on an unanswerable review question is the defect itself, and
    // returning normally would report success over a hold no later pass can see.
    // So the attempt fails and is re-delivered.
    holdSpy.mockRejectedValue(new Error("the seam itself is broken"));

    await expect(run()).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_FINISHED");
  });

  it("the WayFlow FAILURE branch asks the same question — `failed` is terminal too", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await handleWayflowTaskState({
      authority: TEST_AUTHORITY,
      runId: "run-3007",
      run: makeRun(),
      fromStatus: "running",
      task: {
        id: "task-3007",
        contextId: "ctx-3007",
        status: { state: "failed", message: { parts: [{ kind: "text", text: "the flow failed" }] } },
        metadata: {},
        history: [],
      },
    });

    const input = holdInput() as { withheld: { status: string; error?: string } };
    expect(input.withheld).toEqual({ status: "failed", error: "the flow failed" });
    // A run that parks announces no end, because it has not reached one.
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  it("the WayFlow FAILURE branch is unchanged when nothing holds the run", async () => {
    await handleWayflowTaskState({
      authority: TEST_AUTHORITY,
      runId: "run-3007",
      run: makeRun(),
      fromStatus: "running",
      task: {
        id: "task-3007",
        contextId: "ctx-3007",
        status: { state: "failed", message: { parts: [{ kind: "text", text: "the flow failed" }] } },
        metadata: {},
        history: [],
      },
    });

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect([calls[0][1], calls[0][2]]).toEqual(["running", "failed"]);
    expect(String(calls[0][3]?.error)).toBe("the flow failed");
    expect(agUiEventTypes()).toContain("RUN_ERROR");
  });

  // -------------------------------------------------------------------------
  // The DISPATCH-FAILURE edge. `sendTask` is blocking and the flow runs inside
  // it, calling back into cinatra as it goes — so a transport failure can arrive
  // AFTER the flow has already written an artifact. That output opens a review
  // exactly as a completed run's does, and this edge used to announce RUN_ERROR
  // and write `running -> failed` without ever asking.
  // -------------------------------------------------------------------------
  it("DISPATCH FAILURE with a produced event behind it: no RUN_ERROR, no terminal write", async () => {
    // "A produced event exists and is not orchestrated yet" is exactly what the
    // hold answers `awaiting-orchestration` to.
    holdSpy.mockResolvedValue({ held: true, reason: "awaiting-orchestration" });

    await failRunOnWayflowDispatchError({
      runId: "run-3007",
      orgId: "org-3007",
      runError: "the WayFlow runtime could not be reached (fetch failed)",
      authority: TEST_AUTHORITY,
    });

    expect(holdSpy).toHaveBeenCalledTimes(1);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  it("DISPATCH FAILURE carries the failure it was going to write as the withheld terminal", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await failRunOnWayflowDispatchError({
      runId: "run-3007",
      orgId: "org-3007",
      runError: "the WayFlow runtime could not be reached (fetch failed)",
      authority: TEST_AUTHORITY,
    });

    const input = holdInput() as {
      runId: string;
      orgId: string;
      fromStatus: string;
      withheld: { status: string; error?: string };
    };
    expect([input.runId, input.orgId, input.fromStatus]).toEqual([
      "run-3007",
      "org-3007",
      "running",
    ]);
    expect(input.withheld).toEqual({
      status: "failed",
      error: "the WayFlow runtime could not be reached (fetch failed)",
    });
  });

  it("DISPATCH FAILURE is unchanged when nothing holds the run — RUN_ERROR, then running -> failed", async () => {
    await failRunOnWayflowDispatchError({
      runId: "run-3007",
      orgId: "org-3007",
      runError: "the WayFlow runtime could not be reached (fetch failed)",
      authority: TEST_AUTHORITY,
    });

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect([calls[0][1], calls[0][2]]).toEqual(["running", "failed"]);
    expect(String(calls[0][3]?.error)).toContain("could not be reached");
    expect(agUiEventTypes()).toContain("RUN_ERROR");
  });

  it("DISPATCH FAILURE with a BROKEN hold seam fails closed — no terminal write", async () => {
    holdSpy.mockRejectedValue(new Error("the seam itself is broken"));

    await expect(
      failRunOnWayflowDispatchError({
        runId: "run-3007",
        orgId: "org-3007",
        runError: "the WayFlow runtime could not be reached (fetch failed)",
        authority: TEST_AUTHORITY,
      }),
    ).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  // -------------------------------------------------------------------------
  // An UNPERSISTED hold. Every other held outcome has a durable park behind it,
  // so a later pass converges on its own and the job is genuinely done. This one
  // does not: nothing records that the run still owes a review. Completing the
  // job successfully over that is the shape of the defect, so the seam throws.
  // -------------------------------------------------------------------------
  it("UNPERSISTED hold: the seam THROWS so the attempt is retried, and writes nothing", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    await expect(run()).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_FINISHED");
  });

  it("UNPERSISTED hold on the dispatch-failure edge throws too", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    await expect(
      failRunOnWayflowDispatchError({
        runId: "run-3007",
        orgId: "org-3007",
        runError: "the WayFlow runtime could not be reached (fetch failed)",
        authority: TEST_AUTHORITY,
      }),
    ).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });
});

// ---------------------------------------------------------------------------
// The MID-RUN HUMAN GATE's failure callback. `parkRunOnHumanGate` lands the run
// `failed` when the gate cannot be built, read back or persisted — and `failed`
// is terminal, so a run that already wrote an artifact in an earlier node has
// produced output a review may be open on. The read-back miss below is the
// cheapest way to drive that exact callback through the real seam.
// ---------------------------------------------------------------------------
describe("cinatra#3007 — the mid-run human gate's failure callback asks first", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    materializeRunArtifactsSpy.mockResolvedValue([]);
    holdSpy.mockResolvedValue({ held: false, reason: "no-produced-output" });
    readBackSpy.mockResolvedValue(null);
  });

  async function driveHumanGate(fromStatus: "running" | "pending_approval" = "running") {
    // cinatra#4150: the publish classification reads the template first and fails a run whose
    // template is not found; this one lists no publishing step. Later reads answer null as before.
    storeMock.readAgentTemplateById.mockResolvedValueOnce({ publishingSteps: [] } as never);
    // cinatra#3089: the steps bound at this run's dispatch: a flow whose policy lists no step.
    storeMock.readRunPauseSteps.mockResolvedValueOnce({ approvalPolicy: { steps: [] } });
    await handleWayflowTaskState({
      authority: TEST_AUTHORITY,
      runId: "run-3007",
      run: makeRun(),
      fromStatus,
      task: {
        id: "task-3007",
        contextId: "ctx-3007",
        status: { state: "input-required", message: { parts: [] } },
        metadata: { pendingApproval: { question: "approve?" } },
        history: [],
      },
    });
  }

  it("HELD: the failure callback writes no terminal status and announces no end", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await driveHumanGate();

    // The seam reached its failure callback (an unreadable gate), and the hold
    // was asked there — not after a terminal write.
    expect(holdSpy).toHaveBeenCalledTimes(1);
    const input = holdInput() as {
      runId: string;
      fromStatus: string;
      withheld: { status: string; error?: string };
    };
    expect(input.runId).toBe("run-3007");
    expect(input.fromStatus).toBe("running");
    expect(input.withheld.status).toBe("failed");
    expect(String(input.withheld.error)).toContain("WayFlow gate");
    // No terminal write at all: not the park's, not the failure's.
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  it("the hold is asked BEFORE the failure transition, never after", async () => {
    const order: string[] = [];
    holdSpy.mockImplementation(async () => {
      order.push("hold");
      return { held: false, reason: "no-produced-output" };
    });
    storeMock.transitionRunStatus.mockImplementation(async () => {
      order.push("transition");
      return undefined;
    });

    await driveHumanGate();

    expect(order).toEqual(["hold", "transition"]);
  });

  it("NOT HELD: the run fails immediately, exactly as before", async () => {
    await driveHumanGate();

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect([calls[0][0], calls[0][1], calls[0][2]]).toEqual(["run-3007", "running", "failed"]);
    expect(String(calls[0][3]?.error)).toContain("WayFlow gate");
  });

  it("a BROKEN hold seam fails closed here too — no terminal write", async () => {
    holdSpy.mockRejectedValue(new Error("the seam itself is broken"));

    await expect(driveHumanGate()).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("an UNPERSISTED hold throws out of the gate seam so the attempt is retried", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    await expect(driveHumanGate()).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The EXTERNAL-A2A terminal edge. Its dispatch body wraps the finalize call in a
// catch that turns any error into `running -> failed` — so an unrecordable hold
// thrown out of the finalize would have been converted into exactly the terminal
// write the hold exists to prevent. The catch now discriminates it (execution.ts,
// the external-a2a catch), and the seam itself is proved here.
// ---------------------------------------------------------------------------
describe("cinatra#3007 — the external-A2A terminal edge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    materializeRunArtifactsSpy.mockResolvedValue([]);
    holdSpy.mockResolvedValue({ held: false, reason: "no-produced-output" });
  });

  async function finalizeExternal() {
    await finalizeExternalA2ARun({
      authority: TEST_AUTHORITY,
      runId: "run-3007",
      run: makeRun(),
      externalTaskId: "ext-task-3007",
      structuredOutputs: { title: "T" },
      lastRemoteState: "completed",
      streamCompletedCleanly: true,
    });
  }

  it("HELD: no terminal transition and no terminal event", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await finalizeExternal();

    expect(holdSpy).toHaveBeenCalledTimes(1);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_FINISHED");
  });

  it("UNPERSISTED: it THROWS rather than returning, so the catch above cannot fail the run", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    await expect(finalizeExternal()).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("NOT HELD: the terminal write is unchanged", async () => {
    await finalizeExternal();

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect([calls[0][1], calls[0][2]]).toEqual(["running", "completed"]);
  });
});

// ---------------------------------------------------------------------------
// The RE-DELIVERED attempt. A hold that could not be written down leaves a run
// mid-flight with a terminal write still owed. The worker re-delivers the job
// carrying that write; this leg re-executes nothing and finishes the run — a
// park if the review holds it, the withheld write if nothing does.
// ---------------------------------------------------------------------------
describe("cinatra#3007 — the unrecordable-hold recovery leg", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    holdSpy.mockResolvedValue({ held: false, reason: "no-produced-output" });
  });

  const recovery = {
    withheld: { status: "completed" as const },
    stepResults: [{
      kind: "wayflow_response",
      output: "the draft",
      history: [{ role: "agent", parts: [{ kind: "text", text: "the draft" }] }],
    }],
  };

  it("records the hold when the review still holds the run, and writes nothing", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "gate-undecided" });

    await recoverProducedReviewHold({
      runId: "run-3007",
      run: { orgId: "org-3007", status: "running" },
      recovery,
      authority: TEST_AUTHORITY,
    });

    expect(holdSpy).toHaveBeenCalledTimes(1);
    const input = holdInput() as {
      withheld: { status: string };
      stepResults: Array<Record<string, unknown>>;
    };
    expect(input.withheld).toEqual({ status: "completed", finalResponse: "the draft" });
    // The payload the failed attempt was withholding travels with it.
    expect(input.stepResults[0]?.output).toBe("the draft");
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(agUiEventTypes()).not.toContain("RUN_FINISHED");
  });

  it.each(["", "  "])("recovers a declared answer after %j", async text => {
    await recoverProducedReviewHold({
      runId: "run-3007",
      run: { orgId: "org-3007", status: "running" },
      recovery: {
        withheld: { status: "completed" },
        stepResults: [{
          kind: "wayflow_response", output_data: { draft: "recovered draft" },
          history: text ? [{ role: "agent", parts: [{ kind: "text", text }] }] : [],
        }],
      },
      authority: TEST_AUTHORITY,
    });
    expect(storeMock.appendAgentRunMessage).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(
      "run-3007", "running", "completed", expect.objectContaining({ finalResponse: "recovered draft" }), TEST_AUTHORITY,
    );
  });

  it("performs the withheld terminal write, payload and derivation included", async () => {
    await recoverProducedReviewHold({
      runId: "run-3007",
      run: { orgId: "org-3007", status: "running" },
      recovery: {
        withheld: {
          status: "completed",
          derivationOutbox: {
            orgId: "org-3007",
            templateId: "tmpl-3007",
            packageVersion: "1.0.0",
            createdBy: "user-a",
            content: "the draft",
            contentIsJson: false,
            contentHash: "hash-3007",
          },
        },
        stepResults: recovery.stepResults,
      },
      authority: TEST_AUTHORITY,
    });

    const calls = storeMock.transitionRunStatus.mock.calls as unknown as Array<
      [string, string, string, Record<string, unknown> | undefined, unknown]
    >;
    expect(calls).toHaveLength(1);
    expect([calls[0][1], calls[0][2]]).toEqual(["running", "completed"]);
    expect(calls[0][3]?.stepResults).toEqual(recovery.stepResults);
    expect(calls[0][3]?.finalResponse).toBe("the draft");
    expect(calls[0][3]?.derivationOutbox).toMatchObject({ contentHash: "hash-3007" });
    expect(agUiEventTypes()).toContain("RUN_FINISHED");
  });

  it("announces the run's end only AFTER the terminal write lands", async () => {
    const order: string[] = [];
    storeMock.transitionRunStatus.mockImplementation(async () => {
      order.push("transition");
      return undefined;
    });
    publishAgUiEventSpy.mockImplementation(async () => {
      order.push("announce");
      return undefined;
    });

    await recoverProducedReviewHold({
      runId: "run-3007",
      run: { orgId: "org-3007", status: "running" },
      recovery: { withheld: { status: "failed", error: "the flow failed" } },
      authority: TEST_AUTHORITY,
    });

    expect(order).toEqual(["transition", "announce"]);
  });

  it("a STALE terminal write announces NOTHING — another writer owns the row", async () => {
    storeMock.transitionRunStatus.mockRejectedValue(
      new storeMock.RunTransitionError({ code: "stale_from_status" }),
    );

    await recoverProducedReviewHold({
      runId: "run-3007",
      run: { orgId: "org-3007", status: "running" },
      recovery: { withheld: { status: "failed", error: "the flow failed" } },
      authority: TEST_AUTHORITY,
    });

    expect(agUiEventTypes()).not.toContain("RUN_ERROR");
  });

  it("throws again while the hold still cannot be recorded, so the worker re-delivers", async () => {
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    await expect(
      recoverProducedReviewHold({
        runId: "run-3007",
        run: { orgId: "org-3007", status: "running" },
        recovery,
        authority: TEST_AUTHORITY,
      }),
    ).rejects.toBeInstanceOf(ProducedReviewHoldUnpersistedError);

    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("the thrown sentinel carries the whole terminal write still owed", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      { ok: true, outputId: "draft", nodeId: "end", extension: "@cinatra-ai/blog-post-artifact" },
    ]);
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    const err = (await run().catch((e: unknown) => e)) as ProducedReviewHoldUnpersistedError;

    expect(err).toBeInstanceOf(ProducedReviewHoldUnpersistedError);
    expect(err.recovery.withheld.status).toBe("completed");
    expect(err.recovery.withheld).not.toHaveProperty("finalResponse");
    // The payload rides with it: the run's row never received it, so the
    // re-delivered attempt is the only thing that has it. The derivation capture
    // is no longer part of that payload — cinatra#3029 (PR 3311) retired it.
    expect(err.recovery.stepResults?.[0]).toMatchObject({ kind: "wayflow_response" });
    expect(err.recovery.withheld.derivationOutbox).toBeUndefined();
    expect(err.delayMs).toBeGreaterThan(0);
  });

  it("an OVERSIZED payload is left behind rather than put on the queue", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([]);
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });

    const huge = "x".repeat(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES + 1);
    const err = (await failRunOnWayflowDispatchError({
      runId: "run-3007",
      orgId: "org-3007",
      runError: huge,
      authority: TEST_AUTHORITY,
    }).catch((e: unknown) => e)) as ProducedReviewHoldUnpersistedError;

    expect(err).toBeInstanceOf(ProducedReviewHoldUnpersistedError);
    // The verdict still travels; the payload does not.
    expect(err.recovery.withheld.status).toBe("failed");
    expect(err.recovery.stepResults).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The carried payload is bounded in the unit the queue record is actually
// stored in: UTF-8 BYTES. `JSON.stringify(x).length` counts UTF-16 code units,
// so a multibyte error measures a third of what it costs — and the fallback
// that drops the step results kept the whole error string, so nothing bounded
// that either. Both are measured here on the object the sentinel really
// carries, not on an intermediate.
// ---------------------------------------------------------------------------
describe("cinatra#3007 — the carried recovery is bounded in UTF-8 bytes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    materializeRunArtifactsSpy.mockResolvedValue([]);
    holdSpy.mockResolvedValue({ held: true, reason: "hold-unpersisted" });
    readBackSpy.mockResolvedValue(null);
  });

  /** What the queue record costs — not what its code-unit count suggests. */
  function payloadBytes(recovery: unknown): number {
    return Buffer.byteLength(JSON.stringify(recovery) ?? "", "utf8");
  }

  async function dispatchFailureRecovery(runError: string) {
    const err = (await failRunOnWayflowDispatchError({
      runId: "run-3007",
      orgId: "org-3007",
      runError,
      authority: TEST_AUTHORITY,
    }).catch((e: unknown) => e)) as ProducedReviewHoldUnpersistedError;
    expect(err).toBeInstanceOf(ProducedReviewHoldUnpersistedError);
    return err.recovery;
  }

  it("an ASCII error past the cap is CUT and MARKED, and the verdict survives", async () => {
    const error = "x".repeat(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES + 1);

    const recovery = await dispatchFailureRecovery(error);

    expect(payloadBytes(recovery)).toBeLessThanOrEqual(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);
    // The verdict is what the re-delivered attempt needs to finish the run, so
    // only the text gives way — and it says how much of it went.
    expect(recovery.withheld.status).toBe("failed");
    expect(String(recovery.withheld.error)).toContain("error text truncated");
    expect(String(recovery.withheld.error)).toContain(
      `of ${Buffer.byteLength(error, "utf8")} bytes dropped`,
    );
    expect(recovery.stepResults).toBeUndefined();
  });

  it("a MULTIBYTE error under the cap in code units but OVER it in bytes is cut too", async () => {
    // 100,000 code units — comfortably under the cap counted the wrong way — and
    // 300,000 UTF-8 bytes, comfortably over it counted the way the queue counts.
    const error = "€".repeat(100_000);
    expect(error.length).toBeLessThan(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);
    expect(Buffer.byteLength(error, "utf8")).toBeGreaterThan(
      PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES,
    );

    const recovery = await dispatchFailureRecovery(error);

    expect(payloadBytes(recovery)).toBeLessThanOrEqual(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);
    expect(recovery.withheld.status).toBe("failed");
    expect(String(recovery.withheld.error)).toContain("error text truncated");
  });

  it("keeps the steps without duplicating the answer", async () => {
    materializeRunArtifactsSpy.mockResolvedValue([
      { ok: true, outputId: "draft", nodeId: "end", extension: "@cinatra-ai/blog-post-artifact" },
    ]);

    const err = (await run().catch((e: unknown) => e)) as ProducedReviewHoldUnpersistedError;

    expect(err).toBeInstanceOf(ProducedReviewHoldUnpersistedError);
    expect(err.recovery).toEqual({
      withheld: { status: "completed" },
      stepResults: holdInput().stepResults,
    });
    expect(payloadBytes(err.recovery)).toBeLessThanOrEqual(
      PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES,
    );
  });

  it("an ASTRAL error is cut on whole characters, and the marker counts BYTES", async () => {
    // Every character here is a surrogate PAIR: two code units, four UTF-8
    // bytes. A cut on code units can land between the halves, and a count of
    // code units would report twice the characters there are — so the marker
    // counts the one unit the cap is in.
    const error = "\u{1F600}".repeat(80_000);
    const errorBytes = Buffer.byteLength(error, "utf8");
    expect(errorBytes).toBeGreaterThan(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);

    const recovery = await dispatchFailureRecovery(error);
    const carried = String(recovery.withheld.error);

    expect(payloadBytes(recovery)).toBeLessThanOrEqual(PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);
    expect(recovery.withheld.status).toBe("failed");
    expect(carried).toContain(`of ${errorBytes} bytes dropped`);
    // No half of a pair survives the cut, in either direction.
    expect(carried).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(carried).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    // The marker's arithmetic is exact against the text it kept.
    const dropped = Number(/: (\d+) of \d+ bytes dropped\]$/.exec(carried.trimEnd())?.[1]);
    const kept = carried.slice(0, carried.lastIndexOf("\n["));
    expect(dropped).toBe(errorBytes - Buffer.byteLength(kept, "utf8"));
  });
});
