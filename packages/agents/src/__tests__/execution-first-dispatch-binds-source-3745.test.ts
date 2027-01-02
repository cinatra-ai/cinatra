import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, createHmac } from "node:crypto";

/**
 * cinatra#3745 - the canonical first WayFlow dispatch selects the loader's
 * source for the dispatch context, binds it to the run's attempt and only then
 * sends; the first message names the bound source under the loader's fence key.
 *
 * The harness of execution-connector-instance-binding-4220.test.ts: every
 * store/db-reading seam the queued->running WayFlow leg reaches is mocked, so the
 * real runAgentBuilderExecutionJob runs with no database. Here the A2A client is
 * a double, and its sendTask rejects after it records the message: the send ends
 * the leg. What happens after the send is not what this suite pins.
 */

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  setAgentRunTokenHash: vi.fn(async () => {}),
  readAgentTemplateById: vi.fn(),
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
  selectWayflowRunStepToolPolicy: vi.fn(),
  bindRunStepToolPolicy: vi.fn(async () => undefined),
  CINATRA_EXPECTED_SOURCE_MESSAGE_KEY: "__cinatra_expected_source__",
}));
vi.mock("../store", () => storeMock);
// cinatra#3089: the steps the dispatch compiled from the mounted source and bound with it: here the template's policy as
// it was when the test bound it (a copy), never a later template read; with no policy, none compiled (the reader refuses).
function bindTemplate(t: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue(t as never);
  const read = t as { approvalPolicy?: unknown } | null | undefined;
  if (read?.approvalPolicy === undefined || read.approvalPolicy === null) storeMock.readRunPauseSteps.mockRejectedValue(new Error("no pause steps were compiled from the source bound to the run"));
  else storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(read.approvalPolicy) });
}

vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-review" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));

vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(async () => "queued") }));

/** A module whose every async function, so each that can write or send, is a stand-in that does what it does: its calls are counted. */
const watched = vi.hoisted(() => (actual: Record<string, unknown>) => Object.fromEntries(Object.entries(actual).map(([name, value]) =>
  [name, typeof value === "function" && value.constructor.name === "AsyncFunction" ? vi.fn(value as () => Promise<unknown>) : value])));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = watched((await orig()) as Record<string, unknown>);
  return {
    ...actual,
    publishAgUiEvent: vi.fn(async () => undefined),
    readLatestAgUiInterrupt: vi.fn(async () => null),
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
    DualAdapterDispatch: class {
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
  materializeRunArtifacts: vi.fn(async () => []),
}));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
// cinatra#5961: the writers of a completed leg's produced work, as spies that run the real module unless a test says
// otherwise (the order test below reads when each ran).
vi.mock("../step-snapshots", async (orig) => {
  const actual = await orig<typeof import("../step-snapshots")>();
  return { ...actual, persistStepSnapshots: vi.fn(actual.persistStepSnapshots) };
});
vi.mock("../regenerate-segment", async (orig) => {
  const actual = await orig<typeof import("../regenerate-segment")>();
  return {
    ...actual,
    persistSegmentReceipt: vi.fn(actual.persistSegmentReceipt),
    classifyRegenerateSegmentRun: vi.fn(actual.classifyRegenerateSegmentRun),
  };
});
vi.mock("../run-final-response-receipt", async (orig) => {
  const actual = await orig<typeof import("../run-final-response-receipt")>();
  return { ...actual, recordRunFinalResponseMessage: vi.fn(actual.recordRunFinalResponseMessage) };
});
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({})),
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({
  readOrgArchivedAtForDispatch: vi.fn(async () => false),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => [] as string[]),
}));
vi.mock("@/lib/agent-run-skills-used", () => ({
  snapshotSkillsAtRunStart: vi.fn(async () => undefined),
}));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  clearRunSelectedSkillRevisionsBeforeStart: vi.fn(() => 0),
  replaceRunSelectedSkillRevisionsBeforeStart: vi.fn(() => true),
  readRunSelectedSkillRevisions: vi.fn(() => []),
}));
vi.mock("../recommendation-interception", async (orig) => ({
  ...(await orig<typeof import("../recommendation-interception")>()),
  autoApplyHeadlessRecommendation: vi.fn(async () => undefined),
}));
vi.mock("../input-schema-resolver", async (orig) => ({
  ...(await orig<typeof import("../input-schema-resolver")>()),
  resolveTemplateInputSchema: vi.fn(async () => ({ type: "object", required: [], properties: {} })),
  assertUnsatisfiableHiddenInputs: vi.fn(async () => undefined),
}));
// Partial mock, as in the 4220 suite: the dispatch's import chain loads
// register-host-connector-services, which needs the real exports at load.
vi.mock("@/lib/connector-instance-write-authority", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  deriveAgentRunConnectorInstanceBinding: vi.fn(async () => null),
}));
vi.mock("../run-token-store", () => ({
  setAgentRunConnectorInstanceBinding: vi.fn(async () => undefined),
  setAgentRunTokenHash: vi.fn(async () => undefined),
  readAgentRunByTokenHash: vi.fn(async () => null),
  readAgentRunTokenHashById: vi.fn(async () => null),
}));
// No runtime request leaves the suite: undici's fetch refuses, and the A2A client is a double.
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: vi.fn(async () => {
    throw new Error("runtime-contacted (test stop)");
  }),
}));
const sendTask = vi.hoisted(() => vi.fn(async (params: unknown) => {
  void params;
  throw new Error("sent (test stop)");
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...watched((await orig()) as Record<string, unknown>),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
  getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
}));

// cinatra#5961: the record that the first dispatch's execution leg ended (a spy; the rest of the module is the real
// one).
const recordLegEnded = vi.hoisted(() => vi.fn(async () => true));
const bindResumeLeg = vi.hoisted(() => vi.fn(async () => true));
// cinatra#6469: the one write that binds the first dispatch's answer to its generation; the answer is applied unless a test says otherwise.
const bindDispatchAnswer = vi.hoisted(() => vi.fn(async (answer: unknown): Promise<{ executionAttemptId: string | null } | null> => { void answer; return { executionAttemptId: "attempt-taken" }; }));
vi.mock("../run-transition", async (orig) => ({
  ...watched((await orig()) as Record<string, unknown>),
  recordExecutionLegEnded: recordLegEnded,
  bindResumeLegToTask: bindResumeLeg,
  bindDispatchAnswer,
}));

// The publish hold that a waived review reads before it sends: no decision is open.
vi.mock("../publish-decision-store", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  readLatestDecisionForRun: async () => null,
}));
// Its resume gets the client double of this suite; the send is the real one.
vi.mock("../review-task-actions", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  prepareWayflowResume: async () => ({ client: { sendTask }, metadata: {}, messageId: "message-1" }),
}));

import { failRunOnWayflowDispatchError, handleFirstDispatchTaskState, handleResumedLegTaskState, handleWayflowTaskState, runAgentBuilderExecutionJob } from "../execution";

const RUN_ID = "run-3745";

function makeRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    templateId: "tmpl-3745",
    status: "queued",
    inputParams: {},
    versionId: null,
    runBy: "user-1",
    orgId: "org-1",
    projectId: null,
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    timeoutSeconds: null,
    executionAttemptId: "attempt-1",
    createdAt: new Date("2026-01-01"),
    ...overrides,
  };
}

function makeTemplate(): Record<string, unknown> {
  return {
    id: "tmpl-3745",
    orgId: null,
    name: "test-template",
    inputSchema: { type: "object", properties: {} },
    approvalPolicy: { steps: [] },
    status: "published",
    type: "leaf",
    packageName: "@cinatra/test-agent",
    packageVersion: "1.0.0",
    agentDependencies: {},
    hitlRequired: false,
    executionProvider: "wayflow",
    sourceType: "internal",
    agentUrl: null,
    triggerMode: "full",
    gatedSteps: [],
  };
}

