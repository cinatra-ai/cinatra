// red-first-expect: scanner error: cannot read src/lib/authz/mcp-boundary.ts
//
// Tests for the input step before an outward step check (cinatra#6424). Every case
// reads a made-up pack (`@example-org/...`), committed in its own git repository and
// pinned in a made-up lock, against a made-up core whose outward set the test writes.
// The flows are read with the run's own readers. One test runs the check over the real
// pinned tree (the test of record: this file runs in the root suite, so the recorded
// list is held there).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../input-step-before-outward-step-gate.mjs");
  } catch (err) {
    expect.fail(`the input step before an outward step check does not load: ${err?.message ?? err}`);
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

const LIST = "scripts/audit/input-step-before-outward-step-gate.recorded.json";
const GATE = "scripts/audit/input-step-before-outward-step-gate.mjs";
const OUTWARD = "example_post_send";
const FILING = "agent_creation_request_propose";

/** An outward step: it declares itself a publishing step, so core's card stands in front of it too. */
const publishStep = (id) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra: { publishes: true } } });
/** A step that names a tool of core's outward set and declares nothing. */
const passStep = (id, tool) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: { tool, input: {} } });
const workStep = (id) => passStep(id, "example_lookup");
const inputStep = (id, cinatra = {}, beside = {}) => ({ component_type: "InputMessageNode", id, name: id, message: "?", outputs: [{ title: "answer", type: "string" }], metadata: { cinatra }, ...beside });
const formOf = (...values) => ({ type: "object", properties: { decision: { type: "string", enum: values }, title: { type: "string" } } });
/** The form in the place the author's flows write it most: `metadata.cinatra.inputMessageSchema`. */
const options = (...values) => ({ inputMessageSchema: formOf(...values) });
/** The same form in the compiler's second place: the `schema` of the first declared input. */
const optionsInInputs = (...values) => ({ inputs: [{ title: "answer", type: "string", schema: formOf(...values) }] });
const template = (id) => ({ component_type: "PluginTemplateNode", id, name: id, template: "" });
const extract = (id) => ({ component_type: "PluginExtractNode", id, name: id, output_values: {} });
const branch = (id, mapping) => ({ component_type: "BranchingNode", id, name: id, mapping, branches: [...Object.values(mapping), "default"] });
const message = (id) => ({ component_type: "OutputMessageNode", id, name: id, message: "" });

const ref = (id) => ({ $component_ref: id });
/** A flow of `nodes`; `control` holds "a > b" or "a (branch) > b", `data` holds "a > b". */
function flow(nodes, control, data, id = "f") {
  const all = [{ component_type: "StartNode", id: "start", name: "start" }, ...nodes, { component_type: "EndNode", id: "end", name: "end" }];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    start_node: ref("start"),
    nodes: all.map((n) => ref(n.id)),
    control_flow_connections: control.map((edge, n) => {
      const [left, to] = edge.split(" > ");
      const [from, by] = left.split(" (");
      return { component_type: "ControlFlowEdge", name: `c${n}`, from_node: ref(from), to_node: ref(to), ...(by ? { from_branch: by.slice(0, -1) } : {}) };
    }),
    data_flow_connections: data.map((edge, n) => {
      const [from, to] = edge.split(" > ");
      return { component_type: "DataFlowEdge", name: `d${n}`, source_node: ref(from), source_output: "o", destination_node: ref(to), destination_input: "i" };
    }),
    $referenced_components: Object.fromEntries(all.map((n) => [n.id, n])),
  };
}

/** start > ask > wrap > read > route, "go" to `send`, everything else to a refusal; `extra` data edges. */
const asking = ({ ask = inputStep("ask"), send = publishStep("send"), mapping = { go: "go" }, extra = [], more = [], control = [] } = {}) =>
  flow(
    [ask, template("wrap"), extract("read"), branch("route", mapping), send, message("refused"), ...more],
    ["start > ask", "ask > wrap", "wrap > read", "read > route", ...Object.values(mapping).filter((b) => b === "go").map((b) => `route (${b}) > send`), "route (default) > refused", "refused > end", "send > end", ...control],
    ["ask > wrap", "wrap > read", "read > route", "read > refused", ...extra],
  );

const agent = (oas) => ({ cinatra: { kind: "agent" }, oas });

