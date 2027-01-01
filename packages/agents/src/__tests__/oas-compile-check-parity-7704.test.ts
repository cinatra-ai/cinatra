// cinatra#7704: the compiler and the check of a package read the shape and the steps of a
// flow with one set of functions. The messages of the structural pass are locked here as the
// installation gave them before the functions moved into the check.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { compileShapeRefusals } from "../../../extensions/check/src/agent-flow.mjs";
import { artifactStepRefusals } from "../../../extensions/check/src/artifact-materialize.mjs";
import { compileOasAgentJson, validateOasFlowStructural } from "../oas-compiler";

const NAME = "@example-org/made-up-agent";
const ref = (id: string) => ({ $component_ref: id });
function flow(components: Record<string, unknown> = {}, more: Record<string, unknown> = {}): Record<string, unknown> {
  const ids = ["start", ...Object.keys(components), "end"];
  return {
    component_type: "Flow",
    agentspec_version: "26.1.0",
    id: "made-up-agent",
    name: "Made up",
    metadata: { cinatra: { type: "leaf" } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: ids.map(ref),
    control_flow_connections: ids.slice(1).map((id, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: ref(ids[i]!), to_node: ref(id) })),
    $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] }, ...components, end: { component_type: "EndNode", id: "end", name: "end", outputs: [] } },
    ...more,
  };
}

const root = mkdtempSync(join(tmpdir(), "compile-check-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
async function compiled(document: unknown, packageManifest?: string) {
  const text = JSON.stringify(document);
  const path = join(root, "oas.json");
  writeFileSync(path, text);
  return compileOasAgentJson({ packageName: NAME, oasSourcePath: path, oasSource: Buffer.from(text), packageManifest });
}

const port = (more: Record<string, unknown>) => ({ title: "a", type: "string", ...more });
const SHAPES: Array<[string, unknown, string[]]> = [
  ["a port without a type", flow({}, { inputs: [{ title: "a" }] }), ["inputs.0.type: Invalid input: expected string, received undefined"]],
  ["a null description of a port", flow({}, { outputs: [port({ description: null })] }), ["outputs.0.description: Invalid input: expected string, received null"]],
  ["a binding that is a list", flow({}, { outputs: [port({ cinatra: { artifact: [] } })] }), ["outputs.0.cinatra.artifact: Invalid input: expected record, received array"]],
  ["an edge of the wrong type", flow({}, { data_flow_connections: [{ component_type: "ControlFlowEdge" }] }), [
    'data_flow_connections.0.component_type: Invalid input: expected "DataFlowEdge"',
    "data_flow_connections.0.name: Invalid input: expected string, received undefined",
    "data_flow_connections.0.source_node: Invalid input: expected object, received undefined",
    "data_flow_connections.0.source_output: Invalid input: expected string, received undefined",
    "data_flow_connections.0.destination_node: Invalid input: expected object, received undefined",
    "data_flow_connections.0.destination_input: Invalid input: expected string, received undefined",
  ]],
  ["a part of a parallel step that is a text", flow({ both: { component_type: "ParallelFlowNode", name: "both", subflows: ["x"] } }), ["$referenced_components.both.subflows.0: Invalid input"]],
  ["no document", null, [": Invalid input: expected object, received null"]],
];

describe("the shape of a flow", () => {
  it.each(SHAPES)("says for %s what it said before", (_case, document, messages) => {
    expect(validateOasFlowStructural(document as Record<string, unknown>)).toEqual(messages);
  });

  it("has a function of the check that lists its refusals", () => {
    expect(compileShapeRefusals).toBeTypeOf("function");
  });

  it("is what the compile refuses and what the check reports", async () => {
    const document = flow({}, { inputs: [{ title: "a" }] });
    expect(await compiled(document)).toEqual({ ok: false, error: `OAS structural validation failed for ${NAME}:\n${compileShapeRefusals(document, NAME).join("\n")}` });
  });
});

const STEPS: Array<[string, Record<string, unknown>]> = [
  ["another form of the passthrough path", flow({ call: { component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough/" } })],
  ["no end step", flow({}, { nodes: [ref("start")], control_flow_connections: [], $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] } } })],
  ["an end step with an empty id", flow({}, { nodes: [ref("start"), ref("")], control_flow_connections: [], $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] }, "": { component_type: "EndNode", id: "", name: "end", outputs: [] } } })],
  ["a wait for a trigger", flow({ wait: { component_type: "TriggerWaitNode", id: "wait", name: "wait" } })],
  ["a question without an output", flow({ ask: { component_type: "InputMessageNode", id: "ask", name: "ask", outputs: [] } })],
];

describe("the steps of a flow", () => {
  it.each(STEPS)("are refused by the compile with the message the check reports, for %s", async (_case, document) => {
    const reported = compileShapeRefusals(document, NAME);
    expect(reported).toHaveLength(1);
    expect(await compiled(document)).toEqual({ ok: false, error: reported[0] });
  });

  it("take a flow that the check takes", async () => {
    expect(compileShapeRefusals(flow(), NAME)).toEqual([]);
    expect(await compiled(flow())).toMatchObject({ ok: true });
  });

  it("take the flow of the good test package of the check", async () => {
    const good = new URL("../../../extensions/check/test-packages/agent-good/cinatra/oas.json", import.meta.url);
    const document = JSON.parse(readFileSync(good, "utf8")) as unknown;
    expect(compileShapeRefusals(document, NAME)).toEqual([]);
    expect(await compiled(document)).toMatchObject({ ok: true });
  });
});

const ARTIFACT = "@example-org/made-up-artifact";
const passthrough = (id: string, tool: string, input: unknown) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool, input } });
const FILING: Array<[string, Record<string, unknown>, string]> = [
  ["a filing step without a title", flow({ file: passthrough("file", "artifact_materialize", { extension: ARTIFACT, content: "{{ draft }}", declaredMime: "text/markdown", node_id: "file" }) }), "artifact_materialize node validation failed"],
  ["a list binding with an unknown option", flow({ bind: passthrough("bind", "list_bind", { everything: true }) }), "list_bind node validation failed"],
  ["a list save beside ready-made records", flow({ save: passthrough("save", "objects_save_many", { listFrom: { objectId: "{{ id }}", path: "rows" }, type: "@example-org/made-up:row", listFields: { a: "a" }, items: [] }) }), "objects_save_many list form validation failed"],
];

describe("the steps that file or save", () => {
  it.each(FILING)("are refused by the compile with the lines the check reports, for %s", async (_case, document, header) => {
    const produces = [{ extension: ARTIFACT }];
    const lines = artifactStepRefusals(document, produces);
    expect(lines.length).toBeGreaterThan(0);
    expect(await compiled(document, JSON.stringify({ name: NAME, cinatra: { kind: "agent", produces } }))).toEqual({ ok: false, error: `${header} for ${NAME}:\n${lines.join("\n")}` });
  });
});
