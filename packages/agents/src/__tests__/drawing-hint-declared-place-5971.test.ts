import { describe, it, expect, vi } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5971: a step's drawing hint has a declared place. A root gate names
// the one of its own inputs that carries the hint (`metadata.cinatra.drawingHintFrom`);
// the compiler carries it on the step, and the host reads the hint only from
// that input of the gate's own message. A step whose input is merely named like
// the hint is drawn as an ordinary question. The pause tests drive the real
// handleWayflowTaskState with the task in the runtime's shape (the gate's inputs
// rendered as its JSON message) and hand the exact arguments it gives the
// adapter to the real A2UI adapter. A made-up agent.

const { enrichSpy, onInterruptSpy } = vi.hoisted(() => {
  const enrichSpy = vi.fn(async (schema: unknown) => ({ ...(schema as object) }));
  const onInterruptSpy = vi.fn();
  return { enrichSpy, onInterruptSpy };
});

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    // The park seam reads the emitted gate back before the run may park.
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
      onResume = vi.fn();
    },
  };
});

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => { throw new Error("no pause steps were compiled from the source bound to the run"); }),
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
    rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
  };
});

import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { gateDrawingHint } from "../hitl-gate-submit";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
const PACKAGE = "@example-org/plinth-agent";
const HINT_KEY = "x-gate-drawing-hint";

function makeRun(): AgentRunRecord {
  return {
    id: "run-h-1", templateId: "tmpl-1", versionId: null, runBy: "user-a", status: "running",
    inputParams: {}, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-test",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  };
}

const edge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge", name, from_node: { $component_ref: from }, to_node: { $component_ref: to },
});

/** A gate as an author writes it: its inputs and its own metadata. */
function gate(id: string, inputs: string[], cinatra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id,
    name: id,
    inputs: inputs.map((title) => ({ title, type: "object" })),
    metadata: { cinatra: { requiresApproval: true, surfaceGateInputs: true, ...cinatra } },
    outputs: [{ title: "answer", type: "string" }],
  };
}

