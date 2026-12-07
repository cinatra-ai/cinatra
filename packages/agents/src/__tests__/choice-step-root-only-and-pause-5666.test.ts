import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5666: (1) only a gate of the flow's own nodes may declare a choice; a
// choice on a gate in any nested flow is a compile error, never dropped;
// (2) at a pause the rows come ONLY from the gate's own message, the last agent
// message whose signed pause claim names the gate's node, never from other
// assistant JSON with the same key. The pause tests drive the real
// handleWayflowTaskState with the task in the runtime's shape (no task metadata;
// the gate's inputs rendered as its JSON message; the claim on the last new agent
// message: docker/wayflow/agent_loader.py _reconcile_input_message_gates,
// _sign_gate_node_claim, _attach_gate_node_claim) and feed the exact arguments
// it hands the adapter to the real A2UI adapter. The policy is the compiler's
// own output for a root gate with no renderer of its own. A made-up agent.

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
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

import { handleWayflowTaskState } from "../execution";
import { readPausedStepChoice } from "../orchestrator-gate-predicate";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import type { A2UiMessage } from "@cinatra-ai/agent-ui-protocol";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
const PACKAGE = "@example-org/plinth-agent";
const declaration = {
  rowsFrom: "candidates",
  selection: "one",
  minSelected: 1,
  question: "Which plinth?",
  submitLabel: "Use it",
  emptyText: "No plinth.",
  errorText: "Plinths unreadable.",
};

