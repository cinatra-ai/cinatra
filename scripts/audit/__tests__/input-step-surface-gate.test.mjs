// Tests for the input step surface check (cinatra#5850). Every case compiles a
// made-up flow of a made-up pack (`@example-org/...`) with the product's own
// compiler and reads the product's own A2UI adapter and surface reader; one test
// runs the check over the real pinned tree (the test of record: this file runs
// in the root suite, so the recorded list is held there).
// red-first-expect: input-step-surface-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { GATE_REL, LIST_REL, REPO_ROOT, loadProduct, runCheck } from "../input-step-surface-gate.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const MODEL_BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const choice = { rowsFrom: "candidates", selection: "one", minSelected: 1, question: "Which one?", submitLabel: "Use it", emptyText: "None.", errorText: "Unreadable." };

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

const edge = (from, to, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: { $component_ref: from }, to_node: { $component_ref: to } });

/** A flow start -> middle... -> end; `refs` holds the middle nodes; `start` its start inputs. */
function flow(id, middle, refs, { inputs = [], required = [] } = {}) {
  const chain = [`${id}-start`, ...middle, `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: inputs.map((title) => ({ title, type: "string" })),
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => edge(chain[i], to, i + 1)),
    data_flow_connections: [],
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: inputs.map((title) => ({ title, type: "string", json_schema: { type: "string" } })), metadata: { cinatra: { required } } },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}
const gate = (id, cinatra = {}, inputs = []) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  inputs: inputs.map((title) => ({ title, type: "array" })),
  metadata: { cinatra: { requiresApproval: true, ...cinatra } },
  outputs: [{ title: "answer", type: "string" }],
});
const plainGate = (id) => gate(id);
const choiceGate = (id) => gate(id, { surfaceGateInputs: true, choice }, ["candidates"]);
const reviewGate = (id) => gate(id, { surfaceGateInputs: true, artifactReview: { targetsInput: "reviewTargets" } }, ["reviewTargets"]);
const publishStep = (id) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { agent_id: "life-agent", system: "Publish the reviewed post." }, outputs: [], metadata: { cinatra: { publishes: true } } });
const flowNode = (id, ref) => ({ component_type: "FlowNode", id, name: id, subflow: { $component_ref: ref } });

/**
 * A fixture root (or the given `root`): each pack committed in its own git
 * repository under extensions/example-org/<dir> and pinned to that commit;
 * `required` names the packs of the required lock (default: all), the others
 * are pinned by the dev lock; `absent` names pinned packs that are not checked out.
 */
function makeRoot({ packs, required, absent = [], list, root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "input-step-surface-"));
  if (!root) roots.push(at);
  const pins = [];
  for (const [dir, oas] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
    writeFile(join(base, "cinatra", "oas.json"), oas);
    writeFile(join(base, "cinatra", "config.json"), { note: "not a flow" });
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
  }
  for (const dir of absent) pins.push({ packageName: `@example-org/${dir}`, resolvedSha: "0123456789abcdef0123456789abcdef01234567" });
  const isRequired = (p) => (required ?? Object.keys(packs)).includes(p.packageName.slice("@example-org/".length));
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins.filter(isRequired) });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: pins.filter((p) => !isRequired(p)) });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(pins.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, LIST_REL), { note: "fixture", steps: list?.steps ?? [], startInputs: list?.startInputs ?? [] });
  return at;
}

let product;
beforeAll(async () => {
  product = await loadProduct();
}, 120_000);

const check = (root, env = envWithoutBase()) => runCheck({ repoRoot: root, env, product });
const text = (r) => r.lines.join("\n");

describe("what is an item", () => {
  it("a flow with a plain input step is an item; with a declared choice it is not", async () => {
    const r = await check(makeRoot({ packs: { "ask-agent": flow("f", ["ask", "pick"], { ask: plainGate("ask"), pick: choiceGate("pick") }) } }));
    expect(r.counts, text(r)).not.toBeNull();
    expect(r.found.steps).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/ask-agent: cinatra/oas.json ask");
  }, 120_000);

  it("a required start input is an item; an optional one and a hidden one that setup never asks are not", async () => {
    const oas = flow("f", [], {}, { inputs: ["topic", "tone", "runId"], required: ["topic", "runId"] });
    oas.$referenced_components["f-start"].metadata.cinatra.hidden = ["runId"];
    const r = await check(makeRoot({ packs: { "start-agent": oas } }));
    expect(r.found?.startInputs, text(r)).toEqual(["@example-org/start-agent: cinatra/oas.json topic"]);
    expect(r.found.steps).toEqual([]);
  }, 120_000);

  it("a review gate and a publishing step are not items; a plain input step next to them is", async () => {
    const oas = flow("f", ["review", "publish", "ask"], { review: reviewGate("review"), publish: publishStep("publish"), ask: plainGate("ask") }, { inputs: ["reviewTargets"] });
    const r = await check(makeRoot({ packs: { "life-agent": oas } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/life-agent: cinatra/oas.json ask"]);
    expect(r.counts.lifecyclePauses).toBe(1);
  }, 120_000);

  it("a plain step of a child flow a root FlowNode embeds is an item; a review gate there is not", async () => {
    const child = flow("child_flow", ["ask", "review"], { ask: plainGate("ask"), review: reviewGate("review") });
    const r = await check(makeRoot({ packs: { "nest-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/nest-agent: cinatra/oas.json child/ask"]);
    expect(r.counts.lifecyclePauses).toBe(1);
  }, 120_000);

  it("a step of a child flow below the first embedding (out of scope, the next stage) is not counted, and is reported as not read", async () => {
    const grand = flow("grand_flow", ["deep"], { deep: plainGate("deep") });
    const child = flow("child_flow", ["inner"], { inner: flowNode("inner", "grand_flow"), grand_flow: grand });
    const r = await check(makeRoot({ packs: { "deep-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) } }));
    expect(r.found?.steps, text(r)).toEqual([]);
    expect(r.counts.inputNodesNotRead).toBe(1);
    expect(r.ok).toBe(true);
  }, 120_000);
});

// The check builds the adapter as the run builds the one that publishes a flow's pause: with the host's reader of a
// gate's form (`readSchemaFieldGateForm`, the same function), so a plain input step the run publishes as a form
// surface is no item. A step the reader refuses, and every start input, still are.
describe("a plain input step the run publishes as a form surface", () => {
  const formGate = (id, properties, required = Object.keys(properties), extra = {}) =>
    gate(id, { inputMessageSchema: { type: "object", properties, required }, ...extra });
  const askAgent = (gateNode) => ({ "ask-agent": flow("f", ["ask"], { ask: gateNode }) });

  it("a plain text step, one line or several, is no item", async () => {
    const short = await check(makeRoot({ packs: askAgent(formGate("ask", { answer: { type: "string", title: "Your answer" } })) }));
    // red-first-expect: a plain text step: expected [ Array(1) ] to deeply equal []
    expect(short.found?.steps, "a plain text step").toEqual([]);
    const long = await check(makeRoot({ packs: askAgent(formGate("ask", { notes: { type: "string", title: "Notes", "x-multiline": true } })) }));
    expect(long.found?.steps, "a long text step").toEqual([]);
    expect(short.ok).toBe(true);
  }, 120_000);

  // red-first-pin: a plain text step of a child flow is still an item: the run has no schema for it from the compiler
  it("a plain text step of a child flow is still an item: the run has no schema for it from the compiler", async () => {
    const child = flow("child_flow", ["ask"], { ask: formGate("ask", { answer: { type: "string", title: "Your answer" } }) });
    const r = await check(makeRoot({ packs: { "nest-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/nest-agent: cinatra/oas.json child/ask"]);
  }, 120_000);

  // red-first-pin: a text field the run's user can have sender aliases for is still an item: the enrichment adds an enum
  it("a text field the run's user can have sender aliases for is still an item: the enrichment adds an enum", async () => {
    for (const name of ["sender", "from"]) {
      const r = await check(makeRoot({ packs: askAgent(formGate("ask", { [name]: { type: "string", title: "Sender" } })) }));
      expect(r.found?.steps, name).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    }
    const explicit = await check(makeRoot({ packs: askAgent(formGate("ask", { address: { type: "string", "x-data-source": "@cinatra-ai/email:send-as-aliases" } })) }));
    expect(explicit.found?.steps, "a field with a send-as data source").toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a text field a run value can fill is still an item: named like a start input, a declared input of the gate or a reserved key
  it("a text field a run value can fill is still an item: named like a start input, a declared input of the gate or a reserved key", async () => {
    const named = await check(makeRoot({ packs: { "ask-agent": flow("f", ["ask"], { ask: formGate("ask", { topic: { type: "string" } }) }, { inputs: ["topic"], required: [] }) } }));
    expect(named.found?.steps, "a field named like a start input").toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    const declared = await check(makeRoot({ packs: askAgent(gate("ask", { surfaceGateInputs: true, inputMessageSchema: { type: "object", properties: { notes: { type: "string" } }, required: ["notes"] } }, ["notes"])) }));
    expect(declared.found?.steps, "a field named like a declared input of the gate").toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    for (const reserved of ["output", "stepNumber"]) {
      const r = await check(makeRoot({ packs: askAgent(formGate("ask", { [reserved]: { type: "string" } })) }));
      expect(r.found?.steps, reserved).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    }
  }, 120_000);

  // red-first-pin: a step with a number field is still an item: the reader gives no form for a number
  it("a step with a number field is still an item: the reader gives no form for a number", async () => {
    const r = await check(makeRoot({ packs: askAgent(formGate("ask", { count: { type: "number", title: "How many" } })) }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    const mixed = await check(makeRoot({ packs: askAgent(formGate("ask", { answer: { type: "string" }, count: { type: "integer" } })) }));
    expect(mixed.found?.steps, text(mixed)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a step with a text field that carries an enum or a default is still an item
  it("a step with a text field that carries an enum or a default is still an item", async () => {
    for (const field of [{ type: "string", enum: ["a", "b"] }, { type: "string", default: "x" }]) {
      const r = await check(makeRoot({ packs: askAgent(formGate("ask", { answer: field })) }));
      expect(r.found?.steps, JSON.stringify(field)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
    }
  }, 120_000);

  // red-first-pin: a step that names a renderer of its own is still an item
  it("a step that names a renderer of its own is still an item", async () => {
    const own = formGate("ask", { answer: { type: "string" } }, ["answer"], { renderer: "@example-org/made-up:screen" });
    const r = await check(makeRoot({ packs: askAgent(own) }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a step with a yes or no field is still an item: the run's value is not given to the reader here
  it("a step with a yes or no field is still an item: the run's value is not given to the reader here", async () => {
    const r = await check(makeRoot({ packs: askAgent(formGate("ask", { agree: { type: "boolean", title: "Agree" } })) }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a step that declares no field is still an item
  it("a step that declares no field is still an item", async () => {
    const r = await check(makeRoot({ packs: askAgent(plainGate("ask")) }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/ask-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a start input with a plain text field is still an item: setup's adapters take no form reader
  it("a start input with a plain text field is still an item: setup's adapters take no form reader", async () => {
    const oas = flow("f", [], {}, { inputs: ["topic"], required: ["topic"] });
    const r = await check(makeRoot({ packs: { "start-agent": oas } }));
    expect(r.found?.startInputs, text(r)).toEqual(["@example-org/start-agent: cinatra/oas.json topic"]);
  }, 120_000);

  it("a plain text step passes with an empty list, and a pinned flow that adds a plain step with a number field fails as a new item", async () => {
    const ok = await check(makeRoot({ packs: askAgent(formGate("ask", { answer: { type: "string" } })), list: { steps: [], startInputs: [] } }));
    expect(ok.ok, "a plain text step with an empty list").toBe(true);
    const bad = await check(makeRoot({ packs: askAgent(formGate("ask", { count: { type: "number" } })), list: { steps: [], startInputs: [] } }));
    expect(bad.ok, "a step with a number field and an empty list").toBe(false);
    expect(text(bad)).toContain("+ @example-org/ask-agent: cinatra/oas.json ask");
  }, 120_000);
});

describe("the recorded list", () => {
  const packs = { "ask-agent": flow("f", ["ask"], { ask: plainGate("ask") }, { inputs: ["topic"], required: ["topic"] }) };
  const listed = { steps: ["@example-org/ask-agent: cinatra/oas.json ask"], startInputs: ["@example-org/ask-agent: cinatra/oas.json topic"] };

  it("passes when the list holds exactly what is found", async () => {
    const r = await check(makeRoot({ packs, list: listed }));
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a listed item that disappears must be removed", async () => {
    const r = await check(makeRoot({ packs, list: { ...listed, steps: [...listed.steps, "@example-org/ask-agent: cinatra/oas.json gone"] } }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("recorded items that are gone");
    expect(text(r)).toContain("- @example-org/ask-agent: cinatra/oas.json gone");
  }, 120_000);

  it("an item of an optional pack that is not checked out is not judged; a required pack that is missing is a scanner error", async () => {
    const optional = await check(makeRoot({ packs, list: { ...listed, steps: [...listed.steps, "@example-org/dev-agent: cinatra/oas.json ask"] }, absent: ["dev-agent"] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(text(optional)).toContain("not read (not checked out, pinned only for development): @example-org/dev-agent");
    const missing = await check(makeRoot({ packs, list: listed, absent: ["base-agent"], required: ["ask-agent", "base-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const base = { [LIST_REL]: { note: "base", steps: [], startInputs: listed.startInputs }, [GATE_REL]: "// base\n" };
    const { root, cleanup } = makeFloorRepo({ base, head: { [LIST_REL]: { note: "head", ...listed } } });
    try {
      makeRoot({ packs, list: listed, root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("[steps] @example-org/ask-agent: cinatra/oas.json ask (the base does not hold it)");
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "passes over the pinned extensions with its recorded list (and, on a pull request's run, holds the list against the base)",
    async () => {
      const r = await runCheck({ repoRoot: REPO_ROOT, env: process.env, product });
      console.log(r.lines.join("\n"));
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.flowsRead).toBeGreaterThan(0);
    },
    600_000,
  );
});
