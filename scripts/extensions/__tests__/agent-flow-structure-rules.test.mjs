// The faults in the build of a flow (cinatra#7021), as the check of a file list and
// the CI gate report them: a warning with a place, and the sentence with which the
// roads on which an agent is written refuse the flow.

import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { flowStructureErrors } from "../../../packages/extensions/check/src/agent-flow-structure.mjs";
import { runExtensionCheck } from "../../../packages/extensions/check/src/run-check.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { validateOasAgentJson } from "../../../packages/agents/src/validate-agent-json";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const NAME = "@example-org/made-up-agent";
const OLD = "flow.old-field";
const FIELD = "flow.agent-step-field-invalid";
const TARGET = "flow.reference-without-target";
const TWICE = "flow.node-listed-twice";
const START = "flow.start-step-not-one";
const END = "flow.end-step-not-one";
const RULES = { [OLD]: "legacy_field", [FIELD]: "agent_node_field_invalid", [TARGET]: "component_ref_unresolved", [TWICE]: "duplicate_node_reference", [START]: "start_node_count", [END]: "end_node_count" };

const HOLDER = "$.$referenced_components";
const ref = (id) => ({ $component_ref: id });
const node = (component_type, id, more = {}) => ({ component_type, id, name: id, ...more });
/** A sound flow; a test changes one part. */
const flow = ({ cinatra = {}, components = {}, ...root } = {}) => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf", ...cinatra } },
  inputs: [],
  outputs: [],
  start_node: ref("start"),
  nodes: [ref("start"), ref("end")],
  control_flow_connections: [node("ControlFlowEdge", "go", { from_node: ref("start"), to_node: ref("end") })],
  data_flow_connections: [],
  $referenced_components: { start: node("StartNode", "start", { inputs: [] }), end: node("EndNode", "end", { outputs: [] }), ...components },
  ...root,
});
const asking = (cinatra) => flow({ components: { ask: node("AgentNode", "ask", { agent: ref("helper"), metadata: { cinatra } }), helper: node("Agent", "helper") } });
const at = (field) => `${HOLDER}.ask.metadata.cinatra.${field}`;
const inner = (sub) => flow({ components: { inner: node("FlowNode", "inner", { subflow: { component_type: "Flow", id: "sub", ...sub } }) } });
const OLD_FIELDS = ["formatVersion", "executionMode", "approvalPolicy", "compiledPlan", "inputSchema", "outputSchema", "prompt", "taskSpec"];

