// Tests for the outward tool publishing step check, connector stage (cinatra#6422). Every case
// reads made-up packs (`@example-org/...`), each committed in its own git repository and pinned
// in a made-up lock, against a made-up core (a boundary module whose outward set is written by
// the test) and a made-up reading of the connectors' statements (what the test of record gets
// by booting the host: src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts runs the
// check over the real pinned tree). The flows are read with the run's own readers.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../outward-tool-publishing-step-connectors-gate.mjs");
  } catch (err) {
    expect.fail(`the outward tool publishing step check (connector stage) does not load: ${err?.message ?? err}`);
  }
}

let product;
async function check(root, reading = READING, env = envWithoutBase()) {
  const g = await gate();
  const p = await import("../outward-tool-publishing-step-gate.mjs");
  product ??= await p.loadProduct();
  return g.runCheck({ repoRoot: root, env, product, reading });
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
const LIST = "scripts/audit/outward-tool-publishing-step-connectors-gate.recorded.json";
const CONNECTOR = "@example-org/post-connector";
const OUTWARD = "example_post_publish"; // stated as outward by the connector
const CORE_OUTWARD = "example_core_send"; // named by core's set
const UNSTATED = "example_post_draft"; // the connector states nothing
const NONE = "example_post_read"; // the connector states it does not act outward

/** What the host's registrations state, as the test of record reads them. */
const READING = {
  extension: [
    { owner: CONNECTOR, name: OUTWARD, statement: "acts-outward" },
    { owner: CONNECTOR, name: CORE_OUTWARD, statement: "acts-outward" },
    { owner: CONNECTOR, name: UNSTATED, statement: "unstated" },
    { owner: CONNECTOR, name: NONE, statement: "none" },
  ],
};

const modelStep = (id, tools, cinatra = {}) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, metadata: { cinatra: { tools, ...cinatra } } });
const passStep = (id, tool, cinatra) => ({ component_type: "ApiNode", id, name: id, url: PASSTHROUGH, http_method: "POST", data: { tool, input: {} }, ...(cinatra ? { metadata: { cinatra } } : {}) });
const inputStep = (id) => ({ component_type: "InputMessageNode", id, name: id, message: "Publish now?", outputs: [{ title: "answer", type: "string" }] });

function flow(steps, id = "f") {
  const chain = ["start", ...steps.map((s) => s.id), "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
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

function nestedFlow(steps, cinatra) {
  const inner = flow(steps, "inner_flow");
  const outer = flow([{ component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "inner_flow" }, ...(cinatra ? { metadata: { cinatra } } : {}) }]);
  outer.$referenced_components.inner_flow = inner;
  return outer;
}

const agent = (oas) => ({ cinatra: { kind: "agent" }, oas });
const connector = () => ({ cinatra: { kind: "connector" } });

/** A module of core whose tool table states that the tools `names` act outward. */
const registrations = (names) =>
  `export const EXAMPLE_TOOL_META: Record<string, { description: string; outward?: object }> = {\n${names.map((n) => `  "${n}": { outward: {}, description: "example" },`).join("\n")}\n};\n`;

/**
 * A fixture root. `packs` maps a folder to `{ cinatra, oas? }`; each pack is committed in its own git repository
 * under extensions/example-org/<dir> and pinned in the dev lock (or the required lock, `required`). `absent` packs
 * are pinned and not checked out. Core states the tools `outward` as outward. `list` is the recorded list's `findings`.
 */
function makeRoot({ packs, list = [], absent = [], required = [], outward = [CORE_OUTWARD], root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "outward-tool-publishing-step-connectors-"));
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
  writeFile(join(at, "packages/example/src/mcp/registry.ts"), registrations(outward));
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const AGENT = "@example-org/post-agent";
const item = (step, tool, pack = AGENT) => `${pack}: cinatra/oas.json ${step} ${tool}`;
const entry = (step, tool, extra = {}) => ({ item: item(step, tool), connector: CONNECTOR, issue: "cinatra#1", ...extra });

describe("a step that names a tool a connector states as outward and is not a publishing step fails, naming the agent, the step and the tool", () => {
  it("a model step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([item("send", OUTWARD)]);
    expect(text(r)).toContain(`+ ${item("send", OUTWARD)} — model step names an outward tool: it is not a publishing step (it declares no metadata.cinatra.publishes: true) (the tool is registered by ${CONNECTOR})`);
  }, 120_000);

  it("a passthrough step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([passStep("send", OUTWARD)])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([item("send", OUTWARD)]);
    expect(text(r)).toContain("passthrough step names an outward tool");
  }, 120_000);

  it("a step behind the pack's own confirm step: an input step is not the publish card", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([inputStep("confirm"), modelStep("send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([item("send", OUTWARD)]);
  }, 120_000);

  it("a step nested under a top-level node that does not publish, and the line names that node", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([item("inner_send", OUTWARD)]);
    expect(text(r)).toContain('its top-level node "child" declares no metadata.cinatra.publishes: true');
  }, 120_000);
});

