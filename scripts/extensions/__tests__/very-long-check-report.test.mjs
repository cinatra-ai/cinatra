// A very long report of the extension check (cinatra#7021): of each flow rule it has the
// first hundred faults and the number of the others, it is given whole, and an error in it
// stays an error. MANY is above what one call takes as arguments.

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { partitionAgainstBaseline } from "../../../packages/extensions/check/src/index.mjs";
import { runLintPolicyScan, validateOasAgentJson } from "../../../packages/agents/src/validate-agent-json";
import { scanOasForRuntimeInvariantFindings } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const GOOD_AGENT = join(REPO_ROOT, "packages/extensions/check/test-packages/agent-good");
const MANY = 200_000;
const RULES = ["flow.model-step-without-model", "flow.model-step-without-agent-id"];
const ERROR = "manifest.requested-host-ports-unknown";

const root = mkdtempSync(join(tmpdir(), "long-report-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = (id, more = {}) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", data: {}, inputs: [], outputs: [], ...more });
const calls = (count, more) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`call${i}`, call(`call${i}`, more)]));
/** The flow of the good test agent with these steps besides its own. It lists the step `save`, as the rule on that step asks. */
const flowWith = (components = {}, more = {}) => {
  const good = JSON.parse(readFileSync(join(GOOD_AGENT, "cinatra/oas.json"), "utf8"));
  const nodes = components.save ? [...good.nodes, { $component_ref: "save" }] : good.nodes;
  return { ...good, nodes, ...more, $referenced_components: { ...good.$referenced_components, ...components } };
};

/** The good test agent with `count` model steps that break two rules each, and one error: it asks for a host port that does not exist. */
function packageWith(count) {
  const at = mkdtempSync(join(root, "package-"));
  cpSync(GOOD_AGENT, at, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(at, "package.json"), "utf8"));
  // With a `files` list the package says what it publishes, so no rule asks for one and the report ends with its flow findings.
  writeFileSync(join(at, "package.json"), JSON.stringify({ ...pkg, files: ["cinatra"], cinatra: { ...pkg.cinatra, requestedHostPorts: ["plum"] } }));
  const good = flowWith();
  const cinatra = { ...good.metadata?.cinatra, llm: { provider: "openai", model: "a-model" } };
  const oas = flowWith(calls(count, { url: "{{CINATRA_BASE_URL}}/api/llm-bridge" }), { metadata: { ...good.metadata, cinatra } });
  writeFileSync(join(at, "cinatra/oas.json"), JSON.stringify(oas));
  return at;
}
/** The steps that the findings of both rules name, and the number in the last finding of each. */
const listed = (findings) => RULES.map((rule) => findings.filter((f) => f.rule === rule).map((f) => f.item?.split(".").at(-1) ?? /\): (\d+) more of these/.exec(f.detail)?.[1]));
const LISTED = (count) => RULES.map(() => [...Array.from({ length: 100 }, (_, i) => `call${i}`), `${count - 100}`]);
const others = (findings) => findings.filter((f) => !RULES.includes(f.rule)).map((f) => f.rule);
// The one error of the package, and the form of the model settings that the flow states to make the second rule fire.
const OTHER_ERRORS = [ERROR, "flow.model-settings-form"];

