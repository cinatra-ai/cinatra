// Four groups of rules by which the roads refuse on which an agent is written, as the check
// of a file list and the CI gate give them (cinatra#7021): an address outside, a call of the
// model bridge without agent_id, an input step that the flow service does not load, and a
// hidden input that nothing supplies. Also the forms of a flow that several rules read: a
// start step named by its bare id, a second end step, a step that stands with a flow around.

import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { inputGateMountFindings } from "../../../packages/extensions/check/src/agent-flow-runtime.mjs";
import { runExtensionCheck } from "../../../packages/extensions/check/src/run-check.mjs";
import * as gateRules from "../lib/conformance-rules.mjs";
import { OAS_RUNTIME_014_EXEMPTIONS } from "../platform-supplied-flow-inputs.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { readInstalledPackage } from "../../../src/lib/extension-install-check-reading.mjs";
import { validateOasFlowStructural } from "../../../packages/agents/src/oas-compiler";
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

/** The good test agent with this flow, so that the gate finds nothing but what the flow gives. */
const GOOD_AGENT = join(REPO_ROOT, "packages/extensions/check/test-packages/agent-good");
const README = readFileSync(join(GOOD_AGENT, "README.md"), "utf8");
const MANIFEST = JSON.parse(readFileSync(join(GOOD_AGENT, "package.json"), "utf8"));
const filesOf = (oas, name = NAME) => ({
  "package.json": JSON.stringify({ ...MANIFEST, name }),
  "README.md": README,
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
  expect([result.blocking, result.conform]).toEqual([[], true]);
  return result.advisory;
}
/** The output that a finding of OAS-RUNTIME-005 names, and the input that one of OAS-RUNTIME-010 does. */
const outputOf = (sentence) => /declares output "(\w+)"/.exec(sentence)?.[1];
const inputOf = (sentence) => /consumes input "(\w+)"/.exec(sentence)?.[1];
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

/** A flow with a hidden input whose start step has a name of its own, for a place inside another flow. */
const { start: itsStart, ...itsOthers } = hiding(TOPIC)[COMPONENTS];
const hidingFirst = { ...hiding(TOPIC), start_node: ref("first"), nodes: ["first", "end"].map(ref), [COMPONENTS]: { ...itsOthers, first: { ...itsStart, id: "first", name: "first" } } };

/** One warning: the rule, its place and words of its sentence. */
const OTHER = [ADDRESS, `${COMPONENTS}.other.agent_url`, "untrusted agent_url on A2AAgent other: "];
const BOX = [ADDRESS, `${COMPONENTS}.box.url`, "untrusted url on MCPToolBox box: "];
const WRITE = [AGENT_ID, `${COMPONENTS}.write`, "ApiNode write targets /api/llm-bridge but data/body/config lacks agent_id"];
/** The same of the step `write` in the flow inside the flow. */
const INSIDE = `${COMPONENTS}.inner.subflow.${COMPONENTS}`;
const WRITE_INSIDE = [AGENT_ID, `${INSIDE}.write`, WRITE[2]];
const step = (words, place = ASK_PLACE) => [INPUT_STEP, place, words];
const hidden = (title) => [HIDDEN, `inputs[] "${title}" (Flow "made-up-agent")`, `hidden Flow input "${title}" can never be supplied`];
/** What is written, the flow, and its warnings. */
const FAULTS = [
  ["an agent at an address outside", agent("https://example.com/agent"), [OTHER]],
  ["a toolbox at an address outside", box("http://example.com/mcp"), [BOX]],
  ["another placeholder before the address", box("{{ base }}/mcp"), [BOX]],
  ["a model step without data", call({}), [WRITE]],
  ["a model step without agent_id in its data", call({ data: { prompt: "a" } }), [WRITE]],
  ["a model step with an empty agent_id", call({ data: { agent_id: "" } }), [WRITE]],
  ["a model step with a number as agent_id", call({ data: { agent_id: 1 } }), [WRITE]],
  ["a model step with its data in one text", call({ data: '{"agent_id":"made-up-agent"}' }), [WRITE]],
  ["an address outside and a model step without agent_id, both behind a component that is null", flow({ components: { gone: null, box: node("MCPToolBox", "box", { url: "http://example.com/mcp" }), write: call({})[COMPONENTS].write } }), [BOX, WRITE]],
  ["a model step without agent_id in a flow inside the flow", flow({ steps: inside(call({})) }), [WRITE_INSIDE]],
  ["a model step without agent_id two flows deep", flow({ steps: { outer: node("FlowNode", "outer", { subflow: { ...flow({ steps: inside(call({ data: {} })) }), id: "middle" } }) } }), [[AGENT_ID, `${COMPONENTS}.outer.subflow.${INSIDE}.write`, WRITE[2]]]],
  ["a model step without agent_id in a flow of a parallel step", flow({ steps: { both: node("ParallelFlowNode", "both", { subflows: [{ ...flow(), id: "first" }, { ...call({}), id: "second" }] }) } }), [[AGENT_ID, `${COMPONENTS}.both.subflows[1].${COMPONENTS}.write`, WRITE[2]]]],
  ["a model step without agent_id at the top and one of the same id in a flow inside the flow", flow({ steps: { ...inside(call({})), write: call({})[COMPONENTS].write } }), [WRITE_INSIDE, WRITE]],
  ["an input step in the form that the loader writes", ask({}, "PluginInputMessageNode"), [step('is authored as "PluginInputMessageNode"')]],
  ["an input step with two outputs", ask({ outputs: [text("reply"), text("note")] }), [step('declares 2 outputs ["reply", "note"]')]],
  ["an input step with an empty list of outputs", ask({ outputs: [] }), [step("declares an EMPTY outputs[]")]],
  ["an input step whose output is a number", ask({ outputs: [{ title: "reply", type: "number" }] }), [step('single output as "type": "number"')]],
  ...[["string", "null"], ["string"]].map((type) => [`an input step whose output has the type ${JSON.stringify(type)}`, ask({ outputs: [{ title: "reply", type }] }), [step('single output as "type": a list of types')]]),
  ["an input step whose output has the type null", ask({ outputs: [{ title: "reply", type: null }] }), [step('single output as "type": a value that is no text')]],
  ...[null, "reply", 5, ["reply"]].map((output) => [`an input step whose output is ${JSON.stringify(output)}`, ask({ outputs: [output] }), [step("declares an output that is no description of one")]]),
  ...[null, "draft", 5].map((input) => [`an input step whose input is ${JSON.stringify(input)}`, ask({ inputs: [input] }), [step("declares input title(s) [<missing>]")]]),
  ["an input step with inputs and a template", ask({ inputs: [text("draft")], message_template: "{{ draft }}" }), [step('declares inputs[] AND an author-supplied "message_template"')]],
  ["an input step with a title that is no name", ask({ inputs: [text("the draft")] }), [step('declares input title(s) ["the draft"]')]],
  ["an input step with an input without a title", ask({ inputs: [{ type: "string" }] }), [step("declares input title(s) [<missing>]")]],
  ["an input step with one title twice", ask({ inputs: [text("draft"), text("draft")] }), [step('declares duplicate input title(s) ["draft"]')]],
  ["an input step with a fault in its outputs and one in its inputs", ask({ outputs: [], inputs: [text("a b")] }), [step("declares an EMPTY outputs[]"), step('declares input title(s) ["a b"]')]],
  ["an input step of a flow inside the flow", flow({ steps: inside(ask({ outputs: [] })) }), [step("declares an EMPTY outputs[]", `$.${COMPONENTS}.inner.subflow.${COMPONENTS}.ask`)]],
  ["an input step written in place", flow({ nodes: [ref("start"), node("InputMessageNode", "ask", { outputs: [] }), ref("end")] }), [step("declares an EMPTY outputs[]", "$.nodes[1]")]],
  ["a hidden input without a default", hiding(TOPIC), [hidden("topic")]],
  ["a hidden input with a default in the start step only", hiding(TOPIC, text("topic", { default: "" })), [hidden("topic")]],
  ["a hidden input of a start step with another name", hidingFirst, [hidden("topic")]],
  ["a hidden input that the start step names twice", hiding(TOPIC, TOPIC, ["topic", "topic"]), [hidden("topic")]],
  ["a hidden input that is required too", hiding(TOPIC, TOPIC, ["topic"], { start: { inputs: [TOPIC], metadata: { cinatra: { hidden: ["topic"], required: ["topic"] } } } }), [hidden("topic")]],
  ["a hidden input of a start step that is named by its bare id", unfilledFirst, [hidden("topic")]],
  ["the token of the run as a hidden input", hiding(text("__cinatra_run_token__")), [hidden("__cinatra_run_token__")]],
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
  ["a model step with agent_id in a flow inside the flow", flow({ steps: inside(call({ data: { agent_id: "made-up-agent" } })) })],
  ["a model step that is only a value in the data of a step inside the flow", flow({ steps: inside(call({ data: { agent_id: "made-up-agent", subflow: { [COMPONENTS]: { example: { ...call({})[COMPONENTS].write, id: "example", name: "example" } } } } })) })],
  ["a step that asks the bridge for its state", call({ url: "{{CINATRA_BASE_URL}}/api/llm-bridge/status" })],
  ["an input step with one output", ask({})],
  ["an input step without a list of outputs", ask({ outputs: undefined })],
  ["an input step with inputs of their own names", ask({ inputs: [text("draft"), text("_note2")] })],
  ["an input step with inputs and a message", ask({ inputs: [text("draft")], message: "Read {{ draft }}" })],
  ...[null, false, 0, "", [], {}].map((value) => [`an input step with inputs and the empty template ${JSON.stringify(value)}`, ask({ inputs: [text("draft")], message_template: value })]),
  ["an input step with a template and no inputs", ask({ message_template: "Go on?" })],
  ["a hidden input with a default", hiding(text("topic", { default: "" }))],
  ["a hidden input with the default null", hiding(text("topic", { default: null }))],
  ["the id of the run as a hidden input", hiding(text("cinatra_run_id"))],
  ["the other name of the id of the run as a hidden input", hiding(text("agent_run_id"))],
  ["a hidden name that is no input of the flow", hiding(text("topic", { default: "" }), TOPIC, ["gone"])],
  ["a hidden input of a flow inside the flow, which this rule does not read", flow({ steps: inside(hidingFirst) })],
  ["a hidden input of a flow in a document that is an agent", { agentspec_version: "26.1.0", component_type: "Agent", id: "made-up-agent", name: "Made up", metadata: hiding(TOPIC).metadata, [COMPONENTS]: { held: { ...hidingFirst, id: "held" } } }],
  ["a component that is null", flow({ components: { gone: null } })],
];

describe("what is refused only where an agent is written is a warning of the check", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("with its place, in a list of files and in the gate: %s", (_, oas, expected) => {
    const listed = ofGroups(fromList(oas));
    expect(places(listed)).toEqual(expected.map(([rule, place]) => [rule, place]));
    listed.forEach((f, i) => expect(f.detail).toContain(expected[i][2]));
    for (const f of listed) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
    expect(ofGroups(fromGate(oas))).toEqual(listed);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("with the sentence of the refusal, and the scans of an installation stay silent: %s", (_, oas, expected) => {
    const listed = ofGroups(fromList(oas));
    expect(listed.map((f) => f.rule)).toEqual(expected.map(([rule]) => rule));
    const said = validateOasAgentJson(oas);
    const codes = Object.values(CODES);
    // The same refusals in the same order, each with the words that the warning puts before it.
    expect(said.filter((sentence) => codes.some((code) => sentence.startsWith(`${code} at `))).map((sentence) => {
      const [, code, item, words] = /^(\S+) at (.*?): ([^]*)$/.exec(sentence);
      return [item, `The application refuses this flow when an agent is written or changed there (${code}): ${words}`];
    })).toEqual(listed.map((f) => [f.item, f.detail]));
    expect(scanOasForInstallFindings(oas).filter((f) => codes.includes(f.code))).toEqual([]);
  });

  it.each(SOUND)("nothing for %s", (_, oas) => {
    expect(ofGroups(fromList(oas))).toEqual([]);
    expect(ofGroups(fromGate(oas))).toEqual([]);
  });

  it("the validation of a written agent reads on behind a component that is null", () => {
    const { [COMPONENTS]: sound, ...rest } = box("http://example.com/mcp");
    const read = () => validateOasAgentJson({ ...rest, [COMPONENTS]: { gone: null, ...sound } });
    // red-first-expect: Cannot read properties of
    expect(read).not.toThrow();
    expect(read().filter((sentence) => sentence.startsWith("untrusted_external_url at ")).length).toBe(1);
  });
});

describe("an address outside that holds a key", () => {
  it.each([["a toolbox", box, "box.url"], ["an agent", agent, "other.agent_url"]])("is not repeated in the warning, nor in the refusal of the same rule where an agent is written: %s", (_, at, place) => {
    const oas = at("https://someone:a-key@example.com/mcp?token=another-key");
    const warnings = ofGroups(fromList(oas));
    // red-first-expect: to deeply equal
    expect(places(warnings)).toEqual([[ADDRESS, `${COMPONENTS}.${place}`]]);
    const said = validateOasAgentJson(oas).filter((sentence) => sentence.startsWith("untrusted_external_url "));
    expect(said.length).toBe(1);
    for (const sentence of [JSON.stringify(warnings), ...said]) expect(sentence).not.toMatch(/a-key|another-key|example\.com/);
  });
});

describe("the hidden inputs that a known caller fills", () => {
  const [NAMED, [FILLED]] = Object.entries(OAS_RUNTIME_014_EXEMPTIONS)[0];
  const FILLED_PLACE = `inputs[] "${FILLED}" (Flow "made-up-agent")`;
  /** The flow of this package, as its document states it, with this hidden input. */
  const written = (packageName, title = FILLED) => hiding(text(title), undefined, undefined, { metadata: { cinatra: { packageName, type: "leaf" } } });

  it("are the same in the gate as where an agent is written", () => {
    // red-first-expect: to deeply equal
    expect(gateRules.HIDDEN_INPUTS_FILLED_BY_CALLERS).toEqual(OAS_RUNTIME_014_EXEMPTIONS);
  });

  it("give no warning for the agent and the input that are recorded, and one for each other", () => {
    expect(ofGroups(fromGate(written(NAMED), NAMED))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(places(ofGroups(fromGate(written(NAME))))).toEqual([[HIDDEN, FILLED_PLACE]]);
    expect(places(ofGroups(fromGate(written(NAMED, "topic"), NAMED)))).toEqual([[HIDDEN, TOPIC_PLACE]]);
  });

  it("are found by the package name that the flow document states, as where an agent is written", () => {
    const rules = { ...builtInRules(), hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS };
    const both = (stated, manifest) => {
      const oas = written(stated);
      return [places(ofGroups(fromList(oas, manifest, rules))), validateOasAgentJson(oas).filter((sentence) => sentence.startsWith("OAS-RUNTIME-014 ")).map((sentence) => sentence.split(" can never")[0])];
    };
    // red-first-expect: to deeply equal
    expect([both(NAME, NAMED), both(NAMED, NAME)]).toEqual([
      [[[HIDDEN, FILLED_PLACE]], [`OAS-RUNTIME-014 at ${FILLED_PLACE}: ${NAME}: hidden Flow input "${FILLED}"`]],
      [[], []],
    ]);
    const versioned = written(NAME);
    versioned.metadata.cinatra.packageVersion = "0.1.0";
    expect(ofGroups(fromList(versioned))[0].detail).toContain(`: ${NAME}@0.1.0: hidden Flow input`);
  });

  it("give no warning in the reading of an installation either", () => {
    const warned = (name) => {
      const data = {
        storeDir: folderOf(written(name), name), expectedKind: "agent", wholeTree: false, warnings: true,
        refusingRules: builtInRules(), allRules: builtInRules(), notRunAtInstall: new Set(), warnsOnly: new Set(),
        definitionFile: "cinatra/oas.json", passthroughUrl: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
      };
      return readInstalledPackage(data, (part) => expect(part).toMatchObject({ refusals: [] }));
    };
    // red-first-expect: to deeply equal
    expect([warned(NAME), warned(NAMED)]).toEqual([[{
      rule: HIDDEN, severity: "warning", file: "cinatra/oas.json", fix: expect.stringMatching(/^In cinatra\/oas\.json, /),
      message: expect.stringContaining(`The application refuses this flow when an agent is written or changed there (OAS-RUNTIME-014): ${NAME}: hidden Flow input "${FILLED}" can never be supplied`),
    }], []]);
  });

  it("are not known to a check that is given no list, which warns, and are all known to one that is", () => {
    // red-first-expect: to deeply equal
    expect(places(ofGroups(fromList(written(NAMED), NAMED)))).toEqual([[HIDDEN, FILLED_PLACE]]);
    const rules = { ...builtInRules(), hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS };
    for (const [name, titles] of Object.entries(OAS_RUNTIME_014_EXEMPTIONS)) {
      for (const title of titles) expect(ofGroups(fromList(written(name, title), name, rules)), `${name} ${title}`).toEqual([]);
    }
    expect(places(ofGroups(fromList(written("constructor"), "constructor", { ...rules, hiddenInputsFilledByCallers: {} })))).toEqual([[HIDDEN, FILLED_PLACE]]);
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

  // The check only gives no wrong warning on the inputs of such a start step. The compiler does
  // not take the form: it refuses a root start_node and root nodes that are plain strings.
  it("gives neither warning on inputs that the start step has and requires", () => {
    // red-first-expect: to deeply equal
    expect([only([VISIBLE])(fromList(named("first"))), only([REVIEW])(fromList(named("first", review)))]).toEqual([[], []]);
    expect([only([VISIBLE])(fromList(named(ref("first")))), only([REVIEW])(fromList(named(ref("first"), review)))]).toEqual([[], []]);
  });

  it("is refused by the structural validation of the compiler, which takes the reference", () => {
    const refused = ["start_node", "nodes.0", "nodes.1"].map((place) => `${place}: Invalid input: expected object, received string`);
    expect([validateOasFlowStructural(named("first")), validateOasFlowStructural(named(ref("first")))]).toEqual([refused, []]);
  });

  it("gives the warning on an input that the start step does not require or does not have", () => {
    const silent = named("first");
    delete silent[COMPONENTS].first.metadata;
    expect(only([VISIBLE])(fromList(silent)).map((f) => [f.item, f.detail])).toEqual([[TOPIC_PLACE, expect.stringContaining('visible Flow input "topic" has no default and is not declared required')]]);
    const without = named("first", review);
    without[COMPONENTS].first.inputs = [];
    expect(only([REVIEW])(fromList(without)).map((f) => [f.item, f.detail])).toEqual([[ASK_PLACE, expect.stringContaining('Review step "ask" names its targets input "topic" (metadata.cinatra.artifactReview.targetsInput), but "topic" is not a start input of the root flow')]]);
  });
});

describe("the end steps of a flow", () => {
  const end = (id, title, more = {}) => ({ [id]: node("EndNode", id, { outputs: [text(title)], ...more }) });
  const make = node("ApiNode", "make", { url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", inputs: [], outputs: [text("body")] });
  const at = (id, name = "made-up-agent") => `${COMPONENTS}.${id} (Flow "${name}")`;
  const outputs = (oas) => {
    const listed = only([OUTPUT])(fromList(oas));
    const refused = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-005");
    expect(listed.map((f) => [f.item, f.detail])).toEqual(refused.map((f) => [f.location, `The application refuses this flow when an agent is written or changed there (OAS-RUNTIME-005): ${f.message}`]));
    return listed.map((f) => [f.item, outputOf(f.detail)]);
  };
  const two = (edges, more) => flow({ steps: { make, ...end("done", "answer"), ...end("stopped", "reason") }, edges, ...more });
  const DONE = edge("make", "body", "done", "answer");
  const STOPPED = edge("make", "body", "stopped", "reason");

  it("are all read: each needs its sources", () => {
    expect(outputs(two([DONE, STOPPED]))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(two([DONE]))).toEqual([[at("stopped"), "reason"]]);
    expect(outputs(two([STOPPED]))).toEqual([[at("done"), "answer"]]);
    expect(outputs(two([]))).toEqual([[at("done"), "answer"], [at("stopped"), "reason"]]);
  });

  it("an edge into one gives nothing to the other, also for an output of the same name", () => {
    const same = flow({ steps: { make, ...end("done", "answer"), ...end("stopped", "answer") }, edges: [DONE] });
    // red-first-expect: to deeply equal
    expect(outputs(same)).toEqual([[at("stopped"), "answer"]]);
    const fromGone = { ...same, data_flow_connections: [DONE, edge("make", "gone", "stopped", "answer")] };
    expect(outputs(fromGone)).toEqual([[at("stopped"), "answer"]]);
    expect(only([OUTPUT])(fromList(fromGone))[0].detail).toContain('sources it from output "gone" of "make"');
    expect(only([OUTPUT])(fromList(same))[0].detail).toContain("no DataFlowEdge sources it");
    expect(outputs({ ...same, data_flow_connections: [DONE, edge("make", "body", "stopped", "answer")] })).toEqual([]);
  });

  it("are all read in a flow inside the flow, also one that stands with the flow around", () => {
    const sub = two([DONE]);
    // red-first-expect: to deeply equal
    expect(outputs(flow({ steps: inside(sub) }))).toEqual([[at("stopped", "sub"), "reason"]]);
    const { stopped, ...own } = sub[COMPONENTS];
    expect(outputs(flow({ steps: inside({ ...sub, [COMPONENTS]: own }), components: { stopped } }))).toEqual([[at("stopped", "sub"), "reason"]]);
  });

  it("are those that the flow lists, else all of its own", () => {
    expect(outputs(flow({ components: end("unused", "reason") }))).toEqual([]);
    expect(outputs(two([DONE], { nodes: ["start", "make", "done"].map(ref) }))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(two([DONE], { nodes: undefined }))).toEqual([[at("stopped"), "reason"]]);
    expect(outputs(two([DONE], { nodes: [ref("start"), ref("make")] }))).toEqual([[at("stopped"), "reason"]]);
  });

  it("of its own are all read, and each names all its outputs; of those that stand with a flow around, 20 are, and each names one", () => {
    const names = Array.from({ length: 25 }, (_, i) => `e${i}`);
    const ends = Object.fromEntries(names.map((id) => [id, node("EndNode", id, { outputs: [text("first"), text("second")] })]));
    // red-first-expect: to deeply equal
    expect(outputs(flow({ steps: ends }))).toEqual(names.flatMap((id) => [[at(id), "first"], [at(id), "second"]]));
    const listing = { ...flow(), nodes: ["start", ...names].map(ref) };
    expect(outputs(flow({ steps: inside(listing), components: ends }))).toEqual(names.slice(0, 20).map((id) => [at(id, "sub"), "first"]));
  });

  it("are not those around a flow that has a step of the same id written in place", () => {
    const sub = { ...flow(), nodes: [ref("start"), ref("end"), node("OutputMessageNode", "done", { message: "Ready." })] };
    const around = two([DONE, STOPPED]);
    const holding = (more) => ({ ...around, [COMPONENTS]: { ...around[COMPONENTS], ...inside({ ...sub, ...more }) } });
    expect(outputs(holding({}))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(holding({ nodes: ["start", "end", "done"].map(ref) }))).toEqual([[at("done", "sub"), "answer"]]);
  });

  it("take a value from a step whose id the flow lists, also by a step written in place", () => {
    const withNodes = (...nodes) => two([DONE, STOPPED], { nodes: [...["start", "done", "stopped"].map(ref), ...nodes] });
    expect(outputs(withNodes(make))).toEqual([]);
    // red-first-expect: to deeply equal
    expect(outputs(withNodes())).toEqual([[at("done"), "answer"], [at("stopped"), "reason"]]);
  });

  it("that are its own do not count among the 20 that stand with a flow around", () => {
    const names = Array.from({ length: 25 }, (_, i) => `e${i}`);
    const entries = names.map((id) => [id, node("EndNode", id, { outputs: [text("first")] })]);
    const sub = { ...flow({ components: Object.fromEntries(entries.slice(0, 5)) }), nodes: ["start", ...names].map(ref) };
    // red-first-expect: to deeply equal
    expect(outputs(flow({ steps: inside(sub), components: Object.fromEntries(entries.slice(5)) }))).toEqual(names.map((id) => [at(id, "sub"), "first"]));
  });
});

describe("a step that saves, and its inputs without a source (OAS-RUNTIME-010)", () => {
  const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: { tool: "objects_save", input: { a: "{{ note }}", b: "{{ tone }}" } }, inputs: [text("note"), text("tone")], outputs: [text("id")] });
  const inputs = [text("note"), text("tone")];
  const said = (oas) => scanOasForArtifactParityFindings(oas).filter((f) => f.code === "OAS-RUNTIME-010").map((f) => [inputOf(f.message), f.location]);
  const at = (name = "made-up-agent") => `${COMPONENTS}.save (Flow "${name}")`;
  const NOTE = edge("start", "note", "save", "note");
  const TONE = edge("start", "tone", "save", "tone");

  it("is judged by the edges of the flow that lists it", () => {
    expect(said(flow({ inputs, steps: { save }, edges: [NOTE, TONE] }))).toEqual([]);
    expect(said(flow({ inputs, steps: { save }, edges: [NOTE] }))).toEqual([["tone", at()]]);
    expect(said(flow({ inputs, steps: { save } }))).toEqual([["note", at()], ["tone", at()]]);
    expect(said(flow({ inputs, steps: { save }, nodes: undefined }))).toEqual([["note", at()], ["tone", at()]]);
    expect(said(flow({ inputs, steps: { save: { ...save, inputs: [text("note"), text("note"), text("tone")] } } }))).toEqual([["note", at()], ["tone", at()]]);
    // red-first-expect: to deeply equal
    expect(said(flow({ inputs, components: { save } }))).toEqual([]);
  });

  it("stands with the flow around the one that lists it", () => {
    const sub = (edges) => flow({ steps: inside({ ...flow({ inputs, edges }), nodes: ["start", "save", "end"].map(ref) }), components: { save } });
    // red-first-expect: to deeply equal
    expect(said(sub([NOTE, TONE]))).toEqual([]);
    expect(said(sub([NOTE]))).toEqual([["tone", at("sub")]]);
    // A step that the flow writes in place is not the one around it with the same id.
    const inPlace = { ...flow({ inputs }), nodes: [ref("start"), node("OutputMessageNode", "save", { message: "Ready." }), ref("end")] };
    expect(said(flow({ inputs, steps: { save, ...inside(inPlace) }, edges: [NOTE, TONE] }))).toEqual([]);
    // Of a step that many flows can list, each names the first of its inputs.
    expect(said(sub([]))).toEqual([["note", at("sub")]]);
  });
});

describe("a large flow", () => {
  it("is read in the memory of a run when a very long text stands in place of the components", async () => {
    const files = Object.entries(filesOf({ ...flow(), [COMPONENTS]: "x".repeat(6_000_000) })).map(([path, content]) => ({ path, bytes: Buffer.from(content) }));
    const { state, findings } = await runExtensionCheck({ files });
    const begin = (code) => `The application refuses this flow when an agent is written or changed there (${code}): `;
    const gone = (id, place) => ["flow.reference-without-target", `${begin("component_ref_unresolved")}unresolved $component_ref "${id}" at ${place} (not in local ${COMPONENTS} nor a known global id)`];
    expect([state, findings.map((f) => [f.rule, f.message])]).toEqual(["checked", [
      ["flow.compile-refused", `An installation refuses this flow: ${COMPONENTS}: Invalid input: expected record, received string`],
      ["flow.end-step-not-one", `${begin("end_node_count")}flow must have exactly one EndNode in ${COMPONENTS} (got 0)`],
      gone("end", "nodes.1"),
      gone("start", "nodes.0"),
      gone("start", "start_node"),
      ["flow.start-step-not-one", `${begin("start_node_count")}flow must have exactly one StartNode in ${COMPONENTS} (got 0)`],
    ]]);
  }, 60_000);

  const many = (count, made) => Array.from({ length: count }, (_, i) => made(i));
  const took = (run) => {
    const began = performance.now();
    run();
    return performance.now() - began;
  };

  /** The places of a rule's warnings, and the sentence of one without a place. */
  const report = (found, rule) => found.filter((f) => f.rule === rule).map((f) => f.item ?? f.detail);
  const REFUSED = "The application refuses this flow when an agent is written or changed there";

  it("has the first hundred faults of each rule in the report, and one line with the number of the others", () => {
    const calls = Object.fromEntries(many(250, (i) => [`c${i}`, node("ApiNode", `c${i}`, { url: "{{CINATRA_BASE_URL}}/api/llm-bridge" })]));
    const asks = Object.fromEntries(many(103, (i) => [`a${i}`, node("InputMessageNode", `a${i}`, { outputs: [], metadata: { cinatra: { artifactReview: { targetsInput: "gone" } } } })]));
    const found = fromList(flow({ steps: asks, components: calls }));
    // red-first-expect: to deeply equal
    expect(report(found, AGENT_ID)).toEqual([...many(100, (i) => `${COMPONENTS}.c${i}`), `${REFUSED} (llm_bridge_missing_agent_id): 150 more of these faults are not listed`]);
    expect(report(found, INPUT_STEP)).toEqual([...many(100, (i) => `$.${COMPONENTS}.a${i}`), `${REFUSED} (OAS-RUNTIME-013): 3 more of these faults are not listed`]);
    expect(report(found, REVIEW)).toEqual([...many(100, (i) => `$.${COMPONENTS}.a${i}`), "An installation refuses this flow (OAS-RUNTIME-013): 3 more of these faults are not listed"]);
  });

  it("has each fault in the report when there are a hundred, and every fault where an agent is written", () => {
    const of = (count) => flow({ components: Object.fromEntries(many(count, (i) => [`c${i}`, node("MCPToolBox", `c${i}`, { url: "http://example.com/mcp" })])) });
    const all = (count) => many(count, (i) => `${COMPONENTS}.c${i}.url`);
    expect(report(fromList(of(100)), ADDRESS)).toEqual(all(100));
    const written = validateOasAgentJson(of(101)).filter((sentence) => sentence.startsWith("untrusted_external_url at "));
    expect(written.map((sentence) => sentence.split(" ")[2].slice(0, -1))).toEqual(all(101));
    // red-first-expect: to deeply equal
    expect(report(fromList(of(101)), ADDRESS)).toEqual([...all(100), `${REFUSED} (untrusted_external_url): 1 more of these faults are not listed`]);
  });

  it("has the first hundred steps in the report whose data is a text with the sign of a template", () => {
    const steps = Object.fromEntries(many(102, (i) => [`c${i}`, node("ApiNode", `c${i}`, { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: "{{ all }}" })]));
    // red-first-expect: to deeply equal
    expect(report(fromList(flow({ steps })), "flow.model-step-data-as-text")).toEqual([...many(100, (i) => expect.stringMatching(new RegExp(`\\.c${i}\\.data$`))), "2 more places with data written as such a text are not listed"]);
  });

  it("has at most four thousand characters of a sentence in the report, and a thousand of a place", () => {
    const LONG = "x".repeat(20_000);
    const found = fromList(flow({ components: { [LONG]: node("ApiNode", "write", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge" }) } })).filter((f) => f.rule === AGENT_ID);
    const sentence = `ApiNode ${LONG}`.slice(0, 4_000);
    // red-first-expect: to deeply equal
    expect(found.map((f) => [f.item, f.detail])).toEqual([[`${`${COMPONENTS}.${LONG}`.slice(0, 1_000)}…`, `${REFUSED} (llm_bridge_missing_agent_id): ${sentence}…`]]);
    const [asText] = fromList(flow({ steps: { [LONG]: node("ApiNode", "write", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: "{{ all }}" }) } })).filter((f) => f.rule === "flow.model-step-data-as-text");
    expect([asText.item.length, asText.detail.length < 2_000]).toEqual([1_001, true]);
  });

  it("with many hidden inputs is read in a short time", () => {
    const inputs = many(40_000, (i) => text(`x${i}`));
    const oas = flow({ inputs, start: { inputs, metadata: { cinatra: { hidden: inputs.map((one) => one.title) } } } });
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-014")))).toBeLessThan(10_000);
    expect(found.map((f) => f.location)).toEqual(inputs.map(({ title }) => `inputs[] "${title}" (Flow "made-up-agent")`));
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
    expect(found.map((f) => [f.item, f.detail])).toEqual([[ASK_PLACE, expect.stringContaining('Review step "ask" names its targets input "gone" (metadata.cinatra.artifactReview.targetsInput), but "gone" is not a start input of the root flow')]]);
  }, 60_000);

  it("with many flows that list one saving step with many inputs is read in a short time", () => {
    const inputs = many(5_000, (i) => text(`x${i}`));
    const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "objects_save", input: inputs.map((one) => `{{ ${one.title} }}`) }, inputs });
    const flows = Object.fromEntries(many(4_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: [ref("save")] }]));
    let found;
    expect(took(() => (found = scanOasForArtifactParityFindings(flow({ components: { save, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-010")))).toBeLessThan(10_000);
    // red-first-expect: to deeply equal
    expect(found.map((f) => [f.location, inputOf(f.message)])).toEqual(many(4_000, (i) => [`${COMPONENTS}.save (Flow "f${i}")`, "x0"]));
  }, 60_000);

  it("with many flows that list one saving step with one input many times is read in a short time", () => {
    const save = node("ApiNode", "save", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "objects_save", input: ["{{ note }}", "{{ tone }}"] }, inputs: [...many(30_000, () => text("note")), text("tone")] });
    const flows = Object.fromEntries(many(30_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: [ref("save")], data_flow_connections: [edge("start", "note", "save", "note")] }]));
    let found;
    expect(took(() => (found = scanOasForArtifactParityFindings(flow({ components: { save, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-010")))).toBeLessThan(10_000);
    // red-first-expect: to deeply equal
    expect(found.map((f) => [f.location, inputOf(f.message)])).toEqual(many(30_000, (i) => [`${COMPONENTS}.save (Flow "f${i}")`, "tone"]));
  }, 60_000);

  it("with many flows that list many end steps is read in a short time", () => {
    const ends = Object.fromEntries(many(200, (i) => [`e${i}`, node("EndNode", `e${i}`, { outputs: many(200, (j) => text(`x${j}`)) })]));
    const flows = Object.fromEntries(many(1_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, nodes: Object.keys(ends).map(ref) }]));
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(flow({ components: { ...ends, ...flows } })).filter((f) => f.code === "OAS-RUNTIME-005")))).toBeLessThan(10_000);
    // Each flow names the first output of each of the first 20 end steps.
    // red-first-expect: to deeply equal
    expect(found.map((f) => [f.location, outputOf(f.message)])).toEqual(many(1_000, (i) => many(20, (j) => [`${COMPONENTS}.e${j} (Flow "f${i}")`, "x0"])).flat());
  }, 60_000);

  it("with many flows that supply all outputs of many end steps is read in a short time", () => {
    const names = many(1_000, (i) => text(`x${i}`));
    const ends = Object.fromEntries(many(1_000, (i) => [`e${i}`, node("EndNode", `e${i}`, { outputs: names })]));
    // The end step with an output that nothing supplies is the last of the 20 that are read.
    const listed = ["begin", ...Object.keys(ends).slice(0, 19), "open", ...Object.keys(ends).slice(19)];
    const open = node("EndNode", "open", { outputs: [...names, text("other")] });
    const flows = Object.fromEntries(many(1_000, (i) => [`f${i}`, { component_type: "Flow", id: `f${i}`, inputs: names, start_node: ref("begin"), nodes: listed.map(ref) }]));
    const oas = flow({ components: { begin: node("StartNode", "begin", { inputs: names }), open, ...ends, ...flows } });
    let found;
    expect(took(() => (found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-005")))).toBeLessThan(15_000);
    // red-first-expect: to deeply equal
    expect(found.map((f) => [f.location, outputOf(f.message)])).toEqual(many(1_000, (i) => [`${COMPONENTS}.open (Flow "f${i}")`, "other"]));
  }, 60_000);

  it("does not repeat a long name in each finding", () => {
    const LONG = "x".repeat(20_000);
    const gates = { ...flow(), metadata: { [LONG]: many(500, (i) => node("InputMessageNode", `a${i}`, { outputs: [] })) } };
    const steps = inputGateMountFindings(gates);
    expect(steps.map((f) => /\ba\d+\b/.exec(f.message)?.[0])).toEqual(many(500, (i) => `a${i}`));
    // red-first-expect: to be less than
    expect(Math.max(...steps.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
    const inputs = many(500, (i) => text(`x${i}`));
    const oas = flow({ inputs, start: { inputs, metadata: { cinatra: { hidden: inputs.map((one) => one.title) } } }, metadata: { cinatra: { packageName: LONG, type: "leaf" } } });
    const visible = fromList({ ...oas, id: LONG, start_node: "first", [COMPONENTS]: { ...oas[COMPONENTS], first: node("StartNode", "first", { inputs }) } }).filter((f) => f.rule === VISIBLE);
    const named = inputs.map(({ title }) => `inputs[] "${title}"`);
    expect(visible.map((f) => f.item?.split(" (")[0])).toEqual([...named.slice(0, 100), undefined]);
    expect(Math.max(...visible.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
    const hidden = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-014");
    expect(hidden.map((f) => f.location.split(" (")[0])).toEqual(named);
    expect(Math.max(...hidden.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
  });
});