/** A flow start -> middle -> end, `refs` holding the middle node and anything it names. */
function flow(id: string, middle: string, refs: Record<string, unknown>): Record<string, unknown> {
  const chain = [`${id}-start`, middle, `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => edge(`e${i + 1}`, chain[i]!, to)),
    data_flow_connections: [],
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [] },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

async function compile(doc: Record<string, unknown>) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "drawing-hint-5971-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function compiledPolicy(doc: Record<string, unknown>) {
  const res = await compile(doc);
  expect(res.ok, res.ok ? "" : res.error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  return res.value.approvalPolicy;
}

async function refusal(doc: Record<string, unknown>): Promise<string> {
  const res = await compile(doc);
  expect(res.ok).toBe(false);
  return res.ok ? "" : res.error;
}

function bindPolicy(policy: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1", orgId: null, creatorId: null, name: "Plinth Agent", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: policy,
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(policy) });
}

/**
 * Pause the run at the gate with its message (the gate's inputs as JSON; null:
 * an empty history) and its pendingApproval; return the adapter arguments.
 */
async function pauseAt(policy: unknown, message: Record<string, unknown> | null, pendingApproval?: Record<string, unknown>) {
  vi.clearAllMocks();
  enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
  bindPolicy(policy);
  const run = makeRun();
  const task = {
    id: "task-h-1",
    contextId: "ctx-h-1",
    status: { state: "input-required", message: { parts: [] } },
    ...(pendingApproval ? { metadata: { pendingApproval } } : {}),
    history: message === null ? [] : [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify(message) }] }],
  };
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  const [schema, xRenderer, values, reviewTaskId] = onInterruptSpy.mock.calls[0]! as [
    Record<string, unknown>,
    string,
    Record<string, unknown>,
    string,
  ];
  return { schema, xRenderer, values, reviewTaskId };
}

/** What the real A2UI adapter publishes for the pause the host emitted. */
async function published(pause: Awaited<ReturnType<typeof pauseAt>>): Promise<string> {
  const messages: unknown[] = [];
  new A2UiAdapter("run-h-1", "tmpl-1", async (m) => { messages.push(m); }).onInterrupt(
    pause.schema,
    pause.xRenderer,
    pause.values,
    pause.reviewTaskId,
  );
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return JSON.stringify(messages);
}

const cards = (title: string) => ({ type: "card_list", title: "Plinths", items: [{ title }] });

describe("cinatra#5971 — a step's drawing hint is read only from its declared place", () => {
  // red-first-expect: expected { type: 'card_list', …(2) } to be null
  it("a step that declares an input named like the hint is drawn as an ordinary question", async () => {
    const policy = await compiledPolicy(flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["presentation"]) }));
    const pause = await pauseAt(policy, { presentation: cards("Not a card") });
    expect(pause.schema[HINT_KEY]).toBeNull();
    expect(gateDrawingHint({ inputSchema: pause.schema, reviewTaskId: pause.reviewTaskId, currentValues: pause.values })).toBeNull();
    expect(await published(pause)).not.toContain("Not a card");
  });

  // red-first-expect: expected undefined to be 'plinths'
  it("a root gate's declared place compiles onto its step", async () => {
    const policy = await compiledPolicy(
      flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths" }) }),
    );
    expect(policy.steps.find((s) => s.nodeType === "input_message")?.drawingHintFrom).toBe("plinths");
  });

  // red-first-expect: expected { type: 'card_list', …(2) } to deeply equal { type: 'card_list', …(2) }
  it("a hint is read from the declared input of the gate's own message, and from no other key", async () => {
    const policy = await compiledPolicy(
      flow("plinth-flow", "ask_gate", {
        ask_gate: gate("ask_gate", ["plinths", "presentation"], { drawingHintFrom: "plinths" }),
      }),
    );
    const pause = await pauseAt(policy, { plinths: cards("Plinth one"), presentation: cards("Not a card") });
    expect(pause.schema[HINT_KEY]).toEqual(cards("Plinth one"));
    expect(gateDrawingHint({ inputSchema: pause.schema, reviewTaskId: pause.reviewTaskId, currentValues: pause.values })).toEqual(cards("Plinth one"));
    const drawn = await published(pause);
    expect(drawn).toContain("Plinth one");
    expect(drawn).not.toContain("Not a card");
  });

  it("a declared place whose value is no hint draws none", async () => {
    const policy = await compiledPolicy(
      flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths" }) }),
    );
    const pause = await pauseAt(policy, { plinths: ["not", "a", "hint"] });
    expect(pause.schema[HINT_KEY]).toBeNull();
  });

  // red-first-expect: expected { type: 'card_list', …(2) } to deeply equal { type: 'card_list', …(2) }
  it("with an empty history the declared input is read from the gate's pendingApproval", async () => {
    const policy = await compiledPolicy(
      flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths" }) }),
    );
    const pause = await pauseAt(policy, null, { plinths: cards("Plinth pending"), presentation: cards("Not a card") });
    expect(pause.schema[HINT_KEY]).toEqual(cards("Plinth pending"));
  });

  // red-first-expect: expected null to deeply equal { type: 'card_list', …(2) }
  it("the gate's message wins over its pendingApproval when both carry the declared input", async () => {
    const policy = await compiledPolicy(
      flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths" }) }),
    );
    const both = await pauseAt(policy, { plinths: cards("Plinth message") }, { plinths: cards("Plinth pending") });
    expect(both.schema[HINT_KEY]).toEqual(cards("Plinth message"));
    const pendingOnly = await pauseAt(policy, { note: "no plinths here" }, { plinths: cards("Plinth pending") });
    expect(pendingOnly.schema[HINT_KEY]).toEqual(cards("Plinth pending"));
  });

  it("a gate without the declaration compiles as before: no place on its step", async () => {
    const policy = await compiledPolicy(flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"]) }));
    const step = policy.steps.find((s) => s.nodeType === "input_message");
    expect(step && "drawingHintFrom" in step).toBe(false);
  });
});

describe("cinatra#5971 — every other declaration of the place is a compile error", () => {
  const at = '"ask_gate" in @example-org/plinth-agent metadata.cinatra.drawingHintFrom';

  // red-first-expect: expected true to be false
  it("refuses a place that names no declared input of the step", async () => {
    const error = await refusal(
      flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "cards" }) }),
    );
    expect(error).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} names no declared input`);
  });

  // red-first-expect: expected true to be false
  it("refuses a place that is not a non-empty text", async () => {
    for (const from of ["", 7, null]) {
      const error = await refusal(
        flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: from }) }),
      );
      expect(error).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} is not a non-empty text`);
    }
  });

  // red-first-expect: expected true to be false
  it("refuses a place named like a key the host strips from the gate's inputs", async () => {
    for (const from of ["output", "stepNumber"]) {
      const error = await refusal(
        flow("plinth-flow", "ask_gate", { ask_gate: gate("ask_gate", [from], { drawingHintFrom: from }) }),
      );
      expect(error).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} names "${from}", a key the host sets itself`);
    }
  });

  // red-first-expect: expected true to be false
  it("refuses a place on a gate whose inputs do not reach the host", async () => {
    const error = await refusal(
      flow("plinth-flow", "ask_gate", {
        ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths", surfaceGateInputs: false }),
      }),
    );
    expect(error).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} needs metadata.cinatra.surfaceGateInputs`);
  });

  // red-first-expect: expected true to be false
  it("refuses a place on a gate that core draws itself: an artifact review and a context ask", async () => {
    const review = await refusal(
      flow("plinth-flow", "ask_gate", {
        ask_gate: gate("ask_gate", ["plinths", "targets"], { drawingHintFrom: "plinths", artifactReview: { targetsInput: "targets" } }),
      }),
    );
    expect(review).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} cannot be on a gate that declares metadata.cinatra.artifactReview`);
    const context = await refusal(
      flow("plinth-flow", "ask_gate", {
        ask_gate: gate("ask_gate", ["slotMeta", "candidates", "selectedRefs", "plinths"], { drawingHintFrom: "plinths" }),
      }),
    );
    expect(context).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} cannot be on a gate whose inputs carry the context-selector signature`);
  });

  // red-first-expect: expected true to be false
  it("refuses a place on a gate of a subflow", async () => {
    const error = await refusal(
      flow("root", "ask_flow", {
        ask_flow: {
          component_type: "FlowNode",
          id: "ask_flow",
          name: "ask_flow",
          subflow: flow("ask_sub", "ask_gate", { ask_gate: gate("ask_gate", ["plinths"], { drawingHintFrom: "plinths" }) }),
        },
      }),
    );
    expect(error).toContain(`INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${at} is on a gate that is not a step of the root flow`);
  });
});
