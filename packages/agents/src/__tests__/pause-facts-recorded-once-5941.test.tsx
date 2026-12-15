// @vitest-environment node
// A PAUSE'S FACTS ARE RECORDED ONCE AND EVERY READER USES THEM (cinatra#5941).
// End to end: a made-up agent's root input step declares a choice and uses a
// renderer whose binding declares the context-selector kind, and the step's
// message carries ordinary rows (the compiler accepts it: its inputs do not
// carry the context-selector signature). The real run pauses on it and records
// the pause's facts in the pause's schema; the real A2UI adapter publishes the
// choice from those facts; the real run panel, handed that recorded pause and
// those frames, draws the choice, and Continue sends the pick. A pause recorded
// without facts (one stored before this change) gets no surface and keeps the
// card's ordinary screen, which can still be answered.
//
// The file runs in the node environment, as the run's own tests do (the run's
// module mocks apply there), and sets up the DOM environment vitest itself
// uses before it loads the panel and the testing library.
//
// red-first-expect: expected undefined to deeply equal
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
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-p-1" })),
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
import { noteFieldRendererBindingKinds } from "../field-renderer-registry";
import type { AgentRunRecord } from "../store";

const RUN = "run-p-1";
const PACKAGE = "@example-org/plinth-agent";
// A renderer id of the made-up agent whose binding declares the context-selector kind.
const CONTEXT_KIND_RENDERER = "@example-org/plinth-agent:context-like-picker";
const KEY = "attest-key-under-test";
const CTX = "ctx-p-1";
const TASK = "task-p-1";
const ROWS = [{ id: "a-1", title: "Plinth A1" }, { id: "a-2", title: "Plinth A2" }];

/** The flow; `renderer` undefined: the gate as an author usually writes it, with no renderer of its own. */
const gateDoc = (renderer: string | undefined) => ({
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
          ...(renderer === undefined ? {} : { renderer }),
          choice: { rowsFrom: "candidates", selection: "one", minSelected: 1, question: "Which plinth?", submitLabel: "Use it", emptyText: "No plinth.", errorText: "Plinths unreadable." },
        },
      },
      outputs: [{ title: "picked", type: "string" }],
    },
  },
});

async function compiledPolicy(renderer: string | undefined): Promise<unknown> {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "pause-facts-5941-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(gateDoc(renderer), null, 2));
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
    id: RUN, templateId: "tmpl-1", versionId: null, runBy: "user-a", status: "running",
    inputParams: {}, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-test",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  };
}

