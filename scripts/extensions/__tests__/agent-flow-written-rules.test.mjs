// Four groups of rules by which the roads refuse on which an agent is written, as the check
// of a file list and the CI gate give them (cinatra#7021): an address outside, a call of the
// model bridge without agent_id, an input step that the flow service does not load, and a
// hidden input that nothing supplies. Also the forms of a flow that several rules read: a
// start step named by its bare id, a second end step, a step that stands with a flow around.

import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { inputGateMountFindings } from "../../../packages/extensions/check/src/agent-flow-runtime.mjs";
import * as gateRules from "../lib/conformance-rules.mjs";
import { OAS_RUNTIME_014_EXEMPTIONS } from "../platform-supplied-flow-inputs.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { readInstalledPackage } from "../../../src/lib/extension-install-check-reading.mjs";
import { validateOasAgentJson } from "../../../packages/agents/src/validate-agent-json";
import { scanOasForArtifactParityFindings, scanOasForInstallFindings, scanOasForRuntimeInvariantFindings } from "../../../packages/agents/src/validate-oas-runtime-invariants";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const NAME = "@example-org/made-up-agent";
const ADDRESS = "flow.address-outside";
const AGENT_ID = "flow.model-step-without-agent-id";
const INPUT_STEP = "flow.input-step-form";
const HIDDEN = "flow.hidden-input-not-supplied";
const VISIBLE = "flow.visible-input-not-asked";
const REVIEW = "flow.review-targets-not-supplied";
const OUTPUT = "flow.output-without-source";
const CODES = { [ADDRESS]: "untrusted_external_url", [AGENT_ID]: "llm_bridge_missing_agent_id", [INPUT_STEP]: "OAS-RUNTIME-013", [HIDDEN]: "OAS-RUNTIME-014" };

const root = mkdtempSync(join(tmpdir(), "written-rules-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ref = (id) => ({ $component_ref: id });
const text = (title, more = {}) => ({ title, type: "string", ...more });
const node = (component_type, id, more = {}) => ({ component_type, id, name: id, ...more });
const edge = (from, output, to, title) => node("DataFlowEdge", `${from}.${output} to ${to}.${title}`, { source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: title });
/** A sound flow with these further components; the flow lists those in `steps`. */
const flow = ({ inputs = [], start = {}, steps = {}, components = {}, edges = [], ...more } = {}) => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf" } },
  inputs,
  outputs: [],
  start_node: ref("start"),
  nodes: ["start", ...Object.keys(steps), "end"].map(ref),
  control_flow_connections: [],
  data_flow_connections: edges,
  $referenced_components: { start: node("StartNode", "start", { inputs, ...start }), end: node("EndNode", "end", { outputs: [] }), ...steps, ...components },
  ...more,
});
const COMPONENTS = "$referenced_components";
const inside = (sub) => ({ inner: node("FlowNode", "inner", { subflow: { ...sub, id: "sub" } }) });

