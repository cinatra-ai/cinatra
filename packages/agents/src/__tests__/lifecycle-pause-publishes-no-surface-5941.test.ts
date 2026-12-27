// @vitest-environment node
// A LIFECYCLE PAUSE PUBLISHES NO STEP SURFACE (cinatra#5941).
//
// A surface of step data fills only the body of the agent input card. The run
// decides at one place what a pause is (execution.ts, handleWayflowTaskState):
// a publish decision is held before any adapter is called, a review hand-off
// and a context ask are core's own lifecycle screens, and only an agent's own
// step may carry a surface. These tests drive the real run, the real dual
// dispatch and the real surface adapter; only the publishing of frames is
// stubbed, to collect them. The renderer bindings the run reads are made up, and
// so is the one mid-run translator: core's own table holds none (cinatra#5849).
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LIFECYCLE_CARD_KINDS, type LifecycleCardKind } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const { published, interrupts, bindings, coreTranslators } = vi.hoisted(() => ({
  // The names in core's own mid-run translator table.
  coreTranslators: [] as string[],
  // The surface frames the run publishes, as publishA2UiEvent receives them.
  published: [] as Array<{ runId: string; message: Record<string, unknown> }>,
  // Every interrupt the run hands a dual dispatch, in order (served back to the park's read-back).
  interrupts: [] as unknown[][],
  // The build-time renderer bindings the run reads (made up per test).
  bindings: [] as Array<Record<string, unknown>>,
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown> & {
    A2UI_MID_RUN_TRANSLATOR_KINDS: Record<string, unknown>;
    DualAdapterDispatch: new (...args: unknown[]) => { onInterrupt(...args: unknown[]): void };
  };
  // The real dual dispatch: each interrupt is recorded, then handed to both real halves.
  class RecordingDualAdapterDispatch extends actual.DualAdapterDispatch {
    override onInterrupt(...args: unknown[]): void {
      interrupts.push(args);
      super.onInterrupt(...args);
    }
  }
  coreTranslators.push(...Object.keys(actual.A2UI_MID_RUN_TRANSLATOR_KINDS));
  return {
    ...actual,
    A2UI_MID_RUN_TRANSLATOR_KINDS: {
      "made-up-output": (surfaceId: string) => [{ version: "v0.9", createSurface: { surfaceId, catalogId: "cinatra-default" } }],
    },
    enrichSchemaWithResolvedData: async (schema: unknown) => ({ ...(schema as object) }),
    publishAgUiEvent: async () => undefined,
    publishA2UiEvent: async (runId: string, message: Record<string, unknown>) => {
      published.push({ runId, message });
    },
    readLatestAgUiInterrupt: async () => {
      const last = interrupts.at(-1) as [Record<string, unknown>, string, Record<string, unknown>, string, string?] | undefined;
      if (!last) return null;
      const [schema, xRenderer, values, reviewTaskId, fieldName] = last;
      return { schema, xRenderer, values, reviewTaskId, fieldName };
    },
    DualAdapterDispatch: RecordingDualAdapterDispatch,
  };
});
vi.mock("@/lib/generated/agent-bindings", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  GENERATED_FIELD_RENDERER_BINDINGS: bindings,
}));
// No package is installed at run time: the bindings are the made-up ones above.
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => {
    throw new Error("no runtime mount in this test");
  },
}));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  readRunCoOwners: vi.fn(async () => []),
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
  writeDurableHitlGateArtifact: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../run-produced-review-hold", () => ({ holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
  getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
}));
const decisions = vi.hoisted(() => ({
  insertParkedDecision: vi.fn(),
  publishDecisionItemsShown: async () => ({ shown: true }),
  readDispatchedPublishRows: vi.fn(async () => [{ label: "Title", input: "title" }] as unknown),
  decide: vi.fn(),
  readLatestDecisionForRun: vi.fn(async () => null),
  readOpenDecisionForRun: vi.fn(async () => null),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
}));
vi.mock("../publish-decision-store", () => decisions);
// The coordinator's entries are observed; the rest of it is real.
const coordinator = vi.hoisted(() => ({
  onRunStoppedAtReviewGate: vi.fn(async () => undefined),
  onAgentHitl: vi.fn(async () => undefined),
}));
vi.mock("../lifecycle-coordinator", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-coordinator")>()),
  ...coordinator,
}));

