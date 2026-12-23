// Tests for the step tools check (cinatra#6402). Every case reads made-up packs
// (`@example-org/...`), each committed in its own git repository and pinned in
// a made-up lock, against a made-up core: a passthrough route with its
// allow-list and a generated inventory with its rows, all written by the test.
// The flows are read with the run's own readers. One test runs the check over
// the real pinned tree (the test of record: this file runs in the root suite,
// so the recorded list is held there).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../step-tools-provided-gate.mjs");
  } catch (err) {
    expect.fail(`the step tools check does not load: ${err?.message ?? err}`);
  }
}

let product;
async function check(root, env = envWithoutBase()) {
  const g = await gate();
  product ??= await g.loadProduct();
  return g.runCheck({ repoRoot: root, env, product });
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
const LIST = "scripts/audit/step-tools-provided-gate.recorded.json";
const NO_LIST = "scripts/audit/step-tools-no-list.recorded.json";

/** A model step that declares `tools`. */
const modelStep = (id, tools) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, metadata: { cinatra: { tools } } });
/** A passthrough step that calls `tool`. */
const passStep = (id, tool, data = { tool, input: {} }) => ({ component_type: "ApiNode", id, name: id, url: PASSTHROUGH, http_method: "POST", data });

/** A flow start -> steps... -> end. */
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

const dep = (dir) => ({ packageName: `@example-org/${dir}`, edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, requirement: "required", kind: "connector" });
const agent = (steps, deps = []) => ({ cinatra: { kind: "agent", dependencies: deps.map(dep) }, oas: flow(steps) });
const connector = (prefixes) => ({ cinatra: { kind: "connector", ...(prefixes === undefined ? {} : { mcpPrimitivePrefixes: prefixes }) } });

/**
 * A fixture root. `packs` maps a folder to `{ cinatra, oas? }`; each pack is committed in its own git repository
 * under extensions/example-org/<dir> and pinned in the dev lock (or the required lock, `required`). `absent` packs
 * are pinned and not checked out. Core: a passthrough route whose allow-list holds `passthrough`, and an inventory
 * whose rows are `rows`. `list` is the recorded list's `findings`.
 */
function makeRoot({ packs, list = [], noListed = [], absent = [], required = [], passthrough = ["example_pass_write"], rows, root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "step-tools-provided-"));
  if (!root) roots.push(at);
  const pins = { dev: [], required: [] };
  for (const [dir, { cinatra, oas }] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra });
    if (oas) writeFile(join(base, "cinatra", "oas.json"), oas);
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    const sha = git(base, "rev-parse", "HEAD");
    (required.includes(dir) ? pins.required : pins.dev).push({ packageName: name, resolvedSha: sha });
    if (absent.includes(dir)) rmSync(base, { recursive: true, force: true });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins.required });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: pins.dev });
  const all = [...pins.required, ...pins.dev];
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(all.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, "src/app/api/agents/passthrough/route.ts"), `const ALLOWED_TOOLS = new Set([\n${passthrough.map((t) => `  "${t}",`).join("\n")}\n]);\n`);
  writeFile(join(at, "src/lib/authz/__generated__/inventory.json"), {
    generatedBy: "scripts/build-authz-inventory.mjs",
    primitives: rows ?? [
      { primitiveName: "example_core_lookup", file: "src/lib/example-core.ts", road: "mcp" },
      { primitiveName: "example_pass_write", file: "src/lib/example-scoped.ts", road: "passthrough" },
      { primitiveName: "example_pack_tool", file: "extensions/example-org/mail-connector/src/register.ts", road: "register_ctx" },
    ],
  });
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  writeFile(join(at, NO_LIST), { note: "fixture", findings: noListed });
  return at;
}

const text = (r) => r.lines.join("\n");

describe("a named tool that something provides passes", () => {
  it("a model step naming a tool core registers on its MCP server and a passthrough step naming an allow-listed tool pass", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("plan", ["example_core_lookup"]), passStep("save", "example_pass_write")]) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.agentsRead).toBe(1);
    expect(r.counts.toolsNamed).toBe(2);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a tool under a prefix that a declared connector declares passes, on a model step and on a passthrough step", async () => {
    const r = await check(makeRoot({
      packs: {
        "mail-agent": agent([modelStep("send", ["examplemail_send"]), passStep("read", "examplemail_read")], ["mail-connector"]),
        "mail-connector": connector(["examplemail_"]),
      },
    }));
    expect(r.ok, text(r)).toBe(true);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);
});

