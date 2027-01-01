// The flow rules an installation refuses by (cinatra#7020), as the check of a
// file list and the CI gate report them: the same place and the same sentence,
// as a warning.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { inferPlaceholderSet, iterFlowComponents } from "../../../packages/extensions/check/src/agent-flow-graph.mjs";
import { scanAgentRunIdPropagation, scanEndNodeOutputSources } from "../../../packages/extensions/check/src/agent-flow-runtime.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { validateOasAgentJson } from "../../../packages/agents/src/validate-agent-json";
import { scanOasForInstallFindings, scanOasForRuntimeInvariantFindings } from "../../../packages/agents/src/validate-oas-runtime-invariants";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const NAME = "@example-org/made-up-agent";
const PLACEHOLDER = "flow.environment-placeholder";
const CATCH = "flow.catch-node-or-reserved-name";
const MODEL = "flow.model-step-not-read";
const INPUT = "flow.visible-input-not-asked";
const REVIEW = "flow.review-targets-not-supplied";
const CODES = { "visible_input_setup_omission": INPUT, "OAS-RUNTIME-013": REVIEW, "OAS-RUNTIME-016": MODEL, "OAS-RUNTIME-017": PLACEHOLDER, "OAS-RUNTIME-018": CATCH };

const step = (more = {}) => ({ component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", data: { note: "a note" }, inputs: [], outputs: [], ...more });
const flow = (components = {}, more = {}) => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf" } },
  inputs: [],
  outputs: [],
  start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: "call" }, { $component_ref: "end" }],
  control_flow_connections: [],
  data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start", inputs: [] },
    call: step(),
    end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    ...components,
  },
  ...more,
});