function makeRun(): AgentRunRecord {
  return {
    id: "run-p-1", templateId: "tmpl-1", versionId: null, runBy: "user-a", status: "running",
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

/** A gate as an author writes it: no renderer of its own. */
function gate(id: string, choice: unknown, opts: { inputs?: string[]; cinatra?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id,
    name: id,
    inputs: (opts.inputs ?? ["candidates"]).map((title) => ({ title, type: "array" })),
    metadata: { cinatra: { requiresApproval: true, surfaceGateInputs: true, ...opts.cinatra, ...(choice === undefined ? {} : { choice }) } },
    outputs: [{ title: "picked", type: "string" }],
  };
}

/** A flow start -> middle -> end, `refs` holding the middle node and anything it names. */
function flow(id: string, middle: string, refs: Record<string, unknown>): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: [{ $component_ref: `${id}-start` }, { $component_ref: middle }, { $component_ref: `${id}-end` }],
    control_flow_connections: [edge("e1", `${id}-start`, middle), edge("e2", middle, `${id}-end`)],
    data_flow_connections: [],
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [] },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

const flowNode = (id: string, subflow: unknown) => ({ component_type: "FlowNode", id, name: id, subflow });

async function compile(doc: Record<string, unknown>) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "choice-root-5666-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function compiledPolicy(choice: unknown) {
  const res = await compile(flow("plinth-flow", "pick_gate", { pick_gate: gate("pick_gate", choice) }));
  expect(res.ok, res.ok ? "" : res.error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  return res.value.approvalPolicy;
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

const listA = [{ id: "a-1", title: "Plinth A1" }, { id: "a-2", title: "Plinth A2" }];
const listB = [{ id: "b-1", title: "Plinth B1" }];

const KEY = "attest-key-under-test";
const CTX = "ctx-p-1";
const TASK = "task-p-1";

function signedClaim(node: string, key = KEY) {
  const sig = createHmac("sha256", key).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex");
  return { node, attestation: `g1:${sig}` };
}

type HistoryEntry = { role: string; parts: Array<{ kind: string; text: string }>; metadata?: Record<string, unknown> };
const agentText = (text: string, claim?: { node: string; attestation: string }): HistoryEntry => ({
  role: "agent",
  parts: [{ kind: "text", text }],
  ...(claim ? { metadata: { cinatra_gate_node: claim } } : {}),
});

function pauseTask(history: HistoryEntry[]) {
  return { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history };
}

/** Pause the run, then hand the adapter arguments to the real A2UI adapter. */
async function publishedSurface(policy: unknown, history: HistoryEntry[]) {
  vi.clearAllMocks();
  enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
  bindPolicy(policy);
  const run = makeRun();
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: pauseTask(history) });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter(run.id, "tmpl-1", async (m) => { messages.push(m); });
  (adapter.onInterrupt as (...args: unknown[]) => void)(...onInterruptSpy.mock.calls[0]!);
  await new Promise((r) => setTimeout(r, 0));
  expect(messages).toHaveLength(3);
  return (messages[2] as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value;
}

// The gate's message as the runtime renders it for a surfacing gate.
const gateMessage = (rows: unknown) => JSON.stringify({ candidates: rows });

describe("cinatra#5666 — a root gate's choice, published at its pause", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  it("a root gate with no renderer of its own compiles onto a step the pause finds, and publishes the gate message's list A, not list B", async () => {
    const policy = await compiledPolicy(declaration);
    const step = policy.steps.find((s) => s.nodeType === "input_message");
    expect(typeof step?.xRenderer).toBe("string");
    expect(step?.firesRendererGate).toBeUndefined();
    expect(step?.choiceGateNode).toBe("pick_gate");
    const data = await publishedSurface(policy, [agentText(gateMessage(listB)), agentText(gateMessage(listA), signedClaim("pick_gate"))]);
    expect(data.rows).toEqual(listA);
    expect(data.read).toBe("ok");
  });

  it("with no gate message (a look-alike last message without a claim), the surface is the error state", async () => {
    const data = await publishedSurface(await compiledPolicy(declaration), [agentText(gateMessage(listB))]);
    expect(data).toEqual({ read: "failed", rows: [] });
  });

  it("a claim that does not verify gives the error state; a verified claim for another node is no pause of the choice step", async () => {
    const policy = await compiledPolicy(declaration);
    expect(await publishedSurface(policy, [agentText(gateMessage(listB), signedClaim("pick_gate", "not-the-key"))])).toEqual({ read: "failed", rows: [] });
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindPolicy(policy);
    const run = makeRun();
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: pauseTask([agentText(gateMessage(listB), signedClaim("other_gate"))]) });
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy.mock.calls[0]![5]).toBeUndefined();
  });

  it("the runtime renders every falsy value (an empty list, null, false, 0, \"\", {}) as null, which reads as no rows: the empty state", async () => {
    const data = await publishedSurface(await compiledPolicy(declaration), [agentText(gateMessage(null), signedClaim("pick_gate"))]);
    expect(data).toEqual({ read: "ok", rows: [] });
  });

  it("a valid minimum above the rows delivered is the error state, not nothing", async () => {
    const policy = await compiledPolicy({ ...declaration, selection: "several", minSelected: 2 });
    const data = await publishedSurface(policy, [agentText(gateMessage([listA[0]]), signedClaim("pick_gate"))]);
    expect(data).toEqual({ read: "failed", rows: [] });
  });

  it("in a flow of two gates, where the position names no step, the verified node still picks the choice step", async () => {
    const res = await compile({
      ...flow("plinth-flow", "first_gate", {
        first_gate: gate("first_gate", undefined),
        pick_gate: gate("pick_gate", declaration),
      }),
      nodes: [{ $component_ref: "plinth-flow-start" }, { $component_ref: "first_gate" }, { $component_ref: "pick_gate" }, { $component_ref: "plinth-flow-end" }],
      control_flow_connections: [edge("e1", "plinth-flow-start", "first_gate"), edge("e2", "first_gate", "pick_gate"), edge("e3", "pick_gate", "plinth-flow-end")],
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const data = await publishedSurface(res.value.approvalPolicy, [agentText(gateMessage(listA), signedClaim("pick_gate"))]);
    expect(data.rows).toEqual(listA);
  });

  it("rows that are no list of rows (a repeated id) are the error state", async () => {
    const data = await publishedSurface(await compiledPolicy(declaration), [agentText(gateMessage([listA[0], listA[0]]), signedClaim("pick_gate"))]);
    expect(data).toEqual({ read: "failed", rows: [] });
  });
});