const FAULTS = [
  ["the old name of the kind at the root", flow({ componentType: "Flow" }), [[OLD, "$.componentType"]]],
  ...OLD_FIELDS.map((field) => [`the old field ${field} in the metadata`, flow({ cinatra: { [field]: null } }), [[OLD, `$.metadata.cinatra.${field}`]]]),
  ["an unknown owner of the approval", asking({ hitlOwnedBy: "parent" }), [[FIELD, at("hitlOwnedBy")]]],
  ["an owner of the approval in other letters", asking({ hitlOwnedBy: "childagent" }), [[FIELD, at("hitlOwnedBy")]]],
  ["an owner of the approval that is null", asking({ hitlOwnedBy: null }), [[FIELD, at("hitlOwnedBy")]]],
  ["a surface name on a step that owns its approval", asking({ hitlOwnedBy: "self", a2uiSurfaceIdOverride: "card" }), [[FIELD, at("a2uiSurfaceIdOverride")]]],
  ["a surface name without an owner of the approval", asking({ a2uiSurfaceIdOverride: "card" }), [[FIELD, at("a2uiSurfaceIdOverride")]]],
  ["an approval flag that is a text", asking({ requiresApproval: "true" }), [[FIELD, at("requiresApproval")]]],
  ["three such fields on one step", asking({ hitlOwnedBy: "parent", a2uiSurfaceIdOverride: "card", requiresApproval: 1 }), [[FIELD, at("hitlOwnedBy")], [FIELD, at("a2uiSurfaceIdOverride")], [FIELD, at("requiresApproval")]]],
  ["a start step that is not there", flow({ start_node: ref("gone") }), [[TARGET, "$.start_node"]]],
  ["a listed step that is not there", flow({ nodes: [ref("start"), ref("gone"), ref("end")] }), [[TARGET, "$.nodes[1]"]]],
  ["an edge to a step that is not there", flow({ control_flow_connections: [node("ControlFlowEdge", "go", { from_node: ref("start"), to_node: ref("gone") })] }), [[TARGET, "$.control_flow_connections[0].to_node"]]],
  ["three references to nothing, in the order of the document", flow({ start_node: ref("gone"), nodes: [ref("start"), ref("lost"), ref("end")], components: { ask: node("AgentNode", "ask", { agent: ref("away") }) } }), [[TARGET, "$.start_node"], [TARGET, "$.nodes[1]"], [TARGET, `${HOLDER}.ask.agent`]]],
  ["a reference in a list within a list", flow({ metadata: { cinatra: { more: [[1, ref("gone")]] } } }), [[TARGET, "$.metadata.cinatra.more[0][1]"]]],
  ["a reference in other letters", flow({ start_node: ref("Start") }), [[TARGET, "$.start_node"]]],
  ["a reference with an accent written in another way", flow({ components: { "caf\u00e9": node("Agent", "a") }, nodes: [ref("start"), ref("cafe\u0301"), ref("end")] }), [[TARGET, "$.nodes[1]"]]],
  ["a reference named as a part that each object has", flow({ start_node: ref("constructor") }), [[TARGET, "$.start_node"]]],
  ["a reference of an inner flow to a step of the outer one", inner({ start_node: ref("start"), $referenced_components: {} }), [[TARGET, `${HOLDER}.inner.subflow.start_node`]]],
  ["a reference in a step of an inner flow to a step of the outer one", inner({ $referenced_components: { deep: { agent: ref("start") } } }), [[TARGET, `${HOLDER}.inner.subflow.$referenced_components.deep.agent`]]],
  ["a reference in a document whose root is no flow", flow({ component_type: "Agent", nodes: [], control_flow_connections: [] }), [[TARGET, "$.start_node"]]],
  ["a step listed twice", flow({ nodes: [ref("start"), ref("end"), ref("end")] }), [[TWICE, "$.nodes[2]"]]],
  ["a step listed three times", flow({ nodes: [ref("end"), ref("start"), ref("end"), ref("end")] }), [[TWICE, "$.nodes[2]"], [TWICE, "$.nodes[3]"]]],
  ["two start steps", flow({ components: { second: node("StartNode", "second") } }), [[START, HOLDER]]],
  ["a start step written in place", flow({ start_node: node("StartNode", "start"), nodes: [ref("end")], control_flow_connections: [], $referenced_components: { end: node("EndNode", "end") } }), [[START, HOLDER]]],
  ["two end steps", flow({ components: { second: node("EndNode", "second") } }), [[END, HOLDER]]],
  ["an end step that is null", flow({ components: { end: null } }), [[END, HOLDER]]],
  ["a reference named as the length of a list, in place of the components", { component_type: "Flow", start_node: ref("length"), $referenced_components: [] }, [[TARGET, "$.start_node"], [START, HOLDER], [END, HOLDER]]],
  ["an empty document", {}, [[START, HOLDER], [END, HOLDER]]],
  ["components that are a list of nothing", { component_type: "Flow", $referenced_components: [null] }, [[START, HOLDER], [END, HOLDER]]],
  ["one fault of each kind", { ...asking({ requiresApproval: "no" }), componentType: "Flow", start_node: ref("gone"), nodes: [ref("ask"), ref("ask")], control_flow_connections: [], $referenced_components: { ask: asking({ requiresApproval: "no" }).$referenced_components.ask, helper: node("Agent", "helper") } }, [[OLD, "$.componentType"], [FIELD, at("requiresApproval")], [TARGET, "$.start_node"], [TWICE, "$.nodes[1]"], [START, HOLDER], [END, HOLDER]]],
];