const run = () => runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-3745").catch(() => undefined);

describe("cinatra#3745 - the first dispatch binds the executed source before it sends", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindTemplate(makeTemplate());
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  it("selects the loader's source for the dispatch context and binds it to the run's attempt, then sends", async () => {
    await run();

    expect(storeMock.selectWayflowRunStepToolPolicy).toHaveBeenCalledTimes(1);
    const [selection] = storeMock.selectWayflowRunStepToolPolicy.mock.calls[0]! as unknown as [{ agentUrl: string; contextId: string }];
    expect(selection.agentUrl).toBe("http://wayflow.test");
    expect(storeMock.bindRunStepToolPolicy).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID, orgId: "org-1", executionAttemptId: "attempt-1",
      policy: expect.objectContaining({ contextId: selection.contextId }),
    }));
    expect(sendTask).toHaveBeenCalledTimes(1);
    const [message] = sendTask.mock.calls[0]! as unknown as [{ message: { contextId: string } }];
    expect(message.message.contextId).toBe(selection.contextId);
    expect(storeMock.bindRunStepToolPolicy.mock.invocationCallOrder[0]!).toBeLessThan(sendTask.mock.invocationCallOrder[0]!);
  });

  /** The error the run was failed with, from the one running -> failed move. */
  const failedWith = (): unknown => {
    const moves = (storeMock.transitionRunStatus as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => c[1] === "running" && c[2] === "failed");
    expect(moves).toHaveLength(1);
    return (moves[0]![3] as { error?: unknown } | undefined)?.error;
  };

  // red-first-pin: cinatra#5989: a task the runtime refused for want of a conversation fails the run with the plain reason
  it("cinatra#5989: a task the runtime refused for want of a conversation fails the run with the plain reason", async () => {
    sendTask.mockImplementationOnce(async () => ({
      id: "task-1", contextId: "ctx-1", kind: "task", status: { state: "failed" },
      history: [
        { role: "user", parts: [{ kind: "text", text: "the answer" }] },
        { role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: "conversation_unknown" } }] },
      ],
    }) as never);
    await run();
    expect(failedWith()).toBe("The agent was restarted while this run was waiting. Start the run again.");
  });

  it("cinatra#6469: a task that ended because a step left a waiting call fails the run with the plain reason", async () => {
    const code = "step_left_waiting_calls";
    sendTask.mockImplementationOnce(async () => ({
      id: "task-1", contextId: "ctx-1", kind: "task", status: { state: "failed" },
      history: [{ role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: code } }] }],
    }) as never);
    await run();
    expect(failedWith()).toBe(
      "A step of this run left an action that waits for approval. The run ended, and the action was not carried out.",
    );
    // The code as the runtime sends it, so a rename on one side fails here.
    expect(readFileSync(new URL("../../../../docker/wayflow/waiting_calls.py", import.meta.url), "utf8"))
      .toContain(`STEP_LEFT_WAITING_CALLS_REFUSAL = "${code}"`);
  });

  // red-first-pin: cinatra#5989: any other failed task keeps its own reason, and a refusal in the sent message is not read
  it("cinatra#5989: any other failed task keeps its own reason, and a refusal in the sent message is not read", async () => {
    sendTask.mockImplementationOnce(async () => ({
      id: "task-1", contextId: "ctx-1", kind: "task",
      status: { state: "failed", message: { role: "agent", parts: [{ kind: "text", text: "the step failed" }] } },
      history: [{ role: "user", parts: [{ kind: "data", data: { __cinatra_task_refusal__: "conversation_unknown" } }] }],
    }) as never);
    await run();
    expect(failedWith()).toBe("the step failed");
  });

  // red-first-pin: cinatra#5989: a first dispatch is no answer: its message is not marked as one
  it("cinatra#5989: a first dispatch is no answer: its message is not marked as one", async () => {
    // The key literally (src/lib/agent-run-token.ts CINATRA_ANSWER_MESSAGE_KEY), so the pin holds over a host without it.
    const CINATRA_ANSWER_MESSAGE_KEY = "__cinatra_answer__";
    await run();
    expect(sendTask).toHaveBeenCalledTimes(1);
    const [sent] = sendTask.mock.calls[0]! as unknown as [{ message: { metadata?: Record<string, unknown>; parts: Array<{ text?: string }> } }];
    expect(sent.message.metadata ?? {}).not.toHaveProperty(CINATRA_ANSWER_MESSAGE_KEY);
    expect(JSON.stringify(sent.message.parts)).not.toContain(CINATRA_ANSWER_MESSAGE_KEY);
  });

  it("sends nothing when the loader answers without a binding, or the bind refuses", async () => {
    for (const refuse of [
      () => storeMock.selectWayflowRunStepToolPolicy.mockRejectedValueOnce(new Error("step_tool_loader_binding_missing")),
      () => storeMock.bindRunStepToolPolicy.mockRejectedValueOnce(new Error("step_tool_dispatch_rebind_refused")),
    ]) {
      sendTask.mockClear();
      refuse();
      await run();
      expect(sendTask).not.toHaveBeenCalled();
    }
  });

  it("sends nothing when the dispatching run carries no attempt", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ executionAttemptId: null }));
    await run();
    expect(storeMock.bindRunStepToolPolicy).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });
});

// cinatra#3745 dispatch fence: the first message names the bound source, so the
// loader's mount that receives it runs the task only for its own source.
describe("cinatra#3745 - the first message names the bound source", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindTemplate(makeTemplate());
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  it("carries the three digests of the policy it bound under the loader's fence key", async () => {
    await run();

    const [{ policy }] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [{ policy: Record<string, unknown> }];
    const [sent] = sendTask.mock.calls[0]! as unknown as [{ message: { parts: Array<{ text: string }> } }];
    const payload = JSON.parse(sent.message.parts[0]!.text) as Record<string, unknown>;
    expect(payload.__cinatra_expected_source__).toEqual({
      sourceSha256: policy.sourceSha256, executedSourceSha256: policy.executedSourceSha256,
      declarationSourceSha256: policy.declarationSourceSha256,
    });
    expect(payload.cinatra_run_id).toBe(RUN_ID);
  });
});

// cinatra#4150 round 19, finding 2: the dispatch records the publish rows of the template object it runs, in the same
// queued -> running CAS, so a park later in this attempt labels its values by the plan it runs, never by a recompile.
describe("cinatra#4150 - the dispatch records the publish rows of the plan it runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  const dispatchOf = () => {
    const call = (storeMock.transitionRunStatus.mock.calls as unknown as Array<[string, string, string, { dispatch?: Record<string, unknown> }]>)
      .find(([, from, to]) => from === "queued" && to === "running");
    return call?.[3]?.dispatch;
  };

  it("the queued -> running CAS carries the template's rows map as JSON, and {} for a template with none", async () => {
    const rows = { publish: [{ label: "Title", input: "title" }] };
    bindTemplate({ ...makeTemplate(), publishingSteps: ["publish"], publishRows: rows });
    await run();
    expect(dispatchOf()).toEqual({ attemptId: expect.any(String), publishRows: JSON.stringify(rows) });

    storeMock.transitionRunStatus.mockClear();
    bindTemplate({ ...makeTemplate(), publishRows: null });
    await run();
    expect(dispatchOf()).toEqual({ attemptId: expect.any(String), publishRows: "{}" });
  });
});

