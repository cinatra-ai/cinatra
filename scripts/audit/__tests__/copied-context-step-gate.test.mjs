// Tests for the copied context step check (cinatra#5941). Every case reads a
// made-up flow of a made-up pack (`@example-org/...`) with core's own marker
// reading (`readContextMarkers`, src/lib/artifacts/context-attestation.ts); one
// test runs the check over the real pinned tree (the test of record: this file
// runs in the root suite).
// red-first-expect: copied-context-step-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { REPO_ROOT, loadProduct, runCheck } from "../copied-context-step-gate.mjs";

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

const slotDecl = (slotId) => ({ slotId, acceptedArtifactExtensions: ["@example-org/brief-artifact"], selectionMode: "interactive", resolutionMode: "override" });

// The loader's `_component_ref` takes a reference in two written forms: `{ $component_ref: "<id>" }` and "<id>".
const OBJECT = (id) => ({ $component_ref: id });
const STRING = (id) => id;

/** The copied context step of one slot, in core's id grammar: the marker FlowNode and its sub-flow definition. */
function copiedContextStep(slotId, family = "author-placed") {
  const sub = `context-${slotId}-subflow`;
  return {
    [`context_${slotId}`]: {
      component_type: "FlowNode",
      id: `context_${slotId}`,
      name: `context ${slotId}`,
      subflow: { $component_ref: sub },
      metadata: { cinatra: { purpose: `${family}-context-resolution-for-${slotId}` } },
    },
    [sub]: flow(sub, { edges: [["s", "e"]].map(([a, b]) => [`${sub}-${a}`, `${sub}-${b}`]), start: `${sub}-s`, refs: { [`${sub}-s`]: { component_type: "StartNode", id: `${sub}-s` }, [`${sub}-e`]: { component_type: "EndNode", id: `${sub}-e` } } }),
  };
}
const work = (id) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST" });

/**
 * A flow definition. `edges` are [from, to] pairs of control edges; `start` the start node's key;
 * `startForm` and `edgeForm` the written form of the start reference and of each edge end.
 */
function flow(id, { slots = [], start = "start", edges = [], refs = {}, startForm = OBJECT, edgeForm = [OBJECT, OBJECT] } = {}) {
  const keys = [...new Set([start, ...Object.keys(refs).filter((k) => !k.endsWith("-subflow") && !k.endsWith("_flow"))])];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow", ...(slots.length ? { contextSlots: slots.map(slotDecl) } : {}) } },
    inputs: [],
    outputs: [],
    start_node: startForm(start),
    nodes: keys.map((k) => ({ $component_ref: k })),
    control_flow_connections: edges.map(([from, to], i) => ({ component_type: "ControlFlowEdge", name: `c${i}`, from_node: edgeForm[0](from), to_node: edgeForm[1](to) })),
    data_flow_connections: [],
    $referenced_components: { start: { component_type: "StartNode", id: "start", name: "Start" }, end: { component_type: "EndNode", id: "end", name: "End" }, ...refs },
  };
}

/** A root flow declaring `slots`, carrying copies of `copies`, with control `edges`; `more` adds plain steps. */
const agent = ({ slots = ["brief"], copies = slots, family, edges, more = {}, ...forms }) =>
  flow("f", { slots, edges, refs: { ...Object.assign({}, ...copies.map((s) => copiedContextStep(s, family))), ...more }, ...forms });