const SOUND = [
  ["a sound flow", flow()],
  ["a step that leaves its approval to a child agent and names the surface", asking({ hitlOwnedBy: "childAgent", a2uiSurfaceIdOverride: "card", requiresApproval: true })],
  ["a step that owns its approval", asking({ hitlOwnedBy: "self", requiresApproval: false })],
  ["an inner flow with its own steps", inner({ start_node: ref("deep"), nodes: [ref("deep")], $referenced_components: { deep: node("StartNode", "deep") } })],
  ["an inner flow that holds no steps of its own and refers to those around it", inner({ start_node: ref("start") })],
  ["an inner flow with a text in place of its steps, which refers to those around it", inner({ start_node: ref("start"), $referenced_components: "text" })],
  ["an inner flow whose steps hold one with the name of a reference", inner({ start_node: ref("deep"), $referenced_components: { $component_ref: "gone", deep: node("StartNode", "deep") } })],
  ["a reference on a flow that has its own steps, which the roads on which an agent is written accept too", inner({ ...ref("gone"), $referenced_components: { deep: node("Agent", "deep") } })],
  ["the words of the old fields in other places", flow({ components: { ask: node("ApiNode", "ask", { componentType: "ApiNode", data: { prompt: "a", taskSpec: {} }, metadata: { cinatra: { prompt: "a" } } }) } })],
  ["the fields of an agent step on a step of another kind", flow({ components: { call: node("ApiNode", "call", { metadata: { cinatra: { hitlOwnedBy: "parent", requiresApproval: "yes" } } }) } })],
  ["a reference with letters of another script", flow({ components: { "\u0448\u0430\u0433": node("Agent", "a") }, nodes: [ref("start"), ref("\u0448\u0430\u0433"), ref("end")] })],
  ["what stands beside a reference in the same object", flow({ start_node: { ...ref("start"), more: ref("gone") } })],
  ["two steps written in place", flow({ nodes: [ref("start"), node("ApiNode", "a"), node("ApiNode", "b"), ref("end")] })],
  ["a reference that is no text", flow({ nodes: [ref("start"), ref(1), ref(1), ref("end")] })],
];
/** Values of another type than expected, in each place that is read. */
const ODD = [null, 1, true, "text", [], [null], {}];
const ODD_DOCUMENTS = ODD.flatMap((value) => [
  ["a component", flow({ components: { odd: value } })],
  ["the metadata", flow({ metadata: value })],
  ["metadata.cinatra", flow({ metadata: { cinatra: value } })],
  ["the metadata of an agent step", flow({ components: { ask: node("AgentNode", "ask", { metadata: value }) } })],
  ["metadata.cinatra of an agent step", asking(value)],
  ["the list of steps", flow({ nodes: value })],
  ["a listed step", flow({ nodes: [value, ref("start"), value, ref("end")] })],
  ["the steps of an inner flow", inner({ $referenced_components: value })],
].map(([where, oas]) => [`${JSON.stringify(value)} as ${where}`, oas]));

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A README that meets the README contract. */
const README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";
/** The fields that the manifest of an agent has besides, so that nothing else refuses the package. */
const MANIFEST = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "t", sourceVersionId: "v", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null, dependencies: [] };
const pack = (oas, kind = "agent") => ({
  "README.md": README,
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind, sdkAbiRange: "^2", ...MANIFEST } }),
  "cinatra/oas.json": JSON.stringify(oas),
});
const ofBuild = (findings) => findings.filter((f) => f.rule in RULES);
const fromList = (files) => {
  const { findings } = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));
  expect(findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
  return ofBuild(findings);
};
function folderOf(files) {
  const root = mkdtempSync(join(tmpdir(), "agent-flow-structure-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
function fromGate(files) {
  const result = runConformanceGate({ packageDir: folderOf(files), sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  expect({ blocking: result.blocking, conform: result.conform }).toEqual({ blocking: [], conform: true });
  return ofBuild(result.advisory);
}

describe("a fault in the build of a flow is a warning of the check", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("in the check of a file list: %s", (_, oas, expected) => {
    const found = fromList(pack(oas));
    expect(found.map((f) => [f.rule, f.item])).toEqual(expected);
    for (const f of found) expect(f).toMatchObject({ severity: "advisory", file: "cinatra/oas.json" });
  });

  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("in the CI gate, which passes: %s", (_, oas, expected) => {
    expect(fromGate(pack(oas)).map((f) => [f.rule, f.item])).toEqual(expected);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(FAULTS)("the roads on which an agent is written refuse with the same sentence: %s", (_, oas, expected) => {
    const found = fromList(pack(oas));
    expect(found.map((f) => f.rule)).toEqual(expected.map(([rule]) => rule));
    const said = flowStructureErrors(oas);
    expect(found.map((f) => f.detail)).toEqual(
      said.map((sentence, i) => `The application refuses this flow when an agent is written or changed there (${RULES[found[i].rule]}): ${sentence}`),
    );
    // Another rule of those roads, on outside addresses, does not read a component that is null yet:
    // they end with an error before they give a sentence.
    if (Object.values(oas.$referenced_components ?? {}).includes(null)) {
      expect(() => validateOasAgentJson(oas)).toThrow(TypeError);
      return;
    }
    expect(validateOasAgentJson(oas)).toEqual(expect.arrayContaining(said));
  });

  // The sentences as main wrote them before the rules were part of the check.
  const SENTENCES = [
    [OLD, flow({ componentType: "Flow" }), "legacy field componentType must not appear in cinatra/oas.json"],
    [OLD, flow({ cinatra: { prompt: "a" } }), "legacy field metadata.cinatra.prompt must not appear in cinatra/oas.json (derived at compile time or moved to Agent.system_prompt)"],
    [FIELD, asking({ hitlOwnedBy: "parent" }), 'AgentNode ask.metadata.cinatra.hitlOwnedBy must be "childAgent" or "self" (got "parent")'],
    [FIELD, asking({ a2uiSurfaceIdOverride: "card" }), 'AgentNode ask.metadata.cinatra.a2uiSurfaceIdOverride only valid when hitlOwnedBy === "childAgent"'],
    [FIELD, asking({ requiresApproval: "true" }), "AgentNode ask.metadata.cinatra.requiresApproval must be a boolean"],
    [TARGET, flow({ control_flow_connections: [node("ControlFlowEdge", "go", { from_node: ref("start"), to_node: ref("gone") })] }), 'unresolved $component_ref "gone" at control_flow_connections.0.to_node (not in local $referenced_components nor a known global id)'],
    [TWICE, flow({ nodes: [ref("start"), ref("end"), ref("end")] }), "duplicate node reference in nodes array: end"],
    [START, flow({ components: { second: node("StartNode", "second") } }), "flow must have exactly one StartNode in $referenced_components (got 2)"],
    [END, flow({ components: { second: node("EndNode", "second") } }), "flow must have exactly one EndNode in $referenced_components (got 2)"],
  ];
  // red-first-expect: expected [] to deeply equal
  it.each(SENTENCES)("%s says its sentence in the check: %#", (rule, oas, sentence) => {
    expect(fromList(pack(oas)).map((f) => [f.rule, f.detail])).toEqual([[rule, `The application refuses this flow when an agent is written or changed there (${RULES[rule]}): ${sentence}`]]);
  });

  it.each(SENTENCES)("%s says its sentence where an agent is written: %#", (_, oas, sentence) => {
    expect(validateOasAgentJson(oas)).toContain(sentence);
  });

  it("the roads on which an agent is written accept a reference on a flow that has its own steps", () => {
    const [, oas] = SOUND.find(([name]) => name.startsWith("a reference on a flow"));
    expect(validateOasAgentJson(oas)).toEqual([]);
  });

  it.each(SOUND)("nothing for %s", (_, oas) => {
    expect(fromList(pack(oas))).toEqual([]);
    expect(fromGate(pack(oas))).toEqual([]);
    expect(flowStructureErrors(oas)).toEqual([]);
  });

  const many = (cinatra) => flow({ components: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`ask${i}`, node("AgentNode", `ask${i}`, { metadata: { cinatra } })])) });
  const MANY = [
    ["steps listed twice", TWICE, flow({ nodes: [ref("start"), ...Array(150_000).fill(ref("end"))] }), 149_999],
    ["references to nothing under a very long name", TARGET, flow({ metadata: { ["x".repeat(32_768)]: Array(8_300).fill(ref("gone")) } }), 8_300],
    ["wrong owners of the approval", FIELD, many({ hitlOwnedBy: "parent" }), 101],
    ["surface names without an owner of the approval", FIELD, many({ a2uiSurfaceIdOverride: "card" }), 101],
    ["wrong approval flags", FIELD, many({ requiresApproval: "yes" }), 101],
  ];
  // red-first-expect: to deeply equal
  it.each(MANY)("lists the first hundred and counts the others: %s", (_, rule, oas, count) => {
    const found = fromGate(pack(oas));
    expect(found.map((f) => f.rule)).toEqual(Array(101).fill(rule));
    expect(found.at(-1).detail).toContain(`: ${count - 100} more of these faults are not listed`);
    expect(found.at(-1).item).toBeUndefined();
    expect(flowStructureErrors(oas)).toHaveLength(count);
  });

  it("cuts a sentence and a place after a thousand characters", () => {
    const [found] = fromGate(pack(flow({ metadata: { ["x".repeat(2_000)]: ref("g".repeat(2_000)) } })));
    const sentence = `unresolved $component_ref "${"g".repeat(2_000)}`.slice(0, 1_000);
    // red-first-expect: to deeply equal
    expect([found?.item, found?.detail]).toEqual([`$.metadata.${"x".repeat(989)}…`, `The application refuses this flow when an agent is written or changed there (component_ref_unresolved): ${sentence}…`]);
  });

  it("lists each of a hundred", () => {
    const found = fromGate(pack(flow({ nodes: [ref("start"), ...Array(101).fill(ref("end"))] })));
    // red-first-expect: to deeply equal
    expect(found.map((f) => f.item)).toEqual(Array.from({ length: 100 }, (_, i) => `$.nodes[${i + 2}]`));
  });

  // The warnings of another rule, which gives one for each step: more than a call takes arguments.
  it("the command line prints each warning when there are very many", () => {
    const steps = Object.fromEntries(Array.from({ length: 150_000 }, (_, i) => [`s${i}`, { component_type: "ApiNode", id: `s${i}`, url: "/api/llm-bridge" }]));
    const root = folderOf(pack(flow({ cinatra: { llm: {} }, components: steps })));
    const run = (...more) => spawnSync(process.execPath, [join(REPO_ROOT, "scripts/extensions/conformance-gate.mjs"), "--package", root, ...more], { encoding: "utf8", maxBuffer: 2 ** 29 });
    const printed = run();
    // red-first-expect: to deeply equal
    expect({ status: printed.status, warnings: printed.stdout.split("WARN  [flow.model-step-without-model]").length - 1, last: printed.stdout.trimEnd().split("\n").at(-1) }).toEqual({ status: 0, warnings: 150_000, last: "  conform" });
    const asJson = run("--json");
    expect(asJson.status).toBe(0);
    expect(JSON.parse(asJson.stdout).advisory.filter((f) => f.rule === "flow.model-step-without-model")).toHaveLength(150_000);
  }, 60_000);

  it("nothing for a package of another kind", () => {
    expect(fromList(pack({}, "skill"))).toEqual([]);
  });
});

describe("the build of an odd document", () => {
  // red-first-expect: to not throw an error but
  it.each(ODD_DOCUMENTS)("is read: %s", (_, oas) => {
    expect(() => flowStructureErrors(oas)).not.toThrow();
    expect(() => fromList(pack(oas))).not.toThrow();
  });

  it("is read when it is nested very deeply", () => {
    let held = ref("gone");
    for (let i = 0; i < 50_000; i += 1) held = i % 2 ? [held] : { a: held };
    const oas = flow({ held });
    // red-first-expect: to not throw an error but
    expect(() => flowStructureErrors(oas)).not.toThrow();
    expect(flowStructureErrors(oas)).toEqual([expect.stringContaining('unresolved $component_ref "gone" at held.')]);
  });

  // The service that runs the check gives it 512 MB.
  it.each([
    ["a very long list of numbers", "oas.metadata.samples = Array(3_000_000).fill(0)", 0],
    ["a very long list of numbers in place of the components", "oas.nodes = [], oas.start_node = null, oas.control_flow_connections = [], oas.$referenced_components = Array(6_000_000).fill(0)", 2],
    ["a very long text in place of the components", "oas.nodes = [], oas.start_node = null, oas.control_flow_connections = [], oas.$referenced_components = 'x'.repeat(6_000_000)", 2],
  ])("is read in little memory when it holds %s", async (_, change, count) => {
    const source = new URL("../../../packages/extensions/check/src/agent-flow-structure.mjs", import.meta.url).href;
    const code = `import(${JSON.stringify(source)}).then(({ flowStructureErrors }) => {
      const oas = JSON.parse(${JSON.stringify(JSON.stringify(flow()))});
      ${change};
      require("node:worker_threads").parentPort.postMessage(flowStructureErrors(oas).length);
    });`;
    const worker = new Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    expect(await new Promise((answer) => worker.once("message", answer).once("error", (err) => answer(err.code)))).toBe(count);
    await worker.terminate();
  });

  it("is read in the memory of a run when the way to many faults has many long names", async () => {
    let samples = Array(105).fill(ref("gone"));
    for (let i = 0; i < 1_500; i += 1) samples = { [`${"x".repeat(950)}\u5b57${i}`]: samples };
    const { state, findings = [] } = await runExtensionCheck({ files: Object.entries(pack(flow({ metadata: { samples } }))).map(([path, text]) => ({ path, bytes: Buffer.from(text) })) });
    // red-first-expect: to deeply equal
    expect({ state, found: findings.filter((f) => f.rule === TARGET).length }).toEqual({ state: "checked", found: 101 });
  });

  it("is read when a wrong field of an agent step is nested very deeply", () => {
    let held = 0;
    for (let i = 0; i < 50_000; i += 1) held = [held];
    // red-first-expect: to not throw an error but
    expect(() => flowStructureErrors(asking({ hitlOwnedBy: held }))).not.toThrow();
    expect(flowStructureErrors(asking({ hitlOwnedBy: held }))).toEqual(['AgentNode ask.metadata.cinatra.hitlOwnedBy must be "childAgent" or "self" (got a value too long or nested too deeply to show)']);
  });

  it("is still refused where an agent is written when two steps stand in place", () => {
    const [, oas] = SOUND.find(([name]) => name === "two steps written in place");
    expect(validateOasAgentJson(oas).filter((error) => error.startsWith("nodes."))).toHaveLength(2);
  });
});
