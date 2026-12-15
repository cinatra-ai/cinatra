// @vitest-environment node
// THE AGENT INPUT CARD KEEPS CORE'S CONTINUE BELOW A STEP SURFACE (cinatra#5943).
// Each drawn state of the list step (spec app-artifact-review.html section I)
// is made the way production makes it: a made-up agent's flow is compiled, the
// real run pauses on its gate and records the pause (its schema with the facts
// the run writes), the real A2UI adapter publishes the step's surface with
// core's real ruling, and the real run panel draws the real card from that
// recorded pause and those frames. The surface fills the card's body and draws
// no send of its own; core's Continue stands below it, reads "Continue"
// whatever label the flow declares, is unavailable while the answer cannot be
// sent, and a press sends the surface's answer once. While the surface is
// expected and not yet drawn, the card holds its Continue. A pause core's ruling
// refuses keeps the card's ordinary screen. Every expected answer is written
// out here, never computed the way the product computes it.
//
// The file runs in the node environment, as the run's own tests do (the run's
// module mocks apply there), and sets up the DOM environment vitest itself uses
// before it loads the panel and the testing library.
//
// red-first-expect: to have a length of 1 but got +0
// red-first-expect: to deeply equal
import React from "react";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/environments";

const { enrichSpy, recorded, gateSend, stream } = vi.hoisted(() => ({
  enrichSpy: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
  // What the run hands its adapters at each pause, in order.
  recorded: [] as unknown[][],
  gateSend: { approveReviewTask: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean }>>(async () => ({ ok: true })) },
  stream: { current: null as unknown },
}));

// The run side: the real handler, with the store, the runtime and the event log stubbed.
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    readLatestAgUiInterrupt: async () => {
      const last = recorded.at(-1) as [Record<string, unknown>, string, Record<string, unknown>, string, string?] | undefined;
      if (!last) return null;
      const [schema, xRenderer, values, reviewTaskId, fieldName] = last;
      return { schema, xRenderer, values, reviewTaskId, fieldName };
    },
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = (...args: unknown[]) => void recorded.push(args);
      onResume = () => {};
    },
  };
});
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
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
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
vi.mock("../wayflow-url", () => ({ WAYFLOW_UNDICI_TIMEOUT_MS: 60_000, resolveWayflowUrl: vi.fn(() => "http://wayflow.test"), AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400 }));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
}));

// The panel side: the real panel, with its server actions and the run stream stubbed.
vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => <div>{placeholder}</div>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-f-1" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => stream.current }));

// The run's module first, as in the run's own tests: its mocked collaborators
// are then the ones it holds.
import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import { readA2UiFrame, type A2UiMessage } from "@cinatra-ai/agent-ui-protocol";
import { pauseMayCarryStepSurface } from "../hitl-gate-submit";
import type { AgentRunRecord } from "../store";

const RUN = "run-f-1";
const PACKAGE = "@example-org/floor-agent";
const KEY = "attest-key-under-test";
const CTX = "ctx-f-1";
const TASK = "task-f-1";
const ROWS = [
  { id: "row-a", title: "First entry", detail: "A detail line" },
  { id: "row-b", title: "Second entry" },
  { id: "row-c", title: "Third entry" },
];
/** The step's declared choice; the flow's own submit label, which core's Continue never takes. */
const CHOICE = { rowsFrom: "candidates", selection: "one", minSelected: 1, question: "Which entries?", submitLabel: "Use these", emptyText: "Nothing to pick yet.", errorText: "This list could not be read." };
const CONTEXT_INPUTS = ["slotMeta", "candidates", "selectedRefs"];