// cinatra#4762: the job's frame names the attempt its writers stamp on their output. The entry captures it; the job's
// own read decides what it dispatches. A retry's reset between the two must not leave the newer attempt running under
// the older generation, and the dispatch lands only at the generation the job runs.
describe("cinatra#4762 - the attempt the job dispatches is the one its frame names", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindTemplate(makeTemplate());
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  type Seen = { frame: number | undefined; cas: number | undefined };
  /** Each queued -> running dispatch: the frame's attempt and the CAS's generation; `lose` makes the first one stale. */
  const dispatchesOf = async (lose = false): Promise<Seen[]> => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const seen: Seen[] = [];
    storeMock.transitionRunStatus.mockImplementation((async (_id: string, from: string, to: string, patch?: { attemptGeneration?: number }) => {
      if (from !== "queued" || to !== "running") return;
      seen.push({ frame: mcpRequestContextStorage.getStore()?.runAttempt?.resetGeneration, cas: patch?.attemptGeneration });
      if (lose && seen.length === 1) throw new storeMock.RunTransitionError({ code: "stale_from_status" });
    }) as never);
    await run();
    return seen;
  };

  it("a reset between the entry's read and the job's own read: the job runs under the generation it read", async () => {
    // The entry read generation 0; a retry's reset raised it to 1 before the job read the run it dispatches.
    storeMock.readAgentRunById.mockResolvedValueOnce(makeRun({ resetGeneration: 0 })).mockResolvedValue(makeRun({ resetGeneration: 1 }));
    expect(await dispatchesOf()).toEqual([{ frame: 1, cas: 1 }]);
  });

  it("a run whose job starts in the request of a person is no call of that person", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ resetGeneration: 0 }));
    const persons: unknown[] = [];
    storeMock.transitionRunStatus.mockImplementation((async () => {
      const frame = mcpRequestContextStorage.getStore();
      persons.push({ userId: frame?.userId, personOfCall: frame?.personOfCall });
    }) as never);
    await mcpRequestContextStorage.run({ userId: "person-1", personOfCall: { userId: "person-1", organizationId: "org-1" } }, run);
    // The rest of the request goes on into the run, as before.
    // red-first-expect: to deeply equal
    expect(persons[0]).toEqual({ userId: "person-1", personOfCall: null });
  });

  it("with no reset in between, the frame and the dispatch name the same generation", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ resetGeneration: 0 }));
    expect(await dispatchesOf()).toEqual([{ frame: 0, cas: 0 }]);
  });

  it("a dispatch lost to a reset after the job's read starts the job again when the run is queued at a newer generation", async () => {
    // The entry and the job read generation 0; the CAS finds the run reset and queued again at 1.
    storeMock.readAgentRunById
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValue(makeRun({ resetGeneration: 1 }));
    expect(await dispatchesOf(true)).toEqual([{ frame: 0, cas: 0 }, { frame: 1, cas: 1 }]);
    // A run that is no longer queued at all: the job skips, as before.
    storeMock.readAgentRunById.mockReset()
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValue(makeRun({ resetGeneration: 0, status: "running" }));
    expect(await dispatchesOf(true)).toEqual([{ frame: 0, cas: 0 }]);
  });

  it("a read that fails after a lost dispatch starts the job again, so a queued newer attempt is never left without a job", async () => {
    // The CAS finds the run reset; the read that would show it queued at 1 fails once, the next one succeeds.
    storeMock.readAgentRunById
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockRejectedValueOnce(new Error("connection terminated"))
      .mockResolvedValue(makeRun({ resetGeneration: 1 }));
    expect(await dispatchesOf(true)).toEqual([{ frame: 0, cas: 0 }, { frame: 1, cas: 1 }]);
    // Started again on a run that is no longer queued, the job dispatches nothing more.
    storeMock.readAgentRunById.mockReset()
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockResolvedValueOnce(makeRun({ resetGeneration: 0 }))
      .mockRejectedValueOnce(new Error("connection terminated"))
      .mockResolvedValue(makeRun({ resetGeneration: 0, status: "running" }));
    expect(await dispatchesOf(true)).toEqual([{ frame: 0, cas: 0 }]);
  });
});

