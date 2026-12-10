import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5666: a gate listed directly in the root flow's own nodes may declare
// a choice (`metadata.cinatra.choice`); the compiler carries it on the step, and
// when the run pauses at that gate the host publishes the A2UI choice surface
// with the rows of the gate's own signed message. Every other place of a choice
// is a compile error. The pause tests drive the real handleWayflowTaskState with
// the task in the runtime's shape (the gate's inputs rendered as its JSON
// message, the signed claim on the last agent message) and hand the exact
// arguments it gives the adapter to the real A2UI adapter. A made-up agent.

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
function gate(id: unknown, choice: unknown, opts: { inputs?: string[]; cinatra?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id,
    name: typeof id === "string" && id !== "" ? id : "gate",
    inputs: (opts.inputs ?? ["candidates"]).map((title) => ({ title, type: "array" })),
    metadata: { cinatra: { requiresApproval: true, surfaceGateInputs: true, ...opts.cinatra, ...(choice === undefined ? {} : { choice }) } },
    outputs: [{ title: "picked", type: "string" }],
  };
}

/** A flow start -> middle... -> end, `refs` holding the middle nodes and anything they name. */
function flow(id: string, middle: string | string[], refs: Record<string, unknown>): Record<string, unknown> {
  const chain = [`${id}-start`, ...(Array.isArray(middle) ? middle : [middle]), `${id}-end`];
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

const flowNode = (id: string, subflow: unknown) => ({ component_type: "FlowNode", id, name: id, subflow });

/** An AgentNode whose agent has a tool flow that holds `inner`. */
const toolFlowRefs = (inner: Record<string, unknown>, innerKey: string) => ({
  writer: { component_type: "AgentNode", id: "writer", name: "writer", agent: { $component_ref: "writer_agent" } },
  writer_agent: {
    component_type: "Agent", id: "writer_agent", name: "writer_agent", system_prompt: "Write.",
    tools: [{ component_type: "FlowTool", id: "write_tool", name: "write_tool", flow: flow("tool_sub", innerKey, { [innerKey]: inner }) }],
  },
});

/** A request step of the root flow whose payload carries `data`. */
const requestStep = (data: Record<string, unknown>) => ({
  component_type: "ApiNode", id: "fetch_rows", name: "fetch_rows",
  url: "https://example.org/rows", http_method: "POST", data, outputs: [],
});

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

const plainRoot = () => flow("plinth-flow", "pick_gate", { pick_gate: gate("pick_gate", declaration) });

async function compiledPolicy(doc: Record<string, unknown> = plainRoot()) {
  const res = await compile(doc);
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

const KEY = "attest-key-under-test";
const CTX = "ctx-p-1";
const TASK = "task-p-1";

function signedClaim(node: string) {
  const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex");
  return { node, attestation: `g1:${sig}` };
}

/** The gate's message as the runtime renders it for a surfacing gate, with its signed claim. */
const gateMessage = (rows: unknown, node = "pick_gate") => ({
  role: "agent",
  parts: [{ kind: "text", text: JSON.stringify({ candidates: rows }) }],
  metadata: { cinatra_gate_node: signedClaim(node) },
});

/** Pause the run; return the arguments the handler hands the adapter. */
async function pauseAt(policy: unknown, message: ReturnType<typeof gateMessage>): Promise<unknown[]> {
  vi.clearAllMocks();
  enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
  bindPolicy(policy);
  const run = makeRun();
  const task = { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history: [message] };
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  return onInterruptSpy.mock.calls[0]!;
}

/** Pause the run, then hand the adapter arguments to the real A2UI adapter. */
async function publishedSurface(policy: unknown, message: ReturnType<typeof gateMessage>) {
  const args = await pauseAt(policy, message);
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter("run-p-1", "tmpl-1", async (m) => { messages.push(m); });
  (adapter.onInterrupt as (...a: unknown[]) => void)(...args);
  await new Promise((r) => setTimeout(r, 0));
  expect(messages).toHaveLength(3);
  const components = (messages[1] as { updateComponents: { components: Array<{ id: string; text?: string }> } }).updateComponents.components;
  return {
    data: (messages[2] as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value,
    text: (id: string) => components.find((c) => c.id === id)?.text,
  };
}

async function refusal(doc: Record<string, unknown>): Promise<string> {
  const res = await compile(doc);
  expect(res.ok).toBe(false);
  return res.ok ? "" : res.error;
}

const at = (code: string, id = '"pick_gate"') => `${code}: InputMessageNode ${id} in ${PACKAGE} metadata.cinatra.choice`;

describe("cinatra#5666 — a root gate's choice is compiled and published at its pause", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  it("a plain root gate with a unique id compiles with its choice, and the pause publishes the gate message's rows", async () => {
    const policy = await compiledPolicy();
    const step = policy.steps.find((s) => s.nodeType === "input_message");
    expect(step?.choice).toEqual(declaration);
    expect(step?.choiceGateNode).toBe("pick_gate");
    const surface = await publishedSurface(policy, gateMessage(listA));
    expect(surface.data.rows).toEqual(listA);
    expect(surface.data.read).toBe("ok");
    expect(surface.text("question")).toBe(declaration.question);
  });

  it("a root flow with other nested flows and referenced components of other ids compiles; a pause of the tool flow's gate gets no choice", async () => {
    const doc = flow("root", ["pick_gate", "other_flow", "writer", "fetch_rows"], {
      pick_gate: gate("pick_gate", declaration),
      other_flow: flowNode("other_flow", flow("other_sub", "inner_gate", { inner_gate: gate("inner_gate", undefined) })),
      ...toolFlowRefs(gate("tool_gate", undefined), "tool_gate"),
      fetch_rows: requestStep({ item: { id: "row-1" } }),
    });
    const policy = await compiledPolicy(doc);
    expect(policy.steps.find((s) => s.choiceGateNode === "pick_gate")?.choice).toEqual(declaration);
    expect((await publishedSurface(policy, gateMessage(listA))).data.rows).toEqual(listA);
    expect((await pauseAt(policy, gateMessage(listA, "tool_gate")))[5]).toBeUndefined();
  });

  it("a gate without the declaration compiles and pauses as before: no choice on the step or at the pause", async () => {
    const policy = await compiledPolicy(flow("plinth-flow", "pick_gate", { pick_gate: gate("pick_gate", undefined) }));
    const step = policy.steps.find((s) => s.nodeType === "input_message");
    expect(step && "choice" in step).toBe(false);
    expect((await pauseAt(policy, gateMessage(listA)))[5]).toBeUndefined();
  });

  it("the host shows the empty text for a null rows value (the render of every falsy value) and the error text for a value that is no list of rows", async () => {
    const policy = await compiledPolicy();
    const empty = await publishedSurface(policy, gateMessage(null));
    expect(empty.data).toEqual({ selection: "one", read: "ok", rows: [] });
    expect(empty.text("empty")).toBe(declaration.emptyText);
    const failed = await publishedSurface(policy, gateMessage("not rows"));
    expect(failed.data).toEqual({ selection: "one", read: "failed", rows: [] });
    expect(failed.text("error")).toBe(declaration.errorText);
  });
});

// cinatra#5290: `readFrom` names the gate input that states the read ("ok" or
// "failed"), so a failed read survives the template's falsy-to-null render; a
// declared `retry` draws Try again on a failed read only.
describe("cinatra#5290 — a declared read state and Try again reach the choice surface", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  const retrying = { ...declaration, readFrom: "readState", retry: true };
  const retryRoot = (choice: unknown = retrying) =>
    flow("plinth-flow", "pick_gate", { pick_gate: gate("pick_gate", choice, { inputs: ["candidates", "readState"] }) });
  /** The gate's message with the read state input, as the runtime renders it. */
  const stateMessage = (fields: Record<string, unknown>) => ({ ...gateMessage(null), parts: [{ kind: "text", text: JSON.stringify(fields) }] });
  const retryButton = async (policy: unknown, fields: Record<string, unknown>) => {
    const args = await pauseAt(policy, stateMessage(fields));
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-p-1", "tmpl-1", async (m) => { messages.push(m); });
    (adapter.onInterrupt as (...a: unknown[]) => void)(...args);
    await new Promise((r) => setTimeout(r, 0));
    const components = (messages[1] as { updateComponents: { components: Array<Record<string, unknown>> } }).updateComponents.components;
    return {
      data: (messages[2] as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value,
      button: components.find((c) => c.id === "retry-btn"),
      label: components.find((c) => c.id === "retry-btn-label")?.text,
    };
  };

  it("compiles the two keys onto the step", async () => {
    // red-first-expect: expected false to be true
    const policy = await compiledPolicy(retryRoot());
    expect(policy.steps.find((s) => s.nodeType === "input_message")?.choice).toEqual(retrying);
  });

  it("a stated failed read is drawn as a failed read with Try again, even when its rows render as null", async () => {
    // red-first-expect: expected false to be true
    const policy = await compiledPolicy(retryRoot());
    const failed = await retryButton(policy, { candidates: null, readState: "failed" });
    expect(failed.data).toEqual({ selection: "one", read: "failed", rows: [] });
    expect(failed.button).toMatchObject({ component: "Button", action: { event: { name: "retry", context: {} } } });
    expect(failed.label).toBe("Try again");
    // A failed state wins over rows that look read.
    expect((await retryButton(policy, { candidates: listA, readState: "failed" })).data.read).toBe("failed");
  });

  it("an unknown, null or absent read state fails closed: a failed read, never an empty list", async () => {
    // red-first-expect: expected false to be true
    const policy = await compiledPolicy(retryRoot());
    for (const fields of [{ candidates: null, readState: "done" }, { candidates: null, readState: null }, { candidates: null }]) {
      expect((await retryButton(policy, fields)).data.read, JSON.stringify(fields)).toBe("failed");
    }
  });

  it("the read state ok draws the rows or the empty list, with no Try again", async () => {
    // red-first-expect: expected false to be true
    const policy = await compiledPolicy(retryRoot());
    const empty = await retryButton(policy, { candidates: null, readState: "ok" });
    expect(empty.data).toEqual({ selection: "one", read: "ok", rows: [] });
    expect(empty.button).toBeUndefined();
    const read = await retryButton(policy, { candidates: listA, readState: "ok" });
    expect(read.data.rows).toEqual(listA);
    expect(read.button).toBeUndefined();
  });

  it("without retry a failed read draws no Try again; without readFrom the read state is not read", async () => {
    // red-first-expect: expected false to be true
    const noRetry = await compiledPolicy(retryRoot({ ...declaration, readFrom: "readState" }));
    const failed = await retryButton(noRetry, { candidates: null, readState: "failed" });
    expect(failed.data.read).toBe("failed");
    expect(failed.button).toBeUndefined();
    const plain = await compiledPolicy(retryRoot({ ...declaration, retry: true }));
    const args = await pauseAt(plain, stateMessage({ candidates: null, readState: "failed" }));
    expect(args[5]).toEqual({ declaration: { ...declaration, retry: true }, rows: [] });
  });

  it("refuses a readFrom that names no declared input or the rows input, and a retry other than true", async () => {
    // red-first-expect: expected 'INVALID_CHOICE_DECLARATION: InputMessa…' to contain 'INVALID_CHOICE_DECLARATION: InputMessa…'
    expect(await refusal(retryRoot({ ...retrying, readFrom: "missing" })))
      .toContain(`${at("INVALID_CHOICE_DECLARATION")}.readFrom names no declared input of this step: "missing"`);
    expect(await refusal(retryRoot({ ...retrying, readFrom: "candidates" })))
      .toContain(`${at("INVALID_CHOICE_DECLARATION")}.readFrom names the same input as rowsFrom`);
    expect(await refusal(retryRoot({ ...retrying, retry: false })))
      .toContain(`${at("INVALID_CHOICE_DECLARATION")}.retry`);
  });
});

describe("cinatra#5666 — every other place of a choice is a compile error", () => {
  it("refuses a gate in a subflow", async () => {
    const error = await refusal(flow("root", "pick_flow", {
      pick_flow: flowNode("pick_flow", flow("pick_sub", "pick_gate", { pick_gate: gate("pick_gate", declaration) })),
    }));
    expect(error).toContain(at("CHOICE_GATE_NOT_IN_ROOT_FLOW"));
  });

  it("refuses a gate in a tool flow", async () => {
    const error = await refusal(flow("root", "writer", toolFlowRefs(gate("pick_gate", declaration), "pick_gate")));
    expect(error).toContain(at("CHOICE_GATE_NOT_IN_ROOT_FLOW"));
  });

  it("refuses an empty id", async () => {
    const error = await refusal(flow("root", "pick_gate", { pick_gate: gate("", declaration) }));
    expect(error).toContain(at("CHOICE_GATE_ID_INVALID", '""'));
  });

  it("refuses an id that is no string", async () => {
    const error = await refusal(flow("root", "pick_gate", { pick_gate: gate(42, declaration) }));
    expect(error).toContain(at("CHOICE_GATE_ID_INVALID", "42"));
  });

  it("refuses an id that is not the name the root flow lists the gate by", async () => {
    const error = await refusal(flow("root", "pick_gate", { pick_gate: gate("other_id", declaration) }));
    expect(error).toContain(at("CHOICE_GATE_ID_NOT_ITS_NAME", '"other_id"'));
  });

  it("refuses the gate's id carried by a component of a nested flow", async () => {
    const error = await refusal(flow("root", ["pick_gate", "other_flow"], {
      pick_gate: gate("pick_gate", declaration),
      other_flow: flowNode("other_flow", flow("other_sub", "inner_gate", { inner_gate: gate("pick_gate", undefined) })),
    }));
    expect(error).toContain(at("CHOICE_GATE_ID_NOT_UNIQUE"));
  });

  it("refuses the gate's id carried by an unused entry of another scope's referenced components", async () => {
    const error = await refusal(flow("root", ["pick_gate", "other_flow"], {
      pick_gate: gate("pick_gate", declaration),
      other_flow: flowNode("other_flow", flow("other_sub", "inner_gate", {
        inner_gate: gate("inner_gate", undefined),
        pick_gate: gate("pick_gate", undefined),
      })),
    }));
    expect(error).toContain(at("CHOICE_GATE_ID_NOT_UNIQUE"));
  });

  it("refuses the gate's id under an `id` key inside a request payload (the stated over-refusal)", async () => {
    const error = await refusal(flow("root", ["fetch_rows", "pick_gate"], {
      pick_gate: gate("pick_gate", declaration),
      fetch_rows: requestStep({ item: { id: "pick_gate" } }),
    }));
    expect(error).toContain(at("CHOICE_GATE_ID_NOT_UNIQUE"));
    expect(error).toContain("request payloads included); rename the gate");
  });

  it("refuses a `$component_ref` to the gate from a nested flow", async () => {
    const error = await refusal(flow("root", ["pick_gate", "other_flow"], {
      pick_gate: gate("pick_gate", declaration),
      other_flow: flowNode("other_flow", { ...flow("other_sub", "pick_gate", {}) }),
    }));
    expect(error).toContain(at("CHOICE_GATE_REFERENCED_ELSEWHERE"));
  });

  it("refuses a `$component_ref` to the gate inside a request payload (the stated over-refusal)", async () => {
    const error = await refusal(flow("root", ["fetch_rows", "pick_gate"], {
      pick_gate: gate("pick_gate", declaration),
      fetch_rows: requestStep({ item: { $component_ref: "pick_gate" } }),
    }));
    expect(error).toContain(at("CHOICE_GATE_REFERENCED_ELSEWHERE"));
    expect(error).toContain("request payloads included); rename the gate");
  });

  it("refuses a gate whose inputs carry the context-selector signature", async () => {
    const error = await refusal(flow("root", "pick_gate", {
      pick_gate: gate("pick_gate", declaration, { inputs: ["candidates", "slotMeta", "selectedRefs"] }),
    }));
    expect(error).toContain(at("CHOICE_GATE_CONTEXT_SELECTOR"));
  });

  it("refuses a gate that also declares an artifact review", async () => {
    const error = await refusal(flow("root", "pick_gate", {
      pick_gate: gate("pick_gate", declaration, { cinatra: { artifactReview: { targetsInput: "candidates" } } }),
    }));
    expect(error).toContain(at("CHOICE_GATE_ARTIFACT_REVIEW"));
  });

  it("refuses an invalid declaration and a gate that does not surface its inputs", async () => {
    expect(await refusal(flow("root", "pick_gate", { pick_gate: gate("pick_gate", { ...declaration, rowsFrom: "missing" }) })))
      .toContain(`${at("INVALID_CHOICE_DECLARATION")}.rowsFrom`);
    expect(await refusal(flow("root", "pick_gate", { pick_gate: gate("pick_gate", declaration, { cinatra: { surfaceGateInputs: false } }) })))
      .toContain(at("CHOICE_GATE_INPUTS_NOT_SURFACED"));
  });
});
