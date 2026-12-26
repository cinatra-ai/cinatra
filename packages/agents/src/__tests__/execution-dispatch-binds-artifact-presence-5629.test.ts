import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * cinatra#5629 - the dispatch compile of the mounted source also reports whether
 * that source binds an end output to an artifact, and the bind carries it with
 * the pause steps, so the run's end reads it from the run's own record.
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

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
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
  readRunSkillChoice: () => ({ kind: "unanswered" }),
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
  ...((await orig()) as Record<string, unknown>),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
  getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
}));

import { runAgentBuilderExecutionJob } from "../execution";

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

// The flow, the mounted-source double and the reset are those of the cinatra#3089 suite in
// execution-first-dispatch-binds-source-3745.test.ts.
describe("cinatra#5629 - the dispatch binds whether the mounted source binds an artifact output", () => {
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

  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.readAgentRunById.mockResolvedValue(makeRun());
    storeMock.bindRunStepToolPolicy.mockResolvedValue(undefined);
  });

  // cinatra#5629: the same compile of the mounted source reports whether it declares an artifact output, and the bind
  // carries that with the steps, so the run's end reads it from the run's own record instead of the registry.
  const withEndOutputs = (outputs: unknown[]) => {
    const doc = JSON.parse(oas(false)) as { $referenced_components: { endNode: { outputs: unknown[] } }; outputs: unknown[] };
    doc.$referenced_components.endNode.outputs = outputs;
    doc.outputs = outputs;
    return JSON.stringify(doc);
  };
  const boundPresence = () => {
    const [{ pauseSteps }] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [{ pauseSteps: { hasArtifactBindings?: unknown } | undefined }];
    return pauseSteps?.hasArtifactBindings;
  };

  it("a mounted source whose end declares no artifact output binds that it declares none (cinatra#5629)", async () => {
    bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: rowSteps(false) } });
    mounted(withEndOutputs([{ title: "summary", type: "string" }]));
    await run();
    expect(boundPresence()).toBe(false);
  });

  it("a mounted source whose end binds an artifact output binds that it declares one (cinatra#5629)", async () => {
    bindTemplate({ ...makeTemplate(), approvalPolicy: { steps: rowSteps(false) } });
    mounted(withEndOutputs([
      { title: "draft", type: "string", cinatra: { artifact: { extension: "@example/report-artifact", contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" } } },
      { title: "title", type: "string" },
    ]));
    await run();
    expect(boundPresence()).toBe(true);
  });

  // cinatra#5630: with the manifest the loader mounted beside the source, the bind carries the full declaration of
  // that compile, so the run's end resolves its outputs from the run's own record.
  it("a mounted source with its manifest binds the declaration its compile checked against that manifest (cinatra#5630)", async () => {
    const pkg = "@example-org/made-up-agent";
    const ext = "@example-org/made-up-artifact";
    bindTemplate({ ...makeTemplate(), packageName: pkg, approvalPolicy: { steps: rowSteps(false) } });
    const source = withEndOutputs([
      { title: "draft", type: "string", cinatra: { artifact: { extension: ext, contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" } } },
      { title: "title", type: "string" },
    ]);
    const manifest = JSON.stringify({ name: pkg, version: "0.1.0", cinatra: { produces: [{ extension: ext }] } });
    storeMock.selectWayflowRunStepToolPolicy.mockImplementation(async (input: { contextId: string }) => ({ version: 1,
      contextId: input.contextId, source: "{}", sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64),
      declarationSourceSha256: "c".repeat(64), mountedSource: source, mountedManifest: manifest }));
    await run();
    const [{ pauseSteps }] = storeMock.bindRunStepToolPolicy.mock.calls[0]! as unknown as [{ pauseSteps: { artifactBindings?: unknown } | undefined }];
    const { parseArtifactBindingDeclaration } = await import("../artifact-binding");
    const declaration = parseArtifactBindingDeclaration(pauseSteps?.artifactBindings as string | undefined);
    expect(declaration).toMatchObject({
      bindings: [expect.objectContaining({ outputId: "draft", binding: expect.objectContaining({ extension: ext }) })],
      producesRefs: [{ extension: ext }],
    });
    expect(boundPresence()).toBe(true);
  });
});