const sameIdError = 'INVALID_CHOICE_DECLARATION: InputMessageNode "pick_gate" metadata.cinatra.choice';

describe("cinatra#5666 — a choice on a nested gate is a compile error in every nesting form", () => {
  const nestedError = 'INVALID_CHOICE_DECLARATION: InputMessageNode "pick_gate" metadata.cinatra.choice is on a nested gate';
  const forms: Array<[string, Record<string, unknown>]> = [
    ["a referenced subflow", flow("root", "pick_flow", {
      pick_flow: flowNode("pick_flow", { $component_ref: "pick_sub" }),
      pick_sub: flow("pick_sub", "pick_gate", { pick_gate: gate("pick_gate", declaration) }),
    })],
    ["a subflow embedded in the FlowNode", flow("root", "pick_flow", {
      pick_flow: flowNode("pick_flow", flow("pick_sub", "pick_gate", { pick_gate: gate("pick_gate", declaration) })),
    })],
    ["a subflow two levels down", flow("root", "outer_flow", {
      outer_flow: flowNode("outer_flow", flow("outer_sub", "pick_flow", {
        pick_flow: flowNode("pick_flow", flow("pick_sub", "pick_gate", { pick_gate: gate("pick_gate", declaration) })),
      })),
    })],
    ["a root component a subflow references", flow("root", "pick_flow", {
      pick_flow: flowNode("pick_flow", { $component_ref: "pick_sub" }),
      pick_sub: { ...flow("pick_sub", "pick_gate", {}) },
      pick_gate: gate("pick_gate", declaration),
    })],
  ];
  // A root gate that a subflow references as well.
  const shared = flow("root", "pick_gate", {
    pick_gate: gate("pick_gate", declaration),
    other_flow: flowNode("other_flow", flow("other_sub", "pick_gate", {})),
  });
  forms.push(["a root gate a subflow also references", shared]);

  for (const [form, doc] of forms) {
    it(`in ${form}`, async () => {
      const res = await compile(doc);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toContain(nestedError);
    });
  }

  it("a nested flow's own component with the root gate's id refuses the root gate", async () => {
    const res = await compile(flow("root", "pick_gate", {
      pick_gate: gate("pick_gate", declaration),
      other_flow: flowNode("other_flow", flow("other_sub", "pick_gate", { pick_gate: gate("pick_gate", undefined) })),
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`${sameIdError} in ${PACKAGE}: the component at $.$referenced_components.other_flow.subflow.$referenced_components.pick_gate has the same id`);
  });

  it("a nested gate without a choice still compiles", async () => {
    const res = await compile(flow("root", "pick_flow", {
      pick_flow: flowNode("pick_flow", flow("pick_sub", "pick_gate", { pick_gate: gate("pick_gate", undefined) })),
    }));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });
});

describe("cinatra#5666 — a choice only on a gate whose pause takes the plain branch", () => {
  const where = 'INVALID_CHOICE_DECLARATION: InputMessageNode "pick_gate" metadata.cinatra.choice';
  it("a gate whose inputs carry the context-selector signature is refused", async () => {
    const res = await compile(flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration, { inputs: ["candidates", "slotMeta", "selectedRefs"] }) }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`${where} cannot be on a gate whose inputs carry the context-selector signature (slotMeta, candidates, selectedRefs)`);
  });

  it("a gate with only part of that signature is not caught", async () => {
    const res = await compile(flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration, { inputs: ["candidates", "slotMeta"] }) }));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("a gate that declares an artifact review is refused", async () => {
    const res = await compile(flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration, { cinatra: { artifactReview: { targetsInput: "candidates" } } }) }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`${where} cannot be on a gate that declares metadata.cinatra.artifactReview`);
  });
});