// cinatra#4762: a template compiled before the publishing route check is refused where its run is dispatched. The real
// selection reads the loader's source (a fetch double answers it); a publishing step with a direct external call fails
// the run with the compiler's fixed text, and nothing is bound or sent.
describe("cinatra#4762 - a stored template's publishing calls are checked at the first dispatch", () => {
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const api = (id: string, url: string) => ({ component_type: "ApiNode", id, name: id, url, http_method: "POST", data: {} });
  const branch = (node: Record<string, unknown>) => ({ component_type: "Flow", id: `${String(node.id)}_flow`, name: `${String(node.id)}_flow`,
    start_node: { $component_ref: "s" }, nodes: [{ $component_ref: "s" }, { $component_ref: node.id }],
    $referenced_components: { s: { component_type: "StartNode", id: "s", name: "s" }, [String(node.id)]: node } });
  /** The loader's composed source of a pre-upgrade publishing ParallelFlowNode: an artifact branch beside a direct call. */
  const executed = (directUrl: string, publishes = true) => JSON.stringify({
    component_type: "Flow", id: "pack", name: "pack", start_node: { $component_ref: "start" },
    nodes: ["start", "cinatra_publish_gate__publish", "publish", "end"].map((id) => ({ $component_ref: id })),
    control_flow_connections: [], data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start" },
      cinatra_publish_gate__publish: { component_type: "InputMessageNode", id: "cinatra_publish_gate__publish", name: "gate" },
      publish: { component_type: "ParallelFlowNode", id: "publish", name: "publish",
        subflows: [branch(api("write_artifact", "{{CINATRA_BASE_URL}}/api/agents/passthrough")), branch(api("direct_post", directUrl))],
        ...(publishes ? { metadata: { cinatra: { publishes: true } } } : {}) },
      end: { component_type: "EndNode", id: "end", name: "end" },
    },
  });

  let graph = "";
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("WAYFLOW_BASE_URL", "http://wayflow.test");
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge-test-value");
    const { resolveWayflowUrl } = await import("../wayflow-url");
    vi.mocked(resolveWayflowUrl).mockReturnValue("http://wayflow.test/agents/cinatra/test-agent/");
    bindTemplate({ ...makeTemplate(), publishingSteps: ["publish"] });
    // Reset, not only cleared: a queued once-answer of an earlier case must not decide this dispatch.
    storeMock.readAgentRunById.mockReset().mockResolvedValue(makeRun());
    storeMock.transitionRunStatus.mockReset().mockImplementation(async () => undefined);
    const { selectWayflowRunStepToolPolicy } = await vi.importActual<typeof import("../agent-run-serde")>("../agent-run-serde");
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation((input: { agentUrl: string; contextId: string }) =>
      selectWayflowRunStepToolPolicy(input, (async () => new Response(JSON.stringify({ selectedSourceBinding: {
        sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: sha(graph), declarationSource: graph,
      } }))) as unknown as typeof fetch));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    const { resolveWayflowUrl } = await import("../wayflow-url");
    vi.mocked(resolveWayflowUrl).mockReturnValue("http://wayflow.test");
  });

  const failedWith = () => (storeMock.transitionRunStatus.mock.calls as unknown as Array<[string, string, string, { error?: string }]>)
    .filter(([, from, to]) => from === "running" && to === "failed").map(([, , , patch]) => patch?.error);

  it("a publishing ParallelFlowNode with a direct external call fails the run with the fixed text, and nothing is bound or sent", async () => {
    graph = executed("https://api.example.invalid/v2/posts");
    await run();
    expect(sendTask).not.toHaveBeenCalled();
    expect(storeMock.bindRunStepToolPolicy).not.toHaveBeenCalled();
    expect(failedWith()).toEqual([expect.stringMatching(/^PUBLISH_CALL_UNCHECKED: node "direct_post" of publishing step "publish" calls a URL /)]);
    expect(failedWith()[0]).not.toContain("example.invalid");
  });

  it("a stored template whose publishing calls all go to a checked host route starts", async () => {
    graph = executed("{{CINATRA_BASE_URL}}/api/llm-bridge");
    await run();
    expect(storeMock.bindRunStepToolPolicy).toHaveBeenCalledTimes(1);
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("a stored template without publishing steps is unaffected", async () => {
    bindTemplate(makeTemplate());
    graph = executed("https://api.example.invalid/v2/posts", false);
    await run();
    expect(storeMock.bindRunStepToolPolicy).toHaveBeenCalledTimes(1);
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});


// cinatra#3089: the steps that classify a run's pauses are compiled at dispatch from the source the loader mounted and
// selected (its own file text, sent with the binding), by the installer's compile, and bound with that source. The
// template row may already show another version: an install writes the runtime files before the row and reloads the
// runtime only afterwards, best effort, and a reload can fail.
describe("cinatra#3089 - the dispatch binds the steps of the source the loader mounted", () => {
  const gate = (marked: boolean) => ({
    component_type: "InputMessageNode", id: "approval_gate", name: "approval_gate",
    metadata: { cinatra: { requiresApproval: true, ...(marked ? { artifactReview: { targetsInput: "reviewTargets" } } : {}) } },
    outputs: [{ title: "approval_gate_out", type: "string" }],
  });
  // A flow with one gate, marked for the per-artifact review or not (the shape of oas-compiler-artifact-review-marker).
  const oas = (marked: boolean) => JSON.stringify({
    agentspec_version: "26.1.0", component_type: "Flow", id: "review-flow", name: "Review Flow",
    metadata: { cinatra: { type: "flow" } }, inputs: [{ title: "reviewTargets", type: "array" }], outputs: [],
    start_node: { $component_ref: "startNode" },
    nodes: [{ $component_ref: "startNode" }, { $component_ref: "approval_gate" }, { $component_ref: "endNode" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "startNode" }, to_node: { $component_ref: "approval_gate" } },
      { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "approval_gate" }, to_node: { $component_ref: "endNode" } },
    ],
    $referenced_components: {
      startNode: { component_type: "StartNode", id: "startNode", name: "Setup", inputs: [{ title: "reviewTargets", type: "array" }],
        metadata: { cinatra: { required: [], hidden: ["reviewTargets"] } } },
      approval_gate: gate(marked),
      endNode: { component_type: "EndNode", id: "endNode", name: "End", outputs: [] },
    },
  });
  const rowSteps = (marked: boolean) => [{ stepNumber: 1, nodeType: "input_message", requiresApproval: true,
    ...(marked ? { artifactReviewTargetsInput: "reviewTargets" } : {}) }];
  const mounted = (source: string | undefined) => storeMock.selectWayflowRunStepToolPolicy.mockImplementation(
    async (input: { contextId: string }) => ({ version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
      ...(source === undefined ? {} : { mountedSource: source }) }));
  const boundMarker = (call = 0) => {
    const [{ pauseSteps }] = storeMock.bindRunStepToolPolicy.mock.calls[call]! as unknown as [{ pauseSteps: { approvalPolicy: { steps: Array<Record<string, unknown>> } } | null }];
    return pauseSteps?.approvalPolicy.steps.find((st) => st.nodeType === "input_message")?.artifactReviewTargetsInput;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  it("the row shows version 2 with the marker removed, the loader mounted version 1 with it: the marker is bound", async () => {
    bindTemplate({ ...makeTemplate(), packageVersion: "2.0.0", approvalPolicy: { steps: rowSteps(false) } });
    mounted(oas(true));
    await run();
    // red-first-pin: the row shows version 2 with the marker removed, the loader mounted version 1 with it: the marker is bound
    expect(boundMarker()).toBe("reviewTargets");
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("the row shows version 1 with the marker, the loader mounted version 2 without it: no marker is bound", async () => {
    bindTemplate({ ...makeTemplate(), packageVersion: "1.0.0", approvalPolicy: { steps: rowSteps(true) } });
    mounted(oas(false));
    await run();
    const [{ pauseSteps }] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [{ pauseSteps: unknown }];
    expect(pauseSteps).not.toBeNull();
    expect(boundMarker()).toBeUndefined();
  });

  it("a failed reload keeps version 1 mounted after the row moved to version 2: every later dispatch binds version 1's steps", async () => {
    bindTemplate({ ...makeTemplate(), packageVersion: "2.0.0", approvalPolicy: { steps: rowSteps(false) } });
    mounted(oas(true));
    await run();
    await run();
    expect(storeMock.bindRunStepToolPolicy).toHaveBeenCalledTimes(2);
    expect([boundMarker(0), boundMarker(1)]).toEqual(["reviewTargets", "reviewTargets"]);
  });

  it("an older loader that sends no mounted source: the bind carries no steps at all, so the run reads as one bound before them", async () => {
    bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: rowSteps(true) } });
    mounted(undefined);
    await run();
    const [bound] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [Record<string, unknown>];
    expect(bound.pauseSteps).toBeUndefined();
  });

  it("a mounted source that this host's compiler refuses: no steps are bound, so its pauses read the stored row as before; the code alone is logged", async () => {
    bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: rowSteps(true) } });
    const source = JSON.stringify({ component_type: "Flow", id: "secret-node-name" });
    mounted(source);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await run();
      const [bound] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [Record<string, unknown>];
      expect(bound.pauseSteps).toBeUndefined();
      const logged = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("[pause-steps]"));
      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toContain("secret-node-name");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("cinatra#5961 - the first dispatch records that its leg ended only when its one handler returned on a final answer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bindTemplate(makeTemplate());
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
    // The dispatch CAS starts leg 7.
    (storeMock.transitionRunStatus as unknown as { mockImplementation: (fn: (...a: unknown[]) => Promise<undefined>) => void })
      .mockImplementation(async (...args: unknown[]) => {
        if (args[1] === "queued" && args[2] === "running") {
          (args[3] as { onLegStarted?: (leg: number) => void } | undefined)?.onLegStarted?.(7);
        }
        return undefined;
      });
  });

  const failedAnswer = () => ({
    id: "task-1", contextId: "ctx-1", kind: "task",
    status: { state: "failed", message: { role: "agent", parts: [{ kind: "text", text: "the step failed" }] } },
  }) as never;

  // red-first-pin: a final answer records the end of the leg this dispatch started
  it("a final answer records the end of the leg this dispatch started", async () => {
    sendTask.mockImplementationOnce(async () => failedAnswer());
    await run();
    expect(recordLegEnded).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).toHaveBeenCalledWith({ runId: RUN_ID, orgId: "org-1", leg: 7, attemptGeneration: 0 }, expect.anything());
  });

  it("a final answer whose valid segment receipt could not be written records no end: its work cannot be claimed yet", async () => {
    const { persistSegmentReceipt } = await import("../regenerate-segment");
    vi.mocked(persistSegmentReceipt).mockResolvedValueOnce("not-stored");
    sendTask.mockImplementationOnce(async () => failedAnswer());
    await run();
    expect(persistSegmentReceipt).toHaveBeenCalled();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  // red-first-pin: a final answer that carries a malformed receipt records the end: it proves no work, now or later
  // red-first-pin: a final answer that carries two receipts records the end: it proves no work, now or later
  it.each([
    ["a malformed receipt", ["nope"]],
    ["two receipts", [{ step: "a", artifactNode: "b" }, { step: "a", artifactNode: "b" }]],
  ])("a final answer that carries %s records the end: it proves no work, now or later", async (_name, claims) => {
    const { persistSegmentReceipt, SEGMENT_RECEIPT_METADATA_KEY } = await import("../regenerate-segment");
    const history = claims.map((claim) => ({
      kind: "message", messageId: "m", role: "agent", parts: [], metadata: { [SEGMENT_RECEIPT_METADATA_KEY]: claim },
    }));
    sendTask.mockImplementationOnce(async () => ({ ...(failedAnswer() as object), history }) as never);
    await run();
    const answers = vi.mocked(persistSegmentReceipt).mock.results.map((r) => r.value);
    expect(await Promise.all(answers)).toEqual(["dropped"]);
    expect(recordLegEnded).toHaveBeenCalledWith({ runId: RUN_ID, orgId: "org-1", leg: 7, attemptGeneration: 0 }, expect.anything());
  });

  // red-first-pin: a send that times out records nothing: the runtime may still be executing
  it("a send that times out records nothing: the runtime may still be executing", async () => {
    sendTask.mockImplementationOnce(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    });
    await run();
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  // red-first-pin: an answer the runtime is still working on records nothing
  it("an answer the runtime is still working on records nothing", async () => {
    sendTask.mockImplementationOnce(async () => ({ id: "task-1", contextId: "ctx-1", kind: "task", status: { state: "working" } }) as never);
    await run();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  // red-first-pin: a thrown error while the final answer is handled records nothing: the write it failed is still owed
  it("a thrown error while the final answer is handled records nothing: the write it failed is still owed", async () => {
    sendTask.mockImplementationOnce(async () => failedAnswer());
    (storeMock.transitionRunStatus as unknown as { mockImplementation: (fn: (...a: unknown[]) => Promise<undefined>) => void })
      .mockImplementation(async (...args: unknown[]) => {
        if (args[1] === "queued" && args[2] === "running") {
          (args[3] as { onLegStarted?: (leg: number) => void } | undefined)?.onLegStarted?.(7);
          return undefined;
        }
        if (args[2] === "failed") throw new Error("the status store is down");
        return undefined;
      });
    await run();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  // red-first-pin: a final answer whose review hold cannot be recorded records nothing, and its recovery records nothing either
  it("a final answer whose review hold cannot be recorded records nothing, and its recovery records nothing either", async () => {
    const { holdRunForProducedReview } = await import("../run-produced-review-hold");
    vi.mocked(holdRunForProducedReview).mockResolvedValueOnce({ held: true, reason: "hold-unpersisted" } as never);
    sendTask.mockImplementationOnce(async () => failedAnswer());
    await run();
    expect(recordLegEnded).not.toHaveBeenCalled();
    // The recovery the hold queued, delivered: it writes the withheld transition and records nothing.
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ status: "running" }));
    await runAgentBuilderExecutionJob(
      { runId: RUN_ID, producedReviewHold: { withheld: { status: "failed", error: "the step failed" } }, producedReviewHoldPark: 1, producedReviewHoldChain: "chain-1" } as never,
      "job-recovery",
    ).catch(() => undefined);
    const transition = vi.mocked(storeMock.transitionRunStatus as unknown as (...a: unknown[]) => unknown);
    expect(transition.mock.calls.some((c) => c[1] === "running" && c[2] === "failed")).toBe(true);
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it.each([
    ["a failed answer: the attempt the run took it in", "answered", () => ({ executionAttemptId: "attempt-taken", a2aTaskId: "task-1" })],
    ["a fault after the run took the answer: that attempt too", "broken", () => ({ executionAttemptId: "attempt-taken", a2aTaskId: "task-1" })],
    ["a send that is refused: the attempt this job started", "refused", (started: string) => ({ executionAttemptId: started })],
  ] as const)("cinatra#6469: the later try of an end that could not be written names its attempt (%s)", async (_what, how, attempt) => {
    const { holdRunForProducedReview } = await import("../run-produced-review-hold");
    const { enqueueBackgroundJob } = await import("@/lib/background-jobs");
    vi.mocked(enqueueBackgroundJob).mockClear();
    vi.mocked(holdRunForProducedReview).mockResolvedValueOnce({ held: true, reason: "hold-unpersisted" } as never);
    const transitions = () => storeMock.transitionRunStatus.mock.calls as unknown as [string, string, string, { dispatch?: { attemptId: string } }?][];
    const started = () => transitions().find(([, , to]) => to === "running")?.[3]?.dispatch?.attemptId;
    // The attempt this job started is not the one the run reads as: that one is never asked for.
    storeMock.readAgentRunById.mockImplementation(async () => makeRun({ executionAttemptId: "attempt-read" }));
    const snapshots = vi.mocked((await import("../step-snapshots")).persistStepSnapshots);
    if (how === "broken") snapshots.mockRejectedValueOnce(new Error("made-up fault"));
    if (how !== "refused") sendTask.mockImplementationOnce(async () => failedAnswer());
    else sendTask.mockRejectedValueOnce(new Error("made-up refusal"));
    await run();
    const [[, job]] = vi.mocked(enqueueBackgroundJob).mock.calls as unknown as [[string, { producedReviewHold: { attempt?: unknown } }]];
    expect(job.producedReviewHold.attempt).toEqual(attempt(started()!));
  });

  /** Between the answer of the runtime and the recording of the stop, the worker stores what the finished steps handed over and
   *  calls no other stand-in of this suite, and none after it: no write of a run, no word to its log, no job. Vitest numbers
   *  the calls of all stand-ins in one order. */
  const storesAndRecords = async (recording: { mock: { invocationCallOrder: number[] } }) => {
    const { persistStepSnapshots } = await import("../step-snapshots");
    const { persistSegmentReceipt } = await import("../regenerate-segment");
    const after = vi.fn();
    after();
    const sent = sendTask.mock.invocationCallOrder.at(-1)!;
    const last = (stores: unknown) => vi.mocked(stores as () => void).mock.invocationCallOrder.slice(-1);
    expect([last(persistStepSnapshots), last(persistSegmentReceipt), recording.mock.invocationCallOrder, after.mock.invocationCallOrder]).toEqual([[sent + 1], [sent + 2], [sent + 3], [sent + 4]]);
  };

  // red-first-expect: recordStopForHeldCalls
  it("a stop for held calls that is not recorded leaves the run as it is, and is queued to be tried again", async () => {
    // cinatra#6469. The worker's own catch would end the run.
    const heldCalls = await import("../publish-decision-actions");
    const { enqueueBackgroundJob } = await import("@/lib/background-jobs");
    vi.mocked(enqueueBackgroundJob).mockClear();
    const stop = { report: { taskId: "task-1", contextId: "ctx-1", claim: { node: "write", attestation: "h1:made-up" } }, attemptGeneration: 0, leg: 7 };
    const told = vi.spyOn(heldCalls, "recordStopForHeldCalls").mockRejectedValueOnce(new heldCalls.StopNotRecordedError(RUN_ID, stop, new Error("connection lost")));
    sendTask.mockResolvedValueOnce({ id: "task-1", contextId: "ctx-1", kind: "task", status: { state: "input-required" },
      history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: "write", attestation: "h1:made-up" } } }] } as never);
    const failure = await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-6469").then(() => null, (err: { name: string; delivered?: boolean }) => ({ name: err.name, delivered: err.delivered }));
    expect(failure).toEqual({ name: "ProducedReviewHoldUnpersistedError", delivered: true });
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ claim: { node: "write", attestation: "h1:made-up" } }));
    expect(vi.mocked(enqueueBackgroundJob).mock.calls).toEqual([[expect.anything(),
      expect.objectContaining({ runId: RUN_ID, producedReviewHoldPark: 1, producedReviewHold: { withheld: { status: "failed" }, attempt: { executionAttemptId: "attempt-1" }, stop } }), expect.anything()]]);
    const moves = vi.mocked(storeMock.transitionRunStatus as unknown as (...a: unknown[]) => unknown).mock.calls;
    expect(moves.map(([, from, to]) => [from, to])).toEqual([["queued", "running"]]);
    told.mockRestore();
  });

  // red-first-expect: to deeply equal
  it.each([null, "ctx-stored"])("a stop for held calls is recorded from the answer as it came, and with the conversation, the leg and the attempt of this dispatch. The run has the conversation %j before it", async (stored) => {
    const heldCalls = await import("../publish-decision-actions");
    const told = vi.spyOn(heldCalls, "recordStopForHeldCalls").mockResolvedValueOnce(null);
    // Each reading of the run gives another attempt: only the one the message was sent with is the right one.
    let reading = 0;
    storeMock.readAgentRunById.mockImplementation(async () => makeRun({ a2aContextId: stored, resetGeneration: 3, executionAttemptId: `attempt-${++reading}` }));
    const answer = { id: "task-1", contextId: "ctx-named", kind: "task", status: { state: "input-required" },
      history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: "write", attestation: "h1:made-up" } } }] };
    const asSent = structuredClone(answer);
    sendTask.mockResolvedValueOnce(answer as never);
    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-6469-context");
    expect(told).toHaveBeenCalledTimes(1);
    await storesAndRecords(told);
    const { contextId: sent, metadata } = (sendTask.mock.calls.at(-1)![0] as { message: { contextId: string; metadata: Record<string, unknown> } }).message;
    expect(sent).toMatch(stored ?? /./);
    const attemptId = metadata.__cinatra_execution_attempt__;
    expect(attemptId).toMatch(/^attempt-[2-9]/);
    // The report is held against that conversation and that attempt. With another leg or count of retries the stop would count as late.
    // The dispatch moved the run to `running`; the run as the job read it still says `queued`, and a move from there would count as late too.
    expect(told.mock.calls[0]![0]).toMatchObject({ run: { id: RUN_ID, orgId: "org-1", a2aContextId: sent }, fromStatus: "running", authority: { orgId: "org-1" }, claim: { node: "write", attestation: "h1:made-up" }, leg: 7, attemptGeneration: 3, attemptId });
    expect(told.mock.calls[0]![0].task).toEqual(asSent);
    told.mockRestore();
  });

  it.each([[0, 1], [1, 0]])("the log of a run that ended in place of its stop is told so once, and not when the run was set back since (now at %i)", async (now, times) => {
    const heldCalls = await import("../publish-decision-actions");
    const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
    const told = vi.spyOn(heldCalls, "recordStopForHeldCalls").mockImplementationOnce(async () => {
      storeMock.readAgentRunById.mockResolvedValue(makeRun({ status: "failed", resetGeneration: now }));
      return "made-up error";
    });
    sendTask.mockResolvedValueOnce({ id: "task-1", contextId: "ctx-1", kind: "task", status: { state: "input-required" },
      history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: "write", attestation: "h1:made-up" } } }] } as never);
    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-6469-ended");
    const ends = vi.mocked(publishAgUiEvent).mock.calls.map(([, event]) => event as { type: string; message?: string }).filter(({ type }) => type === "RUN_ERROR");
    expect(ends.map(({ message }) => message)).toEqual(Array(times).fill("made-up error"));
    told.mockRestore();
  });

  // red-first-pin: a second delivery of the dispatch job finds the run running and starts no second handler
  it("a second delivery of the dispatch job finds the run running and starts no second handler", async () => {
    // A stalled job taken by another worker, or a retry: the run already left `queued` under the first delivery.
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ status: "running" }));
    await run();
    expect(sendTask).not.toHaveBeenCalled();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  // A completed answer on the first dispatch's handler: the ordinary run's completion path (the produced-work writers:
  // snapshots, segment receipt, materialization, the default road's pickup; then the transcript receipt and the
  // terminal move), then the autosave the handler starts without awaiting it.
  const completedAnswer = () => ({
    id: "task-1", contextId: "ctx-1", kind: "task",
    status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "the run's answer" }] } },
    history: [{ role: "agent", kind: "message", messageId: "m-1", parts: [{ kind: "text", text: "the run's answer" }] }],
  }) as never;
  async function handleCompleted(): Promise<{ pickup: ReturnType<typeof vi.fn> }> {
    const { classifyRegenerateSegmentRun } = await import("../regenerate-segment");
    vi.mocked(classifyRegenerateSegmentRun).mockResolvedValueOnce("ordinary" as never);
    const { recordRunFinalResponseMessage } = await import("../run-final-response-receipt");
    vi.mocked(recordRunFinalResponseMessage).mockResolvedValueOnce(undefined as never);
    const pickup = vi.fn(async () => []);
    const slot = globalThis as unknown as { __cinatraDefaultRoadPickupRunner?: unknown };
    const before = slot.__cinatraDefaultRoadPickupRunner;
    slot.__cinatraDefaultRoadPickupRunner = { pickup };
    try {
      await handleFirstDispatchTaskState({
        runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: completedAnswer(),
        authority: { orgId: "org-1" } as never, leg: 7,
      });
    } finally {
      slot.__cinatraDefaultRoadPickupRunner = before;
    }
    return { pickup };
  }

  // red-first-pin: a completed answer records the end of its handling while the skill autosave it started is still pending
  it("a completed answer records the end of its handling while the skill autosave it started is still pending", async () => {
    // The record's defined meaning (agentRuns.executionLegEndedAt in ./schema.ts): the handling of the leg's answer
    // ended. The autosave is started, not awaited, and may still save a personal skill after the record.
    const { runSkillAutosaveOnRunCompletion } = await import("../skill-autosave");
    let autosaveSettled = false;
    vi.mocked(runSkillAutosaveOnRunCompletion).mockImplementationOnce(
      () => new Promise<void>(() => { /* still running */ }).finally(() => { autosaveSettled = true; }),
    );
    await handleCompleted();
    expect(runSkillAutosaveOnRunCompletion).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).toHaveBeenCalledWith({ runId: RUN_ID, orgId: "org-1", leg: 7, attemptGeneration: 0 }, expect.anything());
    expect(autosaveSettled).toBe(false);
  });

  // red-first-pin: every writer of produced work in the handler has run before the record
  it("every writer of produced work in the handler has run before the record", async () => {
    const { pickup } = await handleCompleted();
    const { persistStepSnapshots } = await import("../step-snapshots");
    const { persistSegmentReceipt } = await import("../regenerate-segment");
    const { materializeRunArtifacts } = await import("@/lib/artifacts/run-artifact-materializer");
    const { recordRunFinalResponseMessage } = await import("../run-final-response-receipt");
    const transition = vi.mocked(storeMock.transitionRunStatus as unknown as (...a: unknown[]) => unknown);
    const completedAt = transition.mock.calls.findIndex((c) => c[1] === "running" && c[2] === "completed");
    expect(completedAt).toBeGreaterThanOrEqual(0);
    const recordedAt = recordLegEnded.mock.invocationCallOrder[0]!;
    const ranBefore: Record<string, number | undefined> = {
      "step snapshots": vi.mocked(persistStepSnapshots).mock.invocationCallOrder[0],
      "segment receipt": vi.mocked(persistSegmentReceipt).mock.invocationCallOrder[0],
      materialization: vi.mocked(materializeRunArtifacts).mock.invocationCallOrder[0],
      "default-road pickup": pickup.mock.invocationCallOrder[0],
      "transcript receipt": vi.mocked(recordRunFinalResponseMessage).mock.invocationCallOrder[0],
      "terminal move": transition.mock.invocationCallOrder[completedAt],
    };
    for (const [writer, at] of Object.entries(ranBefore)) {
      expect(at !== undefined && at < recordedAt, `${writer} ran before the record`).toBe(true);
    }
  });

  // red-first-pin: the handler of a resume road (no leg handed in) records nothing, even on a final answer
  it("the handler of a resume road (no leg handed in) records nothing, even on a final answer", async () => {
    await handleWayflowTaskState({
      runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: failedAnswer(),
      authority: { orgId: "org-1" } as never,
    }).catch(() => undefined);
    expect(recordLegEnded).not.toHaveBeenCalled();
  });
});