function makeRoot({ packs, list = [], absent = [], required = [], root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "input-step-before-outward-step-"));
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
    (required.includes(dir) ? pins.required : pins.dev).push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
    if (absent.includes(dir)) rmSync(base, { recursive: true, force: true });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins.required });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: pins.dev });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries([...pins.required, ...pins.dev].map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, "scripts/audit/lib/outward-effect-tool-names.mjs"), `export const OUTWARD_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set(["${OUTWARD}", "${FILING}"]);\n`);
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const ITEM = "@example-org/post-agent: cinatra/oas.json ask before send";
const checkFlow = (oas) => check(makeRoot({ packs: { "post-agent": agent(oas) } }));
async function expectFinding(oas, items = [ITEM]) {
  const r = await checkFlow(oas);
  expect([...r.found.keys()], text(r)).toEqual(items);
  expect(r.ok).toBe(false);
  return r;
}
async function expectClean(oas) {
  const r = await checkFlow(oas);
  expect(r.ok, text(r)).toBe(true);
  expect(r.counts.agentsRead).toBe(1);
  return r;
}

describe("an input step in place of the publish card fails, naming the agent, the input step and the outward step", () => {
  it("its answer decides whether a publishing step runs, also when core's card follows", async () => {
    const r = await expectFinding(asking());
    expect(text(r)).toContain(`+ ${ITEM} — its answer decides at route whether the outward step runs, and no step on the way takes it as a value`);
  }, 120_000);

  it("the outward step is one that names a tool of core's outward set", async () => {
    await expectFinding(asking({ send: passStep("send", OUTWARD) }));
  }, 120_000);

  it("the answer feeds the branch directly", async () => {
    await expectFinding(flow([inputStep("ask"), branch("route", { yes: "yes" }), publishStep("send")], ["start > ask", "ask > route", "route (yes) > send", "route (default) > end", "send > end"], ["ask > route"]));
  }, 120_000);

  it("a yes or no of its own in front of a step, with no branch: the answer goes nowhere", async () => {
    const r = await expectFinding(flow([inputStep("ask"), message("told"), publishStep("send")], ["start > ask", "ask > told", "told > send", "send > end"], ["ask > told", "ask > end"]));
    expect(text(r)).toContain("so it only holds the outward step until the person goes on");
  }, 120_000);

  it("approve, revise or reject: the revising step that takes the note only leads back to the question", async () => {
    await expectFinding(
      asking({ mapping: { go: "go", revise: "revise" }, more: [workStep("draft")], control: ["route (revise) > draft", "draft > ask"], extra: ["ask > draft"] }),
    );
  }, 120_000);

  it("its own options decide, also when the form asks for a value beside them that the outward step takes", async () => {
    const ask = inputStep("ask", options("go", "stop"));
    const r = await expectFinding(asking({ ask, mapping: { go: "go", stop: "default" }, extra: ["read > send"] }));
    expect(text(r)).toContain("its own options (go, stop) decide at route whether the outward step runs");
  }, 120_000);

  it("its own options decide in each place the compiler reads the form from", async () => {
    const mapping = { go: "go", stop: "default" };
    // inputs[0].schema alone
    const second = await expectFinding(asking({ ask: inputStep("ask", {}, optionsInInputs("go", "stop")), mapping, extra: ["read > send"] }));
    expect(text(second)).toContain("its own options (go, stop) decide at route whether the outward step runs");
    // an input's schema beside a metadata block that declares no form
    await expectFinding(asking({ ask: inputStep("ask", { description: "d" }, optionsInInputs("go", "stop")), mapping, extra: ["read > send"] }));
    // both places: the metadata form is the one that is read
    const both = await expectFinding(asking({ ask: inputStep("ask", options("go", "stop"), optionsInInputs("a", "b")), mapping, extra: ["read > send"] }));
    expect(text(both)).toContain("its own options (go, stop) decide");
  }, 120_000);

  it("the outward step sits in a flow that a node embeds, and both sit in one embedded flow", async () => {
    const around = (cinatra) => ({ component_type: "FlowNode", id: "send", name: "send", subflow: ref("inner"), metadata: { cinatra } });
    const outer = asking({ send: around({}) });
    outer.$referenced_components.inner = flow([passStep("post", OUTWARD)], ["start > post", "post > end"], [], "inner");
    await expectFinding(outer);
    const nested = flow([{ ...around({ publishes: true }), id: "child" }], ["start > child", "child > end"], []);
    nested.$referenced_components.inner = { ...asking(), id: "inner" };
    await expectFinding(nested, ["@example-org/post-agent: cinatra/oas.json child/ask before child/send"]);
  }, 120_000);
});

