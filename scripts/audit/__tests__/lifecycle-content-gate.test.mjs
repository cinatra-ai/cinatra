// Tests for the check that the agent lifecycle never draws or cuts the content
// of an item (cinatra#7909), one for each row of what it reads. The fixtures are
// made-up files and made-up packs (`@example-org/...`); one test runs the check
// over the real tree (the test of record: this file runs in the root suite).
// red-first-expect: expected true to be false

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PERMITS_REL, RECORDED_REL, REPO_ROOT, isLifecycleFile, permittedGrowth, placesIn, recordedGrowth, runCheck } from "../lifecycle-content-gate.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { envWithoutBase } from "./floor-base-fixture.mjs";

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

const flow = (publishRows = []) => ({
  component_type: "Flow",
  id: "f",
  $referenced_components: { write: { component_type: "AgentNode", id: "write", metadata: { cinatra: { publishRows } } } },
});
const TEXT_ROW = { label: "Title", input: "title" };
const LIST_ROW = { kind: "list", label: "Rows", input: "rows", columns: [{ label: "Name", field: "name" }] };
const EMPTY = { note: "fixture", code: [], flows: [], returns: [], pairs: [], withoutItem: [], notSent: [] };
const CARD = "packages/agents/src/publish-decision-card-view.tsx";

/** `doc` with a data edge into each item row of its publish steps, unless it says itself what its data edges are. */
const fed = (doc) => {
  if (doc.component_type !== "Flow" || doc.data_flow_connections) return doc;
  const rows = Object.entries(doc.$referenced_components ?? {}).flatMap(([step, c]) => (c.metadata?.cinatra?.publishRows ?? []).filter((r) => r.kind === "artifacts").map((r) => [step, r.input]));
  return { ...doc, data_flow_connections: rows.map(([step, input]) => dataEdge(step, input)) };
};
const dataEdge = (step, input, source = "gather") => ({
  component_type: "DataFlowEdge", name: `${source}_to_${step}_${input}`, source_node: { $component_ref: source }, source_output: "items", destination_node: { $component_ref: step }, destination_input: input,
});

/** A tree with one pinned pack and its flow `doc`; `otherFile` is a second flow file of it, `otherPack` the flow of a second pack. */
function makeRoot({ files = {}, recorded = EMPTY, rows = [TEXT_ROW], doc = flow(rows), otherFile, otherPack } = {}) {
  const at = mkdtempSync(join(tmpdir(), "lifecycle-content-"));
  roots.push(at);
  for (const [rel, text] of Object.entries(files)) writeFile(join(at, rel), text);
  writeFile(join(at, RECORDED_REL), recorded);
  const pins = [];
  const devExtensions = {};
  const pin = (slug, flows) => {
    const name = `@example-org/${slug}`;
    const base = join(at, "extensions", "example-org", slug);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
    for (const [file, held] of Object.entries(flows)) writeFile(join(base, "cinatra", file), fed(held));
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
    devExtensions[name] = "https://example.invalid/x.git";
  };
  pin("plain-agent", { "oas.json": doc, ...(otherFile ? { "other.json": otherFile } : {}) });
  if (otherPack) pin("other-agent", { "oas.json": otherPack });
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions } });
  return at;
}

