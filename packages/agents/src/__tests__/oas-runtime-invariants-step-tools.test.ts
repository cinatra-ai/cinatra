/**
 * cinatra#6459: a step's tool list (`metadata.cinatra.tools`) is no longer a
 * rule of the flow. The validation no longer reads it: a flow that still
 * carries the key, in any form and on any node, loads as before (pinned agents
 * keep it until their next change). The run's reader of the key is still read
 * by the publish decision's binding; its readings are pinned here too. The
 * cases build plain OAS documents in this file and drive the real exports of
 * the validator and the real validation entry point.
 */

import { describe, it, expect } from "vitest";

import {
  findStepToolDeclaration,
  readStepToolDeclaration,
  scanOasForRuntimeInvariantFindings,
} from "../validate-oas-runtime-invariants";
import { validateOasAgentJson } from "../validate-agent-json";

const BRIDGE_URL = "https://example.com/api/llm-bridge";
const OTHER_URL = "https://example.com/api/other";
const CODE = "OAS-RUNTIME-015";

function modelStep(
  id: string,
  tools?: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const node: Record<string, unknown> = {
    component_type: "ApiNode",
    id,
    name: `Step ${id}`,
    url: BRIDGE_URL,
    http_method: "POST",
    data: { agent_id: "fixture", user: "hello" },
    inputs: [],
    outputs: [{ title: "result", type: "string" }],
    ...extra,
  };
  if (tools !== undefined) {
    node.metadata = { cinatra: { tools } };
  }
  return node;
}

function flowOf(
  components: Record<string, Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "fixture-flow",
    name: "Fixture Flow",
    inputs: [],
    outputs: [{ title: "result", type: "string" }],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    control_flow_connections: [],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Inputs", inputs: [] },
      end: {
        component_type: "EndNode",
        id: "end",
        name: "End",
        outputs: [{ title: "result", type: "string" }],
      },
      ...components,
    },
    ...extra,
  };
}

function toolFindings(doc: Record<string, unknown>) {
  return scanOasForRuntimeInvariantFindings(doc).filter(
    (f) => f.code === CODE || f.message.includes("metadata.cinatra.tools"),
  );
}

describe("a step's tool list is tolerated and not validated (cinatra#6459)", () => {
  it("a well-formed list, an empty list and no list yield no finding", () => {
    for (const tools of [["objects_get", "objects_list"], [], undefined]) {
      const doc = flowOf({ step_a: modelStep("step_a", tools) });
      expect(toolFindings(doc)).toEqual([]);
      expect(validateOasAgentJson(doc).filter((e) => e.includes(CODE))).toEqual([]);
    }
  });

  it("a list in any other form yields no finding and passes the validation entry point", () => {
    const values: unknown[] = ["objects_get", { objects_get: true }, null, ["objects_get", ""], ["objects get"],
      ["Objects_Get"], ["objects_get", 7], ["objects_get", "objects_get"]];
    for (const value of values) {
      const doc = flowOf({ step_a: modelStep("step_a", value) });
      expect(toolFindings(doc)).toEqual([]);
      expect(validateOasAgentJson(doc).filter((e) => e.includes(CODE) || e.includes("metadata.cinatra.tools"))).toEqual([]);
    }
  });

  it("the key on a node that is not a model step, inside nested inline parallel flows too, yields no finding", () => {
    const inner = flowOf({ note: {
      component_type: "InputMessageNode", id: "note", name: "Note",
      inputs: [], outputs: [{ title: "answer", type: "string" }],
      metadata: { cinatra: { tools: ["objects_get"] } },
    } });
    const doc = flowOf({
      plain: modelStep("plain", ["objects_get"], { url: OTHER_URL }),
      parallel: { component_type: "ParallelFlowNode", id: "parallel", name: "Parallel", subflows: [inner] },
    });
    expect(toolFindings(doc)).toEqual([]);
  });

  it("model steps that share an id while one lists tools yield no finding", () => {
    const doc = flowOf({ first: modelStep("shared", ["objects_get"]), second: modelStep("shared") });
    expect(toolFindings(doc)).toEqual([]);
  });

  it("a flow with a list keeps exactly the findings of the same flow without it", () => {
    const listed = flowOf({ step_a: modelStep("step_a", ["Objects_Get"]) }, { inputs: [{ title: "topic", type: "string" }] });
    const plain = flowOf({ step_a: modelStep("step_a") }, { inputs: [{ title: "topic", type: "string" }] });
    expect(scanOasForRuntimeInvariantFindings(listed)).toEqual(scanOasForRuntimeInvariantFindings(plain));
  });
});

describe("the run's reader of the key (read by the publish decision's binding)", () => {
  it("reads a declared list in written order, an empty list, a malformed list and no list", () => {
    expect(readStepToolDeclaration(modelStep("a", ["objects_get", "objects_list"]))).toEqual({
      kind: "declared", tools: ["objects_get", "objects_list"],
    });
    expect(readStepToolDeclaration(modelStep("a", []))).toEqual({ kind: "declared", tools: [] });
    expect(readStepToolDeclaration(modelStep("a", ["Objects_Get"])).kind).toBe("invalid");
    expect(readStepToolDeclaration(modelStep("a"))).toEqual({ kind: "undeclared" });
  });

  it("finds a step by its id inside a subflow, reads the names common to steps sharing an id, and an unknown id as undeclared", () => {
    const inner = flowOf({ inner_step: modelStep("inner_step", ["objects_get"]) }, { id: "inner-flow", name: "Inner Flow" });
    const doc = flowOf({ sub: { component_type: "FlowNode", id: "sub", name: "Sub", subflow: inner } });
    expect(findStepToolDeclaration(doc, "inner_step")).toEqual({ kind: "declared", tools: ["objects_get"] });
    expect(findStepToolDeclaration(doc, "no_such_step")).toEqual({ kind: "undeclared" });
    const both = flowOf({
      first: modelStep("shared", ["objects_get", "objects_list"]),
      second: modelStep("shared", ["objects_list", "objects_save"]),
    });
    expect(findStepToolDeclaration(both, "shared")).toEqual({ kind: "declared", tools: ["objects_list"] });
  });
});