/** A flow start -> gate -> end; the gate declares `choice` (or none) and takes `inputs`. */
function gateDoc(gate: { choice?: Record<string, unknown>; inputs: string[] }) {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "floor-flow",
    name: "floor-flow",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "floor-flow-start" },
    nodes: [{ $component_ref: "floor-flow-start" }, { $component_ref: "pick_gate" }, { $component_ref: "floor-flow-end" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "floor-flow-start" }, to_node: { $component_ref: "pick_gate" } },
      { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "pick_gate" }, to_node: { $component_ref: "floor-flow-end" } },
    ],
    data_flow_connections: [],
    $referenced_components: {
      "floor-flow-start": { component_type: "StartNode", id: "floor-flow-start", name: "Start", inputs: [] },
      "floor-flow-end": { component_type: "EndNode", id: "floor-flow-end", name: "End", outputs: [] },
      pick_gate: {
        component_type: "InputMessageNode",
        id: "pick_gate",
        name: "pick_gate",
        inputs: gate.inputs.map((title) => ({ title, type: "array" })),
        metadata: { cinatra: { requiresApproval: true, surfaceGateInputs: true, ...(gate.choice ? { choice: gate.choice } : {}) } },
        outputs: [{ title: "picked", type: "string" }],
      },
    },
  };
}