describe("a named tool that nothing provides fails, naming the agent, the step and the tool", () => {
  it("a model step naming a tool nothing provides fails", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("send", ["example_gone_send"])]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json send example_gone_send"]);
    expect(text(r)).toContain("+ @example-org/mail-agent: cinatra/oas.json send example_gone_send — model step: core does not register it on its MCP server");
  }, 120_000);

  it("a passthrough step naming a tool the allow-list does not carry fails, also when core registers it on its MCP server", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([passStep("write", "example_gone_write"), passStep("look", "example_core_lookup")]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()].sort()).toEqual([
      "@example-org/mail-agent: cinatra/oas.json look example_core_lookup",
      "@example-org/mail-agent: cinatra/oas.json write example_gone_write",
    ]);
    expect(text(r)).toContain("passthrough step: the passthrough allow-list does not carry it");
  }, 120_000);

  it("a model step naming an allow-listed passthrough tool fails: the passthrough is no MCP tool", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("plan", ["example_pass_write"])]) } }));
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json plan example_pass_write"]);
  }, 120_000);

  it("a tool only a pack's inventory row registers is not core's: it fails unless the agent declares a connector that claims it", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("send", ["example_pack_tool"])]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json send example_pack_tool"]);
  }, 120_000);

  it("a tool of a connector the agent does not declare fails, and the line names the prefix that matches it", async () => {
    const r = await check(makeRoot({
      packs: {
        "mail-agent": agent([modelStep("send", ["examplemail_send"])], ["other-connector"]),
        "mail-connector": connector(["examplemail_"]),
        "other-connector": connector(["exampleother_"]),
      },
    }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json send examplemail_send"]);
    expect(text(r)).toContain("core does not register it on its MCP server; a connector that declares the prefix `examplemail_` is not declared by the agent");
  }, 120_000);

  it("a declared connector that declares no prefixes provides no tool, and the line says so", async () => {
    const r = await check(makeRoot({
      packs: { "mail-agent": agent([modelStep("send", ["examplemail_send"])], ["mail-connector"]), "mail-connector": connector(undefined) },
    }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("(@example-org/mail-connector declares no cinatra.mcpPrimitivePrefixes)");
  }, 120_000);

  it("a passthrough step whose tool cannot be read is a finding", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([passStep("write", "{{ chosen_tool }}")]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json write <unreadable>"]);
    expect(text(r)).toContain("its tool cannot be read (data.tool is the template");
  }, 120_000);

  it("a model step nested in a subflow is read by the run's traversal", async () => {
    const inner = flow([modelStep("inner_send", ["example_gone_send"])]);
    inner.id = "inner_flow";
    const outer = flow([{ component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "inner_flow" } }]);
    outer.$referenced_components.inner_flow = inner;
    const r = await check(makeRoot({ packs: { "mail-agent": { cinatra: { kind: "agent" }, oas: outer } } }));
    expect([...r.found.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json inner_send example_gone_send"]);
  }, 120_000);
});

describe("the recorded list", () => {
  const packs = { "mail-agent": agent([modelStep("send", ["example_gone_send"])]) };
  const ITEM = "@example-org/mail-agent: cinatra/oas.json send example_gone_send";

  it("a recorded finding passes and is printed with the recorded findings", async () => {
    const r = await check(makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${ITEM} — model step`);
  }, 120_000);

  it("a recorded item that is gone fails; an entry without an issue fails", async () => {
    const gone = await check(makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }, { item: "@example-org/mail-agent: cinatra/oas.json zz example_old", issue: "cinatra#1" }] }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain("- @example-org/mail-agent: cinatra/oas.json zz example_old");
    const bare = await check(makeRoot({ packs, list: [{ item: ITEM }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain("names no issue");
  }, 120_000);

  it("a pack pinned only for development that is not checked out is not read; an agent that declares one is not judged; a missing required pack is a scanner error", async () => {
    const optional = await check(makeRoot({ packs: { ...packs, "dev-agent": agent([modelStep("s", ["example_gone_send"])]) }, list: [{ item: "@example-org/dev-agent: cinatra/oas.json s example_gone_send", issue: "cinatra#1" }, { item: ITEM, issue: "cinatra#1" }], absent: ["dev-agent"] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(text(optional)).toContain("not read (not checked out, pinned only for development): @example-org/dev-agent");
    const withAbsentDep = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("send", ["examplemail_send"])], ["mail-connector"]), "mail-connector": connector(["examplemail_"]) }, absent: ["mail-connector"] }));
    expect(withAbsentDep.ok, text(withAbsentDep)).toBe(true);
    expect(text(withAbsentDep)).toContain("not judged (an agent that declares a pack that is not checked out): @example-org/mail-agent");
    const missing = await check(makeRoot({ packs, absent: ["mail-agent"], required: ["mail-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const base = { [LIST]: { note: "base", findings: [] }, "scripts/audit/step-tools-provided-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const { root, cleanup } = makeFloorRepo({ base, head: { [LIST]: { note: "head", findings: [{ item: ITEM, issue: "cinatra#1" }] } } });
    try {
      makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }], root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${ITEM} (the base does not hold it)`);
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("a model step declares its tool list (cinatra#6431)", () => {
  /** A model step that declares no list: no `metadata`, or a `metadata.cinatra` without `tools`. */
  const noListStep = (id, metadata) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, ...(metadata ? { metadata } : {}) });
  const ITEM = "@example-org/mail-agent: cinatra/oas.json plan";
  const entry = (item) => ({ item, issue: "cinatra#6431" });

  it("a model step without a tool list fails, naming the agent and the step", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([noListStep("plan"), modelStep("send", ["example_core_lookup"])]) } }));
    expect(r.ok).toBe(false);
    expect([...r.noList.keys()]).toEqual([ITEM]);
    expect([...r.found.keys()]).toEqual([]);
    expect(r.counts.modelStepsWithoutList).toBe(1);
    expect(text(r)).toContain(`+ ${ITEM} — model step declares no metadata.cinatra.tools, so the run offers it the whole toolbox`);
    expect(text(r)).toContain("a model step of a pinned agent declares no tool list");
  }, 120_000);

  it("a step whose metadata carries other keys but no `tools` fails too; a nested model step is read by the run's traversal", async () => {
    const other = await check(makeRoot({ packs: { "mail-agent": agent([noListStep("plan", { cinatra: { publishes: true } })]) } }));
    expect([...other.noList.keys()]).toEqual([ITEM]);
    const inner = flow([noListStep("inner_plan")]);
    inner.id = "inner_flow";
    const outer = flow([{ component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "inner_flow" } }]);
    outer.$referenced_components.inner_flow = inner;
    const nested = await check(makeRoot({ packs: { "mail-agent": { cinatra: { kind: "agent" }, oas: outer } } }));
    expect([...nested.noList.keys()]).toEqual(["@example-org/mail-agent: cinatra/oas.json inner_plan"]);
  }, 120_000);

  it("a step that declares a list passes, an empty list too", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([modelStep("plan", []), modelStep("send", ["example_core_lookup"])]) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.modelSteps).toBe(2);
    expect(r.counts.modelStepsWithoutList).toBe(0);
    expect([...r.noList.keys()]).toEqual([]);
  }, 120_000);

  it("a step that is not a model step is not read, whatever it declares", async () => {
    const input = { component_type: "InputMessageNode", id: "ask", name: "ask", message: "Ready?", outputs: [{ title: "answer", type: "string" }] };
    const other = { component_type: "ApiNode", id: "status", name: "status", url: "{{CINATRA_BASE_URL}}/api/llm-bridge/status", http_method: "GET", data: {} };
    const r = await check(makeRoot({ packs: { "mail-agent": agent([passStep("save", "example_pass_write"), input, other]) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.modelSteps).toBe(0);
    expect(r.counts.modelStepsWithoutList).toBe(0);
    expect([...r.noList.keys()]).toEqual([]);
  }, 120_000);

  it("a recorded step without a list passes and is printed with the recorded items", async () => {
    const r = await check(makeRoot({ packs: { "mail-agent": agent([noListStep("plan")]) }, noListed: [entry(ITEM)] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${ITEM}`);
    expect(r.counts.noListRecorded).toBe(1);
  }, 120_000);

  it("a recorded step that now declares its list fails until it leaves the list", async () => {
    const fixed = { "mail-agent": agent([modelStep("plan", ["example_core_lookup"])]) };
    const r = await check(makeRoot({ packs: fixed, noListed: [entry(ITEM)] }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`now declare their tool list, or are gone (remove it from ${NO_LIST}):\n  - ${ITEM}`);
    const removed = await check(makeRoot({ packs: fixed }));
    expect(removed.ok, text(removed)).toBe(true);
  }, 120_000);

  it("a recorded entry for a step, or for a pack, that no longer exists fails; an entry without an issue fails", async () => {
    const packs = { "mail-agent": agent([noListStep("plan")]) };
    const step = await check(makeRoot({ packs, noListed: [entry("@example-org/mail-agent: cinatra/oas.json old_step"), entry(ITEM)] }));
    expect(step.ok).toBe(false);
    expect(text(step)).toContain("  - @example-org/mail-agent: cinatra/oas.json old_step");
    const pack = await check(makeRoot({ packs, noListed: [entry("@example-org/gone-agent: cinatra/oas.json plan"), entry(ITEM)] }));
    expect(pack.ok).toBe(false);
    expect(text(pack)).toContain("  - @example-org/gone-agent: cinatra/oas.json plan");
    const bare = await check(makeRoot({ packs, noListed: [{ item: ITEM }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain(`${NO_LIST} is not a readable list`);
  }, 120_000);

  it("a recorded step of a pack pinned only for development that is not checked out is not judged", async () => {
    const r = await check(makeRoot({
      packs: { "mail-agent": agent([modelStep("plan", [])]), "dev-agent": agent([noListStep("plan")]) },
      noListed: [entry("@example-org/dev-agent: cinatra/oas.json plan")],
      absent: ["dev-agent"],
    }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("not read (not checked out, pinned only for development): @example-org/dev-agent");
  }, 120_000);

  it("on a pull request's run, a step without a list that the base does not hold fails; on the change that introduces the list the base does not hold the file", async () => {
    const packs = { "mail-agent": agent([noListStep("plan")]) };
    const baseFiles = { [LIST]: { note: "base", findings: [] }, "scripts/audit/step-tools-provided-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const grown = makeFloorRepo({ base: { ...baseFiles, [NO_LIST]: { note: "base", findings: [] } }, head: { [NO_LIST]: { note: "head", findings: [entry(ITEM)] } } });
    try {
      makeRoot({ packs, noListed: [entry(ITEM)], root: grown.root });
      const r = await check(grown.root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${ITEM} (the base does not hold it)`);
    } finally {
      grown.cleanup();
    }
    const introduced = makeFloorRepo({ base: baseFiles, head: { [NO_LIST]: { note: "head", findings: [entry(ITEM)] } } });
    try {
      makeRoot({ packs, noListed: [entry(ITEM)], root: introduced.root });
      const r = await check(introduced.root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok, text(r)).toBe(true);
      expect(text(r)).toContain(`does not hold ${NO_LIST} (the change that introduces the second rule)`);
    } finally {
      introduced.cleanup();
    }
  }, 120_000);
});

describe("an embedded copy that the embedded copy check proves equal to its source is judged as its source's step", () => {
  // The source agent: a model step without a list and a model step naming a tool nothing provides, both recorded.
  const noListStep = (id, metadata) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, ...(metadata ? { metadata } : {}) });
  const sourceSteps = () => [noListStep("extract"), modelStep("fetch", ["example_gone_send"])];
  const SRC_NO_LIST = "@example-org/scrape-agent: cinatra/oas.json extract";
  const SRC_FOUND = "@example-org/scrape-agent: cinatra/oas.json fetch example_gone_send";
  const COPY_NO_LIST = "@example-org/pipeline-agent: cinatra/oas.json scrape-agent__extract";
  const COPY_FOUND = "@example-org/pipeline-agent: cinatra/oas.json scrape-agent__fetch example_gone_send";
  const entry = (item) => ({ item, issue: "cinatra#6431" });

  /** The source flow with every step id renamed `scrape-agent__<id>` (keys, ids, names and references), as an embedding does. */
  function prefixedCopy(source, embeddedDifferences, change = (steps) => steps) {
    const ids = new Set(Object.keys(source.$referenced_components));
    const rename = (v) => {
      if (typeof v === "string") return ids.has(v) ? `scrape-agent__${v}` : v;
      if (Array.isArray(v)) return v.map(rename);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [ids.has(k) ? `scrape-agent__${k}` : k, rename(x)]));
      return v;
    };
    const copy = rename(structuredClone(source));
    copy.id = "scrape-agent-subflow";
    copy.name = "scrape-agent-subflow";
    copy.metadata = { cinatra: { packageName: "@example-org/scrape-agent", packageVersion: "1.0.0", ...(embeddedDifferences ? { embeddedDifferences } : {}) } };
    copy.$referenced_components = change(copy.$referenced_components);
    return copy;
  }

  /** The packs: the source agent, and the pipeline agent whose flow runs the copy as a subflow, plus `ownSteps`. */
  function packs({ embeddedDifferences, change, ownSteps = [], copyInPayload = false, sourceDeps = [] } = {}) {
    const source = flow(sourceSteps());
    const copy = prefixedCopy(source, embeddedDifferences, change);
    // `copyInPayload`: the copy stands in a passthrough step's `data` (a payload the run does not read steps from),
    // not as a runnable subflow.
    const outer = copyInPayload
      ? flow([passStep("save", "example_pass_write", { tool: "example_pass_write", input: { flow: copy } }), ...ownSteps])
      : flow([{ component_type: "FlowNode", id: "scrape", name: "scrape", subflow: { $component_ref: "scrape-agent-subflow" } }, ...ownSteps]);
    if (!copyInPayload) outer.$referenced_components["scrape-agent-subflow"] = copy;
    const agentDep = { packageName: "@example-org/scrape-agent", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, requirement: "required", kind: "agent" };
    return {
      "scrape-agent": { cinatra: { kind: "agent", dependencies: sourceDeps.map(dep) }, oas: source },
      "pipeline-agent": { cinatra: { kind: "agent", dependencies: [agentDep] }, oas: outer },
    };
  }

  it("a copy of recorded source steps passes: its steps are covered by the source's recorded items", async () => {
    const r = await check(makeRoot({ packs: packs(), list: [{ item: SRC_FOUND, issue: "cinatra#1" }], noListed: [entry(SRC_NO_LIST)] }));
    expect(r.ok, text(r)).toBe(true);
    expect([...r.noList.keys()].sort()).toEqual([COPY_NO_LIST, SRC_NO_LIST]);
    expect([...r.found.keys()].sort()).toEqual([COPY_FOUND, SRC_FOUND]);
    expect(text(r)).toContain(`= ${COPY_NO_LIST} (a proven copy of ${SRC_NO_LIST})`);
    expect(text(r)).toContain(`= ${COPY_FOUND} — model step: core does not register it on its MCP server, and no connector the agent declares claims it by a declared prefix (a proven copy of ${SRC_FOUND})`);
    expect(r.counts.found).toBe(r.counts.recorded);
    expect(r.counts.noList).toBe(r.counts.noListRecorded);
  }, 120_000);

  it("a copy whose source step is not recorded is found", async () => {
    const r = await check(makeRoot({ packs: packs(), list: [{ item: SRC_FOUND, issue: "cinatra#1" }] }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${COPY_NO_LIST} — `);
    expect(text(r)).toContain(`+ ${SRC_NO_LIST} — `);
    expect(text(r)).not.toContain(`+ ${COPY_FOUND}`);
  }, 120_000);

  it("a copy with a declared difference on the step's tool metadata is judged on its own", async () => {
    const addMeta = (steps) => ({ ...steps, "scrape-agent__extract": { ...steps["scrape-agent__extract"], metadata: { cinatra: { publishes: false } } } });
    const r = await check(makeRoot({
      packs: packs({ embeddedDifferences: [{ step: "extract", path: "/metadata", reason: "the copy marks the step" }], change: addMeta }),
      list: [{ item: SRC_FOUND, issue: "cinatra#1" }],
      noListed: [entry(SRC_NO_LIST)],
    }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${COPY_NO_LIST} — `);
    expect(text(r)).toContain(`= ${COPY_FOUND} — `);
  }, 120_000);

  it("a copy step with a difference that no declaration covers is judged on its own", async () => {
    const changeData = (steps) => ({ ...steps, "scrape-agent__extract": { ...steps["scrape-agent__extract"], http_method: "PUT" } });
    const r = await check(makeRoot({ packs: packs({ change: changeData }), list: [{ item: SRC_FOUND, issue: "cinatra#1" }], noListed: [entry(SRC_NO_LIST)] }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${COPY_NO_LIST} — `);
  }, 120_000);

  it("an unrelated new step of the embedding agent is still found", async () => {
    const r = await check(makeRoot({ packs: packs({ ownSteps: [noListStep("own_plan")] }), list: [{ item: SRC_FOUND, issue: "cinatra#1" }], noListed: [entry(SRC_NO_LIST)] }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/pipeline-agent: cinatra/oas.json own_plan — ");
    expect(text(r)).not.toContain(`+ ${COPY_NO_LIST}`);
  }, 120_000);

  it("a copy inside a step's payload is not a runnable copy: a runnable step with the copy step's id is judged on its own", async () => {
    const r = await check(makeRoot({
      packs: packs({ copyInPayload: true, ownSteps: [noListStep("scrape-agent__extract")] }),
      list: [{ item: SRC_FOUND, issue: "cinatra#1" }],
      noListed: [entry(SRC_NO_LIST)],
    }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${COPY_NO_LIST} — `);
  }, 120_000);

  it("a proven copy is covered by its source's item only: its own recorded item does not cover it", async () => {
    const r = await check(makeRoot({ packs: packs(), list: [{ item: SRC_FOUND, issue: "cinatra#1" }], noListed: [entry(COPY_NO_LIST)] }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${COPY_NO_LIST} — `);
    expect(text(r)).toContain(`+ ${SRC_NO_LIST} — `);
  }, 120_000);

  it("a copy whose source agent is not judged (it declares a pack that is not checked out) is judged on its own", async () => {
    const all = (noListed) => {
      const p = { ...packs({ sourceDeps: ["mail-connector"] }), "mail-connector": connector(["examplemail_"]) };
      return makeRoot({ packs: p, absent: ["mail-connector"], list: [{ item: COPY_FOUND, issue: "cinatra#1" }, { item: SRC_FOUND, issue: "cinatra#1" }], noListed });
    };
    const bySource = await check(all([entry(SRC_NO_LIST)]));
    expect(bySource.ok).toBe(false);
    expect(text(bySource)).toContain(`+ ${COPY_NO_LIST} — `);
    const own = await check(all([entry(COPY_NO_LIST), entry(SRC_NO_LIST)]));
    expect(own.ok, text(own)).toBe(true);
    expect(text(own)).not.toContain("(a proven copy of");
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "every tool a pinned agent's step names is provided, or recorded with its issue (and, on a pull request's run, the list is held against the base)",
    async () => {
      const g = await gate();
      product ??= await g.loadProduct();
      const r = await g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env, product });
      const out = r.lines.join("\n");
      console.log(out);
      expect(r.ok, out).toBe(true);
      expect(r.counts.agentsRead, out).toBeGreaterThan(0);
      expect(r.counts.found, out).toBe(r.counts.recorded);
      expect(r.counts.noList, out).toBe(r.counts.noListRecorded);
      if (r.notRead.length === 0) {
        // Every pinned pack is read (the full tree): the pinned agents name tools, so a reader that finds none fails.
        expect(r.counts.toolsNamed, out).toBeGreaterThan(0);
      } else {
        // The required-only tree (the packs outside cinatra.extensions are pruned): only required packs are read,
        // every pack not read is pinned only for development and is reported as not read.
        const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
        expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
        expect(out).toContain(`not read (not checked out, pinned only for development): ${r.notRead.join(", ")}`);
      }
    },
    600_000,
  );
});
