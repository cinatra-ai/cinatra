// Tests for the input step surface check (cinatra#5850). Every case compiles a
// made-up flow of a made-up pack (`@example-org/...`) with the product's own
// compiler and reads the product's own A2UI adapter and surface reader; one test
// runs the check over the real pinned tree (the test of record: this file runs
// in the root suite, so the recorded list is held there).
// red-first-expect: @example-org/bound-agent: cinatra/oas.json child/ask

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { GATE_REL, LIST_REL, REPO_ROOT, loadProduct, runCheck } from "../input-step-surface-gate.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../lib/assert-extensions-cloned.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";
import { KNOWN_FIELD_RENDERER_KINDS } from "../../extensions/agent-binding-kinds.mjs";
import { A2UI_DEFAULT_CATALOG_ID } from "../../../packages/agent-ui-protocol/src/a2ui-translator.ts";

// cinatra#6415: three pinned agents read the sending addresses in an optional step. The compile
// accepts that around a connector's tool only when the host sees the connector register the
// tool as a read step, and this process registers no connector: the host's reader is answered
// for that one tool, as the connector's registration does.
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async (tool) => (tool === "email_sender_addresses_list" ? "read" : null),
  readOutwardToolNames: async () => new Set(),
}));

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
function makeRoot({ packs, required, absent = [], list, root, manifests = {} }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "input-step-surface-"));
  if (!root) roots.push(at);
  const pins = [];
  for (const [dir, oas] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent", ...manifests[dir] } });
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

  it("a gate of a child flow whose root step has no renderer is an item, a review gate there too: the run reads no review on it", async () => {
    const child = flow("child_flow", ["ask", "review"], { ask: plainGate("ask"), review: reviewGate("review") });
    const r = await check(makeRoot({ packs: { "nest-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/nest-agent: cinatra/oas.json child/ask", "@example-org/nest-agent: cinatra/oas.json child/review"]);
    expect(r.counts.lifecyclePauses).toBe(0);
  }, 120_000);

  it("a gate of a child flow is no item when the run draws it by the sole renderer step and that step's manifest-bound translator publishes a readable surface", async () => {
    // Two made-up translator kinds, registered for this test only, so that it does not depend on what core ships:
    // one whose surface holds catalogue components only, one whose surface holds a component outside the catalogue.
    const surfaceOf = (component) => (surfaceId) => [
      { version: "1.0", createSurface: { surfaceId, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true } },
      { version: "1.0", updateComponents: { surfaceId, components: [{ id: "root", component: "Column", children: ["t"] }, { id: "t", ...component }] } },
      { version: "1.0", updateDataModel: { surfaceId, path: "/", value: {} } },
    ];
    const withKind = {
      ...product,
      translatorKinds: {
        "made-up-kind": surfaceOf({ component: "Text", text: "Zorbel" }),
        "made-up-refused-kind": surfaceOf({ component: "Slider", value: 1 }),
      },
    };
    const screen = (dir) => `@example-org/${dir}:screen`;
    // A binding as the host's manifest check accepts it (id, kind, priority); only its translator kind is made up.
    const bound = (dir, kind = "made-up-kind") => ({ fieldRenderers: [{ id: screen(dir), kind: KNOWN_FIELD_RENDERER_KINDS[0], priority: 50, a2uiTranslator: kind }] });
    const say = { component_type: "OutputMessageNode", id: "say", name: "say", inputs: [], message: "Pick one." };
    const drawn = (dir, child, more = [], moreRefs = {}) => {
      const node = { ...flowNode("child", "child_flow"), metadata: { cinatra: { renderer: screen(dir) } } };
      return flow("f", ["child", ...more], { child: node, child_flow: child, ...moreRefs });
    };
    const ask = () => flow("child_flow", ["ask"], { ask: plainGate("ask") });
    const r = await runCheck({
      repoRoot: makeRoot({
        packs: {
          "bound-agent": drawn("bound-agent", ask()),
          "unbound-agent": drawn("unbound-agent", ask()),
          "refused-agent": drawn("refused-agent", ask()),
          "said-agent": drawn("said-agent", flow("child_flow", ["say", "ask"], { say, ask: plainGate("ask") })),
          "two-agent": drawn("two-agent", ask(), ["other"], { other: gate("other", { renderer: screen("two-agent"), choice, surfaceGateInputs: true }, ["candidates"]) }),
        },
        manifests: { "bound-agent": bound("bound-agent"), "refused-agent": bound("refused-agent", "made-up-refused-kind"), "said-agent": bound("said-agent"), "two-agent": bound("two-agent") },
      }),
      env: envWithoutBase(),
      product: withKind,
    });
    expect(r.found?.steps, text(r)).toEqual([
      "@example-org/refused-agent: cinatra/oas.json child/ask",
      "@example-org/said-agent: cinatra/oas.json child/ask",
      "@example-org/two-agent: cinatra/oas.json child/ask",
      "@example-org/unbound-agent: cinatra/oas.json child/ask",
    ]);
  }, 120_000);

});

describe("a step of a flow inside an embedded flow is read at any depth, as the compiler reads it", () => {
  /** A flow whose node `level-1` embeds a flow, and so on down to `depth`; the deepest flow lists `nodes`. */
  function nested(depth, nodes, refs) {
    let inner = flow(`flow_${depth}`, nodes, refs);
    for (let n = depth; n >= 1; n -= 1) inner = flow(n === 1 ? "f" : `flow_${n - 1}`, [`level-${n}`], { [`level-${n}`]: flowNode(`level-${n}`, `flow_${n}`), [`flow_${n}`]: inner });
    return inner;
  }
  const checkFlow = async (oas, list) => check(makeRoot({ packs: { "deep-agent": oas }, list }));

  it.each([
    [1, "level-1/ask"],
    [2, "level-1/level-2/ask"],
    [3, "level-1/level-2/level-3/ask"],
  ])("a plain step %i flow(s) deep fails as a new item, and passes once it is recorded", async (depth, path) => {
    const item = `@example-org/deep-agent: cinatra/oas.json ${path}`;
    const oas = nested(depth, ["ask"], { ask: plainGate("ask") });
    const r = await checkFlow(oas);
    expect(r.found?.steps, text(r)).toEqual([item]);
    expect(r.counts.inputNodesNotRead).toBe(0);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${item}`);
    const recorded = await checkFlow(oas, { steps: [item] });
    expect(recorded.ok, text(recorded)).toBe(true);
  }, 120_000);

  it("a review gate two flows deep is an item: the run reads no review declared below the root", async () => {
    const r = await checkFlow(nested(2, ["review"], { review: reviewGate("review") }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/deep-agent: cinatra/oas.json level-1/level-2/review"]);
    expect(r.counts.lifecyclePauses).toBe(0);
  }, 120_000);

  it("a gate two flows deep that asks plain text is an item: the check cannot reproduce what the run publishes for it", async () => {
    const ask = gate("ask", { inputMessageSchema: { type: "object", properties: { answer: { type: "string" } } } });
    const r = await checkFlow(nested(2, ["ask"], { ask }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/deep-agent: cinatra/oas.json level-1/level-2/ask"]);
  }, 120_000);

  it("a flow and a step that only an outer flow holds are found from the inner one; the nearest holder wins", async () => {
    const grand = flow("grand_flow", ["outer-ask", "near"], { near: plainGate("near") });
    const child = flow("child_flow", ["inner"], { inner: flowNode("inner", "grand_flow") });
    const oas = flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child, grand_flow: grand, "outer-ask": plainGate("outer-ask"), near: { component_type: "ApiNode", id: "near", name: "near", url: MODEL_BRIDGE, http_method: "POST", data: {}, outputs: [] } });
    const r = await checkFlow(oas);
    expect(r.found?.steps, text(r)).toEqual(["@example-org/deep-agent: cinatra/oas.json child/inner/near", "@example-org/deep-agent: cinatra/oas.json child/inner/outer-ask"]);
  }, 120_000);

  it("a step in a branch of a parallel node inside an embedded flow is an item, named by the branch's place", async () => {
    const branch = (id, ask) => flow(id, [ask], { [ask]: plainGate(ask) });
    const split = { component_type: "ParallelFlowNode", id: "split", name: "split", subflows: [{ $component_ref: "left_flow" }, { $component_ref: "right_flow" }] };
    const r = await checkFlow(nested(1, ["split"], { split, left_flow: branch("left_flow", "ask"), right_flow: branch("right_flow", "ask") }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/deep-agent: cinatra/oas.json level-1/split[0]/ask", "@example-org/deep-agent: cinatra/oas.json level-1/split[1]/ask"]);
  }, 120_000);

  it("a step no flow lists in its nodes is never reached: it is no item, and is reported as not read", async () => {
    const r = await checkFlow(nested(2, [], { unused: plainGate("unused") }));
    expect(r.found?.steps, text(r)).toEqual([]);
    expect(r.counts.inputNodesNotRead).toBe(1);
    expect(r.ok).toBe(true);
  }, 120_000);
});

describe("the border: a lifecycle pause is no input step, and no step takes a card's place (cinatra#5941)", () => {
  // A context ask is told by the run from the values its pause carries at run time; the check does not
  // reproduce that, so such a gate counts and is recorded (next stage: core's one reader of the context marker, cinatra#5996, landed in #6108).
  // red-first-pin: a gate sent the context message counts as an item, in the root flow and in a child flow
  it("a gate sent the context message counts as an item, in the root flow and in a child flow", async () => {
    const inputs = [["candidates", "array"], ["slotMeta", "object"], ["selectedRefs", "array"]];
    const say = (id) => ({ component_type: "OutputMessageNode", id, name: id, inputs: inputs.map(([title, type]) => ({ title, type })), message: '{"candidates":{{ candidates | tojson }},"slotMeta":{{ slotMeta | tojson }},"selectedRefs":{{ selectedRefs | tojson }}}' });
    const child = flow("child_flow", ["say", "pick"], { say: say("say"), pick: plainGate("pick") });
    const r = await check(makeRoot({ packs: { "root-agent": flow("f", ["say", "pick"], { say: say("say"), pick: plainGate("pick") }), "nest-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/nest-agent: cinatra/oas.json child/pick", "@example-org/root-agent: cinatra/oas.json pick"]);
    expect(r.counts.lifecyclePauses).toBe(0);
  }, 120_000);

  it("a root gate with a readable surface that an output step leads to counts as an item, whatever it declares: its pause may be a context ask", async () => {
    const say = { component_type: "OutputMessageNode", id: "say", name: "say", inputs: [], message: "Pick one." };
    const ask = () => choiceGate("ask");
    const r = await check(makeRoot({ packs: { "said-agent": flow("f", ["say", "ask"], { say, ask: ask() }), "quiet-agent": flow("f", ["ask"], { ask: ask() }) } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/said-agent: cinatra/oas.json ask"]);
  }, 120_000);

  // red-first-pin: a stated limit: a root review gate that an output step leads to stays core's review card and is no item
  it("a stated limit: a root review gate that an output step leads to stays core's review card and is no item", async () => {
    // The run may read its pause as a context ask; it joins the list with its own recording step (next stage).
    const say = { component_type: "OutputMessageNode", id: "say", name: "say", inputs: [], message: "Pick one." };
    const r = await check(makeRoot({ packs: { "said-review-agent": flow("f", ["say", "ask"], { say, ask: reviewGate("ask") }, { inputs: ["reviewTargets"] }) } }));
    expect(r.found?.steps, text(r)).toEqual([]);
    expect(r.counts.lifecyclePauses).toBe(1);
  }, 120_000);

  it("a root step that declares a review core cannot read fails: its form would stand where core's review card belongs (cinatra#5941)", async () => {
    const form = { inputMessageSchema: { type: "object", properties: { answer: { type: "string" } } } };
    for (const artifactReview of [{ targetsInput: "" }, { targetsInput: 42 }, {}, null]) {
      const asked = gate("review", { ...form, artifactReview });
      const r = await check(makeRoot({ packs: { "root-agent": flow("f", ["review"], { review: asked }) } }));
      expect(r.counts, text(r)).not.toBeNull();
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("where core's review card belongs");
      expect(text(r)).toContain("! @example-org/root-agent: cinatra/oas.json review");
    }
  }, 120_000);

  it("an embedded gate whose review declaration core cannot read is an ordinary, recordable item: the product reads no review below the root", async () => {
    const form = { inputMessageSchema: { type: "object", properties: { answer: { type: "string" } } } };
    for (const artifactReview of [{ targetsInput: "" }, { targetsInput: 42 }, {}, null]) {
      const child = flow("child_flow", ["review"], { review: gate("review", { ...form, artifactReview }) });
      const item = "@example-org/nest-agent: cinatra/oas.json child/review";
      const r = await check(makeRoot({ packs: { "nest-agent": flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }) }, list: { steps: [item] } }));
      expect(r.counts, text(r)).not.toBeNull();
      expect(text(r)).not.toContain("where core's review card belongs");
      expect(r.found.steps).toEqual([item]);
      expect(r.ok, "an embedded gate's unread review declaration is a recordable item").toBe(true);
    }
  }, 120_000);
});

describe("a plain root step is read through the run's form reader (cinatra#5291)", () => {
  const ITEM = ["@example-org/ask-agent: cinatra/oas.json ask"];
  /** The steps found for a flow whose one gate asks `properties` (`schema` adds keys to the step's schema). */
  async function stepsFor(properties, { cinatra = {}, gateInputs = [], schema = {} } = {}) {
    const ask = gate("ask", { inputMessageSchema: { type: "object", properties, ...schema }, ...cinatra });
    ask.inputs = gateInputs;
    const r = await check(makeRoot({ packs: { "ask-agent": flow("f", ["ask"], { ask }) } }));
    expect(r.counts, text(r)).not.toBeNull();
    return r.found.steps;
  }

  it("a step of text fields is no item: the run publishes it as a form of catalogue fields", async () => {
    const forms = [
      [{ answer: { type: "string" } }, {}],
      [{ userResponse: { type: "string", title: "Call to action", "x-multiline": true, "x-required": true } }, { title: "Call to action", description: "What should the emails ask the reader to do?", required: ["userResponse"] }],
      [{ userResponse: { type: "string", title: "Test address", description: "The one email address that receives the test emails.", "x-required": true } }, { required: ["userResponse"] }],
      [{ note: { type: "string", format: "multiline" }, extra: { type: "string" } }, {}],
      // A text field named output: the run gives it a text or no value, and the form takes both.
      [{ output: { type: "string" } }, {}],
      // A field named like a sender is a text field like any other: the run adds no options to it (cinatra#6461).
      [{ senderEmail: { type: "string" } }, {}],
    ];
    for (const [properties, schema] of forms) {
      expect(await stepsFor(properties, { schema }), JSON.stringify(properties)).toEqual([]);
    }
  }, 120_000);

  it("a step is still an item when its form is not one of catalogue fields, or when the run may change its fields", async () => {
    const items = [
      { answer: { type: "number" } },
      // A yes/no field needs its value given, and the check gives none.
      { agree: { type: "boolean" } },
      { answer: { type: "string", enum: ["a", "b"] } },
      { answer: { type: "string", default: "x" } },
      { answer: { type: "string", format: "email" } },
      { answer: { type: "string", "x-renderer": "@example-org/ask-agent:screen" } },
      {},
    ];
    for (const properties of items) {
      expect(await stepsFor(properties), JSON.stringify(properties)).toEqual(ITEM);
    }
    // A step with no declared schema is drawn from the schema its pause carries, a value of the run.
    const r = await check(makeRoot({ packs: { "ask-agent": flow("f", ["ask"], { ask: plainGate("ask") }) } }));
    expect(r.found?.steps, text(r)).toEqual(ITEM);
  }, 120_000);

  it("a text step that names a screen of its own, or a component outside the catalogue, still fails", async () => {
    const properties = { answer: { type: "string" } };
    expect(await stepsFor(properties, { cinatra: { renderer: "@example-org/ask-agent:screen" } })).toEqual(ITEM);
    // A binding whose translator publishes a component the catalogue does not hold.
    const withKind = {
      ...product,
      translatorKinds: {
        "made-up-refused-kind": (surfaceId) => [
          { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true } },
          { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "Column", children: ["t"] }, { id: "t", component: "Slider", value: 1 }] } },
          { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {} } },
        ],
      },
    };
    const screen = "@example-org/ask-agent:screen";
    const ask = gate("ask", { renderer: screen, inputMessageSchema: { type: "object", properties } });
    const r = await runCheck({
      repoRoot: makeRoot({
        packs: { "ask-agent": flow("f", ["ask"], { ask }) },
        manifests: { "ask-agent": { fieldRenderers: [{ id: screen, kind: KNOWN_FIELD_RENDERER_KINDS[0], priority: 50, a2uiTranslator: "made-up-refused-kind" }] } },
      }),
      env: envWithoutBase(),
      product: withKind,
    });
    expect(r.found?.steps, text(r)).toEqual(ITEM);
    expect(r.ok).toBe(false);
  }, 120_000);

  it("a made-up agent with a plain text step passes; its required text start input stays an item: setup publishes no form", async () => {
    const ask = gate("ask", { inputMessageSchema: { type: "object", properties: { userResponse: { type: "string", "x-required": true } }, required: ["userResponse"] } });
    const oas = flow("f", ["ask"], { ask }, { inputs: ["senderEmail"], required: ["senderEmail"] });
    const r = await check(makeRoot({ packs: { "plain-agent": oas }, list: { startInputs: ["@example-org/plain-agent: cinatra/oas.json senderEmail"] } }));
    expect(r.found?.steps, text(r)).toEqual([]);
    expect(r.found.startInputs).toEqual(["@example-org/plain-agent: cinatra/oas.json senderEmail"]);
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a choice is not an item when the step's schema also names the choice's rows", async () => {
    const cinatra = { surfaceGateInputs: true, choice, inputMessageSchema: { type: "object", properties: { candidates: { type: "array" } } } };
    expect(await stepsFor({}, { cinatra, gateInputs: [{ title: "candidates", type: "array" }] })).toEqual([]);
  }, 120_000);

  it("a text step of a child flow and a text start input stay items: the run publishes no form for them", async () => {
    const child = flow("child_flow", ["ask"], { ask: gate("ask", { inputMessageSchema: { type: "object", properties: { answer: { type: "string" } } } }) });
    const oas = flow("f", ["child"], { child: flowNode("child", "child_flow"), child_flow: child }, { inputs: ["topic"], required: ["topic"] });
    const r = await check(makeRoot({ packs: { "nest-agent": oas } }));
    expect(r.found?.steps, text(r)).toEqual(["@example-org/nest-agent: cinatra/oas.json child/ask"]);
    expect(r.found.startInputs).toEqual(["@example-org/nest-agent: cinatra/oas.json topic"]);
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

describe("the reading of the pinned packs (lib/assert-extensions-cloned.mjs)", () => {
  const NAME = "@example-org/read-agent";
  const [A, B] = ["a".repeat(40), "b".repeat(40)];
  const rootWith = (required, dev, devExtensions = {}) => {
    const root = mkdtempSync(join(tmpdir(), "pinned-packs-"));
    roots.push(root);
    const lock = (pins) => ({ packages: Object.entries(pins).map(([packageName, resolvedSha]) => ({ packageName, resolvedSha })) });
    writeFile(join(root, "cinatra-required-extensions.lock.json"), lock(required));
    writeFile(join(root, "cinatra-dev-extensions.lock.json"), lock(dev));
    writeFile(join(root, "package.json"), { name: "fixture-root", cinatra: { devExtensions } });
    return root;
  };

  it("the pinned packs are the packages of both locks, sorted, each with its commit", () => {
    expect(pinnedPacks(rootWith({ [NAME]: A }, { "@example-org/a-skill": B, [NAME]: A }, { [NAME]: "x" }))).toEqual([{ name: "@example-org/a-skill", sha: B }, { name: NAME, sha: A }]);
  });

  it("an empty set, two commits for one pack, a short commit and a dev extension no lock pins are scanner errors", () => {
    expect(() => pinnedPacks(rootWith({}, {}))).toThrow(/pinned universe is empty/);
    expect(() => pinnedPacks(rootWith({ [NAME]: A }, { [NAME]: B }))).toThrow(/pinned to two different commits/);
    expect(() => pinnedPacks(rootWith({ [NAME]: "abc" }, {}))).toThrow(/no full commit hash/);
    expect(() => pinnedPacks(rootWith({ [NAME]: A }, {}, { "@example-org/other-agent": "x" }))).toThrow(/which no lock pins to a commit/);
  });

  it("a pack's files are those of the pinned commit, links marked; the working tree and the index are not read", () => {
    const root = rootWith({}, {});
    expect(() => packCheckout(root, NAME, A)).toThrow(/is not checked out at extensions\/example-org\/read-agent/);
    const dir = join(root, "extensions", "example-org", "read-agent");
    writeFile(join(dir, "package.json"), { name: NAME });
    writeFile(join(dir, "cinatra", "oas.json"), {});
    symlinkSync("package.json", join(dir, "alias.json"));
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "pin");
    const sha = git(dir, "rev-parse", "HEAD");
    writeFile(join(dir, "cinatra", "oas.json"), { changed: true });
    writeFile(join(dir, "new.mjs"), "");
    git(dir, "add", "-A");
    expect(packCheckout(root, NAME, sha)).toEqual({ dir, rel: "extensions/example-org/read-agent" });
    const files = packFiles(dir, sha, "the pack");
    expect(files.map((f) => [f.rel, f.link])).toEqual([["alias.json", true], ["cinatra/oas.json", false], ["package.json", false]]);
    expect(readPinnedJson(dir, sha, files[1], "the flow")).toEqual({});
    expect(() => readPinnedJson(dir, sha, files[0], "the link")).toThrow(/not a regular file/);
    expect(() => packCheckout(root, NAME, A)).toThrow(/does not contain the pinned commit/);
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    expect(() => packCheckout(root, NAME, sha)).toThrow(/is not a git checkout of its own/);
  });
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