describe("cinatra#5666 — a choice gate's id is the only one of its kind the run can reach", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  /** The root flow: the choice gate, then a FlowNode or an AgentNode, each a node of the flow. */
  function rootWith(second: string, refs: Record<string, unknown>): Record<string, unknown> {
    const doc = flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration), ...refs });
    doc.nodes = [{ $component_ref: "root-start" }, { $component_ref: "pick_gate" }, { $component_ref: second }, { $component_ref: "root-end" }];
    doc.control_flow_connections = [edge("e1", "root-start", "pick_gate"), edge("e2", "pick_gate", second), edge("e3", second, "root-end")];
    return doc;
  }
  /** An AgentNode whose agent has a tool flow that holds `inner`. */
  const toolFlowRefs = (inner: string) => ({
    writer: { component_type: "AgentNode", id: "writer", name: "writer", agent: { $component_ref: "writer_agent" } },
    writer_agent: {
      component_type: "Agent", id: "writer_agent", name: "writer_agent", system_prompt: "Write.",
      tools: [{ component_type: "FlowTool", id: "write_tool", name: "write_tool", flow: flow("tool_sub", inner, { [inner]: gate(inner, undefined) }) }],
    },
  });
  const collisions: Array<[string, Record<string, unknown>, string]> = [
    ["a subflow embedded in a FlowNode", rootWith("other_flow", {
      other_flow: flowNode("other_flow", flow("other_sub", "nested_gate", { nested_gate: gate("pick_gate", undefined) })),
    }), "$.$referenced_components.other_flow.subflow.$referenced_components.nested_gate"],
    ["a referenced component nested two levels down", rootWith("other_flow", {
      other_flow: flowNode("other_flow", { $component_ref: "other_sub" }),
      other_sub: flow("other_sub", "inner_flow", {
        inner_flow: flowNode("inner_flow", flow("inner_sub", "nested_gate", { nested_gate: gate("pick_gate", undefined) })),
      }),
    }), "$.$referenced_components.other_sub.$referenced_components.inner_flow.subflow.$referenced_components.nested_gate"],
    ["a tool flow of an agent", rootWith("writer", toolFlowRefs("pick_gate")),
      "$.$referenced_components.writer_agent.tools[0].flow.$referenced_components.pick_gate"],
    ["another kind of node of the root flow", rootWith("other_flow", {
      other_flow: { ...flowNode("other_flow", flow("other_sub", "inner_gate", { inner_gate: gate("inner_gate", undefined) })), id: "pick_gate" },
    }), "$.$referenced_components.other_flow"],
  ];
  for (const [form, doc, at] of collisions) {
    it(`refuses the same id in ${form}`, async () => {
      const res = await compile(doc);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe(`${sameIdError} in ${PACKAGE}: the component at ${at} has the same id, so a pause there would be read as this gate's`);
    });
  }

  it("a component nothing reaches does not refuse the gate", async () => {
    const res = await compile(flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration), spare: gate("pick_gate", undefined) }));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("with unique ids it compiles, and the host finds the root choice by the root gate's node only", async () => {
    const res = await compile(rootWith("writer", toolFlowRefs("tool_gate")));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const steps = res.value.approvalPolicy.steps;
    expect(readPausedStepChoice(steps, { node: "pick_gate" })).toEqual({ declaration, gateNode: "pick_gate" });
    expect(readPausedStepChoice(steps, { node: "tool_gate" })).toBeUndefined();
    const data = await publishedSurface(res.value.approvalPolicy, [agentText(gateMessage(listA), signedClaim("pick_gate"))]);
    expect(data.rows).toEqual(listA);
    expect(data.read).toBe("ok");
  });

  it("a claim a child agent's runtime signs for its own task never names the parent's gate", async () => {
    // A child agent runs as its own task: its runtime signs over that task's id.
    const childSig = createHmac("sha256", KEY).update(`g1\n${CTX}\ntask-child-1\npick_gate`).digest("hex");
    const data = await publishedSurface(await compiledPolicy(declaration), [agentText(gateMessage(listB), { node: "pick_gate", attestation: `g1:${childSig}` })]);
    expect(data).toEqual({ read: "failed", rows: [] });
  });
});