/** A fixture root: each pack committed in its own git repository under extensions/example-org/<dir>, pinned in the required lock. */
function makeRoot(packs) {
  const at = mkdtempSync(join(tmpdir(), "copied-context-step-"));
  roots.push(at);
  const pins = [];
  for (const [dir, oas] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
    writeFile(join(base, "cinatra", "oas.json"), oas);
    writeFile(join(base, "cinatra", "config.json"), { note: "not a flow", metadata: { cinatra: { purpose: "author-placed-context-resolution-for-x" } } });
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(pins.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  return at;
}

let product;
beforeAll(async () => {
  product = await loadProduct();
}, 120_000);

const check = (oas) => runCheck({ repoRoot: makeRoot({ "copy-agent": oas }), product });
const text = (r) => r.lines.join("\n");
const REFUSED = (slot = "brief", family = "author-placed") => `  @example-org/copy-agent: cinatra/oas.json: slot ${slot} (${family} marker on context_${slot})`;

const FORMS = {
  "object form everywhere": {},
  "string-form start node": { startForm: STRING },
  "string-form edge source": { edgeForm: [STRING, OBJECT] },
  "string-form edge destination": { edgeForm: [OBJECT, STRING] },
  "string form everywhere": { startForm: STRING, edgeForm: [STRING, STRING] },
};

describe("a copy directly after the start is refused", () => {
  for (const [form, forms] of Object.entries(FORMS)) {
    it(`a copy that a control edge from the start reaches is refused (${form}), and the message says what to do`, async () => {
      // red-first-expect: copied-context-step-gate
      const r = await check(agent({ edges: [["start", "context_brief"], ["context_brief", "write"], ["write", "end"]], more: { write: work("write") }, ...forms }));
      expect(r.counts, text(r)).not.toBeNull();
      expect(r.ok).toBe(false);
      expect(r.refused).toEqual([REFUSED()]);
      expect(text(r)).toContain("Declare the context slot in metadata.cinatra.contextSlots");
      expect(text(r)).toContain("core adds the context step");
    }, 120_000);

    it(`a branch at the start: a copy that ANY control edge from the start reaches is refused (${form})`, async () => {
      // red-first-expect: copied-context-step-gate
      const r = await check(agent({ edges: [["start", "write"], ["start", "context_brief"], ["context_brief", "end"], ["write", "end"]], more: { write: work("write") }, ...forms }));
      expect(r.refused, text(r)).toEqual([REFUSED()]);
    }, 120_000);

    it(`two copies chained after the start (start, copy, copy) are both refused (${form})`, async () => {
      // red-first-expect: copied-context-step-gate
      const r = await check(agent({ slots: ["brief", "tone"], edges: [["start", "context_brief"], ["context_brief", "context_tone"], ["context_tone", "end"]], ...forms }));
      expect(r.refused, text(r)).toEqual([REFUSED("brief"), REFUSED("tone")]);
    }, 120_000);

    it(`a copy later in the flow is not refused, and the run states the limit with its issue (${form})`, async () => {
      // red-first-expect: copied-context-step-gate
      const r = await check(agent({ edges: [["start", "write"], ["write", "context_brief"], ["context_brief", "end"]], more: { write: work("write") }, ...forms }));
      expect(r.ok, text(r)).toBe(true);
      expect(r.later).toEqual([REFUSED()]);
      expect(text(r)).toContain("the context epic cinatra#5949");
      expect(text(r)).toContain("a new flow may still carry a copy later in the flow");
    }, 120_000);
  }

  it("a stored loader-injected copy follows the same rule: refused after the start, not refused later", async () => {
    // red-first-expect: copied-context-step-gate
    const first = await check(agent({ family: "loader-injected", edges: [["start", "context_brief"], ["context_brief", "end"]] }));
    expect(first.refused, text(first)).toEqual([REFUSED("brief", "loader-injected")]);
    const later = await check(agent({ family: "loader-injected", edges: [["start", "write"], ["write", "context_brief"], ["context_brief", "end"]], more: { write: work("write") } }));
    expect(later.ok, text(later)).toBe(true);
    expect(later.later).toEqual([REFUSED("brief", "loader-injected")]);
  }, 120_000);

  it("a declared slot that core adds (no copy in the file) leaves the copy next to it directly after the start: refused", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(agent({ slots: ["brief", "brandVoice"], copies: ["brief"], edges: [["start", "context_brief"], ["context_brief", "end"]] }));
    expect(r.refused, text(r)).toEqual([REFUSED()]);
  }, 120_000);

  it("each copy is judged on its own: one after the start is refused, one after a plain step is not", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(agent({ slots: ["brief", "tone"], edges: [["start", "context_brief"], ["context_brief", "write"], ["write", "context_tone"], ["context_tone", "end"]], more: { write: work("write") } }));
    expect(r.refused, text(r)).toEqual([REFUSED("brief")]);
    expect(r.later).toEqual([REFUSED("tone")]);
  }, 120_000);
});

describe("one definition, nearest scope", () => {
  it("a copy directly after the start of a nested flow definition is refused, read in that definition", async () => {
    // red-first-expect: copied-context-step-gate
    const child = flow("child_flow", { slots: ["brief"], edges: [["start", "context_brief"], ["context_brief", "end"]], refs: copiedContextStep("brief") });
    const root = flow("f", { edges: [["start", "child"], ["child", "end"]], refs: { child: { component_type: "FlowNode", id: "child", subflow: { $component_ref: "child_flow" } }, child_flow: child } });
    const r = await check(root);
    expect(r.refused, text(r)).toEqual([REFUSED()]);
  }, 120_000);

  it("the root's start reaching a root step whose key equals a nested copy's key does not refuse the nested copy, which sits later in its own flow", async () => {
    // red-first-expect: copied-context-step-gate
    const child = flow("child_flow", { slots: ["brief"], edges: [["start", "draft"], ["draft", "context_brief"], ["context_brief", "end"]], refs: { ...copiedContextStep("brief"), draft: work("draft") } });
    const root = flow("f", { edges: [["start", "context_brief"], ["context_brief", "child"], ["child", "end"]], refs: { context_brief: work("context_brief"), child: { component_type: "FlowNode", id: "child", subflow: { $component_ref: "child_flow" } }, child_flow: child } });
    const r = await check(root);
    expect(r.ok, text(r)).toBe(true);
    expect(r.later).toEqual([REFUSED()]);
  }, 120_000);
});

describe("what passes", () => {
  it("a flow that only declares its slots carries no copy and passes", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(flow("f", { slots: ["brief"], edges: [["start", "write"], ["write", "end"]], refs: { write: work("write") } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.flowsRead).toBe(1);
    expect(r.refused).toEqual([]);
    expect(r.later).toEqual([]);
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "refuses no copied context step directly after the start in the pinned extensions",
    async () => {
      // red-first-expect: copied-context-step-gate
      const r = await runCheck({ repoRoot: REPO_ROOT, product });
      console.log(r.lines.join("\n"));
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.flowsRead).toBeGreaterThan(0);
    },
    600_000,
  );
});