describe("an input step that asks for a value passes", () => {
  it("the outward step takes the value, and a bad value is refused before the card", async () => {
    await expectClean(asking({ extra: ["read > send"] }));
  }, 120_000);

  it("a step that works on the way takes the value", async () => {
    await expectClean(flow([inputStep("ask"), workStep("prepare"), extract("read"), branch("route", { go: "go" }), publishStep("send")], ["start > ask", "ask > prepare", "prepare > read", "read > route", "route (go) > send", "route (default) > end", "send > end"], ["ask > prepare", "prepare > read", "read > route"]));
  }, 120_000);

  it("options that choose how the outward step runs: every option leads to it, only an unreadable answer does not", async () => {
    const ask = inputStep("ask", options("long", "short"));
    const oas = asking({ ask, mapping: { long: "go", short: "go2" }, extra: ["read > send"], control: ["route (go2) > send"] });
    await expectClean(oas);
  }, 120_000);

  it("a value-asking step passes in each place the compiler reads the form from", async () => {
    // every option leads to the outward step
    await expectClean(asking({ ask: inputStep("ask", {}, optionsInInputs("long", "short")), mapping: { long: "go", short: "go2" }, extra: ["read > send"], control: ["route (go2) > send"] }));
    // a form of plain values
    await expectClean(asking({ ask: inputStep("ask", {}, { inputs: [{ title: "answer", type: "string", schema: { type: "object", properties: { address: { type: "string" } } } }] }), extra: ["read > send"] }));
    // an enum of one option is no choice
    await expectClean(asking({ ask: inputStep("ask", {}, optionsInInputs("go")), extra: ["read > send"] }));
  }, 120_000);

  it("a form the compiler does not read decides nothing: an empty metadata form hides the input's schema, and a metadata form hides it too", async () => {
    const mapping = { go: "go", stop: "default" };
    await expectClean(asking({ ask: inputStep("ask", { inputMessageSchema: {} }, optionsInInputs("go", "stop")), mapping, extra: ["read > send"] }));
    await expectClean(asking({ ask: inputStep("ask", { inputMessageSchema: { type: "object", properties: { title: { type: "string" } } } }, optionsInInputs("go", "stop")), mapping, extra: ["read > send"] }));
  }, 120_000);

  it("core's review card is not an input step of the flow's own", async () => {
    await expectClean(asking({ ask: inputStep("ask", { artifactReview: { targetsInput: "targets" } }) }));
  }, 120_000);

  it("an input step behind the outward step, one in front of another outward step only, and one with no outward step", async () => {
    await expectClean(flow([publishStep("send"), inputStep("ask")], ["start > send", "send > ask", "ask > end"], []));
    await expectClean(asking({ send: workStep("send") }));
    // The first outward step's card stands between the question and the second one.
    const r = await checkFlow(flow([inputStep("ask"), publishStep("send"), publishStep("second")], ["start > ask", "ask > send", "send > second", "second > end"], []));
    expect([...r.found.keys()]).toEqual([ITEM]);
  }, 120_000);
});

describe("an input step in front of a step that files a drafted agent's proposal after its answer (cinatra#6472)", () => {
  const filing = (cinatra = { filesAfterAnswer: { decision: "go" } }, tool = FILING) => ({ ...passStep("send", tool), metadata: { cinatra } });
  const mapping = { go: "go", stop: "default" };
  const ask = inputStep("ask", options("go", "stop"));

  it("passes when its form offers the declared answer, as an enum or as a oneOf", async () => {
    await expectClean(asking({ ask, mapping, send: filing() }));
    const oneOf = ["go", "stop"].map((value) => ({ const: value, title: value }));
    await expectClean(asking({ ask: inputStep("ask", { inputMessageSchema: { type: "object", properties: { decision: { type: "string", oneOf } } } }), mapping, send: filing() }));
  }, 120_000);

  it.each([
    ["another value is declared", filing({ filesAfterAnswer: { decision: "yes" } })],
    ["another field is declared", filing({ filesAfterAnswer: { title: "go" } })],
    ["two fields are declared", filing({ filesAfterAnswer: { decision: "go", title: "go" } })],
    ["an empty value is declared", filing({ filesAfterAnswer: { decision: "" } })],
    ["nothing is declared", filing({})],
    ["the publish card follows", filing({ filesAfterAnswer: { decision: "go" }, publishes: true })],
    ["the step calls another outward tool", filing(undefined, OUTWARD)],
  ])("fails when %s", async (_what, send) => {
    await expectFinding(asking({ ask, mapping, send }));
  }, 120_000);

  it("another question in front of the same step fails", async () => {
    const first = inputStep("first", { inputMessageSchema: { type: "object", properties: { ready: { type: "string", enum: ["yes", "no"] } } } });
    const oas = flow(
      [first, branch("ready", { yes: "yes" }), ask, branch("route", mapping), filing()],
      ["start > first", "first > ready", "ready (yes) > ask", "ready (default) > end", "ask > route", "route (go) > send", "route (default) > end", "send > end"],
      ["first > ready", "ask > route"],
    );
    await expectFinding(oas, ["@example-org/post-agent: cinatra/oas.json first before send"]);
  }, 120_000);

  it("fails when nothing takes its answer", async () => {
    await expectFinding(flow([ask, filing()], ["start > ask", "ask > send", "send > end"], []));
  }, 120_000);
});

