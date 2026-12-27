/**
 * This file proves that the start of a run makes core raise its cards: a setup
 * question (one field, or the grouped form) states the agent input moment, and
 * a run whose start inputs are answered states the schedule moment. It is one of
 * the proofs for cinatra#5941 that a lifecycle card stays raised by core.
 *
 * `runAgentBuilderExecutionJob` is driven for a made-up agent; only the
 * coordinator's entries are observed. Each test asserts what only its branch
 * does: the per-field road asks for one field by its name under the generic
 * schema form; the grouped road asks for every pending field under the grouped
 * form.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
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
  setAgentRunTokenHash: vi.fn(async () => undefined),
  writeDurableHitlGateArtifact: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

const triggerStoreMock = vi.hoisted(() => ({
  readRunTriggerByRunId: vi.fn(async (): Promise<{ triggerType: string } | null> => null),
}));
vi.mock("../trigger-store", () => triggerStoreMock);
// The setup hand-off decides under the trigger claim (cinatra#6940); here nobody else asks for it.
vi.mock("../trigger-claim", async (orig) => ({
  ...(await orig<typeof import("../trigger-claim")>()),
  withTriggerClaim: async (_runId: string, body: (live: unknown) => Promise<unknown>) =>
    body(await triggerStoreMock.readRunTriggerByRunId()),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({
  readOrgArchivedAtForDispatch: async () => false,
}));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  describeWayflowDispatchError: vi.fn((e: unknown) => String(e)),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

// The gate the adapter emitted is what the park seam reads back.
const onInterruptSpy = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: vi.fn(async () => undefined),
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

const coordinator = vi.hoisted(() => ({
  onAgentHitl: vi.fn(async () => undefined),
  stateRunScheduleMoment: vi.fn(async () => undefined),
}));
vi.mock("../lifecycle-coordinator", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-coordinator")>()),
  ...coordinator,
}));

import { runAgentBuilderExecutionJob } from "../execution";
import { GROUPED_SETUP_FORM_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

const RUN_ID = "run-made-up-setup-5941";
const ORG_ID = "org-made-up-setup";
// The renderer ids each setup road must emit, from where core defines them.
const GROUPED_SETUP_FORM = GROUPED_SETUP_FORM_RENDERER_ID;
const GENERIC_SCHEMA_FORM = SCHEMA_FIELD_FALLBACK_RENDERER_ID;

function makeRun() {
  return {
    id: RUN_ID,
    templateId: "tmpl-made-up-setup",
    versionId: null,
    runBy: "user-made-up",
    status: "queued",
    inputParams: {},
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    authPolicy: null,
    orgId: ORG_ID,
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
    humanPresent: true,
    executionAttemptId: null,
  };
}

function makeTemplate(fields: Record<string, Record<string, unknown>>) {
  return {
    id: "tmpl-made-up-setup",
    orgId: ORG_ID,
    creatorId: null,
    name: "Made-up setup agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema: { properties: fields, required: Object.keys(fields) },
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: null,
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "full",
    approvalPolicy: null,
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  triggerStoreMock.readRunTriggerByRunId.mockResolvedValue(null);
  storeMock.readAgentRunById.mockResolvedValue(makeRun());
  storeMock.transitionRunStatus.mockImplementation(async () => {});
});

/** Every status move the run was asked for, as `from->to`. */
function edges(): string[] {
  return storeMock.transitionRunStatus.mock.calls.map((call) => {
    const args = call as unknown as unknown[];
    return `${String(args[1])}->${String(args[2])}`;
  });
}