const filesOf = (oas, name = NAME) => ({
  "package.json": JSON.stringify({ name, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent" } }),
  "cinatra/oas.json": JSON.stringify(oas),
});
const only = (rules) => (findings) => findings.filter((f) => rules.includes(f.rule));
const ofGroups = only(Object.keys(CODES));
const fromList = (oas, name, rules) =>
  checkExtensionFiles(Object.entries(filesOf(oas, name)).map(([path, content]) => ({ path, bytes: Buffer.from(content) })), rules ? { rules } : {}).findings;
function folderOf(oas, name) {
  const at = mkdtempSync(join(root, "package-"));
  for (const [rel, content] of Object.entries(filesOf(oas, name))) {
    mkdirSync(dirname(join(at, rel)), { recursive: true });
    writeFileSync(join(at, rel), content);
  }
  return at;
}
function fromGate(oas, name) {
  const result = runConformanceGate({ packageDir: folderOf(oas, name), sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  expect(ofGroups(result.blocking)).toEqual([]);
  return result.advisory;
}
const places = (findings) => findings.map((f) => [f.rule, f.item]);

const agent = (agent_url) => flow({ components: { other: node("A2AAgent", "other", { agent_url }) } });
const box = (url) => flow({ components: { box: node("MCPToolBox", "box", { url }) } });
const call = (more) => flow({ steps: { write: node("ApiNode", "write", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", inputs: [], outputs: [], ...more }) } });
const ask = (more, type = "InputMessageNode") => flow({ steps: { ask: node(type, "ask", { outputs: [text("reply")], ...more }) } });
const hiding = (input, start = input, hidden = [input.title], more = {}) => flow({ inputs: [input], start: { inputs: [start], metadata: { cinatra: { hidden } } }, ...more });
const TOPIC = text("topic");
const TOPIC_PLACE = 'inputs[] "topic" (Flow "made-up-agent")';
const ASK_PLACE = `$.${COMPONENTS}.ask`;

/** A hidden input at a start step that is not named "start", and that the flow names by its bare id. */
const unfilledFirst = flow({ inputs: [TOPIC], start: { inputs: [] }, components: { first: node("StartNode", "first", { inputs: [TOPIC], metadata: { cinatra: { hidden: ["topic"] } } }) }, start_node: "first" });

/** What is written, the flow, and the rule with its place. */
const FAULTS = [
  ["an agent at an address outside", agent("https://example.com/agent"), [[ADDRESS, `${COMPONENTS}.other.agent_url`]]],
  ["a toolbox at an address outside", box("http://example.com/mcp"), [[ADDRESS, `${COMPONENTS}.box.url`]]],
  ["another placeholder before the address", box("{{ base }}/mcp"), [[ADDRESS, `${COMPONENTS}.box.url`]]],
  ["a model step without data", call({}), [[AGENT_ID, `${COMPONENTS}.write`]]],
  ["a model step without agent_id in its data", call({ data: { prompt: "a" } }), [[AGENT_ID, `${COMPONENTS}.write`]]],
  ["a model step with an empty agent_id", call({ data: { agent_id: "" } }), [[AGENT_ID, `${COMPONENTS}.write`]]],
  ["a model step with a number as agent_id", call({ data: { agent_id: 1 } }), [[AGENT_ID, `${COMPONENTS}.write`]]],
  ["a model step with its data in one text", call({ data: '{"agent_id":"made-up-agent"}' }), [[AGENT_ID, `${COMPONENTS}.write`]]],
  ["an input step in the form that the loader writes", ask({}, "PluginInputMessageNode"), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with two outputs", ask({ outputs: [text("reply"), text("note")] }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with an empty list of outputs", ask({ outputs: [] }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step whose output is a number", ask({ outputs: [{ title: "reply", type: "number" }] }), [[INPUT_STEP, ASK_PLACE]]],
  ...[["string", "null"], ["string"], null].map((type) => [`an input step whose output has the type ${JSON.stringify(type)}`, ask({ outputs: [{ title: "reply", type }] }), [[INPUT_STEP, ASK_PLACE]]]),
  ...[null, "reply", 5, ["reply"]].map((output) => [`an input step whose output is ${JSON.stringify(output)}`, ask({ outputs: [output] }), [[INPUT_STEP, ASK_PLACE]]]),
  ...[null, "draft", 5].map((input) => [`an input step whose input is ${JSON.stringify(input)}`, ask({ inputs: [input] }), [[INPUT_STEP, ASK_PLACE]]]),
  ["an input step with inputs and a template", ask({ inputs: [text("draft")], message_template: "{{ draft }}" }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with a title that is no name", ask({ inputs: [text("the draft")] }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with an input without a title", ask({ inputs: [{ type: "string" }] }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with one title twice", ask({ inputs: [text("draft"), text("draft")] }), [[INPUT_STEP, ASK_PLACE]]],
  ["an input step with a fault in its outputs and one in its inputs", ask({ outputs: [], inputs: [text("a b")] }), [[INPUT_STEP, ASK_PLACE], [INPUT_STEP, ASK_PLACE]]],
  ["an input step of a flow inside the flow", flow({ steps: inside(ask({ outputs: [] })) }), [[INPUT_STEP, `$.${COMPONENTS}.inner.subflow.${COMPONENTS}.ask`]]],
  ["an input step written in place", flow({ nodes: [ref("start"), node("InputMessageNode", "ask", { outputs: [] }), ref("end")] }), [[INPUT_STEP, "$.nodes[1]"]]],
  ["a hidden input without a default", hiding(TOPIC), [[HIDDEN, TOPIC_PLACE]]],
  ["a hidden input with a default in the start step only", hiding(TOPIC, text("topic", { default: "" })), [[HIDDEN, TOPIC_PLACE]]],
  ["a hidden input that is required too", hiding(TOPIC, TOPIC, ["topic"], { start: { inputs: [TOPIC], metadata: { cinatra: { hidden: ["topic"], required: ["topic"] } } } }), [[HIDDEN, TOPIC_PLACE]]],
  ["a hidden input of a start step that is named by its bare id", unfilledFirst, [[HIDDEN, TOPIC_PLACE]]],
  ["the token of the run as a hidden input", hiding(text("__cinatra_run_token__")), [[HIDDEN, 'inputs[] "__cinatra_run_token__" (Flow "made-up-agent")']]],
];

const SOUND = [
  ["an agent at the address of the instance", agent("{{CINATRA_BASE_URL}}/api/a2a")],
  ["an agent at an address that starts with a slash", agent("/api/a2a")],
  ["an agent with an empty address", agent("")],
  ["an agent without an address", agent(undefined)],
  ["a toolbox at the address of the instance", box("{{CINATRA_BASE_URL}}/api/mcp")],
  ["a call outside by an ordinary step, which this rule does not read", flow({ steps: { get: node("ApiNode", "get", { url: "https://example.com", http_method: "GET", inputs: [] }) } })],
  ["a model step with agent_id in its data", call({ data: { agent_id: "made-up-agent" } })],
  ["a model step with agent_id in its body", call({ body: { agent_id: "made-up-agent" } })],
  ["a model step with agent_id in its config", call({ config: { agent_id: "made-up-agent" } })],
  ["a step that asks the bridge for its state", call({ url: "{{CINATRA_BASE_URL}}/api/llm-bridge/status" })],
  ["an input step with one output", ask({})],
  ["an input step without a list of outputs, which has one by its type", ask({ outputs: undefined })],
  ["an input step with inputs of their own names", ask({ inputs: [text("draft"), text("_note2")] })],
  ["an input step with inputs and a message", ask({ inputs: [text("draft")], message: "Read {{ draft }}" })],
  ...[null, false, 0, "", [], {}].map((value) => [`an input step with inputs and the template ${JSON.stringify(value)}, which the loader replaces`, ask({ inputs: [text("draft")], message_template: value })]),
  ["an input step with a template and no inputs", ask({ message_template: "Go on?" })],
  ["a hidden input with a default", hiding(text("topic", { default: "" }))],
  ["a hidden input with the default null", hiding(text("topic", { default: null }))],
  ["the id of the run as a hidden input", hiding(text("cinatra_run_id"))],
  ["the other name of the id of the run as a hidden input", hiding(text("agent_run_id"))],
  ["a hidden name that is no input of the flow", hiding(text("topic", { default: "" }), TOPIC, ["gone"])],
  ["a hidden input of a flow inside the flow, which the flow around fills", flow({ steps: inside(hiding(TOPIC)) })],
  ["a component that is null", flow({ components: { gone: null } })],
];

describe("what is refused only where an agent is written is a warning of the check", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("with its place, in a list of files and in the gate: %s", (_, oas, expected) => {
    const listed = ofGroups(fromList(oas));
    expect(places(listed)).toEqual(expected);
    for (const f of listed) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
    expect(ofGroups(fromGate(oas))).toEqual(listed);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("with the sentence of the refusal, and the scans of an installation stay silent: %s", (_, oas, expected) => {
    const listed = ofGroups(fromList(oas));
    expect(listed.map((f) => f.rule)).toEqual(expected.map(([rule]) => rule));
    const said = validateOasAgentJson(oas);
    for (const f of listed) {
      const begin = `The application refuses this flow when an agent is written or changed there (${CODES[f.rule]}): `;
      expect(f.detail.startsWith(begin), f.detail).toBe(true);
      expect(said).toContain(`${CODES[f.rule]} at ${f.item}: ${f.detail.slice(begin.length)}`);
    }
    const codes = Object.values(CODES);
    expect(said.filter((sentence) => codes.some((code) => sentence.startsWith(`${code} at `))).length).toBe(listed.length);
    expect(scanOasForInstallFindings(oas).filter((f) => codes.includes(f.code))).toEqual([]);
  });

  it.each(SOUND)("nothing for %s", (_, oas) => {
    expect(ofGroups(fromList(oas))).toEqual([]);
    expect(ofGroups(fromGate(oas))).toEqual([]);
  });

  it("the roads on which an agent is written answer for a component that is null", () => {
    // red-first-expect: Cannot read properties of
    expect(() => validateOasAgentJson(flow({ components: { gone: null } }))).not.toThrow();
  });
});

describe("an address outside that holds a key", () => {
  it("is not repeated in the warning, nor where an agent is written", () => {
    const oas = box("https://someone:a-key@example.com/mcp?token=another-key");
    const [warning] = ofGroups(fromList(oas));
    // red-first-expect: to be
    expect(warning?.item).toBe(`${COMPONENTS}.box.url`);
    const said = validateOasAgentJson(oas).filter((sentence) => sentence.startsWith("untrusted_external_url "));
    expect(said.length).toBe(1);
    for (const sentence of [JSON.stringify(warning), ...said]) expect(sentence).not.toMatch(/a-key|another-key|example\.com/);
  });
});

describe("the hidden inputs that a known caller fills", () => {
  const [NAMED, [FILLED]] = Object.entries(OAS_RUNTIME_014_EXEMPTIONS)[0];
  /** The flow of this package, as its document states it, with this hidden input. */
  const written = (packageName, title = FILLED) => hiding(text(title), undefined, undefined, { metadata: { cinatra: { packageName, type: "leaf" } } });

  it("are the same in the gate as where an agent is written", () => {
    // red-first-expect: to deeply equal
    expect(gateRules.HIDDEN_INPUTS_FILLED_BY_CALLERS).toEqual(OAS_RUNTIME_014_EXEMPTIONS);
  });

  it("give no warning for the agent and the input that are recorded, and one for each other", () => {
    expect(ofGroups(fromGate(written(NAMED), NAMED))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(places(ofGroups(fromGate(written(NAME))))).toEqual([[HIDDEN, `inputs[] "${FILLED}" (Flow "made-up-agent")`]]);
    expect(places(ofGroups(fromGate(written(NAMED, "topic"), NAMED)))).toEqual([[HIDDEN, TOPIC_PLACE]]);
  });

  it("are found by the package name that the flow document states, as where an agent is written", () => {
    const rules = { ...builtInRules(), hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS };
    const both = (stated, manifest) => {
      const oas = written(stated);
      return [ofGroups(fromList(oas, manifest, rules)).length, validateOasAgentJson(oas).filter((sentence) => sentence.startsWith("OAS-RUNTIME-014 ")).length];
    };
    // red-first-expect: to deeply equal
    expect([both(NAME, NAMED), both(NAMED, NAME)]).toEqual([[1, 1], [0, 0]]);
    const versioned = written(NAME);
    versioned.metadata.cinatra.packageVersion = "0.1.0";
    expect(ofGroups(fromList(versioned))[0].detail).toContain(`: ${NAME}@0.1.0: hidden Flow input`);
  });

  it("give no warning at an installation either", () => {
    const warned = (name) => {
      const files = filesOf(written(name), name);
      const judged = JSON.parse(files["package.json"]);
      const list = Object.entries(files).map(([path, content]) => ({ path, size: content.length }));
      const answer = readInstalledPackage({ storeDir: folderOf(written(name), name), files: list, judged, code: [], shippedFromTree: false, rules: builtInRules(), finished: true });
      return answer.filter((f) => f.rule === HIDDEN).length;
    };
    // red-first-expect: to deeply equal
    expect([warned(NAME), warned(NAMED)]).toEqual([1, 0]);
  });

  it("are not known to a caller that gives no list, which gets the warning", () => {
    // red-first-expect: to deeply equal
    expect(places(ofGroups(fromList(written(NAMED), NAMED)))).toEqual([[HIDDEN, `inputs[] "${FILLED}" (Flow "made-up-agent")`]]);
    expect(ofGroups(fromList(written(NAMED), NAMED, { ...builtInRules(), hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS }))).toEqual([]);
    expect(ofGroups(fromList(written("constructor"), "constructor", { ...builtInRules(), hiddenInputsFilledByCallers: {} })).length).toBe(1);
  });
});

describe("a step that is named by its bare id", () => {
  const begin = (id, more) => ({ [id]: node("StartNode", id, { inputs: [TOPIC], metadata: { cinatra: { required: ["topic"] } }, ...more }) });
  /** A flow whose start step has another name than "start", and stands beside an unused one of that name. */
  const named = (start_node, steps = {}) => {
    const oas = flow({ inputs: [TOPIC], start: { inputs: [] }, steps: { ...begin("first"), ...steps }, start_node });
    return { ...oas, nodes: ["first", ...Object.keys(steps), "end"].map((id) => (typeof start_node === "string" ? id : ref(id))) };
  };
  const review = { ask: node("InputMessageNode", "ask", { outputs: [text("reply")], metadata: { cinatra: { artifactReview: { targetsInput: "topic" } } } }) };

  it.each([["by its reference", ref("first")], ["by its bare id", "first"]])("gives the inputs that setup asks for, when the start step is named %s", (_, start) => {
    // red-first-expect: to deeply equal
    expect(only([VISIBLE])(fromList(named(start)))).toEqual([]);
    expect(only([REVIEW])(fromList(named(start, review)))).toEqual([]);
  });

  it("is still read for what setup does not ask for", () => {
    const silent = named("first");
    delete silent[COMPONENTS].first.metadata;
    expect(places(only([VISIBLE])(fromList(silent)))).toEqual([[VISIBLE, TOPIC_PLACE]]);
    const without = named("first", review);
    without[COMPONENTS].first.inputs = [];
    expect(places(only([REVIEW])(fromList(without)))).toEqual([[REVIEW, ASK_PLACE]]);
  });
});

describe("the end steps of a flow", () => {
  const end = (id, title, more = {}) => ({ [id]: node("EndNode", id, { outputs: [text(title)], ...more }) });
  const make = node("ApiNode", "make", { url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", inputs: [], outputs: [text("body")] });
  const at = (id, name = "made-up-agent") => `${COMPONENTS}.${id} (Flow "${name}")`;
  const outputs = (oas) => {
    const listed = only([OUTPUT])(fromList(oas));
    expect(listed.length).toBe(scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-005").length);
    return places(listed);
  };
  const two = (edges, more) => flow({ steps: { make, ...end("done", "answer"), ...end("stopped", "reason") }, edges, ...more });
  const DONE = edge("make", "body", "done", "answer");
  const STOPPED = edge("make", "body", "stopped", "reason");

  it("are all read: each needs its sources", () => {
    expect(outputs(two([DONE, STOPPED]))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(two([DONE]))).toEqual([[OUTPUT, at("stopped")]]);
    expect(outputs(two([STOPPED]))).toEqual([[OUTPUT, at("done")]]);
    expect(outputs(two([]))).toEqual([[OUTPUT, at("done")], [OUTPUT, at("stopped")]]);
  });

  it("an edge into one gives nothing to the other, also for an output of the same name", () => {
    const same = flow({ steps: { make, ...end("done", "answer"), ...end("stopped", "answer") }, edges: [DONE] });
    // red-first-expect: to deeply equal
    expect(outputs(same)).toEqual([[OUTPUT, at("stopped")]]);
    expect(outputs({ ...same, data_flow_connections: [DONE, edge("make", "gone", "stopped", "answer")] })).toEqual([[OUTPUT, at("stopped")]]);
    expect(outputs({ ...same, data_flow_connections: [DONE, edge("make", "body", "stopped", "answer")] })).toEqual([]);
  });

  it("are all read in a flow inside the flow, also one that stands with the flow around", () => {
    const sub = two([DONE]);
    // red-first-expect: to deeply equal
    expect(outputs(flow({ steps: inside(sub) }))).toEqual([[OUTPUT, at("stopped", "sub")]]);
    const { stopped, ...own } = sub[COMPONENTS];
    expect(outputs(flow({ steps: inside({ ...sub, [COMPONENTS]: own }), components: { stopped } }))).toEqual([[OUTPUT, at("stopped", "sub")]]);
  });

  it("are those that the flow lists, else all of its own", () => {
    expect(outputs(flow({ components: end("unused", "reason") }))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(two([DONE], { nodes: undefined }))).toEqual([[OUTPUT, at("stopped")]]);
    expect(outputs(two([DONE], { nodes: [ref("start"), ref("make")] }))).toEqual([[OUTPUT, at("stopped")]]);
  });
});

describe("a step that saves, and its inputs without a source (OAS-RUNTIME-010)", () => {
  const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: { tool: "objects_save", input: { a: "{{ note }}", b: "{{ tone }}" } }, inputs: [text("note"), text("tone")], outputs: [text("id")] });
  const inputs = [text("note"), text("tone")];
  const said = (oas) => scanOasForArtifactParityFindings(oas).filter((f) => f.code === "OAS-RUNTIME-010").map((f) => [/consumes input "(\w+)"/.exec(f.message)[1], f.location]);
  const at = (name = "made-up-agent") => `${COMPONENTS}.save (Flow "${name}")`;
  const NOTE = edge("start", "note", "save", "note");
  const TONE = edge("start", "tone", "save", "tone");

  it("is judged by the edges of the flow that lists it", () => {
    expect(said(flow({ inputs, steps: { save }, edges: [NOTE, TONE] }))).toEqual([]);
    expect(said(flow({ inputs, steps: { save }, edges: [NOTE] }))).toEqual([["tone", at()]]);
    expect(said(flow({ inputs, steps: { save } }))).toEqual([["note", at()], ["tone", at()]]);
    expect(said(flow({ inputs, steps: { save }, nodes: undefined }))).toEqual([["note", at()], ["tone", at()]]);
    // red-first-expect: to deeply equal
    expect(said(flow({ inputs, components: { save } }))).toEqual([]);
  });

  it("stands with the flow around the one that lists it", () => {
    const sub = (edges) => flow({ steps: inside({ ...flow({ inputs, edges }), nodes: ["start", "save", "end"].map(ref) }), components: { save } });
    // red-first-expect: to deeply equal
    expect(said(sub([NOTE, TONE]))).toEqual([]);
    expect(said(sub([NOTE]))).toEqual([["tone", at("sub")]]);
    // Of a step that many flows can list, each names the first of its inputs.
    expect(said(sub([]))).toEqual([["note", at("sub")]]);
  });
});

describe("a large flow", () => {
  const many = (count, made) => Array.from({ length: count }, (_, i) => made(i));
  const took = (run) => {
    const began = performance.now();
    run();
    return performance.now() - began;
  };

  it("with many hidden inputs is read in a short time", () => {
    const inputs = many(40_000, (i) => text(`x${i}`));
    const oas = flow({ inputs, start: { inputs, metadata: { cinatra: { hidden: inputs.map((one) => one.title) } } } });
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-014")))).toBeLessThan(10_000);
    expect(found.length).toBe(40_000);
  }, 60_000);

  it("with many inputs of a start step that is named by its bare id is read in a short time", () => {
    const inputs = many(150_000, (i) => text(`x${i}`));
    const asks = (id, targetsInput) => ({ [id]: node("InputMessageNode", id, { outputs: [text("reply")], metadata: { cinatra: { artifactReview: { targetsInput } } } }) });
    const first = node("StartNode", "first", { inputs });
    const oas = flow({ inputs, start: { inputs: [] }, steps: { first, ...asks("ask", "gone"), ...asks("sound", "x149999") }, start_node: "first" });
    let found;
    expect(took(() => (found = only([REVIEW])(fromList(oas))))).toBeLessThan(15_000);
    // The step "sound" asks for an input of the start step.
    // red-first-expect: to deeply equal
    expect(places(found)).toEqual([[REVIEW, ASK_PLACE]]);
  }, 60_000);

  it("with many flows that list one saving step with many inputs is read in a short time", () => {
    const inputs = many(5_000, (i) => text(`x${i}`));
    const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "objects_save", input: inputs.map((one) => `{{ ${one.title} }}`) }, inputs });
    const flows = Object.fromEntries(many(4_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: [ref("save")] }]));
    let found;
    expect(took(() => (found = scanOasForArtifactParityFindings(flow({ components: { save, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-010")))).toBeLessThan(10_000);
    // red-first-expect: to be
    expect(found.length).toBe(4_000);
  }, 60_000);

  it("with many flows that list one saving step with one input many times is read in a short time", () => {
    const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "objects_save", input: ["{{ note }}", "{{ tone }}"] }, inputs: [...many(30_000, () => text("note")), text("tone")] });
    const flows = Object.fromEntries(many(30_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: [ref("save")], data_flow_connections: [edge("start", "note", "save", "note")] }]));
    let found;
    expect(took(() => (found = scanOasForArtifactParityFindings(flow({ components: { save, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-010")))).toBeLessThan(10_000);
    expect(found.length).toBe(30_000);
    expect(found.every((f) => f.message.includes('consumes input "tone"'))).toBe(true);
  }, 60_000);

  it("with many flows that list many end steps is read in a short time", () => {
    const ends = Object.fromEntries(many(200, (i) => [`e${i}`, node("EndNode", `e${i}`, { outputs: many(200, (j) => text(`x${j}`)) })]));
    const flows = Object.fromEntries(many(1_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: Object.keys(ends).map(ref) }]));
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(flow({ components: { ...ends, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-005")))).toBeLessThan(10_000);
    // Each flow names each of the first 20 end steps once.
    // red-first-expect: to be
    expect(found.length).toBe(20_000);
  }, 60_000);

  it("with many flows that supply all outputs of many end steps is read in a short time", () => {
    const names = many(1_000, (i) => text(`x${i}`));
    const ends = Object.fromEntries(many(1_000, (i) => [`e${i}`, node("EndNode", `e${i}`, { outputs: names })]));
    const open = node("EndNode", "open", { outputs: [...names, text("other")] });
    const flows = Object.fromEntries(many(1_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, inputs: names, start_node: ref("begin"), nodes: ["begin", "open", ...Object.keys(ends)].map(ref) }]));
    const oas = flow({ components: { begin: node("StartNode", "begin", { inputs: names }), open, ...ends, ...flows } });
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-005")))).toBeLessThan(15_000);
    expect(found.length).toBe(1_000);
  }, 60_000);

  it("does not repeat a long name in each finding", () => {
    const LONG = "x".repeat(20_000);
    const gates = { ...flow(), metadata: { [LONG]: many(500, (i) => node("InputMessageNode", `a${i}`, { outputs: [] })) } };
    // red-first-expect: to be less than
    expect(Math.max(...inputGateMountFindings(gates).map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
    const inputs = many(500, (i) => text(`x${i}`));
    const oas = flow({ inputs, start: { inputs, metadata: { cinatra: { hidden: inputs.map((one) => one.title) } } }, metadata: { cinatra: { packageName: LONG, type: "leaf" } } });
    const visible = fromList({ ...oas, id: LONG, start_node: "first", [COMPONENTS]: { ...oas[COMPONENTS], first: node("StartNode", "first", { inputs }) } }).filter((f) => f.rule === VISIBLE);
    expect(visible.length).toBe(500);
    expect(Math.max(...visible.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
    const hidden = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-014");
    expect(hidden.length).toBe(500);
    expect(Math.max(...hidden.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
  });
});
