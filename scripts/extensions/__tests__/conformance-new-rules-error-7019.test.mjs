// cinatra#7019, first stage: the rules that came as warnings refuse in the check of a repository and at a
// submission. Two of them stay warnings until core's pins state what they ask for (cinatra#6409).
// Every package here is made up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { RULES_BY_PART } from "../../../packages/extensions/check/src/index.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const NAME = "@example-org/made-up-agent";
const ref = (id) => ({ $component_ref: id });
const step = (more = {}) => ({ component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", inputs: [], outputs: [], ...more });
const ask = (id, data) => step({ id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: { agent_id: "made-up", ...data } });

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

const entry = (kind) => ({ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" }, kind });

const textsOf = (cinatra = {}, document = flow()) => ({
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "Apache-2.0", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: [], sdkAbiRange: "^2", ...cinatra } }),
  "cinatra/oas.json": JSON.stringify(document),
});

const roots = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** The check in the repository of the extension, without the list of known findings. */
function repository(texts) {
  const packageDir = mkdtempSync(join(tmpdir(), "new-rules-"));
  roots.push(packageDir);
  for (const [path, text] of Object.entries(texts)) {
    mkdirSync(dirname(join(packageDir, path)), { recursive: true });
    writeFileSync(join(packageDir, path), text);
  }
  const result = runConformanceGate({ packageDir, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra).toBe(false);
  return { errors: result.blocking.map((f) => f.rule), warnings: result.advisory.map((f) => f.rule) };
}

/** What the check at a submission says of one rule. */
const submission = async (texts, rule) =>
  (await findingsOf({ files: Object.entries(texts).map(([path, text]) => ({ path, bytes: Buffer.from(text) })) })).filter((f) => f.rule === rule).map((f) => f.severity ?? "error");

const REFUSED = [
  ["a flow without an id", {}, { ...flow(), id: undefined }, "flow.compile-refused"],
  ["an address of the environment in a step", {}, flow({ call: step({ url: "{{INTERNAL_URL}}/x" }) }), "flow.environment-placeholder"],
  ["the data of a model step written as a text", {}, flow({ ask: step({ id: "ask", name: "ask", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: "{{ payload }}" }) }), "flow.model-step-data-as-text"],
  ["a written need that the flow does not state", { llmRequirements: [{ preferredProvider: "example-b" }] }, flow({ ask: ask("ask", { cinatra_llm: { preferredProvider: "example-a" } }) }), "manifest.agent-llm-requirements-differs"],
  ["a written need in another form", { llmRequirements: "example-a" }, flow(), "manifest.agent-llm-requirements-malformed"],
  ["the retired kind", { kind: "workflow" }, flow(), "manifest.kind-retired"],
  ["a dependency entry of the retired kind", { dependencies: [entry("workflow")] }, flow(), "manifest.dependency-kind-retired"],
];

describe("a rule that no pinned extension breaks", () => {
  it.each(REFUSED)("refuses %s, in the repository and at a submission", async (_case, cinatra, document, rule) => {
    const gate = repository(textsOf(cinatra, document));
    expect(gate.warnings).not.toContain(rule);
    expect(gate.errors).toContain(rule);
    const said = await submission(textsOf(cinatra, document), rule);
    expect(said.length).toBeGreaterThan(0);
    expect(new Set(said)).toEqual(new Set(["error"]));
  });

  it("refuses by every finding of the flow of a broken agent", () => {
    const gate = repository(textsOf({}, { component_type: "Flow" }));
    const flowRules = (rules) => rules.filter((rule) => RULES_BY_PART.agentFlow.includes(rule));
    expect(flowRules(gate.warnings)).toEqual([]);
    expect(flowRules(gate.errors).length).toBeGreaterThan(0);
  });

  it.each([
    ["flow.model-step-data-as-text", (i) => step({ id: `s${i}`, name: `s${i}`, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: "{{ payload }}" })],
    ["flow.compile-refused", (i) => ({ component_type: "ParallelFlowNode", id: `s${i}`, name: `s${i}`, subflows: [] })],
  ])("counts the line that sums the further places of %s as an error", (rule, component) => {
    const components = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`s${i}`, component(i)]));
    const gate = repository(textsOf({}, flow(components)));
    expect(gate.warnings).not.toContain(rule);
    expect(gate.errors.filter((found) => found === rule)).toHaveLength(101);
  });
});

describe("the two rules that wait for core's pins (cinatra#6409)", () => {
  it("warn of a missing SDK version statement, in the repository and at a submission", async () => {
    const texts = textsOf({ sdkAbiRange: undefined });
    expect(repository(texts).warnings).toContain("manifest.sdk-abi-range-missing");
    expect(await submission(texts, "manifest.sdk-abi-range-missing")).toEqual(["advisory"]);
  });

  it("warn of a missing need for a model in the repository, which a submission refuses", async () => {
    const texts = textsOf({}, flow({ ask: ask("ask", { cinatra_llm: { preferredProvider: "example-a" } }) }));
    expect(repository(texts).warnings).toContain("manifest.agent-llm-requirements-missing");
    expect(await submission(texts, "manifest.agent-llm-requirements-missing")).toEqual(["error"]);
  });
});
