// cinatra#7704: an installation compiles the flow of an agent before it takes it. The check
// says what that compile refuses about the shape and the steps of a flow, by the functions
// the compiler calls, and a submission refuses what every installation refuses. Every
// package here is made up.

import { describe, expect, it } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";

const RULE = "flow.compile-refused";
const NAME = "@example-org/made-up-agent";
const ref = (id) => ({ $component_ref: id });
const step = (more = {}) => ({ component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", inputs: [], outputs: [], ...more });
/** A flow the compiler takes, with these components beside its start and end. */
function flow(components = {}, more = {}) {
  const ids = ["start", ...Object.keys(components), "end"];
  return {
    component_type: "Flow",
    agentspec_version: "26.1.0",
    id: "made-up-agent",
    name: "Made up",
    metadata: { cinatra: { packageName: NAME, type: "leaf" } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: ids.map(ref),
    control_flow_connections: ids.slice(1).map((id, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: ref(ids[i]), to_node: ref(id) })),
    $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] }, ...components, end: { component_type: "EndNode", id: "end", name: "end", outputs: [] } },
    ...more,
  };
}
const without = (key) => {
  const document = flow();
  delete document[key];
  return document;
};

const filesOf = (document) =>
  [
    ["package.json", JSON.stringify({ name: NAME, version: "0.1.0", license: "Apache-2.0", cinatra: { kind: "agent" } })],
    ["cinatra/oas.json", JSON.stringify(document)],
  ].map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const ofRule = (findings, rule = RULE) => findings.filter((f) => f.rule === rule);
const said = (document) => ofRule(checkExtensionFiles(filesOf(document)).findings);

const REFUSED = [
  ["a flow without an id", without("id"), "id: Invalid input: expected string, received undefined"],
  ["another version of the specification", { ...flow(), agentspec_version: "26.2.0" }, 'agentspec_version: Invalid input: expected "26.1.0"'],
  ["no type of the flow", { ...flow(), metadata: { cinatra: { packageName: NAME } } }, 'metadata.cinatra.type: Invalid option: expected one of "orchestrator"|"leaf"|"node"|"flow"'],
  ["a document that is a list", [], ": Invalid input: expected object, received array"],
  ["a parallel step without a part", flow({ both: { component_type: "ParallelFlowNode", id: "both", name: "both", subflows: [] } }), "$referenced_components.both.subflows: Too small: expected array to have >=1 items"],
  ["a step that names the passthrough path in another form", flow({ call: step({ url: "{{CINATRA_BASE_URL}}/api/agents/passthrough/" }) }), 'PASSTHROUGH_URL_FORM_REFUSED: @example-org/made-up-agent: node "call" calls'],
  ["no end step", flow({}, { nodes: [ref("start")], control_flow_connections: [], $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] } } }), "flow has no EndNode"],
  ["a wait for a trigger", flow({ wait: { component_type: "TriggerWaitNode", id: "wait", name: "wait" } }), 'TRIGGER_WAIT_NOT_SUPPORTED: node "wait"'],
  ["a question without an output", flow({ ask: { component_type: "InputMessageNode", id: "ask", name: "ask", outputs: [] } }), 'MISSING_INPUT_MESSAGE_OUTPUT: InputMessageNode "ask"'],
];

describe("what the compile of an installation refuses", () => {
  it.each(REFUSED)("is reported for %s", (_case, document, message) => {
    const found = said(document);
    expect(new Set(found.map((f) => f.severity ?? "error"))).toEqual(new Set(["error"]));
    expect(found.map((f) => f.detail).join("\n")).toContain(`An installation refuses this flow: ${message}`);
  });

  it("is not reported for a flow the compiler takes", () => {
    expect(said(flow({ call: step(), ask: { component_type: "InputMessageNode", id: "ask", name: "ask", outputs: [{ title: "a", type: "string" }] } }))).toEqual([]);
  });

  it("refuses a submission, with a way to correct it and a day", async () => {
    expect(ofRule(await findingsOf({ files: filesOf(without("id")) })).map((f) => f.severity ?? "error")).toEqual(["error"]);
    expect(FIXES[RULE]).toContain("cinatra/oas.json");
    expect(Object.values(RULE_DAYS).flat()).toContain(RULE);
  });
});

// The installation scan refuses these five (`scanOasForInstallFindings`); a submission does too.
const SCANNED = [
  ["flow.environment-placeholder", flow({ call: step({ url: "{{INTERNAL_URL}}/x" }) })],
  ["flow.catch-node-or-reserved-name", flow({ wrap: { component_type: "CatchExceptionNode", id: "wrap", name: "wrap" } })],
  ["flow.model-step-not-read", flow({}, { nodes: [ref("start"), step({ id: "write", url: "{{CINATRA_BASE_URL}}/api/llm-bridge" }), ref("end")] })],
  ["flow.visible-input-not-asked", flow({}, { inputs: [{ title: "brief", type: "string" }] })],
  ["flow.review-targets-not-supplied", flow({ check: { component_type: "InputMessageNode", id: "check", name: "check", inputs: [{ title: "reviewTargets", type: "string" }], outputs: [{ title: "a", type: "string" }], metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } } })],
];

describe("what the installation scan refuses", () => {
  it.each(SCANNED)("%s is an error in a submission and in a repository", async (rule, document) => {
    expect(ofRule(checkExtensionFiles(filesOf(document)).findings, rule).map((f) => f.severity ?? "error")).toEqual(["error"]);
    expect(ofRule(await findingsOf({ files: filesOf(document) }), rule).map((f) => f.severity ?? "error")).toEqual(["error"]);
  });
});