describe("a publishing step, or a step under one, passes", () => {
  it("the same step declared publishing passes, as a model step and as a passthrough step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true }), passStep("post", OUTWARD, { publishes: true })])) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(2);
    expect(r.counts.connectorTools).toBe(1);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a step under a publishing top-level node passes", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD])], { publishes: true })) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(1);
  }, 120_000);
});

describe("the pack's own word cannot take such a step off the road", () => {
  it("publishes: false on the step fails, also under a publishing top-level node", async () => {
    const top = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: false })])) } }));
    expect(top.ok).toBe(false);
    expect(text(top)).toContain("it declares metadata.cinatra.publishes: false");
    const nested = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD], { publishes: false })], { publishes: true })) } }));
    expect(nested.ok).toBe(false);
    expect([...nested.found.keys()]).toEqual([item("inner_send", OUTWARD)]);
  }, 120_000);

  it("riskClass read_only on the step fails, also when the step publishes", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, riskClass: "read_only" })])) } }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain('it declares metadata.cinatra.riskClass "read_only"');
    const pass = await check(makeRoot({ packs: { "post-agent": agent(flow([passStep("send", OUTWARD, { publishes: true, riskClass: "read_only" })])) } }));
    expect(pass.ok).toBe(false);
  }, 120_000);
});

describe("a step declared optional cannot name such a tool (cinatra#6415)", () => {
  const OPTIONAL = { tolerates: ["could_not_run"], defaults: {} };

  it("the step itself, or a node that holds it, declares optional: a finding even when the step publishes", async () => {
    const own = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, optional: OPTIONAL })])) } }));
    expect(own.ok).toBe(false);
    expect([...own.found.keys()]).toEqual([item("send", OUTWARD)]);
    expect(text(own)).toContain(`+ ${item("send", OUTWARD)} — model step names an outward tool: it declares metadata.cinatra.optional (a step that acts outward cannot be optional) (the tool is registered by ${CONNECTOR})`);
    const above = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([passStep("inner_send", OUTWARD)], { publishes: true, optional: OPTIONAL })) } }));
    expect(above.ok).toBe(false);
    expect([...above.found.keys()]).toEqual([item("inner_send", OUTWARD)]);
    expect(text(above)).toContain('its node "child" declares metadata.cinatra.optional');
  }, 120_000);

  it("a publishing step beside an optional one that names no such tool passes", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("read", [UNSTATED], { riskClass: "read_only", optional: OPTIONAL }), modelStep("send", [OUTWARD], { publishes: true })])) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(1);
  }, 120_000);
});