const REFS = "$.$referenced_components";
const model = (more = {}) => step({ id: "write", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", ...more });
/** The flow with an agent step whose agent holds these tools. */
const withAgent = (tools, components = {}) =>
  flow({ ask: { component_type: "AgentNode", id: "ask", agent: { component_type: "Agent", id: "helper", tools } }, ...components }, { nodes: [{ $component_ref: "start" }, { $component_ref: "ask" }, { $component_ref: "end" }] });

/** The flow with these inputs, and with this `metadata.cinatra` on its start step. */
const asking = (inputs, cinatra, more = {}) => flow({ start: { component_type: "StartNode", id: "start", name: "start", inputs, metadata: { cinatra } }, ...more }, { inputs });
const input = (title, more = {}) => ({ title, type: "string", ...more });
const place = (title) => `inputs[] "${title}" (Flow "made-up-agent")`;

const TARGETS = { title: "reviewTargets", type: "string" };
/** A step marked as the review of `reviewTargets`. */
const review = (cinatra = {}, more = {}) => ({ component_type: "InputMessageNode", id: "check", name: "check", inputs: [TARGETS], outputs: [], metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" }, ...cinatra } }, ...more });
const SURFACES = { surfaceGateInputs: true };
/** The flow with this component as its step `check`; `start` holds the inputs of the start step. */
const reviewing = (node, { inputs = [], start = inputs, components = {} } = {}) =>
  flow({ start: { component_type: "StartNode", id: "start", name: "start", inputs: start }, check: node, ...components }, { inputs, nodes: [{ $component_ref: "start" }, { $component_ref: "check" }, { $component_ref: "end" }] });
const FILLED = { ...TARGETS, default: "" };

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pack(oas, { kind = "agent", rel = "cinatra/oas.json" } = {}) {
  return {
    "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind } }),
    [rel]: typeof oas === "string" ? oas : JSON.stringify(oas),
  };
}
// The faults in the build of a flow have their own test, agent-flow-structure-rules.test.mjs,
// and so have four groups that the small flows here break: agent-flow-written-rules.test.mjs.
// What the compile refuses has its own test too, flow-compile-refusals.test.mjs.
const BUILD = ["flow.reference-without-target", "flow.start-step-not-one", "flow.compile-refused"];
const GROUPS = ["flow.address-outside", "flow.model-step-without-agent-id", "flow.input-step-form", "flow.hidden-input-not-supplied"];
const ofFlow = (findings) => findings.filter((f) => f.rule.startsWith("flow.") && ![...BUILD, ...GROUPS].includes(f.rule));
const fromList = (files) => ofFlow(checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings);
function fromGate(files) {
  const root = mkdtempSync(join(tmpdir(), "agent-flow-rules-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  expect(ofFlow(result.blocking)).toEqual([]);
  return ofFlow(result.advisory);
}
const seen = (findings) => findings.map((f) => [f.rule, f.item]);

const CASES = [
  ["an environment placeholder in a step", flow({ call: step({ url: "{{INTERNAL_URL}}/x" }) }), [[PLACEHOLDER, undefined]]],
  ["an environment placeholder in a key", flow({ call: step({ data: { "{{OTHER_NAME}}": 1 } }) }), [[PLACEHOLDER, undefined]]],
  ["two names in one document", flow({ call: step({ data: { a: "{{FIRST}}", b: "{{SECOND}}" } }) }), [[PLACEHOLDER, undefined]]],
  ["a catch node", flow({ wrap: { component_type: "PluginCatchExceptionNode", id: "wrap" } }), [[CATCH, "$.$referenced_components.wrap"]]],
  ["the other catch node", flow({ wrap: { component_type: "CatchExceptionNode", id: "wrap" } }), [[CATCH, "$.$referenced_components.wrap"]]],
  ["a reserved id", flow({ call: step({ id: "cinatra_optional_call" }) }), [[CATCH, "$.$referenced_components.call"]]],
  ["a reserved name", flow({ cinatra_optional_x: step({ id: "x" }) }), [[CATCH, "$.$referenced_components.cinatra_optional_x"]]],
  ["two reserved components", flow({ call: step({ id: "cinatra_optional_call" }), cinatra_optional_x: step({ id: "x" }) }), [[CATCH, "$.$referenced_components.call"], [CATCH, "$.$referenced_components.cinatra_optional_x"]]],
  ["a catch node inside the flow of a step", flow({ inner: { component_type: "FlowNode", id: "inner", subflow: { component_type: "Flow", id: "sub", nodes: [{ component_type: "CatchExceptionNode", id: "deep" }] } } }), [[CATCH, "$.$referenced_components.inner.subflow.nodes[0]"]]],
  ["a model step written in place among the flow's nodes", flow({}, { nodes: [{ $component_ref: "start" }, model(), { $component_ref: "end" }] }), [[MODEL, "$.nodes[1]"]]],
  ["a model step among the tools of an agent", withAgent([model()]), [[MODEL, `${REFS}.ask.agent.tools[0]`]]],
  ["a model step in the flow of a tool that an agent refers to", withAgent([{ $component_ref: "lookup" }], { lookup: { component_type: "FlowTool", id: "lookup", flow: { component_type: "Flow", id: "sub", nodes: [model()] } } }), [[MODEL, `${REFS}.lookup.flow.nodes[0]`]]],
  ["a model step in place whose id a step of the run carries too", flow({ call: model() }, { nodes: [{ $component_ref: "start" }, { $component_ref: "call" }, model()] }), [[MODEL, "$.nodes[2]"]]],
  ["a model step in place whose url has a query", flow({}, { nodes: [model({ url: "/api/llm-bridge/?a=1" })] }), [[MODEL, "$.nodes[0]"]]],
  ["a model step in place whose url has a fragment", flow({}, { nodes: [model({ url: "/api/llm-bridge#a" })] }), [[MODEL, "$.nodes[0]"]]],
  ["a model step in place beside a placeholder and a reserved name", flow({ call: step({ id: "cinatra_optional_call", url: "{{INTERNAL_URL}}" }) }, { nodes: [model()] }), [[MODEL, "$.nodes[0]"], [PLACEHOLDER, undefined], [CATCH, `${REFS}.call`]]],
  ["a visible input that setup does not ask for", asking([input("brief")], {}), [[INPUT, place("brief")]]],
  ["two such inputs beside one that is asked for", asking([input("brief"), input("topic"), input("tone")], { required: ["topic"] }), [[INPUT, place("brief")], [INPUT, place("tone")]]],
  ["an input with a default on the start step only", flow({ start: { component_type: "StartNode", id: "start", name: "start", inputs: [input("brief", { default: "" })] } }, { inputs: [input("brief")] }), [[INPUT, place("brief")]]],
  ["an input of a flow whose start step is written in place", flow({ start: { component_type: "StartNode", id: "start", name: "start", inputs: [] } }, { inputs: [input("brief")], start_node: { component_type: "StartNode", metadata: { cinatra: { required: ["brief"] } } } }), [[INPUT, place("brief")]]],
  ["an input of a flow whose start step names no component", flow({}, { inputs: [input("brief")], start_node: { $component_ref: "constructor" } }), [[INPUT, place("brief")]]],
  ["an input of a flow with a name that is no text", flow({}, { inputs: [input("brief")], id: 1, name: { toString: 1 } }), [[INPUT, 'inputs[] "brief" (Flow "<unknown>")']]],
  ["a review step that does not surface its targets", reviewing(review()), [[REVIEW, `${REFS}.check`]]],
  ["a review step that surfaces its inputs and does not declare its targets", reviewing(review(SURFACES, { inputs: [input("other")] })), [[REVIEW, `${REFS}.check`]]],
  ["a review step that sets the surfacing to a text", reviewing(review({ surfaceGateInputs: "true" })), [[REVIEW, `${REFS}.check`]]],
  ["a review step whose targets are an input of the flow only", reviewing(review(), { inputs: [FILLED], start: [] }), [[REVIEW, `${REFS}.check`]]],
  ["a review step whose targets are an input of the start step only", reviewing(review(), { start: [FILLED] }), [[REVIEW, `${REFS}.check`]]],
  ["a review mark on a step of another kind", reviewing(review(SURFACES, { component_type: "AgentNode" })), [[REVIEW, `${REFS}.check`]]],
  ["a review step that the flow does not list", flow({ check: review(SURFACES) }), [[REVIEW, `${REFS}.check`]]],
  ["a review step of a flow inside the flow", flow({ inner: { component_type: "FlowNode", id: "inner", subflow: { ...reviewing(review(SURFACES)), id: "sub" } } }), [[REVIEW, `${REFS}.inner.subflow.$referenced_components.check`]]],
  ["a review step beside a visible input and a model step in place", { ...asking([input("brief")], {}, { check: review(), side: { component_type: "FlowNode", id: "side", subflow: { component_type: "Flow", id: "sub", nodes: [model()] } } }), nodes: [{ $component_ref: "check" }, { $component_ref: "side" }] }, [[INPUT, place("brief")], [REVIEW, `${REFS}.check`], [MODEL, `${REFS}.side.subflow.nodes[0]`]]],
  ["all three rules", asking([input("brief")], {}, { call: step({ id: "cinatra_optional_call", url: "{{INTERNAL_URL}}" }) }), [[INPUT, place("brief")], [PLACEHOLDER, undefined], [CATCH, "$.$referenced_components.call"]]],
  ["both rules", flow({ call: step({ id: "cinatra_optional_call", url: "{{INTERNAL_URL}}" }) }), [[PLACEHOLDER, undefined], [CATCH, "$.$referenced_components.call"]]],
];

/** Flows whose model steps the run reads, and objects that are no model step of a run. */
const READ_OR_NO_STEP = [
  ["model steps where the run reads them", flow({
    call: model(),
    inner: { component_type: "FlowNode", id: "inner", subflow: { component_type: "Flow", id: "sub", nodes: [{ $component_ref: "deep" }], $referenced_components: { deep: model({ id: "deep" }) } } },
    both: { component_type: "ParallelFlowNode", id: "both", subflows: [{ component_type: "Flow", id: "side", nodes: [{ $component_ref: "wide" }], $referenced_components: { wide: model({ id: "wide" }) } }] },
  }, { nodes: [{ $component_ref: "start" }, { $component_ref: "call" }, { $component_ref: "inner" }, { $component_ref: "both" }, { $component_ref: "end" }] })],
  ["a model step among the tools of an agent that no step refers to", flow({ unused: { component_type: "Agent", id: "unused", tools: [model()] } })],
  ["an object in a payload that looks like a model step", flow({ call: step({ data: { nodes: [model()] } }) })],
  ["a step in place that calls another address", flow({}, { nodes: [step({ url: "/api/llm-bridge/status" })] })],
];

/** Flows whose review step gets its targets, and objects that are no review step. */
const SUPPLIED_OR_NO_REVIEW = [
  ["a review step that surfaces the targets it declares", reviewing(review(SURFACES))],
  ["a review step whose targets are a start input", reviewing(review(), { inputs: [FILLED] })],
  ["a review step whose targets are a start input that the step does not declare", reviewing(review({}, { inputs: [] }), { inputs: [FILLED] })],
  ["a review step whose start step has another name", { ...reviewing(review(), { inputs: [FILLED], start: [], components: { begin: { component_type: "StartNode", id: "begin", name: "begin", inputs: [FILLED] } } }), start_node: { $component_ref: "begin" } }],
  ["an input step without a review mark", reviewing(review({ artifactReview: undefined }))],
  ["a review mark with an empty name", reviewing(review({ artifactReview: { targetsInput: "" } }))],
  ["an object in a payload that looks like a review step", flow({ call: step({ data: { check: review() } }) })],
];

describe("what an installation refuses in a flow is a warning of the check", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(CASES)("%s", (_, oas, expected) => {
    const files = pack(oas);
    const listed = fromList(files);
    expect(seen(listed)).toEqual(expected);
    for (const f of listed) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
    expect(fromGate(files)).toEqual(listed);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(CASES)("the installation refuses the same: %s", (_, oas) => {
    const refused = scanOasForInstallFindings(oas).filter((f) => f.code in CODES);
    expect(refused.every((f) => f.severity === "blocker")).toBe(true);
    expect(fromList(pack(oas)).map((f) => [f.rule, f.detail])).toEqual(
      refused.map((f) => [CODES[f.code], `An installation refuses this flow (${f.code}): ${f.message}`]),
    );
  });

  it("reads a name that stands only in the text of a repeated key, as the compile does", () => {
    const oas = JSON.stringify(flow()).replace('"url":', '"url":"{{INTERNAL_URL}}","url":');
    expect(JSON.stringify(JSON.parse(oas))).not.toContain("INTERNAL_URL");
    // red-first-expect: expected [] to deeply equal
    expect(seen(fromList(pack(oas)))).toEqual([[PLACEHOLDER, undefined]]);
  });

  it("reads a name written with a JSON escape", () => {
    const oas = JSON.stringify(flow({ call: step({ url: "{{INTERNAL_URL}}" }) })).replace("{{INTERNAL", "\\u007b{INTERNAL");
    expect(oas).not.toContain("{{INTERNAL");
    // red-first-expect: expected [] to deeply equal
    expect(seen(fromList(pack(oas)))).toEqual([[PLACEHOLDER, undefined]]);
  });

  it.each([
    ["a sound flow with the base URL and a template input", pack(flow({ call: step({ data: { note: "{{ topic }}" }, inputs: [input("topic")] }) }))],
    ["an object in a payload that looks like a catch node", pack(flow({ call: step({ data: { component_type: "CatchExceptionNode", id: "cinatra_optional_x" } }) }))],
    ["the reserved word later in a name", pack(flow({ call: step({ id: "my_cinatra_optional_x" }) }))],
    ...[...READ_OR_NO_STEP, ...SUPPLIED_OR_NO_REVIEW].map(([name, oas]) => [name, pack(oas)]),
    ["inputs that are asked for, hidden, filled in by the platform or have a default", pack(asking([input("a"), input("b"), input("cinatra_run_id"), input("agent_run_id"), input("c", { default: "" }), input("d", { default: null })], { required: ["a"], hidden: ["b"] }))],
    ["a visible input of a flow inside the flow", pack(flow({ inner: { component_type: "FlowNode", id: "inner", subflow: asking([input("brief")], {}) } }))],
    ["a package of another kind", pack(flow({ call: step({ url: "{{INTERNAL_URL}}" }) }), { kind: "skill" })],
    ["a document at another path", pack(flow({ call: step({ url: "{{INTERNAL_URL}}" }) }), { rel: "cinatra/other.json" })],
    ["a document that does not parse", pack("{ \"a\": ")],
    ["a document that is a list", pack("[\"{{INTERNAL_URL}}\"]")],
  ])("nothing for %s", (_, files) => {
    expect(fromList(files)).toEqual([]);
    expect(fromGate(files)).toEqual([]);
  });

  it.each([...READ_OR_NO_STEP, ...SUPPLIED_OR_NO_REVIEW])("the installation is silent too for %s", (_, oas) => {
    expect(scanOasForInstallFindings(oas).filter((f) => f.code in CODES)).toEqual([]);
  });

  it("says what the run does with the step, and whose declaration would answer when another step carries its id", () => {
    const detail = (oas) => fromList(pack(oas)).map((f) => f.detail).join("\n");
    const inPlace = { nodes: [{ $component_ref: "call" }, model()] };
    expect(detail(flow({}, inPlace))).toContain("Its calls are refused at run time (step_tool_step_unknown).");
    expect(detail(flow({ call: model() }, inPlace))).toContain(`Its id is also carried by the step at ${REFS}.call`);
  });
});

// The rules on model steps that only the roads on which an agent is written refuse by (cinatra#7021).
const NO_MODEL = "flow.model-step-without-model";
const NO_BOXES = "flow.model-step-without-toolboxes";
const TOOLS = "flow.step-tools-invalid";
const WRITTEN = { "OAS-RUNTIME-006": NO_MODEL, "OAS-RUNTIME-007": NO_BOXES, "OAS-RUNTIME-015": TOOLS };
/** The flow with this `metadata.cinatra` beside the name and the type. */
const stating = (cinatra, components, more = {}) => flow(components, { metadata: { cinatra: { packageName: NAME, type: "leaf", ...cinatra } }, ...more });
const LLM = { llm: { preferredProvider: "made-up" } };
const BOXES = { toolboxes: ["web_search"] };
const tools = (value) => ({ metadata: { cinatra: { tools: value } } });
/** A name that throws when it is written as text. */
const ODD = { toString: 1 };

const WRITTEN_CASES = [
  ["a model step without the model that the flow states", stating(LLM, { call: model() }), [[NO_MODEL, `${REFS}.call`]]],
  ["a model written as a text", stating(LLM, { call: model({ data: { cinatra_llm: "made-up" } }) }), [[NO_MODEL, `${REFS}.call`]]],
  ["a model step without the toolboxes that the flow states", stating(BOXES, { call: model() }), [[NO_BOXES, `${REFS}.call`]]],
  ["a model step without both, in a flow inside the flow", stating({ ...LLM, ...BOXES }, { inner: { component_type: "FlowNode", id: "inner", subflow: { component_type: "Flow", id: "sub", nodes: [{ $component_ref: "deep" }], $referenced_components: { deep: model() } } } }), [[NO_MODEL, `${REFS}.inner.subflow.$referenced_components.deep`], [NO_BOXES, `${REFS}.inner.subflow.$referenced_components.deep`]]],
  ["a tool list that is a text", flow({ call: model(tools("web_search")) }), [[TOOLS, `${REFS}.call`]]],
  ["a tool list on a step that calls no model", flow({ call: step(tools(["web_search"])) }), [[TOOLS, `${REFS}.call`]]],
  ["a tool list on a step written in place that calls no model", flow({}, { nodes: [{ $component_ref: "start" }, step(tools(["web_search"])), { $component_ref: "end" }] }), [[TOOLS, "$.nodes[1]"]]],
  ["a tool list on a step written in place in a flow inside the flow", flow({ inner: { component_type: "FlowNode", id: "inner", subflow: { component_type: "Flow", id: "sub", nodes: [step(tools(["web_search"]))] } } }), [[TOOLS, `${REFS}.inner.subflow.nodes[0]`]]],
  ["a tool list on an agent written in place in its step", flow({ ask: { component_type: "AgentNode", id: "ask", agent: { component_type: "Agent", id: "helper", ...tools(["web_search"]) } } }), [[TOOLS, `${REFS}.ask.agent`]]],
  ["a tool list on a step in place in one of the flows that run side by side", flow({ both: { component_type: "ExtendedParallelFlowNode", id: "both", flows: [{ component_type: "Flow", id: "side", nodes: [step(tools(["web_search"]))] }] } }), [[TOOLS, `${REFS}.both.flows[0].nodes[0]`]]],
  ["a tool list on a step in place in the flow of a context provider", flow({ inner: { component_type: "FlowNode", id: "inner", subflow: { component_type: "ExtendedFlow", id: "sub", nodes: [], context_providers: [{ component_type: "PluginFlowContextProvider", id: "given", flow: { component_type: "Flow", id: "side", nodes: [step(tools(["web_search"]))] } }] } } }), [[TOOLS, `${REFS}.inner.subflow.context_providers[0].flow.nodes[0]`]]],
  ["two model steps with one id, one with a tool list", flow({ call: model(tools(["web_search"])), other: model() }), [[TOOLS, `${REFS}.call`]]],
  ["steps whose name is no text", stating({ ...LLM, ...BOXES }, { call: model({ id: undefined, name: ODD, ...tools("web_search") }), other: step({ id: undefined, name: ODD, ...tools([]) }) }), [[NO_MODEL, `${REFS}.call`], [NO_BOXES, `${REFS}.call`], [TOOLS, `${REFS}.call`], [TOOLS, `${REFS}.other`]]],
];
const WRITTEN_WELL = [
  ["a model step with the model and the toolboxes that the flow states", stating({ ...LLM, ...BOXES }, { call: model({ data: { cinatra_llm: { preferredProvider: "made-up" }, toolbox_ids: ["web_search"] } }) })],
  ["a model step of a flow that states no model and no toolbox", stating({ toolboxes: [] }, { call: model() })],
  ["a step that calls another address", stating({ ...LLM, ...BOXES }, { call: step() })],
  ["tool lists of two model steps with their own ids, one empty", flow({ call: model(tools(["web_search", "seed"])), other: model({ id: "read", ...tools([]) }) })],
  ["a step written in place without a tool list", flow({}, { nodes: [{ $component_ref: "start" }, step(), { $component_ref: "end" }] })],
  ["an object in a payload that looks like a step with a tool list", flow({ call: step({ data: { held: step(tools("web_search")) } }) })],
];
const ofWritten = (findings) => findings.filter((f) => Object.values(WRITTEN).includes(f.rule));

describe("what is refused only where an agent is written is a warning of the check", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(WRITTEN_CASES)("%s", (_, oas, expected) => {
    const listed = ofWritten(fromList(pack(oas)));
    expect(seen(listed)).toEqual(expected);
    for (const f of listed) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
    expect(ofWritten(fromGate(pack(oas)))).toEqual(listed);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(WRITTEN_CASES)("the roads on which an agent is written refuse the same, and an installation does not: %s", (_, oas, expected) => {
    const said = ofWritten(fromList(pack(oas)));
    expect(seen(said)).toEqual(expected);
    const refused = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code in WRITTEN);
    expect(said.map((f) => [f.rule, f.detail])).toEqual(
      refused.map((f) => [WRITTEN[f.code], `The application refuses this flow when an agent is written or changed there (${f.code}): ${f.message}`]),
    );
    expect(refused.every((f) => f.severity === "blocker")).toBe(true);
    expect(scanOasForInstallFindings(oas).filter((f) => f.code in WRITTEN)).toEqual([]);
  });

  it.each(WRITTEN_WELL)("nothing for %s", (_, oas) => {
    expect(ofWritten(fromList(pack(oas)))).toEqual([]);
    expect(ofWritten(fromGate(pack(oas)))).toEqual([]);
  });

  it("leaves a model step written in place to the rule that no run reads it, and judges it once it is moved", () => {
    const faulty = model(tools("web_search"));
    const inPlace = stating({ ...LLM, ...BOXES }, {}, { nodes: [{ $component_ref: "start" }, faulty, { $component_ref: "end" }] });
    expect(seen(fromList(pack(inPlace)))).toEqual([[MODEL, "$.nodes[1]"]]);
    const moved = stating({ ...LLM, ...BOXES }, { write: faulty }, { nodes: [{ $component_ref: "start" }, { $component_ref: "write" }, { $component_ref: "end" }] });
    // red-first-expect: expected [] to deeply equal
    expect(seen(fromList(pack(moved)))).toEqual([[NO_MODEL, `${REFS}.write`], [NO_BOXES, `${REFS}.write`], [TOOLS, `${REFS}.write`]]);
  });

  it("nothing for a package of another kind", () => {
    expect(fromList(pack(WRITTEN_CASES[0][1], { kind: "skill" }))).toEqual([]);
  });

  it("names a step without a usable id or name as unknown", () => {
    const [found] = ofWritten(fromList(pack(stating(LLM, { call: model({ id: undefined, name: ODD }) }))));
    // red-first-expect: Cannot read properties of undefined
    expect(found.detail).toContain(`ApiNode "<unknown>" at ${REFS}.call`);
  });
});

// The rules on what the flow service does not load or run (cinatra#7021), OAS-RUNTIME-001 to 005.
const INPUTS = "flow.step-inputs-not-as-used";
const CONDITION = "flow.placeholder-condition-form";
const NUMBER = "flow.number-default-whole";
const RUN = "flow.run-id-not-supplied";
const OUTPUT = "flow.output-without-source";
const LOADED = { "OAS-RUNTIME-001": INPUTS, "OAS-RUNTIME-002": CONDITION, "OAS-RUNTIME-003": NUMBER, "OAS-RUNTIME-004": RUN, "OAS-RUNTIME-005": OUTPUT };
const edge = (from, output, to, title) => ({ component_type: "DataFlowEdge", name: `${from}.${output} to ${to}.${title}`, source_node: { $component_ref: from }, source_output: output, destination_node: { $component_ref: to }, destination_input: title });
const RUN_EDGE = edge("start", "cinatra_run_id", "call", "agent_run_id");
const FILLED_BY_PLATFORM = [input("cinatra_run_id")];
/** A flow whose call sends a note and the run, and whose end gives the answer on; a test changes one part. */
const sending = ({ call = {}, inputs = FILLED_BY_PLATFORM, start = inputs, end = [input("answer")], edges = [RUN_EDGE, edge("call", "body", "end", "answer")], components = {}, more = {} } = {}) =>
  flow({
    start: { component_type: "StartNode", id: "start", name: "start", inputs: start },
    call: step({ data: { run: "{{ agent_run_id }}" }, inputs: [input("agent_run_id")], outputs: [input("body")], ...call }),
    end: { component_type: "EndNode", id: "end", name: "end", outputs: end },
    ...components,
  }, { inputs, data_flow_connections: edges, ...more });
/** The flow with these further steps, which it lists in its nodes. */
const withSteps = (components, change = {}) =>
  sending({ ...change, components, more: { nodes: ["start", "call", "end", ...Object.keys(components)].map((name) => ({ $component_ref: name })), ...change.more } });
/** The flow whose answer comes from this output of a step `ask` of this form. */
const answering = (node, output) => withSteps({ ask: { id: "ask", name: "ask", ...node } }, { edges: [RUN_EDGE, edge("ask", output, "end", "answer")] });
const inside = (subflow) => ({ inner: { component_type: "FlowNode", id: "inner", subflow: { ...subflow, id: "sub" } } });
const at = (key, id = "made-up-agent") => `$referenced_components.${key} (Flow "${id}")`;
const NOTE = "{{ note ? note : 'none' }}";

const LOAD_CASES = [
  ["a placeholder that the step does not declare", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note }}" } } }), [[INPUTS, at("call")]]],
  ["an input of a step that no placeholder uses", sending({ call: { inputs: [input("agent_run_id"), input("note")] } }), [[INPUTS, at("call")]]],
  ["an input that only a longer expression uses", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note | tojson }}" }, inputs: [input("agent_run_id"), input("note")] } }), [[INPUTS, at("call")]]],
  ["a condition in the form of another language", sending({ call: { data: { run: "{{ agent_run_id }}", note: NOTE } } }), [[CONDITION, `${REFS}.call.data.note`]]],
  ["such a condition after a placeholder in the same text", sending({ more: { description: `{{ a }} and {{{{ b }} and ${NOTE}` } }), [[CONDITION, "$.description"]]],
  ["a number with a whole default", sending({ inputs: [...FILLED_BY_PLATFORM, input("share", { type: "number", default: 1 })], start: FILLED_BY_PLATFORM }), [[NUMBER, "$.inputs[1]"]]],
  ["a run id that the step does not declare", sending({ call: { inputs: [] } }), [[INPUTS, at("call")], [RUN, at("call")]]],
  ["a condition with an empty object", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ ready ? {} : fallback }}" } } }), [[CONDITION, `${REFS}.call.data.note`]]],
  ["a condition with objects in objects", sending({ more: { description: "{{ ready ? { 'a': { 'b': 1 }} : {}}}" } }), [[CONDITION, "$.description"]]],
  ["a condition on an object, after a sound placeholder with one", sending({ more: { description: "{{ {'a': 1} | tojson }} {{ {'a': 1}.a ? b : c }}" } }), [[CONDITION, "$.description"]]],
  ["a condition with a brace in a text of another language", sending({ more: { description: "{{ ready ? `}}` : fallback }}" } }), [[CONDITION, "$.description"]]],
  ["a condition with a quoted brace", sending({ more: { description: `{{ ready ? "}}" : '\\'}' }}` } }), [[CONDITION, "$.description"]]],
  ["a condition with an object and a quote sign without a partner", sending({ more: { description: "{{ ready ? {} : user's }}" } }), [[CONDITION, "$.description"]]],
  ["a run id without an edge", sending({ edges: [edge("call", "body", "end", "answer")] }), [[RUN, at("call")]]],
  ["a run id that the start step does not take", sending({ start: [] }), [[RUN, at("call")]]],
  ["an output of the end step without a source", sending({ edges: [RUN_EDGE] }), [[OUTPUT, at("end")]]],
  ["an output from an output that the step does not declare", sending({ edges: [RUN_EDGE, edge("call", "text", "end", "answer")] }), [[OUTPUT, at("end")]]],
  ["an output from a step that declares an empty list of outputs", sending({ call: { outputs: [] } }), [[OUTPUT, at("end")]]],
  ["an output from another output than the one a call has by default", sending({ call: { outputs: undefined } }), [[OUTPUT, at("end")]]],
  ["an output from an input that the start step does not take", sending({ edges: [RUN_EDGE, edge("start", "answer", "end", "answer")] }), [[OUTPUT, at("end")]]],
  ["an output from a step that is not there", sending({ edges: [RUN_EDGE, edge("constructor", "body", "end", "answer")] }), [[OUTPUT, at("end")]]],
  ["an output with a sound edge and one from nowhere", sending({ edges: [RUN_EDGE, edge("call", "body", "end", "answer"), edge("call", "text", "end", "answer")] }), [[OUTPUT, at("end")]]],
  ["an output that is an input of the flow, with an edge from nowhere", sending({ end: [input("cinatra_run_id")], edges: [RUN_EDGE, edge("call", "text", "end", "cinatra_run_id")] }), [[OUTPUT, at("end")]]],
  ["all five", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note }}" } }, edges: [], more: { description: NOTE, outputs: [input("share", { type: "number", default: 0 })] } }), [[CONDITION, "$.description"], [NUMBER, "$.outputs[0]"], [INPUTS, at("call")], [RUN, at("call")], [OUTPUT, at("end")]]],
  ["all three", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note }}" } }, more: { description: NOTE, outputs: [input("share", { type: "number", default: 0 })] } }), [[CONDITION, "$.description"], [NUMBER, "$.outputs[0]"], [INPUTS, at("call")]]],
  ["a fault in a flow inside the flow", sending({ components: inside(sending({ call: { inputs: [] } })) }), [[INPUTS, at("call", "sub")], [RUN, at("call", "sub")]]],
  ["a flow whose id and name are no text", sending({ call: { inputs: [] }, more: { id: 1, name: ODD } }), [[INPUTS, at("call", "<unknown>")], [RUN, at("call", "<unknown>")]]],
];
const LOADS_WELL = [
  ["a flow that sends the run and gives an answer", sending()],
  ["a step that declares no inputs", sending({ call: { inputs: undefined } })],
  ["an input used in a longer expression, with the comment that names it", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note | tojson }}{# pyagentspec-input-hint: {{ note }} #}" }, inputs: [input("agent_run_id"), input("note")] } })],
  ["a condition in the form of a template", sending({ more: { description: "{{ note if note else 'none' }} {{ a ? b }} { c ? d : e }" } })],
  ["a number with a fraction and a whole number", sending({ more: { outputs: [input("share", { type: "number", default: 0.5 }), input("count", { type: "integer", default: 1 })] } })],
  ["conditions of a template with objects and quoted signs", sending({ more: { description: `{{ {} if ready else {'a': {'b': 1}} }} {{ "? {} :" if {} else '}}' }} is it so? yes: {{ {'a': "?"}.a }}` } })],
  ["a placeholder with a condition that never ends", sending({ more: { description: "{{ ready ? {} : fallback }" } })],
  ["a run id with a default and no edge", sending({ call: { inputs: [input("agent_run_id", { default: "" })] }, edges: [edge("call", "body", "end", "answer")] })],
  ["the output that a call has by default", sending({ call: { outputs: undefined }, edges: [RUN_EDGE, edge("call", "response", "end", "answer")] })],
  ["an output from an input of the start step", sending({ edges: [RUN_EDGE, edge("start", "cinatra_run_id", "end", "answer")] })],
  ["an output from an output that the start step declares without inputs", sending({ components: { start: { component_type: "StartNode", id: "start", name: "start", outputs: [input("cinatra_run_id"), input("other")] } }, edges: [RUN_EDGE, edge("start", "other", "end", "answer")] })],
  ["a flow without inputs, which has those of its start step", sending({ end: [input("answer"), input("cinatra_run_id")], more: { inputs: undefined } })],
  ["a flow inside the flow without inputs", sending({ components: inside(sending({ more: { inputs: null } })) })],
  ["an output from a step that has its outputs from the flow it holds", withSteps(inside(sending()), { edges: [RUN_EDGE, edge("inner", "answer", "end", "answer")] })],
  ["an output in a flow inside the flow from a step of the flow around it", sending({ components: { ...inside(sending({ edges: [RUN_EDGE, edge("outer", "text", "end", "answer")], more: { nodes: ["start", "call", "outer", "end"].map((name) => ({ $component_ref: name })) } })), outer: step({ id: "outer", outputs: [input("text")] }) } })],
  ["an output from a step written in place", sending({ edges: [RUN_EDGE, { ...edge("call", "text", "end", "answer"), source_node: step({ outputs: [input("text")] }) }] })],
  ["an output that is an input of the flow", sending({ end: [input("cinatra_run_id")] })],
  ["parts of another type than expected", sending({ call: { inputs: [null, 1, "a", { title: 1 }, input("agent_run_id")] }, edges: [null, 1, { component_type: "DataFlowEdge", source_node: 1 }, RUN_EDGE], end: [null, 1, { title: ODD }], components: { odd: null, text: "a", list: [] } })],
];
const ofLoaded = (findings) => findings.filter((f) => Object.values(LOADED).includes(f.rule));

/** What each type of step has as its outputs: the form of the step, one that it has, and names that it has not. */
const OUTPUTS_OF_STEPS = [
  ["a start step without outputs has its inputs", { component_type: "StartNode", inputs: [input("topic")] }, "topic", ["answer"]],
  ["a start step with outputs and no inputs has these", { component_type: "StartNode", outputs: [input("tone")] }, "tone", ["topic"]],
  ["a start step has no output that is not an input too", { component_type: "StartNode", inputs: [input("topic")], outputs: [input("topic"), input("tone")] }, "topic", ["tone"]],
  ["a call without outputs has one", { component_type: "ApiNode" }, "response", ["body"]],
  ["a call whose outputs are null has the same one", { component_type: "ApiNode", outputs: null }, "response", ["body"]],
  ["a call with an empty list has none", { component_type: "ApiNode", outputs: [] }, null, ["response"]],
  ["a model step without outputs has one", { component_type: "LlmNode" }, "generated_text", ["output"]],
  ["a model step with an empty list has none", { component_type: "LlmNode", outputs: [] }, null, ["generated_text"]],
  ["an input step without inputs", { component_type: "InputMessageNode" }, "user_input", ["user_provided_input"]],
  ["an input step with an empty list of inputs", { component_type: "InputMessageNode", inputs: [] }, "user_input", ["user_provided_input"]],
  ["an input step with inputs, which the loader changes", { component_type: "InputMessageNode", inputs: [input("body")] }, "user_provided_input", ["user_input"]],
  ["an input step with inputs and its own message, which the loader leaves", { component_type: "InputMessageNode", inputs: [input("body")], message_template: "Well?" }, "user_input", ["user_provided_input"]],
  ...[[], {}, "", 0, false, null].map((message_template) => [`an input step with inputs and the message ${JSON.stringify(message_template)}, which the loader changes`, { component_type: "InputMessageNode", inputs: [input("body")], message_template }, "user_provided_input", ["user_input"]]),
  ["an input step with an input whose name is no plain word, which the loader leaves", { component_type: "InputMessageNode", inputs: [input("the body")] }, "user_input", ["user_provided_input"]],
  ["an input step with one input twice, which the loader leaves", { component_type: "InputMessageNode", inputs: [input("body"), input("body")] }, "user_input", ["user_provided_input"]],
  ["an input step with an input without a name, which the loader leaves", { component_type: "InputMessageNode", inputs: [input("body"), {}] }, "user_input", ["user_provided_input"]],
  ["an input step with an output has this one", { component_type: "InputMessageNode", inputs: [input("body")], outputs: [input("reply")] }, "reply", ["user_input", "user_provided_input"]],
  ["a message step has none", { component_type: "OutputMessageNode", message: "Done" }, null, ["message", "output_message"]],
  ["a branching step has none", { component_type: "BranchingNode", outputs: [] }, null, ["branch"]],
  ["a branching step without the list has none", { component_type: "BranchingNode" }, null, ["branch"]],
  ["a step of another type with outputs has these", { component_type: "PluginTemplateNode", outputs: [input("text")] }, "text", ["output"]],
  // Their outputs stand elsewhere, so each name is taken as good (a stated limit).
  ...["FlowNode", "AgentNode", "ToolNode", "MapNode", "ParallelMapNode", "ParallelFlowNode", "CatchExceptionNode", "PluginInputMessageNode", "PluginOutputMessageNode", "PluginTemplateNode"].map((type) => [`a ${type} without outputs does not say them`, { component_type: type }, "whatever", []]),
];

/** Edges whose source is not a step of the flow. */
const helper = sending();
const NO_STEP_OF_THE_FLOW = [
  ["a flow beside its step", withSteps({ inner: { component_type: "FlowNode", id: "inner", name: "inner", subflow: { $component_ref: "helper" } } }, { edges: [RUN_EDGE, edge("helper", "answer", "end", "answer")] }), '"helper" is not a step'],
  ["a flow that the nodes list too", withSteps({ helper: { ...helper, outputs: [input("answer")] } }, { edges: [RUN_EDGE, edge("helper", "answer", "end", "answer")] }), '"helper" is not a step'],
  ["an agent", withSteps({ helper: { component_type: "Agent", id: "helper", outputs: [input("answer")] } }, { edges: [RUN_EDGE, edge("helper", "answer", "end", "answer")] }), '"helper" is not a step'],
  ["a component without a type", withSteps({ helper: { id: "helper", outputs: [input("answer")] } }, { edges: [RUN_EDGE, edge("helper", "answer", "end", "answer")] }), '"helper" is not a step'],
  ["another end step", withSteps({ other: { component_type: "EndNode", id: "other", outputs: [input("answer", { default: "" })] } }, { edges: [RUN_EDGE, edge("other", "answer", "end", "answer")] }), '"other" is an end step, which gives no value to another step'],
  ["the end step itself", sending({ edges: [RUN_EDGE, edge("end", "answer", "end", "answer")] }), '"end" is an end step, which gives no value to another step'],
  ["a step that the flow does not list", sending({ components: { other: step({ id: "other", outputs: [input("answer")] }) }, edges: [RUN_EDGE, edge("other", "answer", "end", "answer")] }), 'the flow does not list "other" in its nodes[]'],
];
NO_STEP_OF_THE_FLOW[0][1].$referenced_components.helper = { ...helper, outputs: [input("answer")] };

/** Placeholders of a call; `true` when it uses agent_run_id. */
const PLACEHOLDER_TEXTS = [
  ["a line break before the name", { data: { run: "{{\n  agent_run_id }}" } }, true],
  ["a tab and a line break after the name", { data: { run: "{{ agent_run_id\t\r\n}}" } }, true],
  ["in a key", { data: { "{{ agent_run_id }}": 1 } }, true],
  ["in a list in an object of the query", { query_params: { a: [{ b: "{{agent_run_id}}" }] } }, true],
  ["in a header", { headers: { run: "{{\nagent_run_id}}" } }, true],
  ["in the url", { url: "{{CINATRA_BASE_URL}}/{{ agent_run_id }}" }, true],
  ["split over two texts", { data: { a: ["{{ ", " agent_run_id }}"] } }, false],
  ["a written backslash and n", { data: { run: "{{\\nagent_run_id}}" } }, false],
];

describe("what the flow service does not load or run is a warning of the check", () => {
  /** The findings of the check on this flow, once they are the same as what authoring refuses. */
  const both = (oas) => {
    const said = ofLoaded(fromList(pack(oas)));
    const refused = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code in LOADED);
    expect(said.map((f) => f.rule)).toEqual(refused.map((f) => LOADED[f.code]));
    return said;
  };

  it.each(PLACEHOLDER_TEXTS)("a placeholder that the step does not declare: %s", (_, call, uses) => {
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(sending({ call: { data: {}, inputs: [], ...call } })))).toEqual(uses ? [[INPUTS, at("call")], [RUN, at("call")]] : []);
    expect(seen(both(sending({ call: { data: {}, ...call } })))).toEqual(uses ? [] : [[INPUTS, at("call")]]);
  });

  it.each([
    ["with a line break", "{{\n note\n}}", "note"],
    ["in capitals with spaces, which is an input", "{{ NOTE }}", "NOTE"],
    ["with a letter outside ASCII", "{{ année }}", "année"],
  ])("a name of an input %s", (_, note, name) => {
    const data = { run: "{{ agent_run_id }}", note };
    expect(both(sending({ call: { data, inputs: [input("agent_run_id"), input(name)] } }))).toEqual([]);
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(sending({ call: { data } })))).toEqual([[INPUTS, at("call")]]);
  });

  const PYTHON_SPACE = [9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 0x85, 0xa0, 0x1680, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
  it("takes as space in a placeholder what Python takes, and nothing else", () => {
    const taken = [];
    for (let code = 0; code < 0x10000; code++) {
      // A third brace only moves the opening.
      if (code !== 123 && inferPlaceholderSet(`{{${String.fromCharCode(code)}note }}`).has("note")) taken.push(code);
    }
    // red-first-expect: to deeply equal
    expect(taken).toEqual(PYTHON_SPACE);
    expect(PYTHON_SPACE.every((code) => inferPlaceholderSet(`{{ note${String.fromCharCode(code)}}}`).has("note"))).toBe(true);
  });

  // Jinja takes a question mark in a quoted text, a comment and a raw block only.
  describe.each([["a value", (text) => ({ note: text })], ["a key", (text) => ({ [text]: 1 })]])("as %s", (_, holding) => {
    const read = (text) => seen(both(sending({ call: { data: { run: "{{ agent_run_id }}", ...holding(text) } } }))).map(([rule]) => rule);

    it.each(["'", '"'].flatMap((q) => [
      ["a quoted question mark and a slice", `{{ name.split(${q}?${q})[0][:20] }}`],
      ["a quoted question mark and a quoted colon", `{{ ${q}who? me: ${q} + name }}`],
      ["a quoted question mark after an escaped quote sign", `{{ ${q}\\${q}?${q} ~ name[1:] }}`],
      ["a quoted question mark and a slice before a placeholder that never ends", `{{ name.split(${q}?${q})[0][:20] }} {{ name`],
      ["a quoted opening in a statement", `{% if ${q}{{${q} in text %}{{ ${q}Missing value? Check: ${q} }}{% endif %}{{ text | trim }}`],
      ["a quoted end of a statement", `{% if {${q}%}{{${q}: {}} %}{{ ${q}who? me: ${q} }}{% endif %}`],
      ["a comment", `{# it${q}s {{ a ? b : c }} #}{{ name | trim }}`],
      ["a raw block", `{%- raw -%} it${q}s {{ a ? b : c }} {% endraw %}{{ name | trim }}`],
    ]))("nothing for %s: %s", (_, text) => {
      // red-first-expect: to deeply equal
      expect(read(text)).toEqual([]);
    });

    it.each(["'", '"'].flatMap((q) => [
      ["a quoted question mark alone", `{{ name.split(${q}?${q})[0] }}`],
      ["a quoted question mark and an object", `{{ {${q}a?${q}: name} | tojson }}`],
      ["a slice alone", `{{ name[:20] }} {{ name[${q}a${q}][1:] }}`],
    ]))("nothing for %s: %s", (_, text) => expect(read(text)).toEqual([]));

    it.each(["'", '"'].flatMap((q) => [
      ["beside a quoted question mark", `{{ name == ${q}?${q} ? name[:20] : other }}`],
      ["with quoted signs in its parts", `{{ name ? ${q}?${q} : ${q}:${q} }}`],
      ["after a valid placeholder with a quoted question mark", `{{ name.split(${q}?${q})[0][:20] }} {{ a ? b : c }}`],
      ["after a placeholder that never ends", `{{{{ - }} {{ a ? ${q}b${q} : c }}`],
      ["with a quote sign whose partner stands behind it", `{{ a ? b${q}s : c }} and d${q}s`],
      ["after a quoted opening in a statement", `{% if ${q}{{${q} in text %}{{ ready ? ${q}yes${q} : {} }}{% endif %}`],
      ["after a comment and a raw block", `{# it${q}s {{ #}{% raw %} ${q}{{ {% endraw %}{{ a ? {} : c }}`],
      ["in a text between backticks", `{{ \`Title: \${title ? title : ${q}${q}}\` }}`],
      ["with its parts between backticks", "{{ `a ? b` + `: c }}` }}"],
      ["after a comment that never ends", `{# {{ a ? b : c }}`],
      ["after a raw block that never ends", `{% raw %}{{ a ? b : c }}`],
    ]))("a condition %s: %s", (_, text) => expect(read(text)).toEqual([CONDITION]));
  });

  it("takes as space in the tags of a raw block what Python takes, and nothing else", () => {
    const passes = (text) => scanOasForRuntimeInvariantFindings(sending({ more: { description: text } })).length === 0;
    const block = (at, c) => {
      const space = [" ", " ", " ", " "].with(at, c);
      return `{%${space[0]}raw${space[1]}%}{{ a ? b : c }}{%${space[2]}endraw${space[3]}%}`;
    };
    const codes = [...PYTHON_SPACE, 0x200b, 0xfeff];
    // Each of the four places alone; the other three hold a plain space.
    const taken = [0, 1, 2, 3].map((at) => codes.filter((code) => passes(block(at, String.fromCharCode(code)))));
    // red-first-expect: to deeply equal
    expect(taken).toEqual([PYTHON_SPACE, PYTHON_SPACE, PYTHON_SPACE, PYTHON_SPACE]);
  });

  it.each(OUTPUTS_OF_STEPS)("the outputs of a step: %s", (_, node, has, hasNot) => {
    if (has !== null) expect(both(answering(node, has))).toEqual([]);
    // red-first-expect: expected [] to deeply equal
    for (const name of hasNot) expect(seen(both(answering(node, name)))).toEqual([[OUTPUT, at("end")]]);
  });

  it.each(NO_STEP_OF_THE_FLOW)("an output from what is no step of the flow: %s", (_, oas, why) => {
    const found = both(oas);
    // red-first-expect: expected [] to deeply equal
    expect(seen(found)).toEqual([[OUTPUT, at("end")]]);
    expect(found[0].detail).toContain(`but ${why}. `);
  });

  it.each(PLACEHOLDER_TEXTS)("a run id without an edge in a call without inputs: %s", (_, call, uses) => {
    const found = both(sending({ call: { data: {}, inputs: undefined, ...call }, edges: [edge("call", "body", "end", "answer")] }));
    // red-first-expect: expected [] to deeply equal
    expect(seen(found)).toEqual(uses ? [[RUN, at("call")]] : []);
  });

  it("a run id from a component that is no start step", () => {
    const oas = sending();
    oas.$referenced_components.start = { ...oas.$referenced_components.start, component_type: "InputMessageNode" };
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(oas))).toEqual([[RUN, at("call")]]);
  });

  it("judges a run id in each flow that lists the call, wherever the call stands", () => {
    const send = step({ id: "send", data: { run: "{{ agent_run_id }}" }, inputs: [input("agent_run_id")] });
    /** The call stands with the outer flow; the flow inside it lists it and has these edges. */
    const shared = (edges) =>
      sending({ components: { ...inside(sending({ edges: [RUN_EDGE, edge("call", "body", "end", "answer"), ...edges], more: { nodes: ["start", "send", "call", "end"].map((name) => ({ $component_ref: name })) } })), send } });
    expect(both(shared([edge("start", "cinatra_run_id", "send", "agent_run_id")]))).toEqual([]);
    expect(seen(both(shared([])))).toEqual([[RUN, at("send", "sub")]]);
    expect(seen(both(withSteps({ send })))).toEqual([[RUN, at("send")]]);
    expect(both(sending({ components: { send } }))).toEqual([]);
  });

  it.each([
    ["with an output of that name", { inputs: FILLED_BY_PLATFORM, outputs: FILLED_BY_PLATFORM }, true],
    ["with the output only", { outputs: FILLED_BY_PLATFORM }, true],
    ["with an empty list of outputs", { inputs: FILLED_BY_PLATFORM, outputs: [] }, false],
    ["with another output", { inputs: FILLED_BY_PLATFORM, outputs: [input("other")] }, false],
    ["with an empty list of inputs", { inputs: [], outputs: FILLED_BY_PLATFORM }, false],
    ["with an output that is no input", { inputs: [input("topic")], outputs: [input("topic"), ...FILLED_BY_PLATFORM] }, false],
  ])("a run id and an output without an edge from a start step %s", (_, form, given) => {
    const start = { component_type: "StartNode", id: "start", name: "start", ...form };
    // red-first-expect: to deeply equal
    expect(seen(both(sending({ components: { start } })))).toEqual(given ? [] : [[RUN, at("call")]]);
    expect(seen(both(sending({ components: { start }, call: { data: {}, inputs: [] }, end: FILLED_BY_PLATFORM, edges: [] })))).toEqual(given ? [] : [[OUTPUT, at("end")]]);
  });

  it("a start step that the flow does not list, and one that stands with the flow around it", () => {
    const nodes = ["call", "end"].map((name) => ({ $component_ref: name }));
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(sending({ more: { nodes } })))).toEqual([[RUN, at("call")]]);
    const sub = sending({ more: { start_node: { $component_ref: "begin" }, nodes: [{ $component_ref: "begin" }, ...nodes] }, edges: [edge("begin", "cinatra_run_id", "call", "agent_run_id"), edge("call", "body", "end", "answer")] });
    expect(both(sending({ components: { ...inside(sub), begin: { component_type: "StartNode", id: "begin", name: "begin", inputs: FILLED_BY_PLATFORM } } }))).toEqual([]);
  });

  it("reads a step that is named by its bare id, as the compile does", () => {
    const bare = (oas) => ({
      ...oas,
      start_node: "start",
      nodes: ["start", "call", "end"],
      data_flow_connections: oas.data_flow_connections.map((e) => ({ ...e, source_node: e.source_node.$component_ref, destination_node: e.destination_node.$component_ref })),
    });
    expect(both(bare(sending()))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(seen(both(bare(sending({ edges: [edge("call", "body", "end", "answer")] }))))).toEqual([[RUN, at("call")]]);
    expect(seen(both(bare(sending({ edges: [RUN_EDGE, edge("call", "text", "end", "answer")] }))))).toEqual([[OUTPUT, at("end")]]);
  });

  it("an end step needs a source for each input and each output, whichever it declares", () => {
    const end = (more) => ({ end: { component_type: "EndNode", id: "end", name: "end", inputs: [input("answer")], ...more } });
    const edges = [RUN_EDGE, edge("call", "text", "end", "answer")];
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(sending({ components: end({}), edges })))).toEqual([[OUTPUT, at("end")]]);
    expect(seen(both(sending({ components: end({ outputs: null }), edges })))).toEqual([[OUTPUT, at("end")]]);
    expect(both(sending({ components: end({}) }))).toEqual([]);
    expect(seen(both(sending({ components: end({ outputs: [] }), edges: [RUN_EDGE] })))).toEqual([[OUTPUT, at("end")]]);
    expect(seen(both(sending({ components: end({ inputs: [], outputs: [input("answer")] }), edges })))).toEqual([[OUTPUT, at("end")]]);
  });

  it("reads the data edges that stand in the components, of the flow or of one around it", () => {
    const names = ["run", "give"].map((name) => ({ $component_ref: name }));
    const edges = (run, output) => ({ run: edge("start", run, "call", "agent_run_id"), give: edge("call", output, "end", "answer") });
    const own = (run, output) => sending({ edges: names, components: edges(run, output) });
    const around = (run, output) => sending({ components: { ...inside(sending({ edges: names })), ...edges(run, output) } });
    // red-first-expect: to deeply equal
    expect(both(own("cinatra_run_id", "body"))).toEqual([]);
    expect(both(around("cinatra_run_id", "body"))).toEqual([]);
    expect(seen(both(own("typo", "text")))).toEqual([[RUN, at("call")], [OUTPUT, at("end")]]);
    expect(seen(both(around("typo", "text")))).toEqual([[RUN, at("call", "sub")], [OUTPUT, at("end", "sub")]]);
    expect(seen(both(sending({ edges: ["run", "gone", { $component_ref: "call" }], components: edges("cinatra_run_id", "body") })))).toEqual([[OUTPUT, at("end")]]);
  });

  it("reads the end step that the flow lists, not an unused one before it", () => {
    const oas = sending();
    const { start, call, end } = oas.$referenced_components;
    oas.$referenced_components = { old: { component_type: "EndNode", id: "old", name: "old", outputs: [input("gone")] }, start, call, end };
    // red-first-expect: to deeply equal
    expect(both(oas)).toEqual([]);
    oas.data_flow_connections = [RUN_EDGE];
    expect(seen(both(oas))).toEqual([[OUTPUT, at("end")]]);
  });

  it.each([
    ["an input", {}],
    ["an input with a default", { default: "" }],
  ])("each edge into the run id must give the run: %s", (_, more) => {
    const inputs = [...FILLED_BY_PLATFORM, input("topic")];
    const oas = (...edges) => sending({ inputs, call: { inputs: [input("agent_run_id", more)] }, edges: [...edges, edge("call", "body", "end", "answer")] });
    for (const wrong of [edge("start", "topic", "call", "agent_run_id"), edge("start", "typo", "call", "agent_run_id"), edge("gone", "body", "call", "agent_run_id"), edge("call", "body", "call", "agent_run_id")]) {
      // red-first-expect: expected [] to deeply equal
      for (const edges of [[wrong], [RUN_EDGE, wrong], [wrong, RUN_EDGE]]) expect(seen(both(oas(...edges)))).toEqual([[RUN, at("call")]]);
    }
    expect(both(oas(RUN_EDGE, RUN_EDGE))).toEqual([]);
  });

  it("an output with a default needs no edge, and an edge from nowhere into it is still named", () => {
    const end = [input("answer", { default: "" })];
    // red-first-expect: to deeply equal
    expect(both(sending({ end, edges: [RUN_EDGE] }))).toEqual([]);
    expect(seen(both(sending({ end, edges: [RUN_EDGE, edge("call", "text", "end", "answer")] })))).toEqual([[OUTPUT, at("end")]]);
  });

  it("reads the first end step in the order of the nodes, also one that stands with the flow around it", () => {
    const names = (...list) => list.map((name) => ({ $component_ref: name }));
    const endStep = (id, title) => ({ component_type: "EndNode", id, name: id, outputs: [input(title)] });
    const two = sending({ edges: [RUN_EDGE, edge("call", "body", "alternate", "note")], more: { nodes: names("start", "call", "primary", "alternate") } });
    const { start, call } = two.$referenced_components;
    two.$referenced_components = { alternate: endStep("alternate", "note"), start, call, primary: endStep("primary", "answer") };
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(two))).toEqual([[OUTPUT, at("primary")]]);
    const sub = (output) => {
      const held = sending({ edges: [RUN_EDGE, edge("call", output, "finish", "answer")], more: { nodes: names("start", "call", "finish") } });
      delete held.$referenced_components.end;
      return sending({ components: { ...inside(held), finish: endStep("finish", "answer") } });
    };
    expect(seen(both(sub("text")))).toEqual([[OUTPUT, at("finish", "sub")]]);
    expect(both(sub("body"))).toEqual([]);
  });

  it("a condition of another language in a key", () => {
    // red-first-expect: expected [] to deeply equal
    expect(seen(both(sending({ call: { data: { run: "{{ agent_run_id }}", [NOTE]: 1 } } })))).toEqual([[CONDITION, `${REFS}.call.data.${NOTE}`]]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(LOAD_CASES)("%s", (_, oas, expected) => {
    const listed = ofLoaded(fromList(pack(oas)));
    expect(seen(listed)).toEqual(expected);
    for (const f of listed) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
    expect(ofLoaded(fromGate(pack(oas)))).toEqual(listed);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(LOAD_CASES)("the validation of a written agent refuses the same, and the scan of an installation does not: %s", (_, oas, expected) => {
    const said = ofLoaded(fromList(pack(oas)));
    expect(seen(said)).toEqual(expected);
    const refused = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code in LOADED);
    expect(said.map((f) => [f.rule, f.detail])).toEqual(
      refused.map((f) => [LOADED[f.code], `The application refuses this flow when an agent is written or changed there (${f.code}): ${f.message}`]),
    );
    expect(refused.every((f) => f.severity === "blocker")).toBe(true);
    expect(validateOasAgentJson(oas)).toEqual(expect.arrayContaining(refused.map((f) => `${f.code} at ${f.location}: ${f.message}`)));
    expect(scanOasForInstallFindings(oas).filter((f) => f.code in LOADED)).toEqual([]);
  });

  it.each(LOADS_WELL)("nothing for %s", (_, oas) => {
    expect(ofLoaded(fromList(pack(oas)))).toEqual([]);
    expect(ofLoaded(fromGate(pack(oas)))).toEqual([]);
    expect(scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code in LOADED)).toEqual([]);
  });

  it("nothing for a package of another kind", () => {
    expect(ofLoaded(fromList(pack(LOAD_CASES[0][1], { kind: "skill" })))).toEqual([]);
  });

  it("reads a long text with many openings to its end", () => {
    const text = `${"{{".repeat(1_000_000)}}}${NOTE}`;
    const [found, ...more] = ofLoaded(fromList(pack(sending({ more: { description: text } }))));
    // red-first-expect: expected [ undefined, [] ] to deeply equal
    expect([found?.rule, more]).toEqual([CONDITION, []]);
  }, 20_000);

  it.each([
    ["openings that never end", "{{".repeat(1_000_000)],
    ["quote signs without a partner", `{{ ${"\\'".repeat(1_000_000)}`],
    ["backticks without a partner", `{{ ${"\\`".repeat(1_000_000)}`],
    ["many short placeholders", "{{ {} }}".repeat(200_000)],
    ["statements that never end", "{% raw ".repeat(400_000)],
    ["raw blocks that never end", "{% raw %}{% endraw".repeat(200_000)],
  ])("reads a long text with braces or quotes in a short time: %s", (_, long) => {
    const began = performance.now();
    expect(ofLoaded(fromList(pack(sending({ more: { description: long } }))))).toEqual([]);
    expect(performance.now() - began).toBeLessThan(10_000);
  }, 60_000);

  it("reads many outputs of one name with many edges in a short time", () => {
    const many = Array.from({ length: 40_000 });
    const began = performance.now();
    expect(ofLoaded(fromList(pack(sending({ end: many.map(() => input("answer")), edges: [RUN_EDGE, ...many.map(() => edge("call", "body", "end", "answer"))] }))))).toEqual([]);
    expect(performance.now() - began).toBeLessThan(10_000);
  }, 60_000);

  const FIRST = { component_type: "StartNode", id: "first", inputs: [] };
  /** Many flows inside one flow that end with a step of the flow around them, and start with one too unless `own` says otherwise. */
  const sharing = (count, form, own = () => ({})) => {
    const names = Array.from({ length: count }, (_, i) => input(`t${i}`, form.value));
    const held = { component_type: "Flow", start_node: { $component_ref: "first" }, nodes: ["first", "last"].map((name) => ({ $component_ref: name })) };
    const flows = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, { ...held, id: `f${i}`, ...own(i) }]));
    return { component_type: "Flow", id: "root", nodes: [], inputs: [], $referenced_components: { first: { ...FIRST, inputs: form.given ? names : [] }, last: { component_type: "EndNode", id: "last", outputs: names }, ...form.more, ...flows } };
  };
  it.each([
    ["without a source", {}, 1],
    ["with a default", { value: { default: "" } }, 0],
    ["given by a shared start step", { given: true }, 0],
    ["without a source, each flow with its own start step", {}, 1, () => ({ $referenced_components: { first: { ...FIRST } } })],
    ["without a source, each flow with another start step of the flow around", { more: Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`s${i}`, { ...FIRST, id: `s${i}` }])) }, 1, (i) => ({ start_node: `s${i}`, nodes: [`s${i}`, "last"] })],
    ["without a source, each flow with inputs of its own", {}, 1, () => ({ inputs: [input("t0")] })],
  ])("many flows that share an end step with many outputs are read in a short time: %s", (_, form, each, own) => {
    const document = sharing(12_000, form, own);
    const began = performance.now();
    const found = [...iterFlowComponents(document)].slice(1).flatMap((one) => [...scanAgentRunIdPropagation(one), ...scanEndNodeOutputSources(one)]);
    expect(performance.now() - began).toBeLessThan(10_000);
    expect(found.length).toBe(12_000 * each);
  }, 60_000);

  it("names the first output without a source of an end step that stands with a flow around", () => {
    const [found, ...more] = [...iterFlowComponents(sharing(2, {}))].slice(1).flatMap(scanEndNodeOutputSources);
    expect([found.location, more.map((f) => f.location)]).toEqual([at("last", "f0"), [at("last", "f1")]]);
    expect(found.message).toContain('declares output "t0" but');
  });

  it("says what is wrong with an edge that names no output", () => {
    const detail = (from) => ofLoaded(fromList(pack(sending({ edges: [RUN_EDGE, edge(from, "text", "end", "answer")] })))).map((f) => f.detail).join("\n");
    // red-first-expect: expected '' to contain
    expect(detail("call")).toContain('sources it from output "text" of "call", but "call" has no output of that name.');
    expect(detail("gone")).toContain('but the flow has no component "gone".');
  });

  it.each([
    ["the name of a call", (name) => { const oas = sending({ call: { inputs: undefined }, edges: [], end: [] }); const { call, ...rest } = oas.$referenced_components; return { ...oas, nodes: [name], $referenced_components: { ...rest, [name]: call } }; }, "OAS-RUNTIME-004"],
    ["the names in the start step", (name) => sending({ start: [input(name)], end: [] }), "OAS-RUNTIME-004"],
    ["the name of an output without a source", (name) => sending({ end: [input(name)] }), "OAS-RUNTIME-005"],
    ["the source of an output", (name) => sending({ edges: [RUN_EDGE, edge("call", name, "end", "answer")] }), "OAS-RUNTIME-005"],
    ["the step of a source", (name) => sending({ edges: [RUN_EDGE, edge(name, "text", "end", "answer")] }), "OAS-RUNTIME-005"],
    ["a condition", (name) => sending({ more: { description: `{{ a ? "${name}" : b }}` } }), "OAS-RUNTIME-002"],
  ])("a finding names a very long text in part: %s", (_, made, code) => {
    const found = scanOasForRuntimeInvariantFindings(made("x".repeat(50_000))).filter((f) => f.code === code);
    // red-first-expect: to be
    expect(found.length).toBeGreaterThan(0);
    for (const f of found) expect(JSON.stringify(f).length).toBeLessThan(6_000);
  });

  it("the texts of 001 and 003 name what helps", () => {
    const said = (oas, code) => scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === code).map((f) => f.message).join("\n");
    // red-first-expect: to contain
    expect(said(sending({ call: { inputs: [] } }), "OAS-RUNTIME-001")).toContain("via url/http_method/api_spec_uri/data/query_params/headers but");
    const whole = said(sending({ more: { outputs: [input("share", { type: "number", default: 3 })] } }), "OAS-RUNTIME-003");
    expect(whole).toContain("a default with a fraction (e.g. 0.5)");
    expect(whole).not.toContain("3.0");
  });
});