import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { __clearInstalledFieldRendererBindingsCache } from "../field-renderer-bindings.server";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import type { AgentRunRecord } from "../store";

const AUTHORITY = { orgId: "org-made-up", can: () => true };
const RUN = "run-made-up-5941";
const PACKAGE = "@example-org/made-up-agent";
const KEY = "attest-key-made-up-5941";
const CTX = "ctx-made-up-5941";
const TASK = "task-made-up-5941";
const GATE_ID = `wayflow-${TASK}`;
const ROWS = [{ id: "row-a", title: "Plinth one" }, { id: "row-b", title: "Plinth two" }];
// A made-up binding of the context selector's kind, and an output translator that publishes a surface.
const CONTEXT_RENDERER = "@example-org/made-up-context:context-selector";
const TRANSLATOR = "made-up-output";
const CONTEXT_ASK = {
  candidates: [{ artifactId: "a-made-up", representationRevisionId: "r-made-up", semanticAssertionId: "s-made-up" }],
  selectedRefs: [],
  slotMeta: { slotId: "madeUpSlot", resolutionMode: "accumulate", selectionMode: "interactive" },
};

function useBindings(list: Array<Record<string, unknown>>): void {
  bindings.splice(0, bindings.length, ...list);
  __clearInstalledFieldRendererBindingsCache();
}

/** A made-up root flow whose one gate declares a choice over its `candidates` input. */
const choiceFlow = () => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "plinth-flow",
  name: "plinth-flow",
  metadata: { cinatra: { type: "flow" } },
  inputs: [],
  outputs: [],
  start_node: { $component_ref: "plinth-flow-start" },
  nodes: [{ $component_ref: "plinth-flow-start" }, { $component_ref: "pick_gate" }, { $component_ref: "plinth-flow-end" }],
  control_flow_connections: [
    { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "plinth-flow-start" }, to_node: { $component_ref: "pick_gate" } },
    { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "pick_gate" }, to_node: { $component_ref: "plinth-flow-end" } },
  ],
  data_flow_connections: [],
  $referenced_components: {
    "plinth-flow-start": { component_type: "StartNode", id: "plinth-flow-start", name: "Start", inputs: [] },
    "plinth-flow-end": { component_type: "EndNode", id: "plinth-flow-end", name: "End", outputs: [] },
    pick_gate: {
      component_type: "InputMessageNode",
      id: "pick_gate",
      name: "pick_gate",
      inputs: [{ title: "candidates", type: "array" }],
      metadata: {
        cinatra: {
          requiresApproval: true,
          surfaceGateInputs: true,
          choice: { rowsFrom: "candidates", selection: "one", minSelected: 1, question: "Which plinth?", submitLabel: "Use it", emptyText: "No plinth.", errorText: "Plinths unreadable." },
        },
      },
      outputs: [{ title: "picked", type: "string" }],
    },
  },
});