describe("a very long report", () => {
  it("of the gate has the first hundred findings of each rule and the number of the others, beside the other errors of the package", () => {
    const result = runConformanceGate({ packageDir: packageWith(MANY), sdkRoot: REPO_ROOT, baseline: {} });
    // red-first-expect: to deeply equal
    expect(listed(result.blocking)).toEqual(LISTED(MANY));
    expect(others(result.blocking)).toEqual(OTHER_ERRORS);
    expect(result.conform).toBe(false);
  }, 120_000);

  it.each([["as JSON", ["--json"]], ["as lines", []]])("of the command line arrives whole through a pipe: %s", (_, options) => {
    const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/extensions/conformance-gate.mjs"), "--package", packageWith(5_000), ...options], { encoding: "utf8", maxBuffer: 2 ** 28 });
    expect(run.status, run.stderr).toBe(1);
    // More than a pipe takes at once.
    expect(run.stdout.length).toBeGreaterThan(2 ** 16);
    // red-first-expect: to deeply equal
    if (options.length === 0) {
      const lines = run.stdout.split("\n");
      expect(RULES.map((rule) => lines.filter((line) => line.startsWith(`  FAIL  [${rule}]`)).length), "the report ends early").toEqual([101, 101]);
      // The whole line on the faults left out, one of each rule (100 of 5,000 are listed); the second ends the report, with its line break.
      const last = Object.entries({ "flow.model-step-without-agent-id": "llm_bridge_missing_agent_id", "flow.model-step-without-model": "OAS-RUNTIME-006" }).map(([rule, code]) =>
        `  FAIL  [${rule}] cinatra/oas.json: The application refuses this flow when an agent is written or changed there (${code}): 4900 more of these faults are not listed`);
      expect(lines.filter((line) => line.includes("more of these faults")), "a last line is cut").toEqual(last);
      expect(lines.slice(-2), "the report ends early").toEqual([last[1], ""]);
    } else {
      expect(run.stdout.endsWith("}\n"), "the report ends early").toBe(true);
      const result = JSON.parse(run.stdout);
      expect([listed(result.blocking), others(result.blocking)]).toEqual([LISTED(5_000), OTHER_ERRORS]);
    }
  }, 120_000);

  it("is parted in a short time, and one error among the warnings stays an error", () => {
    const warning = () => ({ rule: "a.warning", file: "a", severity: "advisory", detail: "" });
    const error = { rule: "an.error", file: "a", detail: "" };
    const findings = [...Array.from({ length: MANY / 2 }, warning), error, ...Array.from({ length: MANY / 2 }, warning)];
    const began = performance.now();
    const { advisory, blocking, known } = partitionAgainstBaseline("@example-org/made-up-agent", findings, {}, false, "list.json");
    const took = performance.now() - began;
    expect([advisory.length, blocking, known]).toEqual([MANY, [error], []]);
    expect(took).toBeLessThan(2_000);
  }, 60_000);

  it("of the validation of a written agent holds each refusal", () => {
    const share = () => ({ title: "share", type: "number", default: 1 });
    // red-first-expect: Maximum call stack size exceeded
    const refused = validateOasAgentJson(flowWith({}, { metadata: { shares: Array.from({ length: MANY }, share) } }));
    expect(refused.filter((text) => text.startsWith("OAS-RUNTIME-003 ")).length).toBe(MANY);
  }, 60_000);

  it("of the fixed rule check holds each warning on an input without a source", () => {
    const names = Array.from({ length: MANY }, (_, i) => `x${i}`);
    const save = call("save", {
      url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
      data: { tool: "objects_save", input: names.map((name) => `{{ ${name} }}`) },
      inputs: names.map((title) => ({ title, type: "string" })),
    });
    // red-first-expect: Maximum call stack size exceeded
    expect(runLintPolicyScan(flowWith({ save }), null).filter((f) => f.code === "OAS-RUNTIME-010").length).toBe(MANY);
  }, 60_000);

  const LONG = "x".repeat(20_000);
  it.each([
    ["conditions below a long key", flowWith({}, { metadata: { [LONG]: Array(500).fill("{{ a ? b : c }}") } }), "OAS-RUNTIME-002"],
    ["numbers below a long key", flowWith({}, { metadata: { [LONG]: Array(500).fill({ title: "share", type: "number", default: 1 }) } }), "OAS-RUNTIME-003"],
    ["steps of a flow with a long id", flowWith(calls(500, { data: { run: "{{ agent_run_id }}" } }), { id: LONG, nodes: Object.keys(calls(500)).map((name) => ({ $component_ref: name })) }), "OAS-RUNTIME-004"],
  ])("does not repeat a long name in each finding: %s", (_, oas, code) => {
    const found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === code);
    expect(found.length).toBe(500);
    // red-first-expect: to be less than
    expect(Math.max(...found.map((f) => JSON.stringify(f).length))).toBeLessThan(4_000);
  });
});
