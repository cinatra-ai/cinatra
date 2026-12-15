import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5988: the context selector draws the host's own context step. The
// compiler reads every renderer the run draws on the COMPILED agent (each
// compiled step's renderer fields, the setup inputs' and the output's schemas),
// and refuses one that resolves, as the field renderer registry resolves it
// (a binding's own id, or a bare alias of its kind), to the context selector,
// unless the step wraps the host's context step (its source is the host's
// marker FlowNode) or the binding is the compiled package's own. Each authored
// place that puts a renderer on the compiled agent has a refused case here. The
// renderer bindings are made-up bindings of made-up packages.
// red-first-expect: expected true to be false

const DECLARING = "@example-org/zz-picker-host";
const ASKING = "@example-org/zz-asking-agent";
const PICKER = `${DECLARING}:zz-picker`;
const ALIAS = "context-selector";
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
function flow(id: string, middle: string[], refs: Record<string, unknown>, start: Record<string, unknown> = {}): Record<string, unknown> {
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
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [], ...start },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

/** A human-input step with an ordinary input; `cinatra` is its metadata. */
const step = (id: string, cinatra: Record<string, unknown>) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  inputs: [{ title: "topic", type: "string" }],
  metadata: { cinatra: { requiresApproval: true, ...cinatra } },
  outputs: [{ title: "answer", type: "string" }],
});

const flowNode = (id: string, subflow: unknown, cinatra?: Record<string, unknown>) => ({
  component_type: "FlowNode",
  id,
  name: id,
  subflow,
  ...(cinatra ? { metadata: { cinatra } } : {}),
});

/** A FlowNode wrapping an ordinary reviewer step, its own metadata `cinatra`. */
const wrapping = (cinatra: Record<string, unknown>) =>
  flow("root", ["review"], {
    review: flowNode("review", { $component_ref: "review_flow" }, cinatra),
    review_flow: flow("review_flow", ["review_gate"], { review_gate: step("review_gate", { renderer: OTHER }) }),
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

const refused = (where: string, rendererId: string) =>
  `CONTEXT_SELECTOR_NOT_AN_AGENT_STEP: ${where} resolves its renderer ${JSON.stringify(rendererId)} to the host's context selector, which draws only the host's own context step; declare the context the agent needs in metadata.cinatra.contextSlots and the host adds the context step`;

describe("a renderer of the compiled agent that resolves to the host's context selector is refused", () => {
  it("an input step's renderer, by the binding's id", async () => {
    expect(await refusal(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: PICKER }) }))).toBe(refused('"ask_gate" (xRenderer)', PICKER));
  });

  it("an input step's renderer, by the kind's bare alias", async () => {
    expect(await refusal(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: ALIAS }) }))).toBe(refused('"ask_gate" (xRenderer)', ALIAS));
  });

  it("an input step's per-input renderer", async () => {
    const doc = flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: OTHER, inputRenderers: { answer: ALIAS } }) });
    expect(await refusal(doc)).toBe(refused('"ask_gate" (xRenderer)', ALIAS));
  });

  it("an `x-renderer` in an input step's own schema", async () => {
    const schema = { type: "object", properties: { answer: { type: "string", "x-renderer": ALIAS } } };
    const doc = flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: OTHER, inputMessageSchema: schema }) });
    expect(await refusal(doc)).toBe(refused('"ask_gate" (inputMessageSchema)', ALIAS));
  });

  it("a FlowNode's gate step, by the binding's id", async () => {
    const doc = wrapping({ gateSteps: [{ name: "Review", description: "Review", renderer: PICKER, hitlOwnedBy: "self", gateCount: 1 }] });
    expect(await refusal(doc)).toBe(refused('"Review" (xRenderer)', PICKER));
  });

  it("a FlowNode's gate step, by the kind's bare alias", async () => {
    const doc = wrapping({ gateSteps: [{ name: "Review", description: "Review", renderer: ALIAS, hitlOwnedBy: "self", gateCount: 1 }] });
    expect(await refusal(doc)).toBe(refused('"Review" (xRenderer)', ALIAS));
  });

  it("a FlowNode's own renderer", async () => {
    expect(await refusal(wrapping({ renderer: PICKER }))).toBe(refused('"review" (xRenderer)', PICKER));
  });

  it("an AgentNode's own renderer", async () => {
    const doc = flow("root", ["writer"], {
      writer: { component_type: "AgentNode", id: "writer", name: "writer", agent: { $component_ref: "writer_agent" }, metadata: { cinatra: { renderer: ALIAS } } },
      writer_agent: { component_type: "Agent", id: "writer_agent", name: "writer_agent", system_prompt: "Write." },
    });
    expect(await refusal(doc)).toBe(refused('"writer" (xRenderer)', ALIAS));
  });

  it("a setup input's renderer", async () => {
    const start = {
      inputs: [{ title: "topic", type: "string" }],
      metadata: { cinatra: { required: ["topic"], inputRenderers: { topic: ALIAS } } },
    };
    const doc = flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: OTHER }) }, start);
    expect(await refusal(doc)).toBe(refused("inputSchema", ALIAS));
  });
});

describe("what stays allowed", () => {
  it("the step that wraps the host's context step: its source is the host's marker FlowNode", async () => {
    const doc = flow("root", ["context_s1"], {
      context_s1: flowNode("context_s1", { $component_ref: "context-s1-subflow" }, { purpose: "author-placed-context-resolution-for-s1", renderer: PICKER }),
      "context-s1-subflow": flow("context-s1-subflow", ["ctx_gate"], { ctx_gate: step("ctx_gate", { renderer: PICKER }) }),
    });
    await compiles(doc);
  });

  it("the same with the loader-injected marker", async () => {
    const doc = flow("root", ["context_s1"], {
      context_s1: flowNode("context_s1", { $component_ref: "context-s1-subflow" }, { purpose: "loader-injected-context-resolution-for-s1", renderer: ALIAS }),
      "context-s1-subflow": flow("context-s1-subflow", ["ctx_gate"], { ctx_gate: step("ctx_gate", { renderer: ALIAS }) }),
    });
    await compiles(doc);
  });

  it("the declaring package's own flow naming its own renderer, by id and by alias", async () => {
    await compiles(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: PICKER }) }), DECLARING);
    await compiles(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: ALIAS }) }), DECLARING);
  });

  it("a renderer of another kind, and that kind's own id", async () => {
    await compiles(flow("root", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: OTHER }) }));
  });

  it("a renderer named only by a step of a nested flow, which no compiled step carries", async () => {
    const doc = flow("root", ["inner"], { inner: flowNode("inner", flow("inner_flow", ["ask_gate"], { ask_gate: step("ask_gate", { renderer: PICKER }) })) });
    await compiles(doc);
  });

  it("a component-shaped object inside a request payload is no step", async () => {
    const call = {
      component_type: "ApiNode",
      id: "send_it",
      name: "send_it",
      url: "https://example.org/zz-endpoint",
      http_method: "POST",
      data: { shaped: step("ask_gate", { renderer: PICKER }) },
      outputs: [],
    };
    await compiles(flow("root", ["send_it"], { send_it: call }));
  });
});