async function compiledPolicy(doc: Record<string, unknown>): Promise<unknown> {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "floor-5943-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    const res = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    return res.value.approvalPolicy;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeRun(): AgentRunRecord {
  return {
    id: RUN, templateId: "tmpl-f", versionId: null, runBy: "user-a", status: "running",
    inputParams: {}, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-test",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  };
}

type RecordedPause = { schema: Record<string, unknown>; xRenderer: string; values: Record<string, unknown>; reviewTaskId: string; messages: A2UiMessage[] };

/**
 * The real run pauses on the gate with `message` as the gate's own message;
 * returns what it records and the messages the real adapter publishes for it
 * with core's ruling.
 */
async function pauseTheRun(gate: { choice?: Record<string, unknown>; inputs: string[] }, message: Record<string, unknown>): Promise<RecordedPause> {
  const policy = await compiledPolicy(gateDoc(gate));
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-f", orgId: null, creatorId: null, name: "Floor Agent", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: policy,
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(policy) });
  const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\npick_gate`).digest("hex");
  const agentMessage = { role: "agent", parts: [{ kind: "text", text: JSON.stringify(message) }], metadata: { cinatra_gate_node: { node: "pick_gate", attestation: `g1:${sig}` } } };
  const task = { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history: [agentMessage] };
  await handleWayflowTaskState({ authority: { orgId: "org-1", can: () => true }, runId: RUN, run: makeRun(), fromStatus: "running", task });
  expect(recorded).toHaveLength(1);
  const [schema, xRenderer, values, reviewTaskId, fieldName, choice] = recorded[0]! as [Record<string, unknown>, string, Record<string, unknown>, string, string | undefined, unknown];
  const messages: A2UiMessage[] = [];
  new A2UiAdapter(RUN, "tmpl-f", async (m) => void messages.push(m), undefined, undefined, pauseMayCarryStepSurface).onInterrupt(schema, xRenderer, values, reviewTaskId, fieldName, choice as never);
  await new Promise((r) => setTimeout(r, 0));
  return { schema, xRenderer, values, reviewTaskId, messages };
}

const framesOf = (messages: readonly unknown[]) => messages.map((m) => readA2UiFrame(m, RUN));

function streamOf(pause: RecordedPause, messages: readonly unknown[] | undefined) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: { xRenderer: pause.xRenderer, schema: pause.schema, values: pause.values, reviewTaskId: pause.reviewTaskId },
    a2uiSurfaces: messages === undefined ? {} : { [`${RUN}:hitl:${pause.reviewTaskId}`]: framesOf(messages) },
  };
}

/** The real run panel, handed the recorded pause and the frames as the run stream delivers them. */
async function renderPanel(pause: RecordedPause, messages: readonly unknown[] | undefined = pause.messages) {
  stream.current = streamOf(pause, messages);
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const Panel = () => <AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />;
  return Object.assign(tl.render(<Panel />), { Panel });
}

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const controls = () => Array.from(region()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []);
/** Core's Continue: the card's own control, exactly one. */
const coreContinue = () => {
  const found = Array.from(region()?.querySelectorAll<HTMLButtonElement>('[data-action="submit-hitl-screen"]') ?? []);
  expect(found).toHaveLength(1);
  return found[0]!;
};
/** The region's controls are exactly core's Continue, labelled "Continue": the surface draws no send of its own. */
const onlyCoreContinue = () => {
  const c = coreContinue();
  expect(controls()).toEqual([c]);
  expect(c.textContent).toBe("Continue");
  return c;
};
const pick = (title: string) => {
  const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent === title);
  expect(label).toBeDefined();
  tl.fireEvent.click(document.getElementById(label!.htmlFor)!);
};
const settle = () => new Promise((r) => setTimeout(r, 0));
const AGENT_QUESTION_WITH_CHOICE = { asksForContext: false, reviewsArtifact: false, publishGate: false, stepSurface: "choice" };

type TestingLibrary = typeof import("@testing-library/react");
let tl: TestingLibrary;
beforeAll(async () => {
  await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: "http://localhost:3000/" } } as never);
  tl = await import("@testing-library/react");
  const { ensureDefaultFieldRenderersRegistered } = await import("../register-default-renderers");
  ensureDefaultFieldRenderersRegistered();
}, 120_000);

const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
beforeEach(() => {
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  vi.clearAllMocks();
  recorded.length = 0;
  enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
  gateSend.approveReviewTask.mockImplementation(async () => ({ ok: true }));
  stream.current = null;
});
afterEach(() => {
  tl.cleanup();
  if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
});
// The DOM environment is not torn down: React's scheduler may still run after
// the last test, and each test file runs in its own process (the package's
// forks pool), so nothing of it reaches another file.
afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("core's Continue below a step surface, in each drawn state of the list step", () => {
  it("the run records that it publishes the step's choice surface", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: ROWS });
    expect(pause.schema["x-gate-pause-facts"]).toEqual(AGENT_QUESTION_WITH_CHOICE);
    expect(pause.messages).toHaveLength(3);
  }, 60_000);

  it("rows with one pick: Continue below the rows, unavailable until a row is picked, sends that row once", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: ROWS });
    await renderPanel(pause);
    await tl.waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    const c = onlyCoreContinue();
    expect(region()!.querySelector('[role="radio"]')!.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(c.disabled).toBe(true);
    pick("Second entry");
    await tl.waitFor(() => expect(coreContinue().disabled).toBe(false));
    tl.fireEvent.click(coreContinue());
    await tl.waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("wayflow-task-f-1");
    expect(payload.selected).toEqual([{ id: "row-b", title: "Second entry" }]);
    expect(payload.userResponse).toBe('{"selected":[{"id":"row-b","title":"Second entry"}]}');
    expect(payload.approved).toBe(true);
  }, 60_000);

  it("rows with several picks (run-list-step-multi-pick): Continue below the rows, sends the picks in the order made", async () => {
    const pause = await pauseTheRun({ choice: { ...CHOICE, selection: "several" }, inputs: ["candidates"] }, { candidates: ROWS });
    await renderPanel(pause);
    await tl.waitFor(() => expect(region()?.querySelectorAll('[role="checkbox"]').length ?? 0).toBe(3));
    expect(region()!.querySelector('[data-conformance-id="run-list-step-multi-pick"]')).not.toBeNull();
    expect(onlyCoreContinue().disabled).toBe(true);
    pick("Third entry");
    pick("First entry");
    await tl.waitFor(() => expect(coreContinue().disabled).toBe(false));
    tl.fireEvent.click(coreContinue());
    await tl.waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const payload = gateSend.approveReviewTask.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.selected).toEqual([
      { id: "row-c", title: "Third entry" },
      { id: "row-a", title: "First entry" },
    ]);
  }, 60_000);

  it("an empty list (run-list-step-empty-source): the declared message, Continue unavailable, a press sends nothing", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: [] });
    await renderPanel(pause);
    await tl.waitFor(() => expect(region()?.textContent ?? "").toContain("Nothing to pick yet."));
    const c = onlyCoreContinue();
    expect(c.disabled).toBe(true);
    tl.fireEvent.click(c);
    await settle();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  }, 60_000);

  it("a failed read (run-list-step-error): the alert, one Continue outside it, unavailable, a press sends nothing", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: "not a list" });
    await renderPanel(pause);
    await tl.waitFor(() => expect(region()?.querySelector('[data-conformance-id="run-list-step-error"]') ?? null).not.toBeNull());
    const alert = region()!.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("This list could not be read.");
    const c = onlyCoreContinue();
    expect(alert!.contains(c)).toBe(false);
    expect(c.disabled).toBe(true);
    tl.fireEvent.click(c);
    await settle();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  }, 60_000);

  it("while the list is read (run-list-step-loading): the card holds its Continue and draws no other answer; then Continue below the rows", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: ROWS });
    // The surface is created first; its components and data follow.
    const panel = await renderPanel(pause, pause.messages.slice(0, 1));
    await tl.waitFor(() => expect(region()?.getAttribute("data-a2ui-gate-surface") ?? null).toBe("awaited"));
    const held = onlyCoreContinue();
    expect(held.disabled).toBe(true);
    // No other control anywhere on the card could answer the step meanwhile.
    expect(Array.from(document.querySelectorAll("button")).filter((b) => (b.textContent ?? "").trim() === "Continue")).toEqual([held]);
    tl.fireEvent.click(held);
    await settle();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
    stream.current = streamOf(pause, pause.messages);
    panel.rerender(<panel.Panel />);
    await tl.waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    expect(onlyCoreContinue().disabled).toBe(true);
  }, 60_000);

  it("a surface with two send actions: Continue stays unavailable after a pick, and a press sends nothing", async () => {
    const pause = await pauseTheRun({ choice: CHOICE, inputs: ["candidates"] }, { candidates: ROWS });
    // A made-up second send beside the surface's own: the translator never makes one.
    const messages = structuredClone(pause.messages) as unknown as Array<Record<string, unknown>>;
    const update = messages.find((m) => "updateComponents" in m) as { updateComponents: { components: Array<Record<string, unknown>> } };
    const root = update.updateComponents.components.find((c) => c.id === "root") as { children: string[] };
    root.children.push("other-send");
    update.updateComponents.components.push(
      { id: "other-send-label", component: "Text", text: "Another send" },
      { id: "other-send", component: "Button", child: "other-send-label", variant: "primary", action: { event: { name: "another", context: { selected: { path: "/selected" }, rows: { path: "/rows" } } } } },
    );
    await renderPanel(pause, messages);
    await tl.waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    expect(region()!.textContent).not.toContain("Another send");
    pick("Second entry");
    await settle();
    const c = onlyCoreContinue();
    expect(c.disabled).toBe(true);
    tl.fireEvent.click(c);
    await settle();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  }, 60_000);
});

describe("a pause core's ruling refuses keeps the card's ordinary screen", () => {
  it("a context ask the run records, with a choice surface at its id, draws the same screen as without one", async () => {
    const message = { slotMeta: { slotId: "slot-1", resolutionMode: "pick" }, candidates: [], selectedRefs: [] };
    const pause = await pauseTheRun({ inputs: CONTEXT_INPUTS }, message);
    expect(pause.schema["x-gate-pause-facts"]).toEqual({ asksForContext: true, reviewsArtifact: false, publishGate: false });
    // The real adapter publishes nothing for it.
    expect(pause.messages).toEqual([]);
    const panelDrawn = async () => {
      await tl.waitFor(() => expect(document.querySelector("[data-run-progress-panel]")).not.toBeNull());
      await settle();
      await settle();
      return document.querySelector("[data-run-progress-panel]")!.innerHTML;
    };
    const without = await renderPanel(pause, undefined);
    const ordinary = await panelDrawn();
    expect(ordinary).toContain("pending approval");
    without.unmount();
    // A choice surface at the pause's id, as if published for it: made with the real adapter for an agent's question.
    const published: A2UiMessage[] = [];
    new A2UiAdapter(RUN, "tmpl-f", async (m) => void published.push(m), undefined, undefined, pauseMayCarryStepSurface).onInterrupt(
      { type: "object", "x-gate-pause-facts": { asksForContext: false, reviewsArtifact: false, publishGate: false } },
      pause.xRenderer,
      {},
      pause.reviewTaskId,
      undefined,
      { declaration: CHOICE as never, rows: ROWS },
    );
    await settle();
    expect(published).toHaveLength(3);
    await renderPanel(pause, published);
    expect(await panelDrawn()).toBe(ordinary);
    expect(region()).toBeNull();
    expect(document.body.textContent).not.toContain("Second entry");
  }, 60_000);
});
