// cinatra#6431: a model step that declares its tool list keeps its skill by naming the built-in tool that delivers
// it. The run's offer filter keeps a built-in tool (the skill shell, the container skills) when the step's list
// carries its KIND ("shell", "container_skills"), and only then. The step tools check must accept such a list: a
// built-in kind of the run is provided by core. Made-up packs (`@example-org/...`), each committed in its own git
// repository and pinned in a made-up lock, against a made-up core, as in step-tools-provided-gate.test.mjs.
// red-first-pin: a passthrough step naming a built-in kind still fails
// red-first-pin: the run's form check accepts a list that names the built-in kinds

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../step-tools-provided-gate.mjs");
  } catch (err) {
    expect.fail(`the step tools check does not load: ${err?.message ?? err}`);
  }
}

let product;
async function check(root) {
  const g = await gate();
  product ??= await g.loadProduct();
  return g.runCheck({ repoRoot: root, env: envWithoutBase(), product });
}

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const MODEL_BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

const modelStep = (id, tools) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, metadata: { cinatra: { tools } } });
const passStep = (id, tool) => ({ component_type: "ApiNode", id, name: id, url: PASSTHROUGH, http_method: "POST", data: { tool, input: {} } });

function flow(steps) {
  const chain = ["start", ...steps.map((s) => s.id), "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "f",
    name: "f",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: { $component_ref: chain[i] }, to_node: { $component_ref: to } })),
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Start" },
      end: { component_type: "EndNode", id: "end", name: "End" },
      ...Object.fromEntries(steps.map((s) => [s.id, s])),
    },
  };
}

/** A fixture root with one made-up agent pack whose flow holds `steps`, pinned in the dev lock. */
function makeRoot(steps) {
  const at = mkdtempSync(join(tmpdir(), "step-tools-builtin-kind-"));
  roots.push(at);
  const name = "@example-org/writer-agent";
  const base = join(at, "extensions", "example-org", "writer-agent");
  writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent", dependencies: [] } });
  writeFile(join(base, "cinatra", "oas.json"), flow(steps));
  git(base, "init", "-q");
  git(base, "add", "-A");
  git(base, "commit", "-qm", "pin");
  const sha = git(base, "rev-parse", "HEAD");
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [{ packageName: name, resolvedSha: sha }] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: { [name]: "https://example.invalid/x.git" } } });
  writeFile(join(at, "src/app/api/agents/passthrough/route.ts"), `const ALLOWED_TOOLS = new Set([\n  "example_pass_write",\n]);\n`);
  writeFile(join(at, "src/lib/authz/__generated__/inventory.json"), {
    generatedBy: "scripts/build-authz-inventory.mjs",
    primitives: [{ primitiveName: "example_core_lookup", file: "src/lib/example-core.ts", road: "mcp" }],
  });
  writeFile(join(at, "scripts/audit/step-tools-provided-gate.recorded.json"), { note: "fixture", findings: [] });
  writeFile(join(at, "scripts/audit/step-tools-no-list.recorded.json"), { note: "fixture", findings: [] });
  return at;
}

const text = (r) => r.lines.join("\n");

describe("a model step's list may carry a built-in tool kind of the run (cinatra#6431)", () => {
  it("a list that names the skill tool shell beside a core tool passes", async () => {
    const r = await check(makeRoot([modelStep("write_post", ["shell", "example_core_lookup"])]));
    expect([...r.found.keys()], text(r)).toEqual([]);
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.toolsNamed).toBe(2);
  }, 120_000);

  it("a list that names the container skills kind passes", async () => {
    const r = await check(makeRoot([modelStep("write_post", ["shell", "container_skills"])]));
    expect([...r.found.keys()], text(r)).toEqual([]);
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a name that is no built-in kind and no core tool still fails", async () => {
    const r = await check(makeRoot([modelStep("write_post", ["shell", "skill_file_read"])]));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/writer-agent: cinatra/oas.json write_post skill_file_read"]);
    expect(text(r)).toContain("model step: core does not register it on its MCP server");
  }, 120_000);

  it("a passthrough step naming a built-in kind still fails", async () => {
    const r = await check(makeRoot([passStep("save", "shell")]));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/writer-agent: cinatra/oas.json save shell"]);
  }, 120_000);

  it("the run's form check accepts a list that names the built-in kinds", async () => {
    const invariants = await import("../../../packages/agents/src/validate-oas-runtime-invariants.ts");
    const doc = flow([modelStep("write_post", ["shell", "container_skills", "example_core_lookup"])]);
    expect(invariants.findStepToolDeclaration(doc, "write_post")).toEqual({ kind: "declared", tools: ["shell", "container_skills", "example_core_lookup"] });
    expect(invariants.scanOasForRuntimeInvariantFindings(doc).filter((f) => f.code === "OAS-RUNTIME-015")).toEqual([]);
  }, 120_000);
});

describe("the built-in kinds are read from the run's offer filter", () => {
  it("the run's readers carry the kinds of STEP_BUILTIN_TOOL_TYPES, the skill tool's kinds among them", async () => {
    const g = await gate();
    expect(typeof g.readBuiltinToolKinds).toBe("function");
    const kinds = (await g.loadProduct()).builtinToolKinds;
    expect(kinds instanceof Set).toBe(true);
    expect(kinds.has("shell")).toBe(true);
    expect(kinds.has("container_skills")).toBe(true);
  }, 120_000);

  it("the reader takes a frozen or a plain list written in place and refuses anything else", async () => {
    const g = await gate();
    expect(typeof g.readBuiltinToolKindsFromText).toBe("function");
    const read = (src) => g.readBuiltinToolKindsFromText(src, "x.ts");
    expect([...read(`const STEP_BUILTIN_TOOL_TYPES: readonly string[] = Object.freeze(["shell", "web_search"]);`)]).toEqual(["shell", "web_search"]);
    expect([...read(`const STEP_BUILTIN_TOOL_TYPES = ["shell"] as const;`)]).toEqual(["shell"]);
    expect(() => read(`const OTHER = ["shell"];`)).toThrow(/declares STEP_BUILTIN_TOOL_TYPES 0 times/);
    expect(() => read(`const STEP_BUILTIN_TOOL_TYPES = Object.freeze([KIND]);`)).toThrow(/not a text value/);
    expect(() => read(`const STEP_BUILTIN_TOOL_TYPES = Object.freeze([]);`)).toThrow(/names no kind/);
    expect(() => read(`const STEP_BUILTIN_TOOL_TYPES = makeKinds();`)).toThrow(/not a list written in place/);
  }, 120_000);
});