const check = (opts) => runCheck({ repoRoot: makeRoot(opts), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");
/** The text of a run that has to be a refusal. */
const refused = (r) => {
  expect(r.ok, text(r)).toBe(false);
  return text(r);
};

describe("what the check refuses in lifecycle code", () => {
  for (const tag of ["Table", "PaginatedTable", "table", "pre"]) {
    it(`a <${tag}> element, also as a member`, () => {
      const r = check({ files: { [CARD]: `export const C = () => <><${tag}>x</${tag}><Ui.${tag} /></>;\n` } });
      expect(r.ok).toBe(false);
      expect(refused(r)).toContain(`+ ${CARD} :: <${tag}> (2 found, 0 listed)`);
    });
  }

  it.each([
    ["createElement of react", 'import { createElement } from "react";', "createElement"],
    ["createElement under another name", 'import { createElement as h } from "react";', "h"],
    ["React as the default import", 'import React from "react";', "React.createElement"],
    ["React as a namespace", 'import * as R from "react";', "R.createElement"],
    ["React as a named default", 'import { default as React } from "react";', "React.createElement"],
  ])("an element made by a call of %s", (_form, source, call) => {
    for (const tag of ["Table", "PaginatedTable", "table", "pre"]) {
      const element = /^[a-z]/.test(tag) ? `"${tag}"` : tag;
      const made = `${source}\nexport const C = () => [${call}(${element}, null, "x"), ${call}(Ui.${tag}), ${call}(${element} as never)];\n`;
      expect(placesIn(made, CARD), made).toEqual([`<${tag}>`, `<${tag}>`, `<${tag}>`]);
    }
    expect(placesIn(`${source}\nexport const C = () => [${call}("div", null, "table"), ${call}(ItemView, { pre: "Table" }), ${call}()];\n`, CARD)).toEqual([]);
  });

  it("a call of the same name that makes no React element is not one", () => {
    for (const source of [
      'const t = document.createElement("table");',
      'import React from "react";\nconst t = document.createElement("pre");',
      'import { createElement } from "./xml";\nconst t = createElement("table");',
      'import { useState } from "react";\nconst t = useState("table");',
      'import React from "react";\nconst t = React.lazy(Table);',
    ]) {
      expect(placesIn(`${source}\n`, CARD), source).toEqual([]);
    }
  });

  const FILE = "src/lib/lifecycle/a.ts";
  const READERS = ["artifact-representation-text", "artifact-pinned-text", "artifact-content-channel", "artifact-content-substance-reader"];
  const FORMS = {
    "a static import": (p) => `import { r } from "${p}";`,
    "a re-export": (p) => `export * from "${p}";`,
    "a dynamic import": (p) => `export const r = () => import("${p}");`,
    "require()": (p) => `const r = require("${p}");`,
    "import x = require()": (p) => `import r = require("${p}");`,
    "a .ts ending": (p) => `import { r } from "${p}.ts";`,
    "a .tsx ending": (p) => `import { r } from "${p}.tsx";`,
    "a .js ending": (p) => `import { r } from "${p}.js";`,
    "a .jsx ending": (p) => `import { r } from "${p}.jsx";`,
    "a relative path": (p) => `import { r } from "${p.replace("@/lib", "..")}";`,
  };
  const ROWS = READERS.flatMap((reader) => Object.entries(FORMS).map(([form, source]) => [reader, form, source(`@/lib/artifacts/${reader}`)]));
  it.each(ROWS)("an import of %s by %s", (_reader, _form, source) => {
    expect(placesIn(`${source}\n`, FILE), source).toEqual(["import of an item content reader"]);
  });

  it("a type-only import and the SDK's module of the same name are not one; a plain import of a type is one", () => {
    for (const source of [
      'import type { X } from "@/lib/artifacts/artifact-pinned-text";',
      'import { type X } from "@/lib/artifacts/artifact-pinned-text";',
      'export type { X } from "@/lib/artifacts/artifact-pinned-text";',
      'import { CAPS } from "@cinatra-ai/sdk-extensions/artifact-content-channel";',
      'import { CAPS } from "../../../packages/sdk-extensions/src/artifact-content-channel";',
      'import { CAPS } from "@/../packages/sdk-extensions/src/artifact-content-channel";',
    ]) {
      expect(placesIn(`${source}\n`, FILE), source).toEqual([]);
    }
    expect(placesIn('import D, { type X } from "@/lib/artifacts/artifact-pinned-text";\n', FILE)).toEqual(["import of an item content reader"]);
    const plain = check({ files: { [FILE]: 'import { PresentationHint } from "@/lib/artifacts/artifact-pinned-text";\n' } });
    expect(refused(plain)).toContain(`+ ${FILE} :: import of an item content reader (1 found, 0 listed)`);
    expect(refused(plain)).toContain("An import used only for types has to be written `import type`.");
  });

  it("each place the check reads", () => {
    const names = ["publish-decision", "review", "agent-hitl", "agentic-run", "hitl", "run", "verification", "lifecycle", "a2ui", "schema-field", "orchestrator"];
    const places = [
      ...names.map((n) => `packages/agents/src/${n}-x.tsx`),
      "packages/agents/src/result-renderers/a/b.tsx",
      "packages/chat/src/a/b.ts",
      "src/app/agents/[slug]/review/page.tsx",
      "src/app/lifecycle/a/page.tsx",
      FILE,
    ];
    const source = `import { r } from "@/lib/artifacts/${READERS[0]}";\n`;
    const r = check({ files: Object.fromEntries(places.map((place) => [place, source])) });
    for (const place of places) {
      expect(isLifecycleFile(place), place).toBe(true);
      expect(refused(r), place).toContain(`+ ${place} :: import of an item content reader (1 found, 0 listed)`);
    }
  });

  it("an import of a run result drawing, except between the drawings of the agents package", () => {
    const file = "packages/agents/src/agentic-run-panel.tsx";
    const r = check({ files: { [file]: 'import { DispatchRenderer } from "./result-renderers";\n' } });
    expect(refused(r)).toContain(`+ ${file} :: import of a run result drawing (1 found, 0 listed)`);
    for (const source of ['export * from "./result-renderers";', 'export const d = () => import("./result-renderers");', 'const d = require("./result-renderers");']) {
      expect(placesIn(`${source}\n`, file), source).toEqual(["import of a run result drawing"]);
    }
    expect(placesIn('import { T } from "./table-renderer";\n', "packages/agents/src/result-renderers/index.tsx")).toEqual([]);
    expect(placesIn('import { D } from "../../../agents/src/result-renderers";\n', "packages/chat/src/result-renderers/x.tsx")).toEqual(["import of a run result drawing"]);
  });

  it("rows and raw data of a run in the stepper of the run page", () => {
    const file = "packages/agents/src/orchestrator-stepper-panel.tsx";
    const drawn = "export const C = ({ rows, data }) => <><Table>{rows}</Table><pre>{JSON.stringify(data)}</pre></>;\n";
    const r = refused(check({ files: { [file]: drawn } }));
    for (const what of ["<Table>", "<pre>"]) expect(r).toContain(`+ ${file} :: ${what} (1 found, 0 listed)`);
  });

  it("a file at any depth under the result renderers", () => {
    const file = "packages/agents/src/result-renderers/cards/detail.tsx";
    const r = check({ files: { [file]: "export const C = () => <Ui.Table />;\n" } });
    expect(refused(r)).toContain(`+ ${file} :: <Table> (1 found, 0 listed)`);
  });

  it("a .js and a .jsx file of the chat package", () => {
    for (const file of ["packages/chat/src/message-preview.jsx", "packages/chat/src/message-preview.js"]) {
      const r = check({ files: { [file]: "export const C = () => <pre>x</pre>;\n" } });
      expect(refused(r), file).toContain(`+ ${file} :: <pre> (1 found, 0 listed)`);
    }
  });

  it("nothing outside the lifecycle files, in tests or under node_modules", () => {
    for (const file of ["packages/agents/src/version-diff-view.tsx", "packages/agents/src/instance-screens.tsx", "src/app/artifacts/[id]/page.tsx", "packages/agents/src/__tests__/review.tsx", "src/lib/lifecycle/a.test.ts"]) {
      expect(isLifecycleFile(file), file).toBe(false);
    }
    const drawn = "export const C = () => <pre>x</pre>;\n";
    const r = check({ files: { "packages/agents/src/version-diff-view.tsx": drawn, "packages/chat/src/node_modules/x/a.tsx": drawn } });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("what the check refuses in a flow file", () => {
  it("a row of kind list", () => {
    const r = check({ rows: [TEXT_ROW, LIST_ROW] });
    expect(r.ok).toBe(false);
    expect(refused(r)).toContain("+ @example-org/plain-agent :: cinatra/oas.json (1 found, 0 listed)");
  });
});

const ref = (id) => ({ $component_ref: id });
/**
 * A flow from its nodes (by id) and its control edges `[from, to]`, written as the
 * check follows it: a flow given to a node moves to the registry, under a reference.
 */
function graph(nodes, edges, id = "f") {
  const registry = {};
  const hold = (name, held) => {
    registry[name] = { ...held, id: name };
    return ref(name);
  };
  for (const [n, node] of Object.entries(nodes)) {
    const own = { id: n, ...node };
    for (const key of ["subflow", "flow"]) if (own[key]) own[key] = hold(`${n}-${key}`, own[key]);
    if (own.subflows) own.subflows = own.subflows.map((f, i) => hold(`${n}-subflow-${i}`, f));
    registry[n] = own;
  }
  return {
    component_type: "Flow",
    id,
    nodes: Object.keys(nodes).map(ref),
    control_flow_connections: edges.map(([from, to]) => ({ component_type: "ControlFlowEdge", from_node: ref(from), to_node: ref(to) })),
    $referenced_components: registry,
  };
}
const STEP = { component_type: "ApiNode" };
const BRANCH = { component_type: "BranchingNode" };
const ASK = { component_type: "InputMessageNode" };
const REVIEW = { component_type: "InputMessageNode", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } };
const ITEM_ROW = { kind: "artifacts", label: "Post", input: "posts" };
const PUBLISH = { component_type: "ApiNode", data: { user: "Publish {{ posts }}" }, metadata: { cinatra: { publishes: true, publishRows: [ITEM_ROW] } } };
const WAY = [["make", "step"], ["step", "more"], ["more", "end"]];
const BACK = ["more", "make"];
/** `make`, then `step`, then a branch that goes on, or back to `make`. */
const around = (step, edges = [...WAY, BACK]) => graph({ make: STEP, step, more: BRANCH, end: STEP }, edges);
const FLOW_ITEM = "@example-org/plain-agent :: cinatra/oas.json";
const returned = (step) => `+ ${FLOW_ITEM} :: ${step} (comes back to one review or publish step)`;
const both = (first, second) => `+ ${FLOW_ITEM} :: ${first}, then ${second} (one run can pass both)`;
const definedTwice = (name) => `+ ${FLOW_ITEM} :: ${name} (is defined twice; give each its own name)`;
/** The lines of a run that name something refused. A run without such a line has to be a pass, and one with a line a refusal. */
const refusals = (r) => {
  const lines = r.lines.filter((l) => l.startsWith("  ")).map((l) => l.trim());
  expect(r.ok, text(r)).toBe(lines.length === 0);
  return lines;
};

describe("a flow that comes back to a review or publish step", () => {
  const inner = graph({ review: REVIEW }, []);
  const plain = graph({ make: STEP }, []);
  const holds = (component_type, key, held, name = "child") => graph({ [name]: { component_type, [key]: held } }, []);
  // The refused flow; the same flow without its way back, which is fine; the step.
  const REFUSED = {
    "a review step on a loop": [around(REVIEW), around(REVIEW, WAY), "step"],
    "a publish step on a loop": [around(PUBLISH), around(PUBLISH, WAY), "step"],
    "a review step that leads to itself": [graph({ review: REVIEW }, [["review", "review"]]), graph({ review: REVIEW }, []), "review"],
    "a review step in a flow that a MapNode runs for each part": [holds("MapNode", "subflow", inner), holds("FlowNode", "subflow", inner), "child/review"],
    "a review step in a flow that a ParallelMapNode runs for each part": [holds("ParallelMapNode", "subflow", inner), holds("FlowNode", "subflow", inner), "child/review"],
    "a review step in a flow that stands on a loop": [
      around({ component_type: "FlowNode", subflow: inner }),
      around({ component_type: "FlowNode", subflow: inner }, WAY),
      "step/review",
    ],
    "a review step two flows down from a MapNode": [
      holds("MapNode", "subflow", holds("FlowNode", "subflow", inner), "outer"),
      holds("FlowNode", "subflow", holds("FlowNode", "subflow", inner), "outer"),
      "outer/child/review",
    ],
    "a loop inside an embedded flow": [holds("FlowNode", "subflow", around(REVIEW)), holds("FlowNode", "subflow", around(REVIEW, WAY)), "child/step"],
    "a loop inside the flow of a catch node": [
      holds("PluginCatchExceptionNode", "flow", around(REVIEW)),
      holds("PluginCatchExceptionNode", "flow", around(REVIEW, WAY)),
      "child/step",
    ],
    "a loop inside the first of several parallel flows": [
      holds("ParallelFlowNode", "subflows", [around(REVIEW), plain, plain]),
      holds("ParallelFlowNode", "subflows", [around(REVIEW, WAY), plain, plain]),
      "child[0]/step",
    ],
    "a loop inside the last of several parallel flows": [
      holds("ParallelFlowNode", "subflows", [plain, plain, around(REVIEW)]),
      holds("ParallelFlowNode", "subflows", [plain, plain, around(REVIEW, WAY)]),
      "child[2]/step",
    ],
  };
  it.each(Object.entries(REFUSED))("refuses %s, and accepts it without the way back", (_name, [back, once, step]) => {
    const r = check({ doc: back });
    refused(r);
    expect(refusals(r)).toEqual([returned(step)]);
    const fine = check({ doc: once });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it.each([0, 1, 2])("finds the way back as way %i out of a branch, written before or after the way in", (at) => {
    const out = ["end", "other", "last"];
    out[at] = "review";
    const nodes = { review: REVIEW, branch: BRANCH, end: STEP, other: STEP, last: STEP };
    for (const order of [(e) => e, (e) => e.toReversed()]) {
      const r = check({ doc: graph(nodes, order([["review", "branch"], ...out.map((to) => ["branch", to])])) });
      refused(r);
      expect(refusals(r)).toEqual([returned("review")]);
    }
  });

  it("refuses a name in the flow and in the flow around", () => {
    // The runtime refuses the file, also when the two have equal contents; the check takes those for one.
    const nested = (near, far) => {
      const doc = holds("FlowNode", "subflow", holds("FlowNode", "subflow", near), "outer");
      doc.$referenced_components.step = far.$referenced_components.step;
      return refusals(check({ doc }));
    };
    expect(nested(around(REVIEW), around(STEP))).toEqual([definedTwice("step")]);
    expect(nested(around(STEP), around(REVIEW))).toEqual([definedTwice("step")]);
    expect(nested(around(REVIEW), around(REVIEW))).toEqual([returned("outer/child/step")]);
  });

  const ACCEPTED = {
    "one review and one publish step in a row": graph({ make: STEP, review: REVIEW, publish: PUBLISH }, [["make", "review"], ["review", "publish"]]),
    "two ways that meet at one review": graph({ pick: BRANCH, a: STEP, b: STEP, review: REVIEW }, [["pick", "a"], ["pick", "b"], ["a", "review"], ["b", "review"]]),
    "a loop before the review": graph({ make: STEP, more: BRANCH, review: REVIEW }, [["make", "more"], ["more", "make"], ["more", "review"]]),
    "a loop after the review": graph({ review: REVIEW, make: STEP, more: BRANCH }, [["review", "make"], ["make", "more"], ["more", "make"]]),
    "a loop through an input step that reviews no item": around(ASK),
    "a loop through a step that names no review targets": around({ ...ASK, metadata: { cinatra: { artifactReview: {} } } }),
    "a loop through a step whose review targets are an empty text": around({ ...ASK, metadata: { cinatra: { artifactReview: { targetsInput: "" } } } }),
    "a loop through a step that does not publish": around({ ...STEP, metadata: { cinatra: { publishes: false } } }),
    "a MapNode whose flow holds no review": graph({ each: { component_type: "MapNode", subflow: graph({ make: STEP }, []) }, review: REVIEW }, [["each", "review"]]),
    "a flow without edges, or without nodes": { component_type: "Flow", id: "f" },
  };
  it.each(Object.entries(ACCEPTED))("accepts %s", (_name, doc) => {
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  const entry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", step: "step", issue: "cinatra#1", reason: "A refused item comes back as a new revision." };
  const listed = (e) => ({ ...EMPTY, returns: [e] });

  it("does not take an entry of another pack or another file for the step", () => {
    for (const other of [{ pack: "@example-org/other-agent" }, { file: "cinatra/other.json" }]) {
      expect(refused(check({ doc: around(REVIEW), recorded: listed({ ...entry, ...other }) }))).toContain(returned("step"));
    }
  });

  it("accepts a recorded step, and only that step", () => {
    const r = check({ doc: around(REVIEW), recorded: listed(entry) });
    expect(r.ok, text(r)).toBe(true);
    const other = check({ doc: graph({ step: REVIEW, other: REVIEW }, [["step", "other"], ["other", "step"]]), recorded: listed(entry) });
    expect(refused(other)).toContain(returned("other"));
    expect(text(other)).not.toContain(returned("step"));
  });

  it("fails when a recorded step is gone", () => {
    expect(refused(check({ recorded: listed(entry) }))).toContain(`- ${FLOW_ITEM} :: step (0 found, 1 listed)`);
  });

  it("wants a reason and an issue for each recorded step, and each step once", () => {
    expect(refused(check({ doc: around(REVIEW), recorded: listed({ ...entry, reason: " " }) }))).toContain("returns[0] needs a reason");
    expect(refused(check({ doc: around(REVIEW), recorded: listed({ ...entry, issue: "" }) }))).toContain("returns[0] names no issue");
    expect(refused(check({ doc: around(REVIEW), recorded: { ...EMPTY, returns: [entry, entry] } }))).toContain("a second time");
  });

  it("a new recorded step with its reason passes against the base", () => {
    const at = makeRoot({ doc: around(REVIEW) });
    git(at, "init", "-q");
    git(at, "add", "-A", "--", ".", ":!extensions");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, RECORDED_REL), listed(entry));
    const r = runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
    expect(r.ok, text(r)).toBe(true);
  });
});

// The flows of the next two blocks are sketches: only what the check reads, without
// `start_node`, names of branches and data edges. Core's own checks refuse a marked
// step in a held flow; this check reads it there all the same.
describe("two review steps, or two publish steps, in one run", () => {
  const one = graph({ step: REVIEW }, []);
  const child = (held, key = "subflow", component_type = "FlowNode") => ({ component_type, [key]: held });
  const row = (nodes) => graph(nodes, Object.keys(nodes).slice(1).map((to, i) => [Object.keys(nodes)[i], to]));
  const split = (a, b) => graph({ pick: BRANCH, a, b, end: STEP }, [["pick", "a"], ["pick", "b"], ["a", "end"], ["b", "end"]]);
  /** A catch node that holds `one`: its first way out leads to `end`, its second to `b`. */
  const caught = (b) => graph({ a: child(one, "flow", "PluginCatchExceptionNode"), b, end: STEP }, [["a", "end"], ["a", "b"], ["b", "end"]]);
  /** A FlowNode whose flow has a publish step. */
  const publishes = { component_type: "FlowNode", subflow: graph({ step: PUBLISH }, []) };
  /** `a` and `b` run one flow, `held`, with a review step in it. */
  const oneFlowTwoNodes = (edges) => ({
    component_type: "Flow",
    id: "f",
    nodes: [ref("a"), ref("b")],
    control_flow_connections: edges,
    $referenced_components: {
      a: { component_type: "FlowNode", id: "a", subflow: ref("held") },
      b: { component_type: "FlowNode", id: "b", subflow: ref("held") },
      held: { component_type: "Flow", id: "held", nodes: [ref("step")], control_flow_connections: [], $referenced_components: { step: { ...REVIEW, id: "step" } } },
    },
  });
  /** `a` runs the flows of its list, each the one flow `held`, with a review step in it. */
  const oneFlowOneNode = (subflows) => ({
    component_type: "Flow",
    id: "f",
    nodes: [ref("a")],
    control_flow_connections: [],
    $referenced_components: {
      a: { component_type: "ParallelFlowNode", id: "a", subflows },
      held: { component_type: "Flow", id: "held", nodes: [ref("step")], control_flow_connections: [], $referenced_components: { step: { ...REVIEW, id: "step" } } },
    },
  });
  // The refused flow; a flow like it that is fine; the pairs.
  const REFUSED = {
    "a review and a publish step, two times": [row({ a: REVIEW, b: PUBLISH, c: REVIEW, d: PUBLISH }), row({ a: REVIEW, b: PUBLISH, c: STEP, d: STEP }), [["a", "c"], ["b", "d"]]],
    "the second listed before the first": [graph({ b: REVIEW, a: REVIEW }, [["a", "b"]]), graph({ b: REVIEW, a: REVIEW }, []), [["a", "b"]]],
    "a review on the second way out of a node that holds one": [caught(REVIEW), caught(STEP), [["a/step", "b"]]],
    "two flows down on one side": [row({ a: child(row({ c: child(one) })), b: REVIEW }), row({ a: child(row({ c: child(one) })), b: PUBLISH }), [["a/c/step", "b"]]],
    "both inside one held flow": [row({ a: child(row({ c: REVIEW, d: REVIEW })) }), row({ hold: child(split(REVIEW, REVIEW)) }), [["a/c", "a/d"]]],
    "one flow held by two nodes in a row": [oneFlowTwoNodes([{ component_type: "ControlFlowEdge", from_node: ref("a"), to_node: ref("b") }]), oneFlowTwoNodes([]), [["a/step", "b/step"]]],
    "one flow held two times by one node": [oneFlowOneNode([ref("held"), ref("held")]), oneFlowOneNode([ref("held")]), [["a[0]/step", "a[1]/step"]]],
    "a publish step that holds a flow with another one": [row({ a: { ...publishes, metadata: PUBLISH.metadata } }), row({ a: publishes }), [["a", "a/step"]]],
  };
  it.each(Object.entries(REFUSED))("refuses %s", (_name, [doc, twin, pairs]) => {
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual(pairs.map(([a, b]) => both(a, b)));
    const fine = check({ doc: twin });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("names a pair on a loop once, whatever the order of the nodes, beside the two steps that come back", () => {
    const ab = check({ doc: graph({ a: REVIEW, b: REVIEW }, [["a", "b"], ["b", "a"]]) });
    refused(ab);
    expect(refusals(ab)).toEqual([returned("a"), returned("b"), both("a", "b")]);
    const ba = check({ doc: graph({ b: REVIEW, a: REVIEW }, [["a", "b"], ["b", "a"]]) });
    refused(ba);
    expect(refusals(ba)).toEqual([returned("a"), returned("b"), both("a", "b")]);
  });

  const doc = row({ a: REVIEW, b: REVIEW });
  const entry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", first: "a", second: "b", issue: "cinatra#1", reason: "The first step reviews the post, the second the picture: two items." };
  const listed = (...pairs) => ({ ...EMPTY, pairs });

  /** The refused lines of a run in which one of two real pairs is recorded. */
  const leftBeside = (recordedPair, tree) => {
    const r = check({ ...tree, recorded: listed(recordedPair) });
    refused(r);
    return refusals(r);
  };

  it("a recorded pair does not cover the same steps in another pack", () => {
    expect(leftBeside({ ...entry, pack: "@example-org/other-agent" }, { doc, otherPack: doc })).toEqual([both("a", "b")]);
  });

  it("a recorded pair does not cover the same steps in another file of the pack", () => {
    expect(leftBeside({ ...entry, file: "cinatra/other.json" }, { doc, otherFile: doc })).toEqual([both("a", "b")]);
  });

  it("a recorded pair does not cover another first step before the same second one", () => {
    const meet = graph({ pick: BRANCH, a: REVIEW, x: REVIEW, b: REVIEW }, [["pick", "a"], ["pick", "x"], ["a", "b"], ["x", "b"]]);
    expect(leftBeside(entry, { doc: meet })).toEqual([both("x", "b")]);
  });

  it("a recorded pair does not cover another second step after the same first one", () => {
    const part = graph({ a: REVIEW, pick: BRANCH, b: REVIEW, x: REVIEW }, [["a", "pick"], ["pick", "b"], ["pick", "x"]]);
    expect(leftBeside(entry, { doc: part })).toEqual([both("a", "x")]);
  });

  // Two different steps that a printed name alone would not tell apart: `a` leads to each of them on
  // a way of its own. The nodes that `pick` leads to, and the two steps as they are printed.
  const review = (id) => ({ ...REVIEW, id });
  const holder = (id, more) => ({ component_type: "FlowNode", id, ...more });
  const flowOf = (step) => ({ component_type: "Flow", id: "held", nodes: [step], control_flow_connections: [] });
  const ALIKE = {
    "a node under a name that is not its id, and a node in place with that id": [{ b: review("review_b") }, [review("b")], "b(review_b)", "b"],
    "a node under a name that is not its id, and one whose id is written like it": [{ b: review("review_b") }, [review("b(review_b)")], "b(review_b)", '"b(review_b)"'],
    "a node without an id, and a node in place with its name as id": [{ b: { ...REVIEW, id: undefined } }, [review("b")], "b()", "b"],
    "a step in a held flow, and a node whose id is written like it": [{ b: holder("b", { subflow: flowOf(review("c")) }), "b/c": review("b/c") }, [], "b/c", '"b/c"'],
    "a step in one of several flows, and one whose holder's id is written like it": [{ b: { component_type: "ParallelFlowNode", id: "b", subflows: [{ ...flowOf({ ...STEP, id: "other_step" }), id: "other" }, flowOf(review("c"))] }, "b[1]": holder("b[1]", { subflow: flowOf(review("c")) }) }, [], "b[1]/c", '"b[1]"/c'],
  };
  it.each(Object.entries(ALIKE))("a recorded pair does not cover the other of two steps: %s", (_name, [names, inPlaceNodes, one, other]) => {
    const edge = (from, to) => ({ component_type: "ControlFlowEdge", from_node: from, to_node: to });
    const seconds = [...Object.keys(names).map(ref), ...inPlaceNodes];
    const tree = {
      component_type: "Flow",
      id: "f",
      nodes: [ref("a"), ref("pick"), ...seconds],
      control_flow_connections: [edge(ref("a"), ref("pick")), ...seconds.map((to) => edge(ref("pick"), to))],
      $referenced_components: { a: review("a"), pick: { ...BRANCH, id: "pick" }, ...names },
    };
    const open = check({ doc: tree });
    refused(open);
    expect(refusals(open).toSorted()).toEqual([both("a", one), both("a", other)].toSorted());
    expect(leftBeside({ ...entry, second: one }, { doc: tree })).toEqual([both("a", other)]);
    expect(leftBeside({ ...entry, second: other }, { doc: tree })).toEqual([both("a", one)]);
  });

  it("a recorded pair does not cover another pair whose ids are written like it", () => {
    // `a` leads to `b, then c`, and `a, then b` leads to `c`.
    const ids = ["a", "b, then c", "a, then b", "c"];
    const two = graph(Object.fromEntries(ids.map((id) => [id, REVIEW])), [[ids[0], ids[1]], [ids[2], ids[3]]]);
    expect(leftBeside({ ...entry, second: '"b, then c"' }, { doc: two })).toEqual([both('"a, then b"', "c")]);
    expect(leftBeside({ ...entry, first: '"a, then b"', second: "c" }, { doc: two })).toEqual([both("a", '"b, then c"')]);
  });

  it("a step recorded as coming back does not cover another one with its name as id", () => {
    const loop = (at) => ({ component_type: "ControlFlowEdge", from_node: at, to_node: at });
    const tree = { component_type: "Flow", id: "f", nodes: [ref("b"), review("b")], control_flow_connections: [loop(ref("b")), loop(review("b"))], $referenced_components: { b: review("review_b") } };
    const step = { pack: entry.pack, file: entry.file, step: "b(review_b)", issue: "cinatra#1", reason: "A refused item comes back as a new revision." };
    const r = check({ doc: tree, recorded: { ...EMPTY, returns: [step] } });
    refused(r);
    expect(refusals(r)).toEqual([returned("b")]);
  });

  it("two steps that are recorded as coming back do not cover their pair, and the pair does not cover them", () => {
    // `a` and `b` each lead to themselves, and `a` leads to `b`: two steps that come back, and one pair.
    const back = graph({ a: REVIEW, b: REVIEW }, [["a", "a"], ["b", "b"], ["a", "b"]]);
    const a = { pack: entry.pack, file: entry.file, step: "a", issue: "cinatra#1", reason: "A refused item comes back as a new revision." };
    const open = check({ doc: back });
    refused(open);
    expect(refusals(open)).toEqual([returned("a"), returned("b"), both("a", "b")]);
    const steps = check({ doc: back, recorded: { ...EMPTY, returns: [a, { ...a, step: "b" }] } });
    refused(steps);
    expect(refusals(steps)).toEqual([both("a", "b")]);
    const pair = check({ doc: back, recorded: listed(entry) });
    refused(pair);
    expect(refusals(pair)).toEqual([returned("a"), returned("b")]);
  });

  it("fails when a recorded pair is gone", () => {
    const r = check({ doc: row({ a: REVIEW, b: STEP }), recorded: listed(entry) });
    refused(r);
    expect(refusals(r)).toEqual([`- ${FLOW_ITEM} :: a, then b (0 found, 1 listed)`]);
  });

  it("wants the pack, the file, both steps, a reason and an issue for each pair, and each pair once", () => {
    const NEEDS = "pairs[0] needs pack and file and first and second (strings)";
    expect(refused(check({ doc, recorded: listed({ ...entry, pack: undefined }) }))).toContain(NEEDS);
    expect(refused(check({ doc, recorded: listed({ ...entry, file: undefined }) }))).toContain(NEEDS);
    expect(refused(check({ doc, recorded: listed({ ...entry, first: undefined }) }))).toContain(NEEDS);
    expect(refused(check({ doc, recorded: listed({ ...entry, second: undefined }) }))).toContain(NEEDS);
    expect(refused(check({ doc, recorded: listed({ ...entry, reason: " " }) }))).toContain("pairs[0] needs a reason");
    expect(refused(check({ doc, recorded: listed({ ...entry, issue: "" }) }))).toContain("pairs[0] names no issue");
    expect(refused(check({ doc, recorded: listed(entry, entry) }))).toContain("a second time");
    expect(refused(check({ doc, recorded: { ...EMPTY, pairs: undefined } }))).toContain("pairs is not an array");
  });

  it.each([
    ["has no such part yet", { ...EMPTY, pairs: undefined }],
    ["has the part, without this pair", EMPTY],
  ])("a new recorded pair with its reason passes against a base that %s", (_name, base) => {
    const at = makeRoot({ doc, recorded: base });
    git(at, "init", "-q");
    git(at, "add", "-A", "--", ".", ":!extensions");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, RECORDED_REL), listed(entry));
    const r = runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("a publish step shows the item it releases", () => {
  /** A flow with a step that calls, then the step `send` with these fields under `metadata.cinatra`. */
  const sends = (cinatra) => ({
    component_type: "Flow",
    id: "f",
    nodes: [{ $component_ref: "write" }, { $component_ref: "send" }],
    control_flow_connections: [{ component_type: "ControlFlowEdge", name: "write_to_send", from_node: { $component_ref: "write" }, to_node: { $component_ref: "send" } }],
    $referenced_components: { write: { component_type: "ApiNode", id: "write" }, send: { component_type: "ApiNode", id: "send", data: { user: "Publish {{ posts }}" }, metadata: { cinatra } } },
  });
  const LINE = `+ ${FLOW_ITEM} :: send (shows no item)`;
  const TEXT = { label: "Text", input: "postText" };

  it.each([
    ["the text of a post as its only row", { publishes: true, publishRows: [TEXT] }],
    ["the text under the written kind text", { publishes: true, publishRows: [{ kind: "text", ...TEXT }] }],
    ["no rows", { publishes: true }],
  ])("refuses a publish step with %s", (_name, cinatra) => {
    const r = check({ doc: sends(cinatra) });
    refused(r);
    expect(refusals(r)).toEqual([LINE]);
  });

  it.each([
    ["the item as its only row", { publishes: true, publishRows: [ITEM_ROW] }],
    ["the item after another row", { publishes: true, publishRows: [TEXT, ITEM_ROW] }],
  ])("accepts a publish step with %s", (_name, cinatra) => {
    const r = check({ doc: sends(cinatra) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a list row is not the item, also when the list row itself is recorded", () => {
    const listRow = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", count: 1, issue: "cinatra#1" };
    const r = check({ doc: sends({ publishes: true, publishRows: [LIST_ROW] }), recorded: { ...EMPTY, flows: [listRow] } });
    refused(r);
    expect(refusals(r)).toEqual([LINE]);
  });

  it("accepts a step that does not publish and shows no item", () => {
    const r = check({ doc: sends({ publishes: false }) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("reads the root flow only: a mark inside a nested flow, which core's compile refuses, is not judged", () => {
    const doc = sends({ publishes: false });
    doc.nodes.push({ $component_ref: "inner" });
    const held = JSON.parse(JSON.stringify(sends({ publishes: true, publishRows: [TEXT] })).replaceAll('"send"', '"held_send"'));
    doc.$referenced_components.inner = { component_type: "FlowNode", id: "inner", subflow: held };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  const noItem = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", step: "send", issue: "cinatra#1", reason: "It deletes a page and releases no item." };
  const listedStep = (...withoutItem) => ({ ...EMPTY, withoutItem });

  it("accepts a recorded step, and refuses another one beside it", () => {
    const doc = sends({ publishes: true, publishRows: [TEXT] });
    const r = check({ doc, recorded: listedStep(noItem) });
    expect(r.ok, text(r)).toBe(true);
    doc.nodes.push({ $component_ref: "again" });
    doc.$referenced_components.again = { component_type: "ApiNode", id: "again", metadata: { cinatra: { publishes: true, publishRows: [TEXT] } } };
    const two = check({ doc, recorded: listedStep(noItem) });
    refused(two);
    expect(refusals(two)).toEqual([`+ ${FLOW_ITEM} :: again (shows no item)`]);
  });

  it("fails when a recorded step shows its item now", () => {
    const r = check({ doc: sends({ publishes: true, publishRows: [ITEM_ROW] }), recorded: listedStep(noItem) });
    refused(r);
    expect(refusals(r)).toEqual([`- ${FLOW_ITEM} :: send (0 found, 1 listed)`]);
  });

  it("wants a reason for a recorded step", () => {
    const r = check({ doc: sends({ publishes: true, publishRows: [TEXT] }), recorded: listedStep({ ...noItem, reason: " " }) });
    refused(r);
    expect(refusals(r)).toEqual(["! withoutItem[0] needs a reason"]);
  });
});

describe("the item on the publish card is the item that the step sends", () => {
  const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
  const MODEL = "{{CINATRA_BASE_URL}}/api/llm-bridge";
  const POSTS = { title: "posts", type: "array" };
  /** A flow with the publish step `send` and these fields of it, and these data edges. */
  const sends = (send, edges = [dataEdge("send", "posts")]) => ({
    ...graph({ write: STEP, send: { ...PUBLISH, url: MODEL, inputs: [POSTS], ...send } }, [["write", "send"]]),
    ...(edges ? { data_flow_connections: edges } : { data_flow_connections: undefined }),
  });
  const NO_EDGE = `+ ${FLOW_ITEM} :: send, row input posts (no data edge fills it)`;
  const NO_LIST = `+ ${FLOW_ITEM} :: send, row input posts (it is not declared as a list)`;
  const NOT_SENT = `+ ${FLOW_ITEM} :: send, row input posts (the step does not send it)`;
  const found = (doc, recorded = EMPTY) => refusals(check({ doc, recorded }));

  it.each([
    ["an edge into the input", [dataEdge("send", "posts")]],
    ["two edges into the input, one for each way of a branch", [dataEdge("send", "posts"), dataEdge("send", "posts", "other")]],
    ["an edge beside those of other inputs", [dataEdge("send", "title"), dataEdge("send", "posts")]],
  ])("takes the row as filled by %s", (_name, edges) => {
    expect(found(sends({}, edges))).toEqual([]);
  });

  it.each([
    ["no edge", []],
    ["an edge into another input only", [dataEdge("send", "title")]],
    ["an edge into that input of another step only", [dataEdge("write", "posts")]],
    ["an edge that leaves the step only", [{ ...dataEdge("write", "posts", "send"), source_output: "posts" }]],
  ])("refuses a row with %s", (_name, edges) => {
    expect(found(sends({}, edges))).toEqual([NO_EDGE]);
  });

  it("refuses a row of a flow without a list of data edges", () => {
    const doc = sends({});
    doc.data_flow_connections = {};
    expect(found(doc)).toEqual([NO_EDGE]);
  });

  it.each([
    ["an object", { type: "object" }, [NO_LIST]],
    ["a text", { type: "string" }, [NO_LIST]],
    ["a list", { type: "array" }, []],
    ["a list or nothing", { type: ["array", "null"] }, []],
    ["something that names no type", {}, []],
  ])("reads an input declared as %s", (_name, declared, lines) => {
    expect(found(sends({ inputs: [{ title: "title", type: "string" }, { title: "posts", ...declared }] }))).toEqual(lines);
  });

  it("judges each item row of a step, and no text row", () => {
    const rows = [{ label: "Title", input: "title" }, ITEM_ROW, { kind: "artifacts", label: "Pictures", input: "pictures" }];
    const doc = sends({ metadata: { cinatra: { publishes: true, publishRows: rows } } });
    expect(found(doc)).toEqual([NO_EDGE, NOT_SENT].map((line) => line.replace("posts", "pictures")));
  });

  const MODEL_CALLS = {
    "a placeholder": "Publish {{ posts }}",
    "a placeholder with a filter": "{# pyagentspec-input-hint: {{ posts }} #}{{ posts | tojson }}",
    "a placeholder over lines": "{{\n  posts\n}}",
    "a placeholder that trims": "{{-posts-}}",
    "a part of it": "{{ posts[0].artifactId }}",
    "a value inside an object": '{{ {"a": {"b": posts}} | tojson }}',
    "a value after an object and a quoted end": '{{ {"a": {"b": 1}, "c": "}}", "d": "it\\"s", "e": posts} }}',
    "a value after two ends of an object": '{{ {"a": {"b": {"c": 1}}, "d": posts} | tojson }}',
    "a placeholder after inputs named like a statement": "{{ raw }}{{ if_empty }}{{ posts }}",
    "a loop": "{% for p in posts %}{{ p.artifactId }}{% endfor %}",
    "a loop that trims": "{%- for p in posts -%}{{ p.artifactId }}{%- endfor -%}",
    "a name set for it": "{% set all = posts %}{{ all }}",
    "a placeholder inside a condition": "{% if posts %}{{ posts }}{% endif %}",
    "a placeholder after a raw block": "{% raw %}{{ x }}{% endraw %}{{ posts }}",
  };
  it.each(Object.entries(MODEL_CALLS))("takes %s in the call of the model as sent", (_name, user) => {
    expect(found(sends({ data: { user } }))).toEqual([]);
  });

  const NOT_USED = {
    "in a comment only": "{# pyagentspec-input-hint: {{ posts }} #}Publish {{ postText }}",
    "in a comment and an empty condition": "{# {{ posts }} #}{% if posts is defined %}{% endif %}Publish it.",
    "in a condition only": "{% if posts %}Publish it.{% endif %}",
    "in a second condition only": "{% if title %}a{%- elif posts %}b{% endif %}",
    "to count it only": "Publish the {{ posts | length }} posts, {{ posts|count }} in all.",
    "in the plain text only": "posts: the posts a person approved. {{ postText }}",
    "in a quoted text only": "{{ 'posts' }}{{ \"posts\" }}",
    "in a raw block only": "{% raw %}{{ posts }}{% endraw %}",
    "as a field of another value only": "{{ page.posts }}",
    "as a part of other names only": "{{ my_posts }}{{ posts_text }}",
    "in a comment without an end only": "Publish {# {{ posts }}",
  };
  it.each(Object.entries(NOT_USED))("refuses a call of the model that has the input %s", (_name, user) => {
    expect(found(sends({ data: { user } }))).toEqual([NOT_SENT]);
  });

  const PLACES = [
    ["the system text of a model call", MODEL, { system: "{{ posts }}", user: "Go." }, []],
    ["the attachments of a model call", MODEL, { user: "Go.", attachments: [{ artifactId: "{{ posts[0].artifactId }}" }] }, []],
    ["the arguments of a passthrough call", PASSTHROUGH, { tool: "page_publish", input: { page: [{ items: "{{ posts | tojson }}" }] } }, []],
    ["the arguments of a passthrough call written as one text, which the host drops", PASSTHROUGH, { tool: "page_publish", input: "{{ posts | tojson }}" }, [NOT_SENT]],
    ["a data that is one text", MODEL, '{"user":{{ posts | tojson }}}', []],
    ["a field of a model call that the host drops", MODEL, { user: "Go.", posts: "{{ posts }}" }, [NOT_SENT]],
    ["a field beside the arguments of a passthrough call", PASSTHROUGH, { tool: "page_publish", input: { id: "{{ id }}" }, posts: "{{ posts }}" }, [NOT_SENT]],
    ["the user text of a passthrough call", PASSTHROUGH, { tool: "page_publish", user: "{{ posts }}" }, [NOT_SENT]],
    ["no data at all", MODEL, undefined, [NOT_SENT]],
  ];
  it.each(PLACES)("reads %s", (_name, url, data, lines) => {
    expect(found(sends({ url, data }))).toEqual(lines);
  });

  it("reads of a step that holds a flow only whether its row is filled", () => {
    const step = { component_type: "FlowNode", subflow: graph({ inner: STEP }, []), data: undefined };
    expect(found(sends(step))).toEqual([]);
    expect(found(sends(step, []))).toEqual([NO_EDGE]);
  });

  it("judges no step that does not publish", () => {
    expect(found(sends({ data: { user: "Go." }, metadata: { cinatra: { publishes: false, publishRows: [ITEM_ROW] } } }, []))).toEqual([]);
  });

  const entry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", step: "send", input: "posts", issue: "cinatra#1", reason: "The call names the draft that is on the site." };
  const listed = (...notSent) => ({ ...EMPTY, notSent });
  const unsent = sends({ data: { user: "Go." } });

  it("accepts a recorded row that is not sent, and no other row", () => {
    expect(found(unsent, listed(entry))).toEqual([]);
    expect(found(unsent, listed({ ...entry, input: "pages" }))).toEqual([NOT_SENT, `- ${FLOW_ITEM} :: send, row input pages (0 found, 1 listed)`]);
  });

  it("fails when a recorded row is sent now, and wants a reason", () => {
    expect(found(sends({}), listed(entry))).toEqual([`- ${FLOW_ITEM} :: send, row input posts (0 found, 1 listed)`]);
    expect(found(unsent, listed({ ...entry, reason: " " }))).toEqual(["! notSent[0] needs a reason"]);
  });

  it("a recorded row does not excuse one that nothing fills", () => {
    expect(found(sends({ data: { user: "Go." } }, []), listed(entry))).toEqual([NO_EDGE]);
  });
});

// An entry with "ahead": true is recorded before the pin that brings its step.
describe("an entry recorded ahead of the pin", () => {
  const at = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", issue: "cinatra#1", reason: "A made-up reason." };
  const BARE = { component_type: "ApiNode", metadata: { cinatra: { publishes: true, publishRows: [TEXT_ROW] } } };
  // For each part: the entry, the flow that has its step, and the same flow before it.
  const PARTS = {
    returns: [{ ...at, step: "step" }, around(REVIEW), around(REVIEW, WAY), `${FLOW_ITEM} :: step`],
    pairs: [{ ...at, first: "a", second: "b" }, graph({ a: REVIEW, b: REVIEW }, [["a", "b"]]), graph({ a: REVIEW, b: STEP }, [["a", "b"]]), `${FLOW_ITEM} :: a, then b`],
    withoutItem: [{ ...at, step: "send" }, graph({ send: BARE }, []), graph({ send: STEP }, []), `${FLOW_ITEM} :: send`],
    notSent: [{ ...at, step: "send", input: "posts" }, graph({ send: { ...PUBLISH, data: { user: "Publish it." } } }, []), graph({ send: PUBLISH }, []), `${FLOW_ITEM} :: send, row input posts`],
  };

  it.each(Object.entries(PARTS))("under %s passes before the pin, fails with the pin until the mark is removed, and then passes", (part, [entry, after, before, key]) => {
    const run = (doc, more = {}) => check({ doc, recorded: { ...EMPTY, [part]: [{ ...entry, ...more }] } });
    const ahead = run(before, { ahead: true });
    expect(refusals(ahead)).toEqual([]);
    expect(text(ahead)).toContain(`recorded ahead, not at the pin yet: ${key}.`);
    expect(refusals(run(after, { ahead: true }))).toEqual([`! ${key}`]);
    const done = run(after);
    expect(refusals(done)).toEqual([]);
    expect(text(done)).not.toContain("recorded ahead");
    expect(refusals(run(before))).toEqual([`- ${key} (0 found, 1 listed)`]);
  });

  it("covers no other step", () => {
    const [entry, after] = PARTS.returns;
    expect(refusals(check({ doc: after, recorded: { ...EMPTY, returns: [{ ...entry, step: "other", ahead: true }] } }))).toEqual([returned("step")]);
  });
});

// The forms that the runtime loads are read, each with one refused and one accepted flow. The
// "passes" flows hold a form that the runtime refuses: each has two reviews in one run behind
// it, or a way back to one, and the check leaves such a file to the runtime.
describe("the forms in which a flow is written", () => {
  it("reads plain references", () => {
    // The ids are not the names, so an edge leads to its node only when both are read as the component.
    const doc = {
      component_type: "Flow",
      id: "post",
      nodes: [{ $component_ref: "start" }, { $component_ref: "review_post" }, { $component_ref: "picture" }, { $component_ref: "end" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "start_to_review_post", from_node: { $component_ref: "start" }, to_node: { $component_ref: "review_post" } },
        { component_type: "ControlFlowEdge", name: "review_post_to_picture", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "picture" } },
        { component_type: "ControlFlowEdge", name: "picture_to_end", from_node: { $component_ref: "picture" }, to_node: { $component_ref: "end" } },
      ],
      $referenced_components: {
        start: { component_type: "StartNode", id: "start" },
        review_post: { component_type: "InputMessageNode", id: "post_review", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        picture: { component_type: "FlowNode", id: "picture_step", subflow: { $component_ref: "picture_flow" } },
        picture_flow: {
          component_type: "Flow",
          id: "picture_flow",
          nodes: [{ $component_ref: "draw" }, { $component_ref: "review_picture" }],
          control_flow_connections: [{ component_type: "ControlFlowEdge", name: "draw_to_review_picture", from_node: { $component_ref: "draw" }, to_node: { $component_ref: "review_picture" } }],
          $referenced_components: {
            draw: { component_type: "ApiNode", id: "draw" },
            review_picture: { component_type: "InputMessageNode", id: "review_picture", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
          },
        },
        end: { component_type: "EndNode", id: "end" },
        // Nothing uses this flow, so its step that leads to itself is not judged.
        unused: {
          component_type: "Flow",
          id: "unused",
          nodes: [{ $component_ref: "again" }],
          control_flow_connections: [{ component_type: "ControlFlowEdge", name: "again_to_again", from_node: { $component_ref: "again" }, to_node: { $component_ref: "again" } }],
          $referenced_components: {
            again: { component_type: "InputMessageNode", id: "again", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
          },
        },
      },
    };
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual([both("review_post(post_review)", "picture(picture_step)/review_picture")]);
  });

  it("reads the edges that lead through a name for another reference and through a name that stands nowhere", () => {
    // `check_facts` is a name for `call`, by which the next edge names the same node, and
    // `shared_log` stands nowhere in the file.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "check_facts" }, { $component_ref: "review_page" }, { $component_ref: "shared_log" }, { $component_ref: "review_last" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "review_post_to_check_facts", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "check_facts" } },
        { component_type: "ControlFlowEdge", name: "call_to_review_page", from_node: { $component_ref: "call" }, to_node: { $component_ref: "review_page" } },
        { component_type: "ControlFlowEdge", name: "review_page_to_shared_log", from_node: { $component_ref: "review_page" }, to_node: { $component_ref: "shared_log" } },
        { component_type: "ControlFlowEdge", name: "shared_log_to_review_last", from_node: { $component_ref: "shared_log" }, to_node: { $component_ref: "review_last" } },
      ],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        check_facts: { $component_ref: "call" },
        call: { component_type: "ApiNode", id: "call" },
        review_page: { component_type: "InputMessageNode", id: "review_page", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        review_last: { component_type: "InputMessageNode", id: "review_last", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
      },
    };
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual([both("review_page", "review_last"), both("review_post", "review_last"), both("review_post", "review_page")]);
  });

  /** `make`, then `hold`, the node that holds the flow in place; `more` are further names of the flow around. */
  const inPlace = (node, more = {}) => ({
    component_type: "Flow",
    id: "f",
    nodes: [ref("make"), ref("hold")],
    control_flow_connections: [{ component_type: "ControlFlowEdge", from_node: ref("make"), to_node: ref("hold") }],
    $referenced_components: { make: { ...STEP, id: "make" }, hold: { id: "hold", ...node }, ...more },
  });
  /**
   * `doc` with a node that nothing uses and that brings another component under each name of the
   * file. The runtime does not load that node, so each name still leads to its own component.
   */
  const apart = (doc) => {
    const others = {};
    JSON.stringify(doc, (key, value) => {
      if (key === "$referenced_components") for (const name of Object.keys(value)) others[name] = { ...STEP, id: `other_${name}` };
      return value;
    });
    const unused = { ...STEP, id: "unused", $referenced_components: others };
    return { ...doc, $referenced_components: { ...doc.$referenced_components, unused } };
  };
  /** A flow of two nodes, the first leading to the second. `names` stand in it, when given. */
  const two = (first, second, names) => ({
    component_type: "Flow",
    id: "two",
    nodes: [ref(first), ref(second)],
    control_flow_connections: [{ component_type: "ControlFlowEdge", from_node: ref(first), to_node: ref(second) }],
    ...(names ? { $referenced_components: names } : {}),
  });
  // Each id differs from its name: an end of an edge that is not read as the component keeps the
  // name of its reference, and then leads to no step.
  const reviews = { look: { ...REVIEW, id: "text" }, check: { ...REVIEW, id: "facts" } };
  const calls = { look: { ...STEP, id: "text" }, check: { ...STEP, id: "facts" } };
  /** A flow without a review, with ids of its own, to stand beside another one in a list. */
  const other = { ...two("draw", "send", { draw: { ...STEP, id: "draw" }, send: { ...STEP, id: "send" } }), id: "other" };
  const HOLDERS = {
    "the subflow of a node": [(held) => ({ component_type: "FlowNode", subflow: held }), "hold"],
    "the flow of a catch node": [(held) => ({ component_type: "PluginCatchExceptionNode", flow: held }), "hold"],
    "the last of several parallel flows": [(held) => ({ component_type: "ParallelFlowNode", subflows: [other, held] }), "hold[1]"],
  };

  it.each(Object.entries(HOLDERS))("reads a flow written in place as %s", (_name, [holder, step]) => {
    const r = check({ doc: inPlace(holder(two("look", "check", reviews))) });
    refused(r);
    expect(refusals(r)).toEqual([both(`${step}/look(text)`, `${step}/check(facts)`)]);
    const fine = check({ doc: inPlace(holder(two("look", "check", calls))) });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it.each(Object.entries(HOLDERS))("reads names of the flow around in a flow written in place as %s", (_name, [holder, step]) => {
    const r = check({ doc: apart(inPlace(holder(two("first", "last")), { first: reviews.look, last: reviews.check })) });
    refused(r);
    expect(refusals(r)).toEqual([both(`${step}/first(text)`, `${step}/last(facts)`)]);
    const fine = check({ doc: apart(inPlace(holder(two("first", "last")), { first: calls.look, last: calls.check })) });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("reads a review before a node and one in the flow in place that the node holds", () => {
    const doc = inPlace({ component_type: "ParallelFlowNode", subflows: [two("look", "check", { ...calls, check: reviews.check })] });
    doc.$referenced_components.make = { ...REVIEW, id: "make" };
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual([both("make", "hold[0]/check(facts)")]);
  });

  it("reads a review in a flow in place that a MapNode runs for each part", () => {
    const held = two("look", "check", { ...calls, check: reviews.check });
    const r = check({ doc: inPlace({ component_type: "MapNode", subflow: held }) });
    refused(r);
    expect(refusals(r)).toEqual([returned("hold/check(facts)")]);
    const once = check({ doc: inPlace({ component_type: "FlowNode", subflow: held }) });
    expect(once.ok, text(once)).toBe(true);
  });

  // Each place in which a node or its agent holds a flow besides `subflow`, `subflows` and `flow`: the
  // node, the flow as it is printed, and whether one run can run the flow more than once.
  const agent = (id, more = {}) => ({ component_type: "ExtendedAgent", id, ...more });
  const runs = (held, component_type = "AgentNode") => ({ component_type, agent: held });
  const swarm = (first_agent, ...relationships) => ({ component_type: "Swarm", id: "group", first_agent, relationships });
  const FURTHER = {
    "a parallel node with a list flows": [(held) => ({ component_type: "ExtendedParallelFlowNode", flows: [other, held] }), "hold[1]", false],
    "a node that holds an extended flow": [(held) => ({ component_type: "FlowNode", subflow: held }), "hold", false, "ExtendedFlow"],
    "an extended map node": [(held) => ({ component_type: "ExtendedMapNode", flow: held }), "hold", true],
    "an extended parallel map node": [(held) => ({ component_type: "ExtendedParallelMapNode", flow: held }), "hold", true],
    "a retry node": [(held) => ({ component_type: "PluginRetryNode", flow: held }), "hold", true],
    "the agent of a node": [(held) => runs(agent("a", { flows: [other, held] })), "hold[agent][flows][1]", true],
    "the agent of an extended node": [(held) => runs(agent("a", { flows: [held] }), "ExtendedAgentNode"), "hold[agent][flows][0]", true],
    "an agent two agents down": [
      (held) => runs(agent("a", { agents: [agent("b"), agent("c", { agents: [agent("d", { flows: [held] })] })] })),
      "hold[agent][agents][1][agents][0][flows][0]",
      true,
    ],
    "the manager of a group": [(held) => runs({ component_type: "ManagerWorkers", group_manager: agent("a", { flows: [held] }), workers: [agent("b")] }), "hold[agent][group_manager][flows][0]", true],
    "a worker of a group": [(held) => runs({ component_type: "ManagerWorkers", group_manager: agent("a"), workers: [agent("b"), agent("c", { flows: [held] })] }), "hold[agent][workers][1][flows][0]", true],
    "the first agent of a swarm, which its relationships name too": [
      (held) => ({ ...runs(swarm(ref("a"), [ref("a"), ref("b")], [ref("b"), ref("a")])), $referenced_components: { a: agent("a", { flows: [held] }), b: agent("b") } }),
      "hold[agent][first_agent][flows][0]",
      true,
    ],
    "the last agent of a swarm": [(held) => runs(swarm(agent("a"), [agent("a"), agent("b")], [agent("b"), agent("c", { flows: [held] })])), "hold[agent][relationships][3][flows][0]", true],
  };

  it.each(Object.entries(FURTHER))("reads the flow of %s", (_name, [holder, at, again, component_type = "Flow"]) => {
    /** The two forms of the place: the flow itself, and a reference to it. */
    const forms = (names) => {
      const flow = { ...two("look", "check", names), component_type };
      return [inPlace(holder(flow)), inPlace(holder(ref("shared")), { shared: flow })].map(apart);
    };
    for (const doc of forms(reviews)) {
      const r = check({ doc });
      refused(r);
      const [first, second] = [`${at}/look(text)`, `${at}/check(facts)`];
      expect(refusals(r)).toEqual([...(again ? [returned(second), returned(first)] : []), both(first, second)]);
    }
    for (const doc of forms(calls)) {
      const fine = check({ doc });
      expect(fine.ok, text(fine)).toBe(true);
    }
  });

  it.each(Object.entries(FURTHER))("one review in the flow of %s is refused when the flow can run again", (_name, [holder, at, again, component_type = "Flow"]) => {
    const r = check({ doc: inPlace(holder({ ...two("look", "check", { ...calls, check: reviews.check }), component_type })) });
    expect(refusals(r)).toEqual(again ? [returned(`${at}/check(facts)`)] : []);
    expect(r.ok, text(r)).toBe(!again);
  });

  it("one review in the flow of a retry node is fine when the node runs it only once", () => {
    const flow = two("look", "check", { ...calls, check: reviews.check });
    const run = (component_type, trials) => check({ doc: inPlace({ component_type, flow, max_num_trials: trials }) });
    const once = run("PluginRetryNode", 1);
    expect(once.ok, text(once)).toBe(true);
    for (const more of [run("PluginRetryNode", 2), run("ExtendedMapNode", 1)]) expect(refusals(more)).toEqual([returned("hold/check(facts)")]);
  });

  // A context provider computes a value for the steps of a flow, or for the messages of an agent. The
  // runtime runs its flow again each time the value is read.
  const constant = { component_type: "PluginConstantContextProvider", id: "today", value: "Monday" };
  const provider = (flow, component_type = "PluginFlowContextProvider") => ({ component_type, id: "day", flow });
  /** An extended flow of two plain steps, `draw` and `send`, with these context providers. */
  const extended = (...context_providers) => ({ ...other, id: "extended", component_type: "ExtendedFlow", context_providers });
  const one = (step) => two("look", "check", { ...calls, look: { ...step, id: "text" } });
  // The node with the provider at its place, and the provider's flow as it is printed.
  const PROVIDED = {
    "an extended flow": [(p) => ({ component_type: "FlowNode", subflow: extended(constant, p) }), "hold/[context_providers][1][flow]"],
    "an extended flow of an agent": [(p) => runs(agent("a", { flows: [extended(p)] })), "hold[agent][flows][0]/[context_providers][0][flow]"],
    "an agent": [(p) => runs(agent("a", { context_providers: [constant, p] })), "hold[agent][context_providers][1][flow]"],
    "an agent of an agent": [(p) => runs(agent("a", { agents: [agent("b", { context_providers: [p] })] })), "hold[agent][agents][0][context_providers][0][flow]"],
    "a flow that another provider runs": [
      (p) => ({ component_type: "FlowNode", subflow: extended({ ...provider(extended(p)), id: "outer" }) }),
      "hold/[context_providers][0][flow]/[context_providers][0][flow]",
    ],
  };

  it.each(Object.entries(PROVIDED))("refuses one publish or review step in the flow of a context provider of %s", (_name, [holder, at]) => {
    /** The provider in place, by a reference, and by a reference with one to its flow. */
    const forms = (flow) => [
      inPlace(holder(provider(flow))),
      inPlace(holder(ref("asked")), { asked: provider(flow) }),
      inPlace(holder(ref("asked")), { asked: provider(ref("shared")), shared: flow }),
    ].map(apart);
    for (const doc of [...forms(one(PUBLISH)), ...forms(one(REVIEW))]) expect(refusals(check({ doc }))).toEqual([returned(`${at}/look(text)`)]);
    for (const doc of forms(one(STEP))) {
      const fine = check({ doc });
      expect(fine.ok, text(fine)).toBe(true);
    }
  });

  it.each([["publish", PUBLISH], ["review", REVIEW]])("names a %s step of a context provider with each other one that the run can pass", (_kind, step) => {
    const at = "hold/[context_providers][0][flow]/look(text)";
    const doc = (flowOfProvider, send = STEP, make = STEP) => {
      const held = extended(provider(flowOfProvider));
      held.$referenced_components = { ...held.$referenced_components, send: { ...send, id: "send" } };
      const root = inPlace({ component_type: "FlowNode", subflow: held });
      root.$referenced_components.make = { ...make, id: "make" };
      return root;
    };
    const pairs = (given) => refusals(check({ doc: given })).filter((line) => line.includes(", then "));
    expect(pairs(doc(one(step)))).toEqual([]);
    expect(pairs(doc(one(step), step))).toEqual([both("hold/send", at)]);
    expect(pairs(doc(one(step), STEP, step))).toEqual([both("make", at)]);
    expect(pairs(doc(two("look", "check", { look: { ...step, id: "text" }, check: { ...step, id: "facts" } })))).toEqual([both(at, "hold/[context_providers][0][flow]/check(facts)")]);
  });

  // The runtime drops these flows or refuses the file.
  it.each(Object.entries({
    "of a plain flow": { component_type: "FlowNode", subflow: { ...extended(provider(one(PUBLISH))), component_type: "Flow" } },
    "of a plain agent": runs({ component_type: "Agent", id: "a", context_providers: [provider(one(PUBLISH))] }),
    "that gives a constant": { component_type: "FlowNode", subflow: extended(provider(one(PUBLISH), "PluginConstantContextProvider")) },
    "that calls a tool": { component_type: "FlowNode", subflow: extended(provider(one(PUBLISH), "PluginToolContextProvider")) },
    "that stands without a list": { component_type: "FlowNode", subflow: { ...extended(), context_providers: provider(one(PUBLISH)) } },
  }))("passes a flow under a context provider %s", (_name, node) => {
    const r = check({ doc: inPlace(node) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("ends at a context provider whose flow is the flow around it", () => {
    const r = check({ doc: inPlace({ component_type: "FlowNode", subflow: ref("shared") }, { shared: extended(provider(ref("shared"))) }) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("ends at agents that hold each other", () => {
    const doc = inPlace(runs(ref("a")), { a: agent("a", { agents: [ref("b")] }), b: agent("b", { agents: [ref("a")] }) });
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  // The runtime drops a key that the component does not have, so no run reaches these flows.
  const held = two("look", "check", reviews);
  const tool = { component_type: "ServerTool", id: "send" };
  it.each(Object.entries({
    "under a tool of a node": { component_type: "ToolNode", tool: { ...tool, flow: held, subflow: held } },
    "under a tool of an agent": runs(agent("a", { tools: [{ ...tool, flow: held }] })),
    "in the list flows of a plain agent": runs({ component_type: "Agent", id: "a", flows: [held] }),
  }))("passes a flow that no run reaches: %s", (_name, node) => {
    const r = check({ doc: inPlace(node) });
    expect(r.ok, text(r)).toBe(true);
  });

  // Each kind of node with the one key that the runtime runs.
  it.each([
    ["FlowNode", "subflow"],
    ["MapNode", "subflow"],
    ["ParallelMapNode", "subflow"],
    ["ParallelFlowNode", "subflows"],
    ["ExtendedMapNode", "flow"],
    ["ExtendedParallelMapNode", "flow"],
    ["ExtendedParallelFlowNode", "flows"],
    ["PluginCatchExceptionNode", "flow"],
    ["PluginRetryNode", "flow"],
    ["ApiNode", undefined],
  ])("reads the flow of a node only under the key of its kind: %s, %s", (component_type, own) => {
    const under = (key, flow) => ({ [key]: ["subflows", "flows"].includes(key) ? [flow] : flow });
    const plain = own ? under(own, other) : {};
    for (const key of ["subflow", "flow", "subflows", "flows"]) {
      const r = check({ doc: inPlace({ component_type, ...plain, ...under(key, held) }) });
      expect(r.ok, `${key}\n${text(r)}`).toBe(key !== own);
    }
  });

  it("reads the listed component when an end of an edge brings another one with its id", () => {
    // The runtime runs the one in `nodes`. In a held flow, because core's compile takes only a reference
    // at an end of an edge of the root flow.
    const doc = (listed, atEdge) => {
      const held = two("look", "check", { look: reviews.look, check: { ...listed, id: "facts" } });
      held.control_flow_connections = [edgeTo({ ...atEdge, id: "facts" })];
      return inPlace({ component_type: "FlowNode", subflow: held });
    };
    const r = check({ doc: doc(REVIEW, STEP) });
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", "hold/check(facts)")]);
    const fine = check({ doc: doc(STEP, REVIEW) });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("reads a held flow by its name two flows further out", () => {
    // `hold` holds a flow in place, and its node `deep` another one; the node `deeper` of that holds
    // `shared`, a flow of the root.
    const holding = (id, subflow) => ({ component_type: "Flow", id: `${id}_flow`, nodes: [ref(id)], control_flow_connections: [], $referenced_components: { [id]: { component_type: "FlowNode", id, subflow } } });
    const doc = inPlace({ component_type: "FlowNode", subflow: holding("deep", holding("deeper", ref("shared"))) }, { shared: two("look", "check", reviews) });
    const r = check({ doc: apart(doc) });
    refused(r);
    expect(refusals(r)).toEqual([both("hold/deep/deeper/look(text)", "hold/deep/deeper/check(facts)")]);
  });

  it("reads no component in place that is not a flow", () => {
    const r = check({ doc: inPlace({ component_type: "FlowNode", subflow: { ...two("look", "check", reviews), component_type: "Agent" } }) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("ends at a flow that holds itself, which the runtime refuses", () => {
    const again = { component_type: "FlowNode", id: "again", subflow: ref("loop") };
    const r = check({ doc: inPlace({ component_type: "FlowNode", subflow: ref("loop") }, { loop: two("look", "again", { look: calls.look, again }) }) });
    expect(r.ok, text(r)).toBe(true);
  });

  // Each form in a held flow, where core's compile takes all of them: `look` leads to `check`. `change`
  // writes `check`, or the edge to it, in the form; the second value is the step `check` as it is printed.
  // With `true`, no list around the reference has the name, and it is found because the file has it once.
  const edgeTo = (to, more = {}) => ({ component_type: "ControlFlowEdge", from_node: ref("look"), to_node: to, ...more });
  const taken = (names, id) => {
    const component = names[id];
    delete names[id];
    return component;
  };
  const FORMS = {
    "a node and an end of an edge in place": [(f, names) => {
      const last = taken(names, "check");
      f.nodes[1] = last;
      f.control_flow_connections = [edgeTo(structuredClone(last))];
    }, "facts"],
    "an end of an edge in place, the node by its reference": [(f, names) => { f.control_flow_connections = [edgeTo(structuredClone(names.check))]; }, "check(facts)"],
    "a reference with something beside it": [(f) => {
      f.nodes[1] = { ...ref("check"), name: "Check" };
      f.control_flow_connections = [edgeTo({ ...ref("check"), name: "Check" })];
    }, "check(facts)"],
    "a name for another reference in the list, the node's own name in the edge": [(f, names) => {
      names.last = ref("check");
      f.nodes[1] = ref("last");
    }, "last(facts)"],
    "a name for a name for a reference in the edge, the node's own name in the list": [(f, names) => {
      Object.assign(names, { last: ref("later"), later: ref("check") });
      f.control_flow_connections = [edgeTo(ref("last"))];
    }, "check(facts)"],
    "a name for another reference that brings the name it leads to": [(f, names) => {
      names.last = { ...ref("check"), $referenced_components: { check: taken(names, "check") } };
      f.nodes[1] = ref("last");
      f.control_flow_connections = [edgeTo(ref("last"))];
    }, "last(facts)"],
    "an edge that brings the name of its end": [(f, names) => {
      const last = taken(names, "check");
      f.nodes[1] = last;
      f.control_flow_connections = [edgeTo(ref("page"), { $referenced_components: { page: structuredClone(last) } })];
    }, "facts"],
    "an edge with an empty list of names": [(f) => { f.control_flow_connections = [edgeTo(ref("check"), { $referenced_components: {} })]; }, "check(facts)"],
    "a name that the node before brings": [(f, names) => { names.look = { ...names.look, $referenced_components: { check: taken(names, "check") } }; }, "check(facts)", true],
    "an edge that is itself a reference": [(f, names) => {
      names.way = edgeTo(ref("check"), { id: "way" });
      f.control_flow_connections = [ref("way")];
    }, "check(facts)"],
    "an edge that is a reference with other ends beside it": [(f, names) => {
      names.way = edgeTo(ref("check"), { id: "way" });
      f.control_flow_connections = [{ ...edgeTo(ref("look")), ...ref("way") }];
    }, "check(facts)"],
  };

  it.each(Object.entries(FORMS))("reads %s", (_name, [change, step, once = false]) => {
    const written = (last) => {
      const held = two("look", "check", { look: reviews.look, check: { ...last, id: "facts" } });
      change(held, held.$referenced_components);
      const doc = inPlace({ component_type: "FlowNode", subflow: held });
      return check({ doc: once ? doc : apart(doc) });
    };
    const r = written(REVIEW);
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", `hold/${step}`)]);
    const fine = written(STEP);
    expect(fine.ok, text(fine)).toBe(true);
  });

  // The forms at the place of a held flow: the node `hold`, and further names of the flow around.
  const HELD = {
    "a reference with something beside it": (names) => [{ subflow: { ...ref("held"), name: "Held" } }, { held: two("look", "check", names) }],
    "a name for another reference": (names) => [{ subflow: ref("other") }, { other: ref("held"), held: two("look", "check", names) }],
    "a name that the node brings": (names) => [{ subflow: ref("held"), $referenced_components: { held: two("look", "check", names) } }],
    "a flow in place with names that the node brings": (names) => [{ subflow: two("look", "check"), $referenced_components: names }],
    "a reference in a node with an empty list of names": (names) => [{ subflow: ref("held"), $referenced_components: {} }, { held: two("look", "check", names) }],
  };

  it.each(Object.entries(HELD))("reads a held flow by %s", (_name, written) => {
    const run = (names) => {
      const [node, more] = written(names);
      return check({ doc: apart(inPlace({ component_type: "FlowNode", ...node }, more)) });
    };
    const r = run(reviews);
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", "hold/check(facts)")]);
    const fine = run(calls);
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("reads a way back from a node in place", () => {
    // `look` leads to `check`, and an edge in the list of names leads from there to `to`.
    const back = (to) => {
      const held = two("look", "check", { look: calls.look, check: reviews.check, end: { component_type: "EndNode", id: "end" } });
      held.nodes.push(ref("end"));
      const last = taken(held.$referenced_components, "check");
      held.nodes[1] = last;
      held.control_flow_connections = [edgeTo(structuredClone(last)), ref("back")];
      held.$referenced_components.back = { component_type: "ControlFlowEdge", id: "back", from_node: structuredClone(last), to_node: ref(to) };
      return check({ doc: inPlace({ component_type: "FlowNode", subflow: held }) });
    };
    const r = back("look");
    refused(r);
    expect(refusals(r)).toEqual([returned("hold/facts")]);
    const fine = back("end");
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("reads a name of a held flow in the flow around it", () => {
    // The runtime keeps one list of names for the file, so the root can list `look` of the held flow.
    const after = (look) => {
      const doc = inPlace({ component_type: "FlowNode", subflow: two("look", "end", { look, end: calls.check }) });
      doc.nodes.push(ref("look"));
      doc.control_flow_connections.push({ component_type: "ControlFlowEdge", from_node: ref("hold"), to_node: ref("look") });
      return check({ doc });
    };
    const r = after(reviews.look);
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", "look(text)")]);
    const fine = after(calls.look);
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("reads two names of one id as one step", () => {
    // The edge leads to `page`: a copy of `check` under its id, or a step of its own.
    const run = (id) => {
      const held = two("look", "check", { ...reviews, page: { ...(id === "facts" ? REVIEW : STEP), id } });
      if (id !== "facts") held.nodes.push(ref("page"));
      held.control_flow_connections = [edgeTo(ref("page"))];
      return check({ doc: inPlace({ component_type: "FlowNode", subflow: held }) });
    };
    const r = run("facts");
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", "hold/check(facts)")]);
    const other = run("page");
    expect(other.ok, text(other)).toBe(true);
  });

  it("reads a node that the list names twice as one step", () => {
    const held = two("look", "check", { ...reviews, last: ref("check") });
    held.nodes.push(ref("last"));
    const r = check({ doc: inPlace({ component_type: "FlowNode", subflow: held }) });
    refused(r);
    expect(refusals(r)).toEqual([both("hold/look(text)", "hold/check(facts)")]);
  });

  it("passes a circle of names, and reads a name that stands twice elsewhere in the file", () => {
    const circle = two("look", "check", { look: reviews.look, check: ref("again"), again: ref("check") });
    const r = check({ doc: inPlace({ component_type: "FlowNode", subflow: circle }) });
    expect(r.ok, text(r)).toBe(true);
    // `check` stands in the names of `look` and in those of a node that nothing uses. Both are reviews;
    // the runtime runs the one that `look` brings.
    const names = { look: { ...reviews.look, $referenced_components: { check: reviews.check } }, unused: { ...STEP, id: "unused", $referenced_components: { check: { ...REVIEW, id: "page" } } } };
    const twice = check({ doc: inPlace({ component_type: "FlowNode", subflow: two("look", "check", names) }) });
    refused(twice);
    expect(refusals(twice)).toEqual([both("hold/look(text)", "hold/check(facts)")]);
  });

  it("reads the component that a used one brings, not one that a component brings that nothing uses", () => {
    // `look` brings `check` into the flow of a context provider; `unused` stands before or after it.
    const run = (used, other) => [true, false].map((first) => {
      const unused = { unused: { ...STEP, id: "unused", $referenced_components: { check: { ...other, id: "facts" } } } };
      const look = { look: { ...calls.look, $referenced_components: { check: { ...used, id: "facts" } } } };
      return refusals(check({ doc: inPlace({ component_type: "FlowNode", subflow: extended(provider(two("look", "check", first ? { ...unused, ...look } : { ...look, ...unused }))) }) }));
    });
    const line = returned("hold/[context_providers][0][flow]/check(facts)");
    expect(run(PUBLISH, STEP)).toEqual([[line], [line]]);
    expect(run(STEP, PUBLISH)).toEqual([[], []]);
  });

  const repeats = (flow) => ({ component_type: "MapNode", subflow: flow });
  it("reads the names of a component whose own name comes later in the file than its first use", () => {
    // `look` brings `check`, and `check` brings `last`. The edge that leads to `check` is written first.
    const run = (last) => {
      const names = { look: { ...calls.look, $referenced_components: { check: { ...calls.check, $referenced_components: { last: { ...last, id: "last" } } } } } };
      const { control_flow_connections, ...flow } = two("look", "check", names);
      const [{ from_node, to_node, ...edge }] = control_flow_connections;
      return refusals(check({ doc: inPlace(repeats({ control_flow_connections: [{ ...edge, to_node, from_node }], ...flow, nodes: [...flow.nodes, ref("last")] })) }));
    };
    expect(run(REVIEW)).toEqual([returned("hold/last")]);
    expect(run(STEP)).toEqual([]);
  });

  /** The refusals of a flow in which `make` brings the names `one` and a component under a field that the runtime drops brings `other`, then with the two changed round. */
  const inTwoLists = (node, one, other) => [[one, other], [other, one]].map(([made, dropped]) => {
    const plain = { ...two("first", "last"), id: "plain", context_providers: [{ ...STEP, id: "dropped", $referenced_components: dropped }] };
    const doc = inPlace(node, { plain, first: { ...STEP, id: "first" }, last: { ...STEP, id: "last" } });
    doc.$referenced_components.make = { component_type: "FlowNode", id: "make", subflow: ref("plain"), $referenced_components: made };
    return refusals(check({ doc }));
  });
  const marked = (id, more = {}) => ({ ...one(PUBLISH), id, ...more });
  // For each place: the node, two definitions of `shared`, and what is refused. A name that the two
  // definitions bring with different contents is named too.
  const TWICE = {
    "a flow, of which the harmless one is used": [repeats(ref("shared")), one(STEP), one(PUBLISH), [definedTwice("look"), definedTwice("shared")]],
    "a context provider with one marked step in both": [{ component_type: "FlowNode", subflow: extended(ref("shared")) }, provider(marked("a")), provider(marked("b")), [definedTwice("shared")]],
    "an agent with one marked step in both": [runs(ref("shared")), agent("a", { flows: [marked("a")] }), agent("a", { flows: [marked("b")] }), [definedTwice("shared")]],
    "a node, of which one has the id of a publish step": [
      { component_type: "FlowNode", subflow: extended(provider({ ...two("look", "check", calls), nodes: [ref("shared"), { ...PUBLISH, id: "b" }] })) },
      { ...STEP, id: "a" },
      { ...STEP, id: "b" },
      [definedTwice("shared"), returned("hold/[context_providers][0][flow]/b")],
    ],
  };
  it.each(Object.entries(TWICE))("refuses a used name with two definitions, in each order: %s", (_name, [node, first, second, found]) => {
    for (const lines of inTwoLists(node, { shared: first }, { shared: second })) expect(lines).toEqual(found);
  });

  it("takes two definitions with equal content for one, and passes two that nothing asks for", () => {
    const { component_type, ...rest } = one(PUBLISH);
    expect(inTwoLists(repeats(ref("shared")), { shared: one(PUBLISH) }, { shared: { ...rest, component_type } })).toEqual(Array(2).fill([returned("hold/look(text)")]));
    expect(inTwoLists(repeats(one(STEP)), { shared: one(STEP) }, { shared: one(PUBLISH) })).toEqual([[], []]);
  });

  it("takes two definitions for one when only the order of the keys inside them differs", () => {
    const flow = one(PUBLISH);
    const other = { ...flow, $referenced_components: Object.fromEntries(Object.entries(flow.$referenced_components).toReversed()) };
    expect(inTwoLists(repeats(ref("shared")), { shared: flow }, { shared: other })).toEqual(Array(2).fill([returned("hold/look(text)")]));
  });

  it("refuses a name with two definitions that is asked for only under a key that the runtime drops", () => {
    const node = { component_type: "FlowNode", subflow: other, dropped: ref("shared") };
    expect(inTwoLists(node, { shared: marked("a") }, { shared: marked("b") })).toEqual(Array(2).fill([definedTwice("shared")]));
  });

  it("follows a chain of names to the one with two definitions", () => {
    const chain = (end) => ({ shared: ref("next"), next: ref("end"), end });
    expect(inTwoLists(repeats(ref("shared")), chain(marked("a")), chain(marked("b")))).toEqual(Array(2).fill([definedTwice("end")]));
    expect(inTwoLists(repeats(ref("shared")), chain(one(PUBLISH)), chain(one(PUBLISH)))).toEqual(Array(2).fill([returned("hold/look(text)")]));
  });

  it("passes a bare id", () => {
    // Three reviews in a row: `review_page` is a bare id at the end of the first edge and at the
    // start of the second.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "review_page" }, { $component_ref: "review_last" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "review_post_to_review_page", from_node: { $component_ref: "review_post" }, to_node: "review_page" },
        { component_type: "ControlFlowEdge", name: "review_page_to_review_last", from_node: "review_page", to_node: { $component_ref: "review_last" } },
      ],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        review_page: { component_type: "InputMessageNode", id: "review_page", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        review_last: { component_type: "InputMessageNode", id: "review_last", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
      },
    };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("reads a name from the flow around, and passes a name that is nowhere in the file", () => {
    // `review_page` stands in the flow around `page_flow`; `shared_log` stands in no flow of the file.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "page" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "review_post_to_page", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "page" } },
      ],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        page: { component_type: "FlowNode", id: "page", subflow: { $component_ref: "page_flow" } },
        review_page: { component_type: "InputMessageNode", id: "review_page", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        page_flow: {
          component_type: "Flow",
          id: "page_flow",
          nodes: [{ $component_ref: "draw" }, { $component_ref: "review_page" }, { $component_ref: "shared_log" }],
          control_flow_connections: [
            { component_type: "ControlFlowEdge", name: "draw_to_review_page", from_node: { $component_ref: "draw" }, to_node: { $component_ref: "review_page" } },
            { component_type: "ControlFlowEdge", name: "review_page_to_shared_log", from_node: { $component_ref: "review_page" }, to_node: { $component_ref: "shared_log" } },
          ],
          $referenced_components: {
            draw: { component_type: "ApiNode", id: "draw" },
          },
        },
      },
    };
    const r = check({ doc: apart(doc) });
    refused(r);
    expect(refusals(r)).toEqual([both("review_post", "page/review_page")]);
  });

  it("does not take what stands beside a reference for the step or the edge itself", () => {
    // Fine work: `check_facts` is a name for `call`, and the last edge is `check_facts_to_end`. Beside
    // each reference stands something else, a mark of a review and old ends; neither counts.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "check_facts" }, { $component_ref: "review_page" }, { $component_ref: "end" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "review_post_to_check_facts", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "check_facts" } },
        { $component_ref: "check_facts_to_end", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "review_page" } },
      ],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        check_facts: { $component_ref: "call", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        call: { component_type: "ApiNode", id: "call" },
        review_page: { component_type: "InputMessageNode", id: "review_page", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        end: { component_type: "EndNode", id: "end" },
        check_facts_to_end: { id: "check_facts_to_end", component_type: "ControlFlowEdge", name: "check_facts_to_end", from_node: { $component_ref: "check_facts" }, to_node: { $component_ref: "end" } },
      },
    };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("passes a list for one value", () => {
    // The one edge leads to two nodes.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "review_page" }, { $component_ref: "send" }],
      control_flow_connections: [{ component_type: "ControlFlowEdge", name: "review_post_to_both", from_node: { $component_ref: "review_post" }, to_node: [{ $component_ref: "review_page" }, { $component_ref: "send" }] }],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        review_page: { component_type: "InputMessageNode", id: "review_page", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        send: { component_type: "ApiNode", id: "send" },
      },
    };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("passes one value for a list", () => {
    // Three nodes, each with one value instead of a list in one place: `fan` in its `subflows`, `page` in
    // the `nodes` of its flow, and `again`, to which no edge leads, in the edges of its flow.
    const doc = {
      component_type: "Flow",
      id: "f",
      nodes: [{ $component_ref: "review_post" }, { $component_ref: "fan" }, { $component_ref: "page" }, { $component_ref: "again" }],
      control_flow_connections: [
        { component_type: "ControlFlowEdge", name: "review_post_to_fan", from_node: { $component_ref: "review_post" }, to_node: { $component_ref: "fan" } },
        { component_type: "ControlFlowEdge", name: "fan_to_page", from_node: { $component_ref: "fan" }, to_node: { $component_ref: "page" } },
      ],
      $referenced_components: {
        review_post: { component_type: "InputMessageNode", id: "review_post", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
        fan: { component_type: "ParallelFlowNode", id: "fan", subflows: { $component_ref: "fan_flow" } },
        page: { component_type: "FlowNode", id: "page", subflow: { $component_ref: "page_flow" } },
        again: { component_type: "FlowNode", id: "again", subflow: { $component_ref: "again_flow" } },
        fan_flow: {
          component_type: "Flow",
          id: "fan_flow",
          nodes: [{ $component_ref: "review_text" }],
          control_flow_connections: [],
          $referenced_components: {
            review_text: { component_type: "InputMessageNode", id: "review_text", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
          },
        },
        page_flow: {
          component_type: "Flow",
          id: "page_flow",
          nodes: { $component_ref: "review_text" },
          control_flow_connections: [],
          $referenced_components: {
            review_text: { component_type: "InputMessageNode", id: "review_text", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
          },
        },
        again_flow: {
          component_type: "Flow",
          id: "again_flow",
          nodes: [{ $component_ref: "review_text" }],
          control_flow_connections: { component_type: "ControlFlowEdge", name: "review_text_to_review_text", from_node: { $component_ref: "review_text" }, to_node: { $component_ref: "review_text" } },
          $referenced_components: {
            review_text: { component_type: "InputMessageNode", id: "review_text", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } },
          },
        },
      },
    };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("the recorded list only shrinks", () => {
  const entry = { file: CARD, what: "<Table>", count: 1, issue: "cinatra#1" };
  const flowEntry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", count: 1, issue: "cinatra#1" };

  it("passes on exactly the listed places", () => {
    const r = check({ files: { [CARD]: "export const C = () => <Table />;\n" }, rows: [LIST_ROW], recorded: { ...EMPTY, code: [entry], flows: [flowEntry] } });
    expect(r.ok, text(r)).toBe(true);
  });

  it("fails when a listed place is gone", () => {
    const r = check({ recorded: { ...EMPTY, code: [entry], flows: [flowEntry] } });
    expect(r.ok).toBe(false);
    expect(refused(r)).toContain(`- ${CARD} :: <Table> (0 found, 1 listed)`);
    expect(refused(r)).toContain("- @example-org/plain-agent :: cinatra/oas.json (0 found, 1 listed)");
  });

  it("fails when a listed place has fewer than listed", () => {
    const r = check({
      files: { [CARD]: "export const C = () => <Table />;\n" },
      rows: [LIST_ROW],
      recorded: { ...EMPTY, code: [{ ...entry, count: 2 }], flows: [{ ...flowEntry, count: 2 }] },
    });
    expect(r.ok).toBe(false);
    expect(refused(r)).toContain(`- ${CARD} :: <Table> (1 found, 2 listed)`);
    expect(refused(r)).toContain("- @example-org/plain-agent :: cinatra/oas.json (1 found, 2 listed)");
  });

  it("counts a new entry or a higher count against the base as growth", () => {
    const base = { ...EMPTY, code: [entry] };
    expect(recordedGrowth(base, base)).toEqual([]);
    expect(recordedGrowth(base, { ...EMPTY, code: [{ ...entry, count: 2 }], flows: [flowEntry] })).toHaveLength(2);
  });
});

describe("what fails the run beside the places", () => {
  it("growth of the list against the base", () => {
    const at = makeRoot({});
    git(at, "init", "-q");
    git(at, "add", "-A");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, CARD), "export const C = () => <Table />;\n");
    writeFile(join(at, RECORDED_REL), { ...EMPTY, code: [{ file: CARD, what: "<Table>", count: 1, issue: "cinatra#1" }] });
    const r = runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
    expect(r.ok).toBe(false);
    expect(refused(r)).toContain("0 on the base, 1 now");
  });

  it("a pinned pack that is not checked out", () => {
    const at = makeRoot({});
    const name = "@example-org/absent-agent";
    writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [{ packageName: name, resolvedSha: "0".repeat(40) }] });
    writeFile(join(at, "package.json"), {
      name: "fixture-root",
      cinatra: { devExtensions: { "@example-org/plain-agent": "https://example.invalid/x.git", [name]: "https://example.invalid/y.git" } },
    });
    const r = runCheck({ repoRoot: at, env: envWithoutBase() });
    expect(r.ok, text(r)).toBe(false);
    expect(refused(r)).toContain(name);
  });
});

describe("the real tree", () => {
  it("passes over core and the pinned agents on disk, all of them in a full tree (the test of record)", () => {
    const requiredOnly = requiredOnlyTree();
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env, requiredOnly });
    expect(r.ok, text(r)).toBe(true);
    if (!requiredOnly) expect(r.counts.packsRead, text(r)).toBe(r.counts.pinned);
  }, 120_000);
});

// A count of list rows only shrinks. The one road up is a record beside the list
// (the record road of floor-base-guard.mjs): it names the pack, the file, the old
// and the new count, the issue and a reason, and allows that growth alone.
describe("a recorded count of list rows grows only with its record", () => {
  const PACK = "@example-org/plain-agent";
  const FILE = "cinatra/oas.json";
  const SECOND = { ...LIST_ROW, label: "More rows", input: "more" };
  const counts = (count) => ({ ...EMPTY, flows: count ? [{ pack: PACK, file: FILE, count, issue: "cinatra#7909" }] : [] });
  const record = (over = {}, row = {}) => ({
    list: "flows",
    row: { pack: PACK, file: FILE, from: 1, to: 2, issue: "cinatra#7909", ...row },
    reason: "The second row feeds the call that takes its values from a list row.",
    pr: 12,
    ...over,
  });
  const permits = (...records) => ({ note: "fixture", permits: records });

  /** A tree whose base records `base` list rows (with `baseRecords`) and whose change records `now` (with `records`). */
  function grown({ base = 1, now = 2, baseRecords, records, code = [], rows = now === 2 ? [LIST_ROW, SECOND] : [LIST_ROW] } = {}) {
    const at = makeRoot({ rows, recorded: counts(base) });
    if (baseRecords) writeFile(join(at, PERMITS_REL), permits(...baseRecords));
    git(at, "init", "-q");
    git(at, "add", "-A", "--", ".", ":!extensions");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, RECORDED_REL), { ...counts(now), code });
    rmSync(join(at, PERMITS_REL), { force: true });
    if (records) writeFile(join(at, PERMITS_REL), permits(...records));
    return runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
  }

  it("refuses the growth without a record", () => {
    const r = grown();
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ flows ${PACK} :: ${FILE} (1 on the base, 2 now)`);
  });

  it("passes the growth its record names, and says so", () => {
    const r = grown({ records: [record()] });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`ADDITION ABSORBED: flows ${PACK} :: ${FILE} (1 on the base, 2 now)`);
  });

  it.each([
    ["another new count", { to: 3 }],
    ["another old count", { from: 0 }],
    ["another file", { file: "cinatra/other.json" }],
    ["another pack", { pack: "@example-org/other-agent" }],
  ])("refuses the growth when the record names %s", (_name, row) => {
    const r = grown({ records: [record({}, row)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ flows ${PACK} :: ${FILE} (1 on the base, 2 now)`);
  });

  it("refuses a record whose growth is not there", () => {
    const r = grown({ base: 1, now: 1, records: [record()] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("orphan record");
  });

  it("refuses a record for a count the base already had", () => {
    const r = grown({ base: 2, now: 2, records: [record()] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("this change does not add the row");
  });

  it("keeps a record, unchanged, while its count stands", () => {
    const r = grown({ base: 2, now: 2, baseRecords: [record()], records: [record()] });
    expect(r.ok, text(r)).toBe(true);
  });

  it("refuses a record that is altered or removed while its count stands", () => {
    const altered = grown({ base: 2, now: 2, baseRecords: [record()], records: [record({ pr: 13 })] });
    expect(altered.ok).toBe(false);
    expect(text(altered)).toContain("the record is altered");
    const removed = grown({ base: 2, now: 2, baseRecords: [record()] });
    expect(removed.ok).toBe(false);
    expect(text(removed)).toContain("the record is deleted");
  });

  it("refuses a record that stays after its growth is gone, and passes once it goes", () => {
    const left = grown({ base: 2, now: 1, baseRecords: [record()], records: [record()] });
    expect(left.ok).toBe(false);
    expect(text(left)).toContain("orphan record");
    const gone = grown({ base: 2, now: 1, baseRecords: [record()] });
    expect(gone.ok, text(gone)).toBe(true);
  });

  it("takes a first row the same way, with 0 as the count on the base", () => {
    const refused = grown({ base: 0, now: 1 });
    expect(refused.ok).toBe(false);
    expect(text(refused)).toContain(`+ flows ${PACK} :: ${FILE} (0 on the base, 1 now)`);
    const passed = grown({ base: 0, now: 1, records: [record({}, { from: 0, to: 1 })] });
    expect(passed.ok, text(passed)).toBe(true);
  });

  it("refuses a higher count under code also beside a record", () => {
    const code = [{ file: "packages/agents/src/run-panel.tsx", what: "<pre>", count: 1, issue: "cinatra#7909" }];
    const r = grown({ records: [record()], code });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ code ");
    expect(text(r)).toContain("(0 on the base, 1 now)");
  });

  it("has no road for a count under code, and refuses a row of another form", () => {
    expect(() => permittedGrowth({ file: "a", what: "<pre>", from: 1, to: 2, issue: "cinatra#7909" })).toThrow("exactly pack, file, from, to and issue");
    expect(() => permittedGrowth(record({}, { to: 1 }).row)).toThrow('"to" is the higher one');
    for (const issue of ["", "cinatra#0", "design#7909", "7909"]) {
      expect(() => permittedGrowth(record({}, { issue }).row), issue).toThrow("cinatra#<n>");
    }
    const r = grown({ records: [record({ reason: "Needed." })] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("needs a reason");
  });
});
