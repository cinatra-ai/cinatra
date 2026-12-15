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

/** A flow definition start -> middle... -> end that declares `slots`; `refs` holds the middle nodes; `edges` its data edges. */
function flow(id, { slots = [], middle = [], refs = {}, edges = [], packageName } = {}) {
  const chain = [`${id}-start`, ...middle, `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow", ...(packageName ? { packageName } : {}), ...(slots.length ? { contextSlots: slots.map(slotDecl) } : {}) } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => ({ component_type: "ControlFlowEdge", name: `c${i}`, from_node: { $component_ref: chain[i] }, to_node: { $component_ref: to } })),
    data_flow_connections: edges,
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [] },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

/** The copied context step of one slot, in core's id grammar: the marker FlowNode and its sub-flow definition. */
function copiedContextStep(slotId, family = "author-placed") {
  const sub = `context-${slotId}-subflow`;
  const api = (kind, path) => ({ component_type: "ApiNode", id: `ctx-${slotId}-${kind}`, name: kind, url: `{{CINATRA_BASE_URL}}${path}`, http_method: "POST" });
  return {
    [`context_${slotId}`]: {
      component_type: "FlowNode",
      id: `context_${slotId}`,
      name: `context ${slotId}`,
      subflow: { $component_ref: sub },
      outputs: [{ title: "contextSlotBindings", type: "string" }],
      metadata: { cinatra: { purpose: `${family}-context-resolution-for-${slotId}` } },
    },
    [sub]: flow(sub, {
      middle: [`ctx-${slotId}-resolve_context`, `ctx-${slotId}-finalize_interactive`],
      refs: { [`ctx-${slotId}-resolve_context`]: api("resolve_context", "/api/context-resolve"), [`ctx-${slotId}-finalize_interactive`]: api("finalize_interactive", "/api/context-finalize") },
    }),
  };
}

const bindings = (slotId, to, input = "contextSlotBindings") => ({ component_type: "DataFlowEdge", name: `b_${slotId}_${to}`, source_node: { $component_ref: `context_${slotId}` }, source_output: "contextSlotBindings", destination_node: { $component_ref: to }, destination_input: input });
const ownStep = (id) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", inputs: [{ title: "contextSlotBindings", type: "string" }] });
const flowNode = (id, ref, packageName) => ({ component_type: "FlowNode", id, name: id, subflow: { $component_ref: ref }, inputs: [{ title: "contextSlotBindings", type: "string" }], ...(packageName ? { metadata: { cinatra: { packageName } } } : {}) });

const OWN = "@example-org/outer-agent";
const CHILD = "@example-org/drafting-agent";
/** A child agent's flow, embedded by a FlowNode that names the child's package. */
const child = () => ({ drafts: flowNode("drafts", "drafting_subflow", CHILD), drafting_subflow: flow("drafting_subflow", { middle: ["draft"], refs: { draft: ownStep("draft") } }) });

/** The outer flow of a pack named `outer-agent`: copies of `slots`, the components `refs` and the data `edges`. */
const outer = ({ slots = ["brief"], copies = slots, family, middle, refs = {}, edges = [] }) =>
  flow("f", {
    slots,
    packageName: OWN,
    middle: middle ?? [...copies.map((s) => `context_${s}`), ...Object.keys(refs).filter((k) => !k.endsWith("_subflow"))],
    refs: { ...Object.assign({}, ...copies.map((s) => copiedContextStep(s, family))), ...refs },
    edges,
  });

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

const check = (packs) => runCheck({ repoRoot: makeRoot(packs), product });
const text = (r) => r.lines.join("\n");

describe("a copy is refused", () => {
  it("a copy that feeds a step of the agent's own flow is refused, and the message says what to do", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: { write: ownStep("write") }, edges: [bindings("brief", "write")] }) });
    expect(r.counts, text(r)).not.toBeNull();
    expect(r.ok).toBe(false);
    expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds write (own step)"]);
    expect(text(r)).toContain("Declare the context slot in metadata.cinatra.contextSlots");
    expect(text(r)).toContain("core adds the context step");
  }, 120_000);

  it("a stored loader-injected copy is judged by the same rule: refused when it feeds an own step", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ family: "loader-injected", refs: { write: ownStep("write") }, edges: [bindings("brief", "write")] }) });
    expect(r.ok).toBe(false);
    expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (loader-injected marker on context_brief) feeds write (own step)"]);
  }, 120_000);

  it("a copy that feeds a child agent AND a step of its own flow is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: { ...child(), write: ownStep("write") }, edges: [bindings("brief", "drafts"), bindings("brief", "write")] }) });
    expect(r.ok).toBe(false);
    expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (child agent), write (own step)"]);
  }, 120_000);

  it("a copy with no consumer edge is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: { write: ownStep("write") } }) });
    expect(r.ok).toBe(false);
    expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds no step"]);
  }, 120_000);

  it("a copy that feeds a FlowNode embedding a sub-flow of the same agent (no package, or its own package) is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const inline = (pkg) => ({ part: flowNode("part", "part_subflow", pkg), part_subflow: flow("part_subflow", { middle: ["draft"], refs: { draft: ownStep("draft") } }) });
    const unnamed = await check({ "outer-agent": outer({ refs: inline(undefined), edges: [bindings("brief", "part")] }) });
    expect(unnamed.refused, text(unnamed)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds part (own sub-flow)"]);
    const ownPackage = await check({ "outer-agent": outer({ refs: inline(OWN), edges: [bindings("brief", "part")] }) });
    expect(ownPackage.refused, text(ownPackage)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds part (own sub-flow)"]);
  }, 120_000);

  it("a copy that feeds a package-named FlowNode whose subflow is no Flow is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: { drafts: flowNode("drafts", "missing_subflow", CHILD) }, edges: [bindings("brief", "drafts")] }) });
    expect(r.refused, text(r)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (not a referenced flow)"]);
  }, 120_000);

  it("each copy is judged on its own: a second copied slot that feeds an own step is refused next to an allowed one", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ slots: ["offering", "brief"], refs: { ...child(), write: ownStep("write") }, edges: [bindings("offering", "drafts", "offeringContextSlotBindings"), bindings("brief", "write", "briefContextSlotBindings")] }) });
    expect(r.ok).toBe(false);
    expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds write (own step)"]);
    expect(r.allowed).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot offering (author-placed marker on context_offering) feeds drafts (child agent)"]);
  }, 120_000);
});

describe("what passes", () => {
  it("a flow that only declares its slots carries no copy and passes", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "slim-agent": flow("f", { slots: ["brief"], middle: ["write"], refs: { write: ownStep("write") }, packageName: "@example-org/slim-agent" }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.flowsRead).toBe(1);
    expect(r.refused).toEqual([]);
    expect(r.allowed).toEqual([]);
  }, 120_000);

  it("a copy whose context only an embedded child agent consumes is allowed, with the stated limit and its issue", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: child(), edges: [bindings("brief", "drafts")] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.allowed).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (child agent)"]);
    expect(text(r)).toContain("ends with the context epic cinatra#5949");
    expect(text(r)).toContain("a new agent may use the same form");
  }, 120_000);

  it("a stored loader-injected copy that only a child agent consumes is allowed like an author-placed one", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ family: "loader-injected", refs: child(), edges: [bindings("brief", "drafts")] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.allowed).toHaveLength(1);
  }, 120_000);
});

// The loader's `_component_ref` takes a reference in two forms: `{ $component_ref: "<id>" }` and the plain
// string "<id>". Each test below writes one place in the string form and leaves the others as they are.
const asString = (edge, end) => ({ ...edge, [end]: edge[end].$component_ref });
const ALLOWED_LINE = "  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (child agent)";

describe("references are read in every form the loader takes", () => {
  it("a string-form edge from the copy to a child agent is allowed (the source end as a string)", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: child(), edges: [asString(bindings("brief", "drafts"), "source_node")] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.allowed).toEqual([ALLOWED_LINE]);
  }, 120_000);

  it("a string-form edge from the copy to a child agent is allowed (the destination end as a string)", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check({ "outer-agent": outer({ refs: child(), edges: [asString(bindings("brief", "drafts"), "destination_node")] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.allowed).toEqual([ALLOWED_LINE]);
  }, 120_000);

  it("an object-form edge to a child agent next to a string-form edge to an own step is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const both = (end) => outer({ refs: { ...child(), write: ownStep("write") }, edges: [bindings("brief", "drafts"), asString(bindings("brief", "write"), end)] });
    for (const end of ["source_node", "destination_node"]) {
      const r = await check({ "outer-agent": both(end) });
      expect(r.ok, `${end}: ${text(r)}`).toBe(false);
      expect(r.refused).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (child agent), write (own step)"]);
    }
  }, 120_000);

  it("an edge end that is no reference in either form is refused", async () => {
    // red-first-expect: copied-context-step-gate
    const edge = { ...bindings("brief", "drafts"), destination_node: { id: "drafts" } };
    const r = await check({ "outer-agent": outer({ refs: child(), edges: [edge] }) });
    expect(r.refused, text(r)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds <no reference> (not a step of the flow)"]);
  }, 120_000);

  it("a child listed in `nodes` by a plain string is a step of the flow; one `nodes` does not list is not", async () => {
    // red-first-expect: copied-context-step-gate
    const listed = outer({ refs: child(), edges: [bindings("brief", "drafts")] });
    listed.nodes = listed.nodes.map((n) => n.$component_ref);
    const asStrings = await check({ "outer-agent": listed });
    expect(asStrings.allowed, text(asStrings)).toEqual([ALLOWED_LINE]);
    const unlisted = outer({ refs: child(), edges: [bindings("brief", "drafts")] });
    unlisted.nodes = unlisted.nodes.filter((n) => n.$component_ref !== "drafts");
    const r = await check({ "outer-agent": unlisted });
    expect(r.refused, text(r)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (not a step of the flow)"]);
  }, 120_000);

  it("a string-form subflow reference names the child's Flow: allowed when the Flow names its own package", async () => {
    // red-first-expect: copied-context-step-gate
    const refs = child();
    refs.drafts.subflow = "drafting_subflow";
    refs.drafting_subflow.metadata.cinatra.packageName = CHILD;
    const r = await check({ "outer-agent": outer({ refs, edges: [bindings("brief", "drafts")] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.allowed).toEqual([ALLOWED_LINE]);
  }, 120_000);

  it("a string-form subflow reference with the package named only on the FlowNode is refused: the loader's owner reading takes that package only from an object-form reference", async () => {
    // red-first-expect: copied-context-step-gate
    const refs = child();
    refs.drafts.subflow = "drafting_subflow";
    const r = await check({ "outer-agent": outer({ refs, edges: [bindings("brief", "drafts")] }) });
    expect(r.refused, text(r)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (own sub-flow)"]);
  }, 120_000);

  it("an inline subflow, and a reference that names two Flows, are refused", async () => {
    // red-first-expect: copied-context-step-gate
    const inline = child();
    inline.drafts.subflow = { ...inline.drafting_subflow, metadata: { cinatra: { packageName: CHILD } } };
    delete inline.drafting_subflow;
    const a = await check({ "outer-agent": outer({ refs: inline, edges: [bindings("brief", "drafts")] }) });
    expect(a.refused, text(a)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (not a referenced flow)"]);
    const twice = outer({ refs: child(), edges: [bindings("brief", "drafts")] });
    twice.$referenced_components["context-brief-subflow"].$referenced_components.drafting_subflow = flow("drafting_subflow", { packageName: CHILD });
    const b = await check({ "outer-agent": twice });
    expect(b.refused, text(b)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (not a referenced flow)"]);
  }, 120_000);

  it("an outer flow whose owner package cannot be read (none named) decides no child: refused", async () => {
    // red-first-expect: copied-context-step-gate
    const oas = outer({ refs: child(), edges: [bindings("brief", "drafts")] });
    delete oas.metadata.cinatra.packageName;
    const r = await check({ "outer-agent": oas });
    expect(r.refused, text(r)).toEqual(["  @example-org/outer-agent: cinatra/oas.json: slot brief (author-placed marker on context_brief) feeds drafts (own sub-flow)"]);
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "refuses no copied context step in the pinned extensions",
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
