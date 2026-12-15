import { describe, it, expect } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5964: a flow step that waits for a trigger (`TriggerWaitNode`) has no
// run side: no run moves into a wait for a trigger or records one, and nothing
// releases it, so the run would park as a question nobody can answer. The
// compiler refuses a flow that holds one, wherever it sits, with one sentence
// that names what to use instead: the schedule step before the flow starts. A
// made-up agent.

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

const PACKAGE = "@example-org/made-up-wait-agent";

const edge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge",
  name,
  from_node: { $component_ref: from },
  to_node: { $component_ref: to },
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

const waitNode = (id: string) => ({ component_type: "TriggerWaitNode", id, name: "Wait for the trigger", inputs: [], outputs: [] });
const gate = (id: string) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  metadata: { cinatra: { requiresApproval: true } },
  outputs: [{ title: "answer", type: "string" }],
});

async function compile(doc: Record<string, unknown>) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "trigger-wait-5964-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SENTENCE =
  'TRIGGER_WAIT_NOT_SUPPORTED: node "wait_for_send" waits for a trigger inside the flow, which is not supported; a run is scheduled by the schedule step before the flow starts';

describe("cinatra#5964 — a flow that waits for a trigger inside itself is refused", () => {
  // red-first-expect: expected true to be false
  it("refuses a wait for a trigger among the root flow's steps, with the sentence that names the schedule step", async () => {
    const res = await compile(flow("wait-flow", ["ask", "wait_for_send"], { ask: gate("ask"), wait_for_send: waitNode("wait_for_send") }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SENTENCE);
  });

  // red-first-expect: expected true to be false
  it("refuses a wait for a trigger inside an embedded subflow too", async () => {
    const inner = flow("inner-flow", ["wait_for_send"], { wait_for_send: waitNode("wait_for_send") });
    const res = await compile(
      flow("outer-flow", ["ask", "child"], {
        ask: gate("ask"),
        child: { component_type: "FlowNode", id: "child", name: "child", subflow: inner },
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SENTENCE);
  });

  // red-first-pin: compiles a flow without a wait for a trigger as before
  it("compiles a flow without a wait for a trigger as before", async () => {
    const res = await compile(flow("plain-flow", ["ask"], { ask: gate("ask") }));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  // The refusal reads the components the compiler compiles, through the
  // component-bearing keys only (`forEachNestedObject`), never a step's payload.

  // red-first-pin: compiles a flow whose step only carries a component-shaped wait in its request data
  it("compiles a flow whose step only carries a component-shaped wait in its request data", async () => {
    const res = await compile(
      flow("payload-flow", ["ask", "call"], {
        ask: gate("ask"),
        call: {
          component_type: "ApiNode",
          id: "call",
          name: "call",
          url: "https://example-org.example/api/notes",
          http_method: "POST",
          data: { note: { component_type: "TriggerWaitNode", id: "payload" } },
          outputs: [],
        },
      }),
    );
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  // red-first-expect: expected true to be false
  it("refuses a wait for a trigger in a flow the step names by reference among the referenced components", async () => {
    const inner = flow("inner-flow", ["wait_for_send"], { wait_for_send: waitNode("wait_for_send") });
    const res = await compile(
      flow("outer-flow", ["ask", "child"], {
        ask: gate("ask"),
        child: { component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "inner-flow" } },
        "inner-flow": inner,
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SENTENCE);
  });

  // red-first-expect: expected true to be false
  it("refuses a wait for a trigger in a flow nested two levels down", async () => {
    const deepest = flow("deepest-flow", ["wait_for_send"], { wait_for_send: waitNode("wait_for_send") });
    const middle = flow("middle-flow", ["grandchild"], {
      grandchild: { component_type: "FlowNode", id: "grandchild", name: "grandchild", subflow: deepest },
    });
    const res = await compile(
      flow("top-flow", ["ask", "child"], {
        ask: gate("ask"),
        child: { component_type: "FlowNode", id: "child", name: "child", subflow: middle },
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SENTENCE);
  });
});
