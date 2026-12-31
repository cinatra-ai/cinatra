// The flow rules an installation refuses by (cinatra#7020), as the check of a
// file list and the CI gate report them: the same place and the same sentence,
// as a warning.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles, partitionAgainstBaseline } from "../../../packages/extensions/check/src/index.mjs";
import { inferPlaceholderSet } from "../../../packages/extensions/check/src/agent-flow-graph.mjs";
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
const ofFlow = (findings) => findings.filter((f) => f.rule.startsWith("flow."));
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

// The rules on what the flow service does not load or run (cinatra#7021), OAS-RUNTIME-001 to 003.
const INPUTS = "flow.step-inputs-not-as-used";
const CONDITION = "flow.placeholder-condition-form";
const NUMBER = "flow.number-default-whole";
const LOADED = { "OAS-RUNTIME-001": INPUTS, "OAS-RUNTIME-002": CONDITION, "OAS-RUNTIME-003": NUMBER };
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
  ["a run id that the step does not declare", sending({ call: { inputs: [] } }), [[INPUTS, at("call")]]],
  ["a condition with an empty object", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ ready ? {} : fallback }}" } } }), [[CONDITION, `${REFS}.call.data.note`]]],
  ["a condition with objects in objects", sending({ more: { description: "{{ ready ? { 'a': { 'b': 1 }} : {}}}" } }), [[CONDITION, "$.description"]]],
  ["a condition on an object, after a sound placeholder with one", sending({ more: { description: "{{ {'a': 1} | tojson }} {{ {'a': 1}.a ? b : c }}" } }), [[CONDITION, "$.description"]]],
  ["a condition with a brace in a text of another language", sending({ more: { description: "{{ ready ? `}}` : fallback }}" } }), [[CONDITION, "$.description"]]],
  ["a condition with a quoted brace", sending({ more: { description: `{{ ready ? "}}" : '\\'}' }}` } }), [[CONDITION, "$.description"]]],
  ["a condition with an object and a quote sign without a partner", sending({ more: { description: "{{ ready ? {} : user's }}" } }), [[CONDITION, "$.description"]]],
  ["all three", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note }}" } }, more: { description: NOTE, outputs: [input("share", { type: "number", default: 0 })] } }), [[CONDITION, "$.description"], [NUMBER, "$.outputs[0]"], [INPUTS, at("call")]]],
  ["a fault in a flow inside the flow", sending({ components: inside(sending({ call: { inputs: [] } })) }), [[INPUTS, at("call", "sub")]]],
  ["a flow whose id and name are no text", sending({ call: { inputs: [] }, more: { id: 1, name: ODD } }), [[INPUTS, at("call", "<unknown>")]]],
];
const LOADS_WELL = [
  ["a flow that sends the run and gives an answer", sending()],
  ["a step that declares no inputs", sending({ call: { inputs: undefined } })],
  ["an input used in a longer expression, with the comment that names it", sending({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note | tojson }}{# pyagentspec-input-hint: {{ note }} #}" }, inputs: [input("agent_run_id"), input("note")] } })],
  ["a condition in the form of a template", sending({ more: { description: "{{ note if note else 'none' }} {{ a ? b }} { c ? d : e }" } })],
  ["a number with a fraction and a whole number", sending({ more: { outputs: [input("share", { type: "number", default: 0.5 }), input("count", { type: "integer", default: 1 })] } })],
  ["conditions of a template with objects and quoted signs", sending({ more: { description: `{{ {} if ready else {'a': {'b': 1}} }} {{ "? {} :" if {} else '}}' }} is it so? yes: {{ {'a': "?"}.a }}` } })],
  ["a placeholder with a condition that never ends", sending({ more: { description: "{{ ready ? {} : fallback }" } })],
  ["parts of another type than expected", sending({ call: { inputs: [null, 1, "a", { title: 1 }, input("agent_run_id")] }, edges: [null, 1, { component_type: "DataFlowEdge", source_node: 1 }, RUN_EDGE], end: [null, 1, { title: ODD }], components: { odd: null, text: "a", list: [] } })],
];
const ofLoaded = (findings) => findings.filter((f) => Object.values(LOADED).includes(f.rule));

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
    expect(seen(both(sending({ call: { data: {}, inputs: [], ...call } })))).toEqual(uses ? [[INPUTS, at("call")]] : []);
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

  it.each([
    ["conditions below a long key", { more: { metadata: { ["x".repeat(20_000)]: Array(500).fill({ [NOTE]: NOTE }) } } }, CONDITION, 1000],
    ["numbers below a long key", { more: { metadata: { ["x".repeat(20_000)]: Array(500).fill(input("share", { type: "number", default: 1 })) } } }, NUMBER, 500],
    ["conditions below many keys", { more: { metadata: Array.from({ length: 800 }).reduce((held) => ({ [NOTE]: held }), {}) } }, CONDITION, 800],
    ["calls of a flow with a long id", { more: { id: "x".repeat(20_000) }, components: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`call${i}`, step({ id: `call${i}`, name: `call${i}`, data: { run: "{{\n agent_run_id }}" }, inputs: [] })])) }, INPUTS, 500],
  ])("names the place of each fault in a short text: %s", (_, parts, rule, count) => {
    const oas = sending(parts);
    const longest = (findings) => Math.max(...findings.map((f) => JSON.stringify(f).length));
    // red-first-expect: to be less than
    expect(longest(scanOasForRuntimeInvariantFindings(oas))).toBeLessThan(4_000);
    const found = both(oas).filter((f) => f.rule === rule);
    expect(found).toHaveLength(count);
    expect(longest(found)).toBeLessThan(4_000);
  });

  it.each([
    ["conditions", { more: { metadata: Array.from({ length: 200_000 }, () => ({ "{{ a ? b : c }}": 1 })) } }, CONDITION],
    ["numbers", { more: { metadata: Array.from({ length: 200_000 }, () => input("share", { type: "number", default: 1 })) } }, NUMBER],
  ])("the check, the gate and the validation of a written agent give a very large number of findings: %s", (_, parts, rule) => {
    const oas = sending(parts);
    const code = Object.keys(LOADED).find((key) => LOADED[key] === rule);
    // red-first-expect: Maximum call stack size exceeded
    expect(validateOasAgentJson(oas).filter((text) => text.startsWith(code)).length).toBe(200_000);
    expect(ofLoaded(fromList(pack(oas))).length).toBe(200_000);
    expect(ofLoaded(fromGate(pack(oas))).length).toBe(200_000);
  }, 120_000);

  it("parts a very large number of warnings from the errors in a short time", () => {
    const warnings = Array.from({ length: 200_000 }, () => ({ rule: CONDITION, file: "cinatra/oas.json", severity: "advisory", detail: "" }));
    const began = performance.now();
    const { advisory, blocking } = partitionAgainstBaseline("@example-org/made-up-agent", warnings, {}, false, "list.json");
    expect([advisory.length, blocking]).toEqual([200_000, []]);
    // red-first-expect: to be less than
    expect(performance.now() - began).toBeLessThan(2_000);
  }, 60_000);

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
});