describe("a setup question raises core's agent input card (cinatra#5941)", () => {
  // red-first-pin: the per-field question states the hitl moment once the park wins
  it("the per-field question states the hitl moment once the park wins", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-1");

    // Only the per-field road asks for one field by its name.
    const emitted = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(emitted[1]).toBe(GENERIC_SCHEMA_FORM);
    expect(emitted[4]).toBe("topic");
    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [
      { run: { id: string; orgId: string; status: string }; screenRef: string },
    ];
    expect(input.run).toEqual({ id: RUN_ID, orgId: ORG_ID, status: "pending_approval" });
    expect(input.screenRef).toBe(`setup-${RUN_ID}`);
    expect(edges()).toEqual(["queued->pending_approval"]);
  });

  it.each([
    [false, false], [true, false], [false, true],
  ])("shows the conversation form (resume %s, scheduled %s)", async (resumedFromSetup, scheduled) => {
    if (scheduled) triggerStoreMock.readRunTriggerByRunId.mockResolvedValue({ triggerType: "immediate" });
    const inputParams = { note: "given", topic: "editable" };
    storeMock.readAgentRunById.mockResolvedValue({ ...makeRun(), launchProducer: "chat_or_widget_dispatch", inputParams });
    const fields = { note: { type: "string" }, topic: { type: "string" }, count: { type: "integer" }, hidden: { "x-hidden": true, default: 1 } };
    storeMock.readAgentTemplateById.mockResolvedValue({
      ...makeTemplate(fields), inputSchema: { properties: fields, required: ["topic", "count", "hidden"] },
    });
    await runAgentBuilderExecutionJob({ runId: RUN_ID, resumedFromSetup }, "review");
    const emitted = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(emitted[1]).toBe(GROUPED_SETUP_FORM);
    expect(emitted[2]).toEqual(inputParams);
    expect(storeMock.writeDurableHitlGateArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ inputSchema: emitted[0], values: inputParams }),
    );
    expect((emitted[0] as Record<string, unknown>)["x-needs-schedule"]).toBe(scheduled ? undefined : true);
    expect(emitted[0]).toMatchObject({ required: ["topic", "count"] });
    expect(Object.keys((emitted[0] as { properties: object }).properties)).toEqual(["topic", "count", "note"]);
  });

  // red-first-pin: the grouped setup form states the hitl moment once the park wins
  it("the grouped setup form states the hitl moment once the park wins", async () => {
    // Two pending fields that opt into the grouped form: the grouped road.
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate({
        topic: { type: "string", "x-renderer": GROUPED_SETUP_FORM },
        audience: { type: "string" },
      }),
    );

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-2");

    // Only the grouped road asks for every pending field at once, under the grouped renderer, with no field name.
    const emitted = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(emitted[1]).toBe(GROUPED_SETUP_FORM);
    expect(Object.keys((emitted[0] as { properties: Record<string, unknown> }).properties).sort()).toEqual(["audience", "topic"]);
    expect(emitted[0]).not.toHaveProperty("x-needs-schedule");
    expect(emitted[4]).toBeUndefined();
    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [{ screenRef: string }];
    expect(input.screenRef).toBe(`setup-${RUN_ID}`);
    expect(edges()).toEqual(["queued->pending_approval"]);
  });

  // red-first-pin: a park that lost its race states no moment
  it("a park that lost its race states no moment", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));
    storeMock.transitionRunStatus.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === "queued" && args[2] === "pending_approval") {
        throw new storeMock.RunTransitionError({ code: "stale_from_status" });
      }
    });

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-3");

    // The park was tried, lost, and so states no moment.
    expect(edges()).toEqual(["queued->pending_approval"]);
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
  });

  // red-first-pin: a run whose start inputs are answered states the schedule moment at its schedule step
  it("a run whose start inputs are answered states the schedule moment at its schedule step", async () => {
    storeMock.readAgentRunById.mockResolvedValue({ ...makeRun(), inputParams: { topic: "a made-up topic" } });
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));

    await runAgentBuilderExecutionJob({ runId: RUN_ID, resumedFromSetup: true }, "job-made-up-setup-4");

    // The run parks at its schedule step, and only there: no setup question is asked.
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
    expect(coordinator.stateRunScheduleMoment).toHaveBeenCalledTimes(1);
    const [input] = coordinator.stateRunScheduleMoment.mock.calls[0] as unknown as [{ run: { id: string } }];
    expect(input.run.id).toBe(RUN_ID);
    expect(edges()).toEqual(["queued->pending_trigger"]);
  });
});