describe("which tools this stage judges", () => {
  it("a tool that states nothing, a tool that states it does not act outward and a tool core itself states as outward are not judged here (the first stage judges core's)", async () => {
    const packs = { "post-agent": agent(flow([modelStep("a", [UNSTATED]), modelStep("b", [NONE]), passStep("c", CORE_OUTWARD), modelStep("d", ["example_unknown"])])) };
    const r = await check(makeRoot({ packs }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(0);
    expect(r.counts.connectorTools).toBe(1);
  }, 120_000);

  it("takes the tools from the reading: no statement, no tool; a tool registered by two packages names both", async () => {
    const g = await gate();
    const core = new Set([CORE_OUTWARD]);
    expect([...g.connectorOutwardTools(READING, core)]).toEqual([[OUTWARD, [CONNECTOR]]]);
    const twice = { extension: [{ owner: "@example-org/b", name: "t", statement: "acts-outward" }, { owner: "@example-org/a", name: "t", statement: "acts-outward" }, { owner: "@example-org/c", name: "u", statement: "none" }] };
    expect([...g.connectorOutwardTools(twice, new Set())]).toEqual([["t", ["@example-org/a", "@example-org/b"]]]);
    expect([...g.connectorOutwardTools({ extension: [] }, core)]).toEqual([]);
  });

  it("an empty reading is a scanner error: the check does not pass vacuously", async () => {
    const root = makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true })])) } });
    for (const reading of [{ extension: [] }, null]) {
      const r = await check(root, reading);
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("scanner error: the reading holds no tool registration of a pinned extension; refusing to pass vacuously");
    }
  }, 120_000);
});