async function compiledChoiceSteps(): Promise<unknown[]> {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "lifecycle-pause-5941-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(choiceFlow(), null, 2));
    const res = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    return (res.value.approvalPolicy as { steps: unknown[] }).steps;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bindTemplate(steps: unknown[], publishingSteps: string[] | null = null): void {
  const template = {
    id: "tmpl-made-up-5941",
    orgId: null,
    creatorId: null,
    name: "Made-up agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema: { properties: {}, required: [] },
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: PACKAGE,
    packageVersion: null,
    gatedSteps: [],
    publishingSteps,
    publishRows: { publish: [{ label: "Title", input: "title" }] },
    triggerMode: "none",
    approvalPolicy: { steps },
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
  storeMock.readAgentTemplateById.mockResolvedValue(template as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: { steps: structuredClone(steps) } });
}

function makeRun(inputParams: Record<string, unknown> = {}): AgentRunRecord {
  return {
    id: RUN, templateId: "tmpl-made-up-5941", versionId: null, runBy: "user-made-up", status: "running",
    inputParams, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-made-up",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  } as unknown as AgentRunRecord;
}

/** The claim the runtime signs for the node that paused. */
function signed(node: string) {
  return { node, attestation: `g1:${createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex")}` };
}

/** The run pauses on the message `body`, optionally signed for a node, with an optional pendingApproval payload. */
async function pause(body: unknown, opts: { node?: string; pendingApproval?: Record<string, unknown>; inputParams?: Record<string, unknown> } = {}) {
  const message = {
    role: "agent",
    parts: [{ kind: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
    ...(opts.node === undefined ? {} : { metadata: { cinatra_gate_node: signed(opts.node) } }),
  };
  const task = {
    id: TASK,
    contextId: CTX,
    status: { state: "input-required", message: { parts: [] } },
    metadata: opts.pendingApproval === undefined ? {} : { pendingApproval: opts.pendingApproval },
    history: [message],
  };
  const run = makeRun(opts.inputParams);
  await handleWayflowTaskState({ authority: AUTHORITY, runId: RUN, run, fromStatus: "running", task });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

/** The surface frames the run published at this pause's surface id. */
const framesAtGate = (reviewTaskId = GATE_ID) =>
  published.filter(
    ({ message }) =>
      JSON.stringify(message).includes(`"${RUN}:hitl:${reviewTaskId}"`),
  ).length;

/** The run moved to pending_approval and the park read back an interrupt with this renderer. */
function expectParkedWith(xRenderer: string): void {
  expect((storeMock.transitionRunStatus.mock.calls as unknown[][]).map((c) => c.slice(1, 3))).toContainEqual(["running", "pending_approval"]);
  expect(interrupts).toHaveLength(1);
  expect(interrupts[0]![1]).toBe(xRenderer);
}

const previousKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => {
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = previousKey;
  seamSlot.__cinatraArtifactReviewGateSeam = previousSeam;
  vi.resetModules();
});

beforeEach(() => {
  vi.clearAllMocks();
  published.length = 0;
  interrupts.length = 0;
  useBindings([]);
  storeMock.transitionRunStatus.mockResolvedValue(undefined);
  // The review seam the run reads (a declared review goes ahead), and the earlier approved review a publish card needs.
  seamSlot.__cinatraArtifactReviewGateSeam = {
    decideDeclaredReview: async (input: { targets: unknown }) => ({ review: true, targets: input.targets, reason: "review" }),
    emit: async () => ({ ok: true }),
    emitFamily: async () => ({ ok: true }),
    readGate: async () => null,
    listGates: async () => [],
    listReviews: async () => [{ id: "gate-1", reviewTaskId: "review", targets: [{ artifactId: "post", representationRevisionId: "v1" }], status: "resolved", disposition: "approve", createdAt: new Date("2026-01-01"), fingerprint: "a".repeat(64), resolvedBy: "user-reviewer", successorGateId: null }],
    hasPendingProducedReview: async () => false,
  };
  decisions.insertParkedDecision.mockResolvedValue({ inserted: true, current: true, decision: { id: "dec-1", runId: RUN, nodeId: "publish", runGeneration: 0, status: "parked" } });
});

// Each lifecycle card kind and where this file holds it. A new kind does not
// type-check here until it gets a row.
const CARD_KIND_COVERAGE = {
  agent_hitl_screen: "an agent's own choice step publishes its choice surface (the only card whose body is a surface)",
  artifact_review_gate: "a review hand-off publishes no step surface",
  publish_decision: "a publish decision publishes no step surface",
  verification_summary: "not held here: no interrupt of the run raises it (stated limit)",
  recommendation_hold: "not held here: no interrupt of the run raises it (stated limit)",
  trigger_schedule_proposal: "not held here: no interrupt of the run raises it (stated limit)",
} as const satisfies Record<LifecycleCardKind, string>;

describe("a lifecycle pause publishes no step surface (cinatra#5941)", () => {
  // red-first-pin: every lifecycle card kind has a row in this file's coverage table
  it("every lifecycle card kind has a row in this file's coverage table", () => {
    expect(Object.keys(CARD_KIND_COVERAGE).sort()).toEqual([...LIFECYCLE_CARD_KINDS].sort());
  });

  // red-first-pin: an agent's own choice step publishes its choice surface
  it("an agent's own choice step publishes its choice surface", async () => {
    bindTemplate(await compiledChoiceSteps());
    await pause({ candidates: ROWS }, { node: "pick_gate" });
    expect(framesAtGate()).toBe(3);
    expect(interrupts).toHaveLength(1);
  });

  it("control: the made-up translator publishes for an agent's own step, and core's own table holds none", async () => {
    expect(coreTranslators).toEqual([]);
    useBindings([{ id: `${PACKAGE}:output`, kind: "send-confirmation", priority: 80, a2uiTranslator: TRANSLATOR, declaredBy: PACKAGE }]);
    bindTemplate([{ stepNumber: 1, nodeType: "input_message", requiresApproval: true, hitlOwnedBy: "self", xRenderer: `${PACKAGE}:output` }]);
    await pause("Ready?");
    expect(framesAtGate()).toBe(1);
  });

  it.each(["no-such-output", "constructor"])("a declared translator name %s with no entry in core's table publishes nothing", async (name) => {
    // red-first-pin: a declared translator name no-such-output with no entry in core's table publishes nothing
    // red-first-pin: a declared translator name constructor with no entry in core's table publishes nothing
    useBindings([{ id: `${PACKAGE}:output`, kind: "send-confirmation", priority: 80, a2uiTranslator: name, declaredBy: PACKAGE }]);
    bindTemplate([{ stepNumber: 1, nodeType: "input_message", requiresApproval: true, hitlOwnedBy: "self", xRenderer: `${PACKAGE}:output` }]);
    await pause("Ready?");
    expect(framesAtGate()).toBe(0);
  });

  it("a context ask publishes nothing when a translator is bound to the context selector", async () => {
    useBindings([{ id: CONTEXT_RENDERER, kind: "context-selector", priority: 80, a2uiTranslator: TRANSLATOR, declaredBy: "@example-org/made-up-context" }]);
    bindTemplate([]);
    await pause(CONTEXT_ASK);
    expect(framesAtGate()).toBe(0);
    expectParkedWith(CONTEXT_RENDERER);
    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
  });

  it("a context ask publishes nothing when its message carries a presentation", async () => {
    useBindings([{ id: CONTEXT_RENDERER, kind: "context-selector", priority: 80, declaredBy: "@example-org/made-up-context" }]);
    bindTemplate([]);
    await pause({ ...CONTEXT_ASK, presentation: { type: "card_list", title: "Plinths", items: [{ title: "Plinth one" }] } });
    expect(framesAtGate()).toBe(0);
    expectParkedWith(CONTEXT_RENDERER);
  });

  it("a context ask publishes nothing when the generic form is the fallback renderer", async () => {
    // No binding of the context selector's kind: the run falls back to the generic form.
    bindTemplate([]);
    await pause(CONTEXT_ASK, { pendingApproval: { type: "object", properties: { note: { type: "string", title: "Note" } } } });
    expect(framesAtGate()).toBe(0);
    expectParkedWith(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
  });

  it("a choice step whose signed pause is a context ask publishes nothing", async () => {
    bindTemplate(await compiledChoiceSteps());
    await pause({ ...CONTEXT_ASK, candidates: ROWS }, { node: "pick_gate" });
    expect(framesAtGate()).toBe(0);
    expectParkedWith(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
  });

  it("a review hand-off publishes no step surface", async () => {
    useBindings([{ id: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, kind: "send-confirmation", priority: 80, a2uiTranslator: TRANSLATOR, declaredBy: "@example-org/made-up-agent" }]);
    bindTemplate([{ stepNumber: 1, nodeType: "input_message", requiresApproval: true, hitlOwnedBy: "self", xRenderer: `${PACKAGE}:output`, artifactReviewTargetsInput: "reviewTargets" }]);
    await pause("One item ready for your review.", { inputParams: { reviewTargets: [{ artifactId: "art-made-up-1", representationRevisionId: "rev-made-up-1" }] } });
    expect(coordinator.onRunStoppedAtReviewGate).toHaveBeenCalledTimes(1);
    const reviewTaskId = interrupts[0]![3] as string;
    expect(interrupts[0]![1]).toBe(ARTIFACT_REVIEW_REDIRECT_RENDERER_ID);
    expect(framesAtGate(reviewTaskId)).toBe(0);
    expect(published).toHaveLength(0);
  });

  // red-first-pin: a publish decision publishes no step surface
  it("a publish decision publishes no step surface", async () => {
    bindTemplate([], ["publish"]);
    await pause({ title: "A made-up post" }, { node: "cinatra_publish_gate__publish" });
    // red-first-expect: missing approved item
    expect(decisions.insertParkedDecision, "missing approved item").toHaveBeenCalledWith(expect.objectContaining({
      surfacedValues: expect.objectContaining({ cinatra_reviewed_items: [{ artifactId: "post", representationRevisionId: "v1" }] }),
    }));
    expect(interrupts).toHaveLength(0);
    expect(published).toHaveLength(0);
  });
});
