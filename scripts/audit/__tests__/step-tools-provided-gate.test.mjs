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
function makeRoot({ packs, list = [], absent = [], required = [], passthrough = ["example_pass_write"], rows, root }) {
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