describe("the recorded list", () => {
  const packs = { "post-agent": agent(flow([modelStep("send", [OUTWARD])])), "post-connector": connector() };

  it("a recorded finding passes and is printed with the recorded findings", async () => {
    const r = await check(makeRoot({ packs, list: [entry("send", OUTWARD)] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${item("send", OUTWARD)} — model step`);
  }, 120_000);

  it("a recorded item that is gone fails until it is removed; an entry without an issue or a connector fails; a wrong connector fails", async () => {
    const publishing = { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true })])), "post-connector": connector() };
    const gone = await check(makeRoot({ packs: publishing, list: [entry("send", OUTWARD)] }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${item("send", OUTWARD)}`);
    const removed = await check(makeRoot({ packs: publishing }));
    expect(removed.ok, text(removed)).toBe(true);
    const noIssue = await check(makeRoot({ packs, list: [{ item: item("send", OUTWARD), connector: CONNECTOR }] }));
    expect(noIssue.ok).toBe(false);
    expect(text(noIssue)).toContain("names no issue");
    const noConnector = await check(makeRoot({ packs, list: [{ item: item("send", OUTWARD), issue: "cinatra#1" }] }));
    expect(noConnector.ok).toBe(false);
    expect(text(noConnector)).toContain("names no connector package");
    const wrong = await check(makeRoot({ packs, list: [entry("send", OUTWARD, { connector: "@example-org/other" })] }));
    expect(wrong.ok).toBe(false);
    expect(text(wrong)).toContain(`~ ${item("send", OUTWARD)} — recorded "@example-org/other", registered by "${CONNECTOR}"`);
  }, 120_000);

  it("a pack pinned only for development that is not checked out is named as not read, an agent or a connector alike; a missing required pack is a scanner error", async () => {
    // The agent is absent.
    const agentAbsent = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD])])), "post-connector": connector() }, list: [entry("send", OUTWARD)], absent: ["post-agent"] }));
    expect(agentAbsent.ok, text(agentAbsent)).toBe(true);
    expect(agentAbsent.notRead).toEqual([AGENT]);
    // The connector is absent: its tools are not in the reading, so the agent's step is not seen and its recorded item is not judged.
    const noTools = { extension: [{ owner: "@example-org/other-connector", name: "example_other", statement: "acts-outward" }] };
    const connectorAbsent = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD])])), "post-connector": connector() }, list: [entry("send", OUTWARD)], absent: ["post-connector"] }), noTools);
    expect(connectorAbsent.ok, text(connectorAbsent)).toBe(true);
    expect(connectorAbsent.notRead).toEqual([CONNECTOR]);
    expect(text(connectorAbsent)).toContain(`not read (not checked out, pinned only for development): ${CONNECTOR}`);
    // The connector is on disk and no longer registers the tool: the item is gone.
    const unregistered = await check(makeRoot({ packs, list: [entry("send", OUTWARD)] }), noTools);
    expect(unregistered.ok).toBe(false);
    expect(text(unregistered)).toContain(`  - ${item("send", OUTWARD)}`);
    const missing = await check(makeRoot({ packs, absent: ["post-agent"], required: ["post-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("an entry recorded with two connectors is compared over the connectors that are present: the full tree and the tree without the optional one both pass", async () => {
    const B = "@example-org/post-connector-b";
    const two = { "post-agent": agent(flow([modelStep("send", [OUTWARD])])), "post-connector": connector(), "post-connector-b": connector() };
    const both = { extension: [{ owner: CONNECTOR, name: OUTWARD, statement: "acts-outward" }, { owner: B, name: OUTWARD, statement: "acts-outward" }] };
    const onlyA = { extension: [{ owner: CONNECTOR, name: OUTWARD, statement: "acts-outward" }] };
    const list = [entry("send", OUTWARD, { connector: `${CONNECTOR}, ${B}` })];
    // The full tree: both connectors register the tool and the entry names both.
    const full = await check(makeRoot({ packs: two, list }), both);
    expect(full.ok, text(full)).toBe(true);
    // The tree without the optional connector B: its share is neither a finding nor a failure; the recorded item stands.
    const pruned = await check(makeRoot({ packs: two, list, absent: ["post-connector-b"] }), onlyA);
    expect(pruned.ok, text(pruned)).toBe(true);
    expect(pruned.notRead).toEqual([B]);
    expect([...pruned.found.keys()]).toEqual([item("send", OUTWARD)]);
    // Present connectors are still compared: an entry that leaves out a connector that is present fails, in both trees.
    const short = [entry("send", OUTWARD, { connector: B })];
    const wrongFull = await check(makeRoot({ packs: two, list: short }), both);
    expect(wrongFull.ok).toBe(false);
    expect(text(wrongFull)).toContain(`~ ${item("send", OUTWARD)} — recorded "${B}", registered by "${CONNECTOR}, ${B}"`);
    const wrongPruned = await check(makeRoot({ packs: two, list: short, absent: ["post-connector-b"] }), onlyA);
    expect(wrongPruned.ok).toBe(false);
    // The present connector stopped registering the tool as outward while B is away: the recorded item is not judged, not "gone".
    const away = await check(makeRoot({ packs: two, list, absent: ["post-connector-b"] }), { extension: [{ owner: CONNECTOR, name: OUTWARD, statement: "none" }] });
    expect(away.ok, text(away)).toBe(true);
  }, 120_000);

  it("parses only a sorted list of distinct items", async () => {
    const g = await gate();
    const e = (name) => ({ item: `${AGENT}: cinatra/oas.json ${name} t`, connector: CONNECTOR, issue: "cinatra#1" });
    expect(g.parseList(JSON.stringify({ findings: [e("a"), e("b")] })).items).toEqual([e("a").item, e("b").item]);
    expect(() => g.parseList(JSON.stringify({ findings: [e("b"), e("a")] }))).toThrow(/not sorted/);
    expect(() => g.parseList(JSON.stringify({ findings: [e("a"), e("a")] }))).toThrow(/twice/);
    expect(() => g.parseList(JSON.stringify({}))).toThrow(/no array/);
  });

  it("on a pull request's run, a list that grew against the base fails; the change that introduces the list is not compared", async () => {
    const guarded = { [LIST]: { note: "base", findings: [] }, "scripts/audit/outward-tool-publishing-step-connectors-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const { root, cleanup } = makeFloorRepo({ base: guarded, head: { [LIST]: { note: "head", findings: [entry("send", OUTWARD)] } } });
    try {
      makeRoot({ packs, list: [entry("send", OUTWARD)], root });
      const r = await check(root, READING, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${item("send", OUTWARD)} (the base does not hold it)`);
    } finally {
      cleanup();
    }
    const introduced = makeFloorRepo({ base: { ".gitignore": "extensions/\n", "README.md": "base\n" }, head: { [LIST]: { note: "head", findings: [entry("send", OUTWARD)] } } });
    try {
      makeRoot({ packs, list: [entry("send", OUTWARD)], root: introduced.root });
      const r = await check(introduced.root, READING, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok, text(r)).toBe(true);
      expect(text(r)).toContain("the change that introduces the check");
    } finally {
      introduced.cleanup();
    }
  }, 120_000);
});