/** The real run pauses on the gate; returns what it records and hands the adapter, and the frames the real adapter publishes. */
async function pauseTheRun(renderer: string | undefined) {
  const policy = await compiledPolicy(renderer);
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1", orgId: null, creatorId: null, name: "Plinth Agent", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: policy,
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(policy) });
  const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\npick_gate`).digest("hex");
  const message = { role: "agent", parts: [{ kind: "text", text: JSON.stringify({ candidates: ROWS }) }], metadata: { cinatra_gate_node: { node: "pick_gate", attestation: `g1:${sig}` } } };
  const run = makeRun();
  const task = { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history: [message] };
  await handleWayflowTaskState({ authority: { orgId: "org-1", can: () => true }, runId: RUN, run, fromStatus: "running", task });
  expect(recorded).toHaveLength(1);
  const [schema, xRenderer, values, reviewTaskId, fieldName, choice] = recorded[0]! as [Record<string, unknown>, string, Record<string, unknown>, string, string | undefined, unknown];
  const published: A2UiMessage[] = [];
  new A2UiAdapter(RUN, "tmpl-1", async (m) => void published.push(m), undefined, undefined, pauseMayCarryStepSurface).onInterrupt(schema, xRenderer, values, reviewTaskId, fieldName, choice as never);
  await new Promise((r) => setTimeout(r, 0));
  return { schema, xRenderer, values, reviewTaskId, frames: published.map((m) => readA2UiFrame(m, RUN)) };
}

/** The run panel, handed the recorded pause and the published frames as the run stream delivers them. */
async function renderPanel(pause: { schema: Record<string, unknown>; xRenderer: string; values: Record<string, unknown>; reviewTaskId: string; frames: unknown }) {
  stream.current = {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: { xRenderer: pause.xRenderer, schema: pause.schema, values: pause.values, reviewTaskId: pause.reviewTaskId },
    a2uiSurfaces: { [`${RUN}:hitl:${pause.reviewTaskId}`]: pause.frames },
  };
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  tl.render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
}

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");

// The DOM environment vitest itself sets up for a jsdom file, set up here
// before the testing library and the panel's renderers are loaded.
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
  noteFieldRendererBindingKinds([{ id: CONTEXT_KIND_RENDERER, kind: "context-selector" }]);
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

describe("a choice step whose renderer's binding is of the context-selector kind", () => {
  it("is recorded as an agent's question, published, drawn by the real panel, and answered", async () => {
    const pause = await pauseTheRun(CONTEXT_KIND_RENDERER);
    expect(pause.xRenderer).toBe(CONTEXT_KIND_RENDERER);
    expect(pause.schema["x-gate-pause-facts"]).toEqual({ asksForContext: false, reviewsArtifact: false, publishGate: false });
    expect(pause.frames).toHaveLength(3);

    await renderPanel(pause);
    await tl.waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(2));
    const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent === "Plinth A2");
    expect(label).toBeDefined();
    tl.fireEvent.click(document.getElementById(label!.htmlFor)!);
    const send = region()!.querySelector<HTMLButtonElement>("button:not([role])");
    expect(send).not.toBeNull();
    await tl.waitFor(() => expect(send!.disabled).toBe(false));
    tl.fireEvent.click(send!);
    await tl.waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe(pause.reviewTaskId);
    expect(payload.selected).toEqual([{ id: "a-2", title: "Plinth A2" }]);
  });

});

describe("a choice step paused before the run recorded facts", () => {
  // The gate as an author usually writes it (no renderer of its own); its
  // pause stored before this change carries no facts in its schema.
  it("gets no surface, and the card's ordinary screen is drawn and can be answered", async () => {
    const pause = await pauseTheRun(undefined);
    expect(pause.frames).toHaveLength(3);
    const { ["x-gate-pause-facts"]: recordedFacts, ...withoutFacts } = pause.schema;
    expect(recordedFacts).toEqual({ asksForContext: false, reviewsArtifact: false, publishGate: false });
    await renderPanel({ ...pause, schema: withoutFacts });
    await tl.waitFor(() => expect(document.querySelector("[data-run-progress-panel]")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 0));
    expect(region()).toBeNull();
    const continues = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) => (b.textContent ?? "").trim() === "Continue");
    expect(continues).toHaveLength(1);
    await tl.waitFor(() => expect(continues[0]!.disabled).toBe(false));
    tl.fireEvent.click(continues[0]!);
    await tl.waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(gateSend.approveReviewTask.mock.calls[0]![0]).toBe(pause.reviewTaskId);
  });
});

describe("a choice step whose stored record of facts is not whole", () => {
  // The record comes from stored JSON: a fact missing, or a fact that is no
  // boolean, is no record, and the panel draws no surface for it.
  it.each([
    ["a fact missing", { asksForContext: false, reviewsArtifact: false }],
    ["a fact that is no boolean", { asksForContext: false, reviewsArtifact: false, publishGate: "false" }],
  ])("%s: no surface, and the card's ordinary screen is drawn and can be answered", async (_name, record) => {
    const pause = await pauseTheRun(undefined);
    expect(pause.frames).toHaveLength(3);
    await renderPanel({ ...pause, schema: { ...pause.schema, "x-gate-pause-facts": record } });
    await tl.waitFor(() => expect(document.querySelector("[data-run-progress-panel]")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 0));
    expect(region()).toBeNull();
    const continues = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) => (b.textContent ?? "").trim() === "Continue");
    expect(continues).toHaveLength(1);
    await tl.waitFor(() => expect(continues[0]!.disabled).toBe(false));
    tl.fireEvent.click(continues[0]!);
    await tl.waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(gateSend.approveReviewTask.mock.calls[0]![0]).toBe(pause.reviewTaskId);
  });
});