// cinatra#6074 - a resumed leg's end: each condition below decides alone, so each has a case that fails without it.
describe("cinatra#6074 - a resume records that its leg ended only when every condition holds", () => {
  const answer = (state: string) => ({ id: "task-next", status: { state }, history: [] }) as never;
  const resume = (over: Record<string, unknown> = {}) => handleResumedLegTaskState({
    runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: answer("failed"),
    authority: { orgId: "org-1" } as never, pauseClaimToken: "tok-1", resumed: { leg: 8, previousLegEnded: true }, ...over,
  });
  beforeEach(() => {
    recordLegEnded.mockClear();
    vi.mocked(storeMock.updateAgentRunA2ATaskId).mockResolvedValue({ written: true } as never);
  });
  afterEach(() => {
    vi.mocked(storeMock.updateAgentRunA2ATaskId).mockResolvedValue(undefined as never);
  });

  it("a final answer that was applied records the end of the resumed leg", async () => {
    await resume({ run: makeRun({ status: "running", resetGeneration: 2 }) });
    expect(recordLegEnded).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).toHaveBeenCalledWith({ runId: RUN_ID, orgId: "org-1", leg: 8, attemptGeneration: 2 }, expect.anything());
  });

  it("the leg before it recorded no end: nothing is recorded", async () => {
    await resume({ resumed: { leg: 8, previousLegEnded: false } });
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it("an answer that is not final: nothing is recorded", async () => {
    await resume({ task: answer("working") });
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it("a handler that throws: the error passes and nothing is recorded", async () => {
    vi.mocked(storeMock.updateAgentRunA2ATaskId).mockRejectedValue(new Error("the write failed") as never);
    await expect(resume()).rejects.toThrow("the write failed");
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it("a valid segment receipt that could not be written: nothing is recorded", async () => {
    const { persistSegmentReceipt } = await import("../regenerate-segment");
    vi.mocked(persistSegmentReceipt).mockResolvedValueOnce("not-stored");
    await resume();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it("the claim's token no longer holds the run, so the answer was not applied: nothing is recorded", async () => {
    vi.mocked(storeMock.updateAgentRunA2ATaskId).mockResolvedValue({ written: false } as never);
    await resume();
    expect(recordLegEnded).not.toHaveBeenCalled();
  });

  it("the run left the claimed gate, so the answer was not applied: nothing is recorded", async () => {
    bindResumeLeg.mockResolvedValueOnce(false);
    await resume({ claimedGate: { a2aTaskId: "task-gate", executionAttemptId: "att-1" } });
    expect(bindResumeLeg).toHaveBeenCalledTimes(1);
    expect(recordLegEnded).not.toHaveBeenCalled();
  });
});

// cinatra#6469: the answer to the first dispatch belongs to the generation of the run that sent it. The real writes over a
// real database are in answer-after-a-retry-6469.integration.test.ts.
describe("cinatra#6469 - an answer from before a retry", () => {
  type Moves = { mock: { calls: Array<[string, string, string, Record<string, unknown> | undefined]> } };
  const moves = () => (storeMock.transitionRunStatus as unknown as Moves).mock.calls;
  const answered = (state: string) => ({ id: "task-late", contextId: "ctx-late", kind: "task", status: { state } }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    bindTemplate(makeTemplate());
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ resetGeneration: 2 }));
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  it.each([
    ["is told while the run is at its generation", 2, 1],
    ["is not told when a retry has set the run back", 3, 0],
    ["is not told when the run cannot be read", null, 0],
  ])(
    "a failed answer at the gate that a waived review has claimed %s", async (_what, resetGeneration, times) => {
      const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
      if (resetGeneration === null) storeMock.readAgentRunById.mockRejectedValue(new Error("no database"));
      else storeMock.readAgentRunById.mockResolvedValue(makeRun({ resetGeneration }));
      await handleFirstDispatchTaskState({
        runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: answered("failed"),
        authority: { orgId: "org-1" } as never, attemptGeneration: 2, claimedGate: { a2aTaskId: "task-gate", executionAttemptId: "att-1" } });
      expect(vi.mocked(publishAgUiEvent).mock.calls.map(([, event]) => (event as { type: string }).type)).toEqual(Array(times).fill("RUN_ERROR"));
    });

  it.each(["input-required", "completed", "failed"])("writes nothing: %s", async (state) => {
    const { persistStepSnapshots } = await import("../step-snapshots");
    const { rememberLatestWayflowGateTask } = await import("@cinatra-ai/a2a");
    const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
    bindDispatchAnswer.mockResolvedValueOnce(null);
    await handleFirstDispatchTaskState({
      runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: answered(state),
      authority: { orgId: "org-1" } as never, leg: 7, attemptGeneration: 0,
    });
    for (const write of [moves, () => storeMock.updateAgentRunA2ATaskId.mock.calls, () => storeMock.updateAgentRunA2AContextId.mock.calls,
      () => vi.mocked(persistStepSnapshots).mock.calls, () => vi.mocked(rememberLatestWayflowGateTask).mock.calls,
      () => vi.mocked(publishAgUiEvent).mock.calls, () => recordLegEnded.mock.calls]) expect(write()).toEqual([]);
  });

  it("the job binds its answer to the generation it dispatched, and the run's move carries that generation", async () => {
    sendTask.mockResolvedValueOnce(answered("failed") as never);
    await run();
    expect(bindDispatchAnswer).toHaveBeenCalledWith({
      runId: RUN_ID, orgId: "org-1", attemptGeneration: 2, taskId: "task-late", contextId: "ctx-late" });
    expect(moves().find(([, from, to]) => from === "running" && to === "failed")![3]).toMatchObject({ attemptGeneration: 2 });
  });

  it("a send that is refused fails the run only at the generation the job dispatched", async () => {
    sendTask.mockRejectedValueOnce(new Error("made-up refusal"));
    await run();
    expect(moves().find(([, from, to]) => from === "running" && to === "failed")![3]).toMatchObject({ attemptGeneration: 2 });
  });

  /** What the log is told when the run reads as `now` once the failure was `written`, or lost to another writer. */
  const failedSend = async (now: { status: string; resetGeneration: number } | "unreadable", written: boolean) => {
    const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
    vi.mocked(publishAgUiEvent).mockClear();
    if (now === "unreadable") storeMock.readAgentRunById.mockRejectedValue(new Error("no database"));
    else storeMock.readAgentRunById.mockResolvedValue(makeRun(now));
    if (!written) storeMock.transitionRunStatus.mockRejectedValueOnce(new storeMock.RunTransitionError({ code: "stale_from_status" }));
    await failRunOnWayflowDispatchError({
      runId: RUN_ID, orgId: "org-1", runError: "The send timed out.", authority: { orgId: "org-1" } as never, attemptGeneration: 2 });
    expect(moves()).toEqual([[RUN_ID, "running", "failed", { error: "The send timed out.", attemptGeneration: 2 }, { orgId: "org-1" }]]);
    return vi.mocked(publishAgUiEvent).mock.calls.map(([, event]) => (event as { type: string }).type);
  };

  it.each([
    ["it failed", { status: "failed", resetGeneration: 2 }, true, ["RUN_ERROR"]],
    ["it was stopped", { status: "stopped", resetGeneration: 2 }, false, ["RUN_ERROR"]],
    ["a retry set it back before the failure was written", { status: "running", resetGeneration: 3 }, false, []],
    ["a retry set it back right after the failure was written", { status: "running", resetGeneration: 3 }, true, []],
    ["it cannot be read, and the failure was written", "unreadable", true, []],
    ["it cannot be read, and the failure was not written", "unreadable", false, []],
  ] as const)("the end of a failed send, when %s", async (_what, now, written, told) => {
    expect(await failedSend(now, written)).toEqual(told);
  });

  // A review that the policy of the organization waives goes on in the same handler, at the gate it has claimed.
  const waived = { claimedGate: { a2aTaskId: "task-gate", executionAttemptId: "att-1" } };
  it.each([
    ["when no retry set the run back", 2, 1, {}],
    ["when no retry set the run back, at the gate that a waived review has claimed", 2, 1, waived],
    ["not when a retry set the run back right after it", 3, 0, {}],
    ["not when a retry set the run back right after it, at the gate that a waived review has claimed", 3, 0, waived],
    ["not when the run cannot be read right after it", null, 0, {}],
    ["not when the run cannot be read right after it, at the gate that a waived review has claimed", null, 0, waived],
  ])(
    "a result that cannot be filed fails the run, and its log is told: %s", async (_what, resetGeneration, times, gate) => {
      const { materializeRunArtifacts } = await import("@/lib/artifacts/run-artifact-materializer");
      const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
      vi.mocked(materializeRunArtifacts).mockResolvedValueOnce([
        { ok: false, outputId: "report", nodeId: null, extension: null, error: "made-up failure" }] as never);
      storeMock.transitionRunStatus.mockImplementationOnce(async () => {
        if (resetGeneration === null) storeMock.readAgentRunById.mockRejectedValue(new Error("no database"));
        else storeMock.readAgentRunById.mockResolvedValue(makeRun({ resetGeneration }));
      });
      await handleFirstDispatchTaskState({
        runId: RUN_ID, run: makeRun({ status: "running" }) as never, fromStatus: "running", task: answered("completed"),
        authority: { orgId: "org-1" } as never, leg: 7, attemptGeneration: 2, ...gate });
      expect(moves().map(([, from, to]) => [from, to])).toEqual([["running", "failed"]]);
      expect(vi.mocked(publishAgUiEvent).mock.calls.filter(([, event]) => (event as { type: string }).type === "RUN_ERROR")).toHaveLength(times);
    });

  // cinatra#5961: the repair of a stopped run reads this end; no later answer of the leg records it.
  describe("a run that was stopped at a review that the policy waives", () => {
    const atTheStep = (status: string) =>
      makeRun({ status, a2aTaskId: "task-late", a2aContextId: "ctx-late", inputParams: { notes: [{ artifactId: "note-1", representationRevisionId: "note-1-rev-1" }] } });
    const seam = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
    beforeEach(() => {
      bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: [{ stepNumber: 1, nodeType: "input_message", requiresApproval: true,
        hitlOwnedBy: "self", xRenderer: "@example-org/notes-agent:review", artifactReviewTargetsInput: "notes" }] } });
      seam.__cinatraArtifactReviewGateSeam = {
        decideDeclaredReview: async () => ({ review: false, waived: true, reason: "waived" }),
        emit: async () => ({ ok: true }), emitFamily: async () => ({ ok: true }), readGate: async () => null, listGates: async () => [] };
    });
    afterEach(() => { delete seam.__cinatraArtifactReviewGateSeam; });

    it.each([
      ["before the resume", () => storeMock.readAgentRunById.mockResolvedValue(atTheStep("stopped")), 0],
      ["after the credential", () => storeMock.readAgentRunById
        .mockResolvedValueOnce(atTheStep("running")).mockResolvedValue(atTheStep("stopped")), 0],
      ["while the flow worked on the resume", () => {
        storeMock.readAgentRunById.mockResolvedValue(atTheStep("running"));
        bindResumeLeg.mockResolvedValueOnce(false);
      }, 1],
    ])("%s: the end of the leg this dispatch started is recorded", async (_when, stop, sent) => {
      stop();
      sendTask.mockResolvedValueOnce({ ...(answered("completed") as object), id: "task-next" } as never);
      await handleFirstDispatchTaskState({
        runId: RUN_ID, run: atTheStep("running") as never, fromStatus: "running", task: answered("input-required"),
        authority: { orgId: "org-1" } as never, leg: 7, attemptGeneration: 0, reviewWaiver: { executionAttemptId: "attempt-1" } });

      expect(sendTask).toHaveBeenCalledTimes(sent);
      expect(moves().filter(([, , to]) => to === "completed")).toEqual([]);
      expect(recordLegEnded.mock.calls).toEqual([[{ runId: RUN_ID, orgId: "org-1", leg: 7, attemptGeneration: 0 }, { orgId: "org-1" }]]);
      sendTask.mockReset().mockImplementation(async () => { throw new Error("sent (test stop)"); });
    });
  });
});

describe("cinatra#6469 - a pause whose answer does not name its conversation", () => {
  type Sent = { message: { contextId: string } };
  const moves = () => (storeMock.transitionRunStatus as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(([, from, to]) => [from, to]);
  /** The runtime's answer at a review step, signed for `signedFor` of what was sent. */
  const pausesAtTheReview = (signedFor: (sent: Sent) => string, named?: string) => sendTask.mockImplementationOnce(async (sent) => {
    const attestation = `g1:${createHmac("sha256", "made-up-key").update(`g1\n${signedFor(sent as Sent)}\ntask-1\nreview_notes`).digest("hex")}`;
    return { id: "task-1", kind: "task", ...(named ? { contextId: named } : {}), status: { state: "input-required" },
      history: [{ role: "agent", parts: [{ kind: "text", text: "Ready." }], metadata: { cinatra_gate_node: { node: "review_notes", attestation } } }] } as never;
  });
  const seam = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", "made-up-key");
    bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: [{ stepNumber: 1, nodeType: "input_message", requiresApproval: true,
      hitlOwnedBy: "self", xRenderer: "@example-org/notes-agent:review", artifactReviewTargetsInput: "notes", artifactReviewGateNode: "review_notes" }] } });
    seam.__cinatraArtifactReviewGateSeam = {
      decideDeclaredReview: async () => ({ review: true, waived: false, reason: "declared" }),
      emit: async () => ({ ok: true }), emitFamily: async () => ({ ok: true }), readGate: async () => null, listGates: async () => [] };
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({
      version: 1, contextId: input.contextId, source: "{}",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    }));
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });
  afterEach(() => { delete seam.__cinatraArtifactReviewGateSeam; vi.unstubAllEnvs(); });

  const sentContext = (sent: Sent) => sent.message.contextId;
  it("a run without a conversation: the one that was made for the send counts", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    pausesAtTheReview(sentContext);
    await run();
    expect(storeMock.updateAgentRunA2AContextId.mock.calls.map((call: unknown[]) => call[1])).toEqual([sentContext(sendTask.mock.calls[0]![0] as Sent)]);
    expect(moves()).toContainEqual(["running", "pending_approval"]);
    expect(moves()).not.toContainEqual(["running", "failed"]);
  });

  // red-first-pin: a run that has a conversation: that one counts
  it("a run that has a conversation: that one counts", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun({ a2aContextId: "ctx-of-the-run" }));
    pausesAtTheReview(() => "ctx-of-the-run");
    await run();
    expect(sentContext(sendTask.mock.calls[0]![0] as Sent)).toBe("ctx-of-the-run");
    expect(moves()).toContainEqual(["running", "pending_approval"]);
    expect(moves()).not.toContainEqual(["running", "failed"]);
  });

  // red-first-pin: an answer that names its conversation: the named one counts, not the one that was sent
  it("an answer that names its conversation: the named one counts, not the one that was sent", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    pausesAtTheReview(() => "ctx-named", "ctx-named");
    await run();
    expect(moves()).toContainEqual(["running", "pending_approval"]);
    expect(moves()).not.toContainEqual(["running", "failed"]);
  });

  // red-first-pin: an answer that names another conversation than the one it is signed for fails the run
  it("an answer that names another conversation than the one it is signed for fails the run", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    pausesAtTheReview(sentContext, "ctx-named");
    await run();
    expect(moves()).toContainEqual(["running", "failed"]);
    expect(moves()).not.toContainEqual(["running", "pending_approval"]);
  });

  // red-first-pin: a pause signed for another conversation than the one that was sent fails the run
  it("a pause signed for another conversation than the one that was sent fails the run", async () => {
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    pausesAtTheReview(() => "ctx-of-another-run");
    await run();
    expect(moves()).toContainEqual(["running", "failed"]);
    expect(moves()).not.toContainEqual(["running", "pending_approval"]);
  });
});