describe("the check reads an input step's form as the compiler does", () => {
  const forms = {
    "metadata form": inputStep("ask", options("go", "stop")),
    "inputs[0].schema": inputStep("ask", {}, optionsInInputs("go", "stop")),
    "both places": inputStep("ask", options("go", "stop"), optionsInInputs("a", "b")),
    "an empty metadata form beside an input's schema": inputStep("ask", { inputMessageSchema: {} }, optionsInInputs("go", "stop")),
    "an input without a schema": inputStep("ask", {}, { inputs: [{ title: "answer", type: "string" }] }),
    "an empty input's schema": inputStep("ask", {}, { inputs: [{ title: "answer", type: "string", schema: {} }] }),
    "no form": inputStep("ask"),
    "a metadata form that is not an object": inputStep("ask", { inputMessageSchema: null }, optionsInInputs("go", "stop")),
  };

  it("the same answer as `compileOasAgentJson` for each place and precedence", async () => {
    const g = await gate();
    const { compileOasAgentJson, __resetRegistryCacheForTests } = await import("../../../packages/agents/src/oas-compiler.ts");
    const dir = mkdtempSync(join(tmpdir(), "input-step-form-"));
    roots.push(dir);
    for (const [label, ask] of Object.entries(forms)) {
      __resetRegistryCacheForTests();
      const oas = { ...flow([ask], ["start > ask", "ask > end"], []), inputs: [], outputs: [] };
      const path = join(dir, "agent.json");
      writeFile(path, oas);
      const compiled = await compileOasAgentJson({ packageName: "@example-org/form-agent", oasSourcePath: path, registryPath: join(dir, "components.json") });
      expect(compiled.ok, `${label}: ${compiled.ok ? "" : compiled.error}`).toBe(true);
      const step = compiled.value.approvalPolicy.steps.find((s) => s.nodeType === "input_message");
      expect(step, label).toBeTruthy();
      expect(g.readInputSchema(ask), label).toEqual(step.inputMessageSchema);
    }
  }, 120_000);
});

describe("the check fails closed", () => {
  it("a flow that writes no data edges is a scanner error when it holds an input step and an outward step", async () => {
    const oas = asking();
    delete oas.data_flow_connections;
    const r = await checkFlow(oas);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("scanner error: @example-org/post-agent: cinatra/oas.json (root flow) holds an input step and an outward step and writes no data_flow_connections list");
  }, 120_000);

  it("a recorded finding passes; a recorded item that is gone fails; an entry without an issue fails", async () => {
    const packs = { "post-agent": agent(asking()) };
    const recorded = await check(makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toContain(`= ${ITEM} — `);
    const gone = await check(makeRoot({ packs: { "post-agent": agent(asking({ extra: ["read > send"] })) }, list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    const bare = await check(makeRoot({ packs, list: [{ item: ITEM }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain("names no issue");
  }, 120_000);

  it("a pack pinned only for development that is not checked out is named; a missing required pack is a scanner error", async () => {
    const packs = { "post-agent": agent(asking()) };
    const optional = await check(makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }], absent: ["post-agent"] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(optional.notRead).toEqual(["@example-org/post-agent"]);
    const missing = await check(makeRoot({ packs, absent: ["post-agent"], required: ["post-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const list = [{ item: ITEM, issue: "cinatra#1" }];
    const { root, cleanup } = makeFloorRepo({ base: { [LIST]: { note: "base", findings: [] }, [GATE]: "// base\n", ".gitignore": "extensions/\n" }, head: { [LIST]: { note: "head", findings: list } } });
    try {
      makeRoot({ packs: { "post-agent": agent(asking()) }, list, root });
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
    "no pinned agent's own input step stands in place of the publish card, or it is recorded with its issue (and, on a pull request's run, the list is held against the base)",
    async () => {
      const g = await gate();
      const r = await check(g.REPO_ROOT, process.env);
      const out = text(r);
      console.log(out);
      expect(r.ok, out).toBe(true);
      expect(r.counts.agentsRead, out).toBeGreaterThan(0);
      expect(r.counts.found, out).toBe(r.counts.recorded);
      const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
      expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
      // Every pinned pack is read (the full tree): the pinned agents hold input steps, so a reader that finds none fails.
      if (r.notRead.length === 0) expect(r.counts.inputSteps, out).toBeGreaterThan(0);
    },
    600_000,
  );
});
