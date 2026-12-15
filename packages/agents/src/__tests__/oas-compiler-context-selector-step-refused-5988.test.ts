import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5988: the context selector draws the host's own context step. An
// agent's own question step that names it, anywhere in its flow, is refused at
// compile time, unless the step is the host's context step (held by a Flow the
// host's marker FlowNode wraps) or the binding is the compiled package's own.
// Which renderer is the context selector is read from the renderer bindings by
// kind; here they are made-up bindings of made-up packages.
// red-first-expect: expected true to be false

const DECLARING = "@example-org/zz-picker-host";
const ASKING = "@example-org/zz-asking-agent";
const PICKER = `${DECLARING}:zz-picker`;
const OTHER = "@example-org/zz-list-host:zz-list";

vi.mock("../field-renderer-bindings.server", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getMergedFieldRendererBindings: () => [
    { id: PICKER, kind: "context-selector", priority: 90, declaredBy: DECLARING },
    { id: OTHER, kind: "final-list-review", priority: 90, declaredBy: "@example-org/zz-list-host" },
  ],
}));

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

const edge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge", name, from_node: { $component_ref: from }, to_node: { $component_ref: to },
});

/** A flow start -> middle... -> end, `refs` holding the middle nodes and anything they name. */
function flow(id: string, middle: string[], refs: Record<string, unknown>): Record<string, unknown> {
  const chain = [`${id}-start`, ...middle, `${id}-end`];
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

/** A human-input step with an ordinary input, naming `renderer`. */
const step = (id: string, renderer: string) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  inputs: [{ title: "topic", type: "string" }],
  metadata: { cinatra: { requiresApproval: true, renderer } },
  outputs: [{ title: "answer", type: "string" }],
});

const flowNode = (id: string, subflow: unknown, cinatra?: Record<string, unknown>) => ({
  component_type: "FlowNode",
  id,
  name: id,
  subflow,
  ...(cinatra ? { metadata: { cinatra } } : {}),
});

async function compile(doc: Record<string, unknown>, packageName = ASKING) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "context-selector-5988-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return await compileOasAgentJson({ packageName, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function refusal(doc: Record<string, unknown>, packageName = ASKING): Promise<string> {
  const res = await compile(doc, packageName);
  expect(res.ok).toBe(false);
  return res.ok ? "" : res.error;
}

async function compiles(doc: Record<string, unknown>, packageName = ASKING): Promise<void> {
  const res = await compile(doc, packageName);
  expect(res.ok, res.ok ? "" : res.error).toBe(true);
}

const REFUSED = `CONTEXT_SELECTOR_NOT_AN_AGENT_STEP: node "ask_gate" names the host's context selector (${PICKER}), which draws only the host's own context step; declare the context the agent needs in metadata.cinatra.contextSlots and the host adds the context step`;

describe("an agent's question step that names the host's context selector is refused", () => {
  it("a step of the root flow", async () => {
    expect(await refusal(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }))).toBe(REFUSED);
  });

  it("a step of a nested flow held inline by a FlowNode", async () => {
    const doc = flow("root", ["inner"], { inner: flowNode("inner", flow("inner_flow", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) })) });
    expect(await refusal(doc)).toBe(REFUSED);
  });

  it("a step of a referenced component of a nested flow", async () => {
    const doc = flow("root", ["inner"], {
      inner: flowNode("inner", { $component_ref: "inner_flow" }),
      inner_flow: flow("inner_flow", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }),
    });
    expect(await refusal(doc)).toBe(REFUSED);
  });

  it("a step that names it as the renderer of one of its inputs", async () => {
    const gate = { ...step("ask_gate", OTHER), metadata: { cinatra: { requiresApproval: true, inputRenderers: { answer: PICKER } } } };
    expect(await refusal(flow("root", ["ask_gate"], { ask_gate: gate }))).toBe(REFUSED);
  });

  it("another package's step that names the declaring package's renderer, in an unmarked Flow named like a context sub-flow", async () => {
    const doc = flow("root", ["context_s1"], {
      context_s1: flowNode("context_s1", { $component_ref: "context-s1-subflow" }),
      "context-s1-subflow": flow("context-s1-subflow", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }),
    });
    expect(await refusal(doc)).toBe(REFUSED);
  });
});

describe("what stays allowed", () => {
  it("the host's context step: held by a Flow the host's author-placed marker FlowNode wraps", async () => {
    const doc = flow("root", ["context_s1"], {
      context_s1: flowNode("context_s1", { $component_ref: "context-s1-subflow" }, { purpose: "author-placed-context-resolution-for-s1" }),
      "context-s1-subflow": flow("context-s1-subflow", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }),
    });
    await compiles(doc);
  });

  it("the host's context step: held inline by a loader-injected marker FlowNode", async () => {
    const doc = flow("root", ["context_s1"], {
      context_s1: flowNode("context_s1", flow("context-s1-subflow", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }), {
        purpose: "loader-injected-context-resolution-for-s1",
      }),
    });
    await compiles(doc);
  });

  it("the declaring package's own flow naming its own renderer", async () => {
    await compiles(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", PICKER) }), DECLARING);
  });

  it("a step naming a renderer of another kind", async () => {
    await compiles(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", OTHER) }));
  });

  it("a component-shaped object inside a request payload is no step", async () => {
    const call = {
      component_type: "ApiNode",
      id: "send_it",
      name: "send_it",
      url: "https://example.org/zz-endpoint",
      http_method: "POST",
      data: { shaped: step("ask_gate", PICKER) },
      outputs: [],
    };
    await compiles(flow("root", ["send_it"], { send_it: call }));
  });
});
