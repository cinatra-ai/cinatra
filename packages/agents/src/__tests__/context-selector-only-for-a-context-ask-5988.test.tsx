// @vitest-environment jsdom
// THE CONTEXT SELECTOR IS DRAWN ONLY FOR A CONTEXT ASK (cinatra#5988).
//
// The host's context selector is the screen of core's own context step. A step
// or a start input an agent wrote may name it as its renderer; the run reads
// that pause as an ordinary question, so it is drawn with the generic form and
// can be answered. The real run decides (handleWayflowTaskState, with the real
// compiler for the steps), and what it emits is handed to the real run panel,
// the real stepper and the real conversation card. Only the stores, the stream
// and the server actions are replaced. Every package and binding is made up.
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Artifact = { schema: Record<string, unknown>; xRenderer: string; values: Record<string, unknown>; reviewTaskId: string; fieldName?: string };

const { published, interrupts, bindings, stream, screen, approve } = vi.hoisted(() => ({
  published: [] as Array<Record<string, unknown>>,
  interrupts: [] as unknown[][],
  bindings: [] as Array<Record<string, unknown>>,
  stream: { current: null as unknown },
  screen: { current: null as unknown },
  approve: vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(async () => ({ ok: true })),
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown> & {
    DualAdapterDispatch: new (...args: unknown[]) => { onInterrupt(...args: unknown[]): void };
  };
  class RecordingDualAdapterDispatch extends actual.DualAdapterDispatch {
    override onInterrupt(...args: unknown[]): void {
      interrupts.push(args);
      super.onInterrupt(...args);
    }
  }
  return {
    ...actual,
    enrichSchemaWithResolvedData: async (schema: unknown) => ({ ...(schema as object) }),
    publishAgUiEvent: async () => undefined,
    publishA2UiEvent: async (_runId: string, message: Record<string, unknown>) => {
      published.push(message);
    },
    readLatestAgUiInterrupt: async () => {
      const last = interrupts.at(-1);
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
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {},
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
  setAgentRunTokenHash: vi.fn(async () => undefined),
  writeDurableHitlGateArtifact: vi.fn<(row: Record<string, unknown>) => Promise<void>>(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-store", () => ({ readRunTriggerByRunId: vi.fn(async () => null) }));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../run-produced-review-hold", () => ({ holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  describeWayflowDispatchError: vi.fn((e: unknown) => String(e)),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
  getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
}));
vi.mock("../lifecycle-coordinator", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-coordinator")>()),
  onAgentHitl: vi.fn(async () => undefined),
}));

// What the surfaces read: the stream and the card's state hand them what the run emitted.
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => stream.current }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: async () => screen.current }));
vi.mock("../hitl-actions", () => ({ approveReviewTask: (...args: unknown[]) => approve(...args), rejectReviewTask: vi.fn(async () => undefined) }));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../use-runtime-field-renderer-bindings", () => ({ useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }) }));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: async () => ({ state: "none" }),
  decidePublishDecisionCardAction: vi.fn(),
}));
vi.mock("../orchestrator-actions", () => ({ cancelOrchestratorAction: vi.fn(), resumeStoppedOrchestratorAction: vi.fn() }));
vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(),
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(),
}));
vi.mock("../run-name-actions", () => ({ ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { handleWayflowTaskState, runAgentBuilderExecutionJob } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { __clearInstalledFieldRendererBindingsCache } from "../field-renderer-bindings.server";
import { GROUPED_SETUP_FORM_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered, registerFieldRendererBindings } from "../register-default-renderers";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import type { AgentRunRecord } from "../store";

const RUN = "run-made-up-5988";
const PACKAGE = "@example-org/made-up-agent";
const KEY = "attest-key-made-up-5988";
const CTX = "ctx-made-up-5988";
const TASK = "task-made-up-5988";
const SELECTOR = "@example-org/made-up-context:context-selector";
const SELECTOR_BINDING = { id: SELECTOR, kind: "context-selector", priority: 80, declaredBy: "@example-org/made-up-context" };
const CONTEXT_ASK = {
  candidates: [{ artifactId: "a-made-up", representationRevisionId: "r-made-up", semanticAssertionId: "s-made-up" }],
  selectedRefs: [],
  slotMeta: { slotId: "madeUpSlot", resolutionMode: "accumulate", selectionMode: "interactive" },
};
const NOTE_SCHEMA = { type: "object", properties: { note: { type: "string", title: "Note" } } };

function bind(list: Array<Record<string, unknown>>): void {
  bindings.splice(0, bindings.length, ...list);
  __clearInstalledFieldRendererBindingsCache();
}

const gateNode = (id: string, cinatra: Record<string, unknown>) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  metadata: { cinatra: { requiresApproval: true, ...cinatra } },
  outputs: [{ title: "answer", type: "string" }],
});
function flow(id: string, nodes: Record<string, Record<string, unknown>>) {
  const order = [`${id}-start`, ...Object.keys(nodes), `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: order[0] },
    nodes: order.map((n) => ({ $component_ref: n })),
    control_flow_connections: order.slice(1).map((to, i) => ({
      component_type: "ControlFlowEdge", name: `${id}-e${i}`, from_node: { $component_ref: order[i] }, to_node: { $component_ref: to },
    })),
    data_flow_connections: [],
    $referenced_components: {
      [order[0]!]: { component_type: "StartNode", id: order[0], name: "Start", inputs: [] },
      [order.at(-1)!]: { component_type: "EndNode", id: order.at(-1), name: "End", outputs: [] },
      ...nodes,
    } as Record<string, unknown>,
  };
}
/** A flow whose one root gate carries `cinatra`. */
const rootFlow = (cinatra: Record<string, unknown>) => flow("made-up-flow", { ask_gate: gateNode("ask_gate", cinatra) });
/** A flow whose one gate sits in a subflow, behind a FlowNode with `marker` as its metadata. */
function wrappedFlow(cinatra: Record<string, unknown>, marker: Record<string, unknown>) {
  const outer = flow("made-up-flow", {
    context_slot: { component_type: "FlowNode", id: "context_slot", name: "context_slot", subflow: { $component_ref: "slot-subflow" }, metadata: { cinatra: marker } },
  });
  outer.$referenced_components["slot-subflow"] = flow("slot-subflow", { ask_gate: gateNode("ask_gate", cinatra) });
  return outer;
}

async function compiledSteps(source: unknown): Promise<unknown[]> {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "context-selector-5988-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(source));
    const res = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
    if (!res.ok) throw new Error(res.error);
    return (res.value.approvalPolicy as { steps: unknown[] }).steps;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const baseTemplate = {
  id: "tmpl-5988", orgId: "org-made-up", creatorId: null, name: "Made-up agent", description: "", sourceNl: "", compiledPlan: [],
  inputSchema: { properties: {}, required: [] as string[] }, outputSchema: null, taskSpec: null, status: "published", packageName: PACKAGE,
  packageVersion: null, gatedSteps: [], publishingSteps: null, publishRows: null, triggerMode: "full", approvalPolicy: null as unknown,
  agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
};
function makeRun(status: string): AgentRunRecord {
  return {
    id: RUN, templateId: "tmpl-5988", versionId: null, runBy: "user-made-up", status, inputParams: {}, stepResults: null,
    startedAt: null, completedAt: null, error: null, title: null, createdAt: new Date("2026-01-01"), sourceType: "agent_builder",
    sourceId: null, packageVersion: null, a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null,
    traceId: null, timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-made-up",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: true, lifecycleMoment: null,
    lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  } as unknown as AgentRunRecord;
}

/** What the run emitted at its one pause; the durable row holds the same question. */
function emitted(): Artifact {
  expect(interrupts).toHaveLength(1);
  const [schema, xRenderer, values, reviewTaskId, fieldName] = interrupts[0] as [Artifact["schema"], string, Artifact["values"], string, string?];
  const row = storeMock.writeDurableHitlGateArtifact.mock.calls.at(-1)![0];
  expect({ xRenderer: row.xRenderer, inputSchema: row.inputSchema }).toEqual({ xRenderer, inputSchema: schema });
  return { schema, xRenderer, values, reviewTaskId, ...(fieldName ? { fieldName } : {}) };
}

/** The run pauses with `body` as its message, signed for `node`, on the compiled `steps`. */
async function pause(steps: unknown[], body: unknown, node?: string): Promise<Artifact> {
  storeMock.readAgentTemplateById.mockResolvedValue({ ...baseTemplate, approvalPolicy: { steps } });
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: { steps: structuredClone(steps) } });
  const attestation = `g1:${createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex")}`;
  const message = {
    role: "agent",
    parts: [{ kind: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
    ...(node ? { metadata: { cinatra_gate_node: { node, attestation } } } : {}),
  };
  await handleWayflowTaskState({
    authority: { orgId: "org-made-up", can: () => true }, runId: RUN, run: makeRun("running"), fromStatus: "running",
    task: { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, metadata: {}, history: [message] },
  });
  await new Promise((r) => setTimeout(r, 0));
  return emitted();
}

/** The run starts and asks the template's start inputs. */
async function start(fields: Record<string, Record<string, unknown>>): Promise<Artifact> {
  storeMock.readAgentRunById.mockResolvedValue(makeRun("queued"));
  storeMock.readAgentTemplateById.mockResolvedValue({ ...baseTemplate, packageName: null, inputSchema: { properties: fields, required: Object.keys(fields) } });
  await runAgentBuilderExecutionJob({ runId: RUN }, "job-made-up-5988");
  return emitted();
}

// --- The surfaces, each mounted on what the run emitted. ---
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}
function handToSurfaces(a: Artifact) {
  const surfaceId = `${RUN}:hitl:${a.reviewTaskId}`;
  const frames = published.filter((m) => JSON.stringify(m).includes(`"${surfaceId}"`)).map((m) => readA2UiFrame(m as never, RUN));
  stream.current = {
    status: "pending_approval", error: null, presentationHint: null, isLive: true, streamedText: "", messages: [], dataPartFrames: [],
    interruptContext: a, a2uiSurfaces: frames.length > 0 ? { [surfaceId]: frames } : {},
  };
  screen.current = {
    state: "asking", runId: RUN, screenRef: "ref-5988",
    gate: { reviewTaskId: a.reviewTaskId, xRenderer: a.xRenderer, inputSchema: a.schema, currentValues: a.values, fieldName: a.fieldName },
  };
}
async function stepper(over: Record<string, unknown> = {}) {
  const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
  render(
    <OrchestratorStepperPanel
      runId={RUN} initialStatus="pending_approval" initialError={null} agUiEnabled={false} agentPackageName={PACKAGE} inputParams={{}}
      stepperSteps={[{ index: 1, stepNumber: 1, label: "Ask", xRenderer: SELECTOR }]} agentId="example-org/made-up-agent" lgThreadId={null}
      templateId="tmpl-5988" templateName="Made-up agent" {...over}
    />,
  );
}
const SURFACES = {
  "run panel": async () => {
    const { AgenticRunPanel } = await import("../agentic-run-panel");
    render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
  },
  stepper: () => stepper(),
  "conversation card": async () => {
    render(
      <LifecycleCardSurfaceProvider host="chat_thread">
        <AgentHitlScreenCard runId={RUN} wireRef="wire-5988" />
      </LifecycleCardSurfaceProvider>,
    );
  },
} as const;
type Surface = keyof typeof SURFACES;
const SURFACE_NAMES = Object.keys(SURFACES) as Surface[];
async function draw(surface: Surface, a: Artifact) {
  handToSurfaces(a);
  await SURFACES[surface]();
  await flush();
}
const continues = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) => /^Continue/.test(b.textContent?.trim() ?? ""));

const previousKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
beforeAll(() => {
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = previousKey;
  vi.resetModules();
});
beforeEach(() => {
  published.length = 0;
  interrupts.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  bind([SELECTOR_BINDING]);
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
  registerFieldRendererBindings([SELECTOR_BINDING] as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const SELECTOR_SUMMARY = /0 selected/;
const FALLBACK = SCHEMA_FIELD_FALLBACK_RENDERER_ID;

/** The surface shows one question that is not the selector; it takes an answer and sends it once. */
async function answerOn(surface: Surface, a: Artifact, text?: string): Promise<unknown[]> {
  approve.mockClear();
  await draw(surface, a);
  expect(document.body.textContent, surface).not.toMatch(SELECTOR_SUMMARY);
  expect(document.body.textContent, surface).not.toMatch(/no renderer configured/);
  expect(continues(), surface).toHaveLength(1);
  if (text !== undefined) {
    fireEvent.change(document.querySelector("textarea,input")!, { target: { value: text } });
    await flush();
  }
  expect(continues()[0]!.disabled, surface).toBe(false);
  fireEvent.click(continues()[0]!);
  await flush();
  expect(approve, surface).toHaveBeenCalledTimes(1);
  cleanup();
  expect(approve.mock.calls[0]![0]).toBe(a.reviewTaskId);
  return approve.mock.calls[0]!;
}
async function expectSelectorEverywhere(a: Artifact) {
  expect(a.xRenderer).toBe(SELECTOR);
  for (const surface of SURFACE_NAMES) {
    await draw(surface, a);
    expect(document.body.textContent, surface).toMatch(SELECTOR_SUMMARY);
    cleanup();
  }
}

const MARKER = { purpose: "author-placed-context-resolution-for-madeUpSlot" };

describe("core's context step keeps the context selector (cinatra#5988)", () => {
  // The two shapes a pinned flow has: the gate at the root of its own flow, and
  // the gate in a subflow behind a step that carries an author's marker.
  // red-first-pin: a context ask from a gate at the root of its flow is drawn with the selector on every surface
  it("a context ask from a gate at the root of its flow is drawn with the selector on every surface", async () => {
    await expectSelectorEverywhere(await pause(await compiledSteps(rootFlow({ renderer: SELECTOR })), CONTEXT_ASK, "ask_gate"));
  });

  // red-first-pin: a context ask from a gate in a subflow is drawn with the selector on every surface
  it("a context ask from a gate in a subflow is drawn with the selector on every surface", async () => {
    await expectSelectorEverywhere(await pause(await compiledSteps(wrappedFlow({ renderer: SELECTOR }, MARKER)), CONTEXT_ASK, "ask_gate"));
  });
});

describe("a pause that is not a context ask is an ordinary question (cinatra#5988)", () => {
  it("a step that names the selector is drawn as a question on every surface and can be answered", async () => {
    // A step pause carries the drawing hint key, null when the step has none (cinatra#5951).
    const a = await pause(await compiledSteps(rootFlow({ renderer: SELECTOR })), "Ready?", "ask_gate");
    expect(a.xRenderer).toBe(FALLBACK);
    expect(a.schema).toEqual({ type: "object", "x-renderer": FALLBACK, "x-gate-drawing-hint": null });
    for (const surface of SURFACE_NAMES) await answerOn(surface, a);
  });

  it("a step that names the selector by its bare name is drawn as a question on every surface", async () => {
    const a = await pause(await compiledSteps(rootFlow({ renderer: "context-selector" })), "Ready?", "ask_gate");
    expect(a.xRenderer).toBe(FALLBACK);
    for (const surface of SURFACE_NAMES) await answerOn(surface, a);
  });

  it("the fields such a step declares are asked, and the typed answer is sent from every surface", async () => {
    const a = await pause(await compiledSteps(rootFlow({ renderer: SELECTOR, inputMessageSchema: NOTE_SCHEMA })), "Say why.", "ask_gate");
    expect(a.xRenderer).toBe(FALLBACK);
    for (const surface of SURFACE_NAMES) {
      expect((await answerOn(surface, a, "because"))[1], surface).toMatchObject({ note: "because" });
    }
  });

  it("a step whose selector binding arrives after the compile is drawn as a question", async () => {
    bind([]);
    const steps = await compiledSteps(rootFlow({ renderer: SELECTOR }));
    bind([SELECTOR_BINDING]);
    const a = await pause(steps, "Ready?", "ask_gate");
    expect(a.xRenderer).toBe(FALLBACK);
    for (const surface of SURFACE_NAMES) await answerOn(surface, a);
  });

  it("a marker an author writes does not make a step a context ask", async () => {
    const steps = await compiledSteps(wrappedFlow({ renderer: SELECTOR, ...MARKER }, { ...MARKER, requiresApproval: true, renderer: SELECTOR }));
    expect(JSON.stringify(steps)).toContain(SELECTOR);
    const a = await pause(steps, "Ready?");
    expect(a.xRenderer).toBe(FALLBACK);
    for (const surface of SURFACE_NAMES) {
      expect((await answerOn(surface, a, "hello"))[1], surface).toMatchObject({ userResponse: "hello" });
    }
  });

  it("a message with only part of the context ask is an ordinary question", async () => {
    const a = await pause(await compiledSteps(rootFlow({ renderer: SELECTOR })), { candidates: CONTEXT_ASK.candidates, selectedRefs: [] }, "ask_gate");
    expect(a.xRenderer).toBe(FALLBACK);
    for (const surface of SURFACE_NAMES) await answerOn(surface, a);
  });

  it("a field inside a step's schema that names the selector is asked as the field it is", async () => {
    const schema = { type: "object", properties: { note: { type: "string", title: "Note", "x-renderer": SELECTOR } } };
    const a = await pause(await compiledSteps(rootFlow({ inputMessageSchema: schema })), "Say why.", "ask_gate");
    expect(a.schema).toEqual({ ...NOTE_SCHEMA, "x-gate-drawing-hint": null });
    for (const surface of SURFACE_NAMES) {
      expect((await answerOn(surface, a, "because"))[1], surface).toMatchObject({ note: "because" });
    }
  });

  it("a start input that names the selector is asked as its own field on every surface", async () => {
    const a = await start({ topic: { type: "string", "x-renderer": SELECTOR } });
    expect(a).toMatchObject({ xRenderer: FALLBACK, fieldName: "topic" });
    for (const surface of SURFACE_NAMES) {
      const [, payload, fieldName] = await answerOn(surface, a, "a made-up topic");
      expect({ payload, fieldName }, surface).toEqual({ payload: { topic: "a made-up topic" }, fieldName: "topic" });
    }
  });

  it("a start input that names the selector inside the grouped form is asked as its own field", async () => {
    const a = await start({ topic: { type: "string", "x-renderer": GROUPED_SETUP_FORM_RENDERER_ID }, audience: { type: "string", "x-renderer": SELECTOR } });
    expect(a.xRenderer).toBe(GROUPED_SETUP_FORM_RENDERER_ID);
    expect(JSON.stringify(a.schema)).not.toContain(SELECTOR);
    for (const surface of SURFACE_NAMES) {
      await draw(surface, a);
      expect(document.body.textContent, surface).not.toMatch(SELECTOR_SUMMARY);
      expect(document.querySelectorAll("input,textarea").length, surface).toBe(2);
      cleanup();
    }
  });

  // red-first-pin: a step that names another renderer keeps it, and its schema is not touched
  it("a step that names another renderer keeps it, and its schema is not touched", async () => {
    const other = "@example-org/made-up-agent:output";
    bind([SELECTOR_BINDING, { id: other, kind: "send-confirmation", priority: 80, declaredBy: PACKAGE }]);
    const a = await pause(await compiledSteps(rootFlow({ renderer: other, inputMessageSchema: NOTE_SCHEMA })), "Ready?", "ask_gate");
    expect(a.xRenderer).toBe(other);
    expect(a.schema).toEqual({ ...NOTE_SCHEMA, "x-gate-drawing-hint": null });
  });
});

describe("a submitted step is shown again as it was asked (cinatra#5988)", () => {
  async function replay(schemaSnapshot: Record<string, unknown>, submittedValues: Record<string, unknown>) {
    stream.current = { status: "completed", error: null, presentationHint: null, isLive: false, streamedText: "", messages: [], dataPartFrames: [], interruptContext: null };
    await stepper({ initialStatus: "completed", submissionMap: [[1, { submittedValues, schemaSnapshot, stepKey: "step-1" }]] });
    await flush();
    fireEvent.click(document.querySelector('[data-rail-replay="open"] button')!);
    await flush();
  }

  it("a question the run drew with the generic form is replayed with it", async () => {
    const a = await pause(await compiledSteps(rootFlow({ renderer: SELECTOR, inputMessageSchema: NOTE_SCHEMA })), "Say why.", "ask_gate");
    await replay(a.schema, { note: "because" });
    expect(document.body.textContent).not.toMatch(SELECTOR_SUMMARY);
    expect(document.querySelector<HTMLInputElement>("fieldset[disabled] input, fieldset[disabled] textarea")?.value).toBe("because");
  });

  // red-first-pin: a context step is replayed with the selector
  it("a context step is replayed with the selector", async () => {
    const a = await pause(await compiledSteps(rootFlow({ renderer: SELECTOR })), CONTEXT_ASK, "ask_gate");
    await replay(a.schema, a.values);
    expect(document.body.textContent).toMatch(SELECTOR_SUMMARY);
  });
});

// The design (Agent run & review section I; lifecycle cards section V.1): a
// resolved gate opens read-only and shows what was decided - the fields the
// agent declared with the answer given, and no word, box or Continue of the
// host's own. This holds for every question, so these steps name no selector.
describe("an answered question opens as what was decided, not as a form (cinatra#5988)", () => {
  type Answered = { schema: Record<string, unknown>; answer: Record<string, unknown> | null; xRenderer?: string };
  async function open(...steps: Answered[]) {
    stream.current = { status: "completed", error: null, presentationHint: null, isLive: false, streamedText: "", messages: [], dataPartFrames: [], interruptContext: null };
    await stepper({
      initialStatus: "completed",
      stepperSteps: steps.map((s, i) => ({ index: i + 1, stepNumber: i + 1, label: `Step ${i + 1}`, xRenderer: s.xRenderer ?? FALLBACK })),
      submissionMap: steps.map((s, i) => [i + 1, { submittedValues: s.answer, schemaSnapshot: s.schema, stepKey: `step-${i + 1}` }]),
    });
    await flush();
    await select(1);
  }
  async function select(step: number) {
    fireEvent.click(document.querySelectorAll('[data-rail-kind="step"] button')[step - 1]!);
    await flush();
  }
  const detail = () => document.querySelector<HTMLElement>("fieldset[disabled]")!;
  const field = (name: string) => detail().querySelector<HTMLInputElement>(`#field-${name}`)!;
  const controls = () => Array.from(detail().querySelectorAll<HTMLInputElement>("input,textarea,button,[role=checkbox]"));
  const boxes = () => detail().querySelectorAll("div.rounded-control.border.p-3");
  function expectReading() {
    expect(detail().textContent).not.toMatch(/Your response|Continue|Save & start run/);
    expect(boxes()).toHaveLength(0);
    expect(controls().every((c) => c.disabled)).toBe(true);
  }

  it("a text answer stands under its own question alone", async () => {
    await open({
      schema: { type: "object", properties: { why: { type: "string", title: "Why does this matter?" } }, required: ["why"] },
      answer: { why: "It protects our customers." },
    });
    expect(detail().textContent).toBe("Why does this matter? *");
    expect(field("why").value).toBe("It protects our customers.");
    expectReading();
  });

  it("several fields, a choice, a list and a ticked box read as they were answered", async () => {
    await open({
      schema: {
        type: "object",
        title: "Plan the review",
        properties: {
          owner: { type: "string", title: "Owner" },
          verdict: { type: "string", title: "Verdict", enum: ["yes", "no"], "x-enum-titles": ["Go ahead", "Reject it"] },
          places: { type: "array", title: "Places", items: { type: "string" } },
          notify: { type: "boolean", title: "Tell the team" },
          approved: { type: "boolean" },
        },
        required: ["owner", "verdict"],
      },
      answer: { owner: "Ada", verdict: "no", places: ["Berlin", "Oslo"], notify: true, approved: true, approvedAt: "2026-01-01" },
    });
    expect(detail().textContent).toMatch(/^Plan the review/);
    expect(detail().textContent).not.toMatch(/Plan the review\s*\(optional\)|One value per line|Approved/);
    expect(field("owner").value).toBe("Ada");
    expect(field("verdict").textContent).toContain("Reject it");
    expect(field("places").value).toBe("Berlin\nOslo");
    expect(field("notify").getAttribute("aria-checked")).toBe("true");
    expectReading();
  });

  it("an optional question left empty stays empty, with no example text in it", async () => {
    await open({
      schema: {
        type: "object",
        properties: {
          note: { type: "string", title: "Note", "x-placeholder": "For example: ship it" },
          site: { type: "string", title: "Site", format: "uri" },
          pick: { type: "string", title: "Pick", enum: ["a", "b"] },
        },
      },
      answer: { approved: true, approvedAt: "2026-01-01" },
    });
    expect(field("note").value).toBe("");
    expect([field("note").placeholder, field("site").placeholder]).toEqual(["", ""]);
    expect(field("pick").textContent).toBe("");
    expectReading();
  });

  it("the answer of one step never stands in the fields of the next", async () => {
    const schema = { type: "object", properties: { note: { type: "string", title: "Note" } } };
    await open({ schema, answer: { note: "because" } }, { schema, answer: { approved: true } });
    expect(field("note").value).toBe("because");
    await select(2);
    expect(field("note").value).toBe("");
  });

  it("a nested object keeps its own label and box, as on the live question", async () => {
    await open({
      schema: { type: "object", properties: { who: { type: "object", title: "Who", properties: { name: { type: "string", title: "Name" } } } } },
      answer: { who: { name: "Ada" } },
    });
    expect(detail().textContent).toMatch(/^Who/);
    expect(boxes()).toHaveLength(1);
    expect(field("name").value).toBe("Ada");
    expect(detail().textContent).not.toMatch(/Your response|Continue/);
  });

  it("a step that asked for no field draws no form", async () => {
    await open({ schema: { type: "object" }, answer: { approved: true, approvedAt: "2026-01-01" } });
    expect(document.querySelector("fieldset textarea")).toBeNull();
    expect(document.body.textContent).not.toMatch(/Your response|JSON/);
  });

  it("a bare yes or no whose answer was not stored is not shown as an answer", async () => {
    await open({ schema: { type: "boolean", title: "Go ahead?" }, answer: { approved: true, approvedAt: "2026-01-01" } });
    expect(document.querySelector("[role=checkbox]")).toBeNull();
    expect(document.body.textContent).toContain("No captured submission for this step");
  });

  it("an answered grouped form has no send control and keeps its answers", async () => {
    await open({
      schema: { type: "object", properties: { topic: { type: "string", title: "Topic" } }, required: ["topic"] },
      answer: { topic: "a made-up topic" },
      xRenderer: GROUPED_SETUP_FORM_RENDERER_ID,
    });
    expect(field("topic").value).toBe("a made-up topic");
    expectReading();
  });

  // red-first-pin: a step with no stored answer, a refused question among them, says so and draws no form
  it("a step with no stored answer, a refused question among them, says so and draws no form", async () => {
    await open({ schema: NOTE_SCHEMA, answer: null });
    expect(detail()).toBeNull();
    expect(document.body.textContent).toContain("No captured submission for this step");
  });
});
