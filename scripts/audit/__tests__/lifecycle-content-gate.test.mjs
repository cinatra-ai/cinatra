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

import { RECORDED_REL, REPO_ROOT, isLifecycleFile, placesIn, recordedGrowth, runCheck } from "../lifecycle-content-gate.mjs";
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
const EMPTY = { note: "fixture", code: [], flows: [], returns: [], pairs: [] };
const CARD = "packages/agents/src/publish-decision-card-view.tsx";

function makeRoot({ files = {}, recorded = EMPTY, rows = [TEXT_ROW], doc = flow(rows) } = {}) {
  const at = mkdtempSync(join(tmpdir(), "lifecycle-content-"));
  roots.push(at);
  for (const [rel, text] of Object.entries(files)) writeFile(join(at, rel), text);
  writeFile(join(at, RECORDED_REL), recorded);
  const name = "@example-org/plain-agent";
  const base = join(at, "extensions", "example-org", "plain-agent");
  writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
  writeFile(join(base, "cinatra", "oas.json"), doc);
  git(base, "init", "-q");
  git(base, "add", "-A");
  git(base, "commit", "-qm", "pin");
  const pins = [{ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") }];
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: { [name]: "https://example.invalid/x.git" } } });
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
    const names = ["publish-decision", "review", "agent-hitl", "agentic-run", "hitl", "run", "verification", "lifecycle", "a2ui", "schema-field"];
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
    for (const file of ["packages/agents/src/version-diff-view.tsx", "src/app/artifacts/[id]/page.tsx", "packages/agents/src/__tests__/review.tsx", "src/lib/lifecycle/a.test.ts"]) {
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
const PUBLISH = { component_type: "ApiNode", metadata: { cinatra: { publishes: true } } };
const WAY = [["make", "step"], ["step", "more"], ["more", "end"]];
const BACK = ["more", "make"];
/** `make`, then `step`, then a branch that goes on, or back to `make`. */
const around = (step, edges = [...WAY, BACK]) => graph({ make: STEP, step, more: BRANCH, end: STEP }, edges);
const FLOW_ITEM = "@example-org/plain-agent :: cinatra/oas.json";
const returned = (step) => `+ ${FLOW_ITEM} :: ${step} (comes back to one review or publish step)`;
const both = (first, second) => `+ ${FLOW_ITEM} :: ${first}, then ${second} (one run can pass both)`;
/** The lines of a run that name something refused. */
const refusals = (r) => r.lines.filter((l) => l.startsWith("  ")).map((l) => l.trim());

describe("a flow that comes back to a review or publish step", () => {
  const inner = graph({ review: REVIEW }, []);
  const plain = graph({ make: STEP }, []);
  const holds = (component_type, key, held) => graph({ child: { component_type, [key]: held } }, []);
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
      holds("MapNode", "subflow", holds("FlowNode", "subflow", inner)),
      holds("FlowNode", "subflow", holds("FlowNode", "subflow", inner)),
      "child/child/review",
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

  it("reads a name in the flow that uses it, not in the flow around", () => {
    const nested = (near, far) => {
      const doc = graph({ child: { component_type: "FlowNode", subflow: holds("FlowNode", "subflow", near) } }, []);
      doc.$referenced_components.step = far.$referenced_components.step;
      return doc;
    };
    const loop = check({ doc: nested(around(REVIEW), around(STEP)) });
    refused(loop);
    expect(refusals(loop)).toEqual([returned("child/child/step")]);
    const r = check({ doc: nested(around(STEP), around(REVIEW)) });
    expect(r.ok, text(r)).toBe(true);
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

describe("two review steps, or two publish steps, in one run", () => {
  const one = graph({ step: REVIEW }, []);
  const child = (held, key = "subflow", component_type = "FlowNode") => ({ component_type, [key]: held });
  const row = (nodes) => graph(nodes, Object.keys(nodes).slice(1).map((to, i) => [Object.keys(nodes)[i], to]));
  const split = (a, b, more = []) => graph({ pick: BRANCH, a, b, end: STEP }, [["pick", "a"], ["pick", "b"], ["a", "end"], ["b", "end"], ...more]);
  /** The flow with the held flows of its nodes pointed at one entry of the registry, the one node `a` holds. */
  const shared = (doc) => {
    const names = doc.$referenced_components;
    const held = names.a.subflow ?? names.a.subflows[0];
    for (const node of [names.a, names.b]) {
      if (node?.subflow) node.subflow = held;
      if (node?.subflows) node.subflows = node.subflows.map(() => held);
    }
    return doc;
  };
  // The refused flow; a flow like it that is fine; the pairs.
  const REFUSED = {
    "two reviews, one after the other": [row({ a: REVIEW, b: REVIEW }), row({ a: REVIEW, b: STEP }), [["a", "b"]]],
    "two publish steps, one after the other": [row({ a: PUBLISH, b: PUBLISH }), row({ a: REVIEW, b: PUBLISH }), [["a", "b"]]],
    "two reviews with other steps between": [row({ a: REVIEW, x: STEP, y: BRANCH, b: REVIEW }), row({ a: REVIEW, x: STEP, y: BRANCH, b: ASK }), [["a", "b"]]],
    "a review and a publish step, two times": [row({ a: REVIEW, b: PUBLISH, c: REVIEW, d: PUBLISH }), row({ a: REVIEW, b: PUBLISH, c: STEP, d: STEP }), [["a", "c"], ["b", "d"]]],
    "three reviews in a row": [row({ a: REVIEW, b: REVIEW, c: REVIEW }), row({ a: STEP, b: REVIEW, c: STEP }), [["a", "b"], ["a", "c"], ["b", "c"]]],
    "the second listed before the first": [graph({ b: REVIEW, a: REVIEW }, [["a", "b"]]), graph({ b: REVIEW, a: REVIEW }, []), [["a", "b"]]],
    "a branch that leads into the other": [split(REVIEW, REVIEW, [["a", "b"]]), split(REVIEW, REVIEW), [["a", "b"]]],
    "a review after a flow that holds one": [row({ a: child(one), b: REVIEW }), row({ a: child(one), b: STEP }), [["a/step", "b"]]],
    "a flow that holds a review, after a review": [row({ a: REVIEW, b: child(child(one).subflow) }), row({ a: PUBLISH, b: child(one) }), [["a", "b/step"]]],
    "two flows in a row that hold one each": [row({ a: child(one), b: child(one, "flow", "PluginCatchExceptionNode") }), split(child(one), child(one, "flow", "PluginCatchExceptionNode")), [["a/step", "b/step"]]],
    "two flows down on one side": [row({ a: child(row({ c: child(one) })), b: REVIEW }), row({ a: child(row({ c: child(one) })), b: PUBLISH }), [["a/c/step", "b"]]],
    "both inside one held flow": [row({ a: child(row({ c: REVIEW, d: REVIEW })) }), row({ a: child(split(REVIEW, REVIEW)) }), [["a/c", "a/d"]]],
    "two flows held side by side": [
      row({ a: child([one, one], "subflows", "ParallelFlowNode") }),
      row({ a: child([one, graph({ step: PUBLISH }, [])], "subflows", "ParallelFlowNode") }),
      [["a[0]/step", "a[1]/step"]],
    ],
    "one flow held by two nodes in a row": [shared(row({ a: child(one), b: child(one) })), shared(split(child(one), child(one))), [["a/step", "b/step"]]],
    "one flow held two times by one node": [
      shared(row({ a: child([one, one], "subflows", "ParallelFlowNode") })),
      shared(row({ a: child([one], "subflows", "ParallelFlowNode") })),
      [["a[0]/step", "a[1]/step"]],
    ],
    "a step that holds a flow with another one": [row({ a: { ...REVIEW, subflow: one } }), row({ a: { ...PUBLISH, subflow: one } }), [["a", "a/step"]]],
  };
  it.each(Object.entries(REFUSED))("refuses %s", (_name, [doc, twin, pairs]) => {
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual(pairs.map(([a, b]) => both(a, b)));
    const fine = check({ doc: twin });
    expect(fine.ok, text(fine)).toBe(true);
  });

  it("names a pair on a loop once, whatever the order of the nodes, beside the two steps that come back", () => {
    for (const nodes of [{ a: REVIEW, b: REVIEW }, { b: REVIEW, a: REVIEW }]) {
      const r = check({ doc: graph(nodes, [["a", "b"], ["b", "a"]]) });
      refused(r);
      expect(refusals(r)).toEqual([returned("a"), returned("b"), both("a", "b")]);
    }
  });

  const doc = row({ a: REVIEW, b: REVIEW });
  const entry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", first: "a", second: "b", issue: "cinatra#1", reason: "The first step reviews the post, the second the picture: two items." };
  const listed = (...pairs) => ({ ...EMPTY, pairs });

  it("accepts a recorded pair, and only that pair", () => {
    const r = check({ doc, recorded: listed(entry) });
    expect(r.ok, text(r)).toBe(true);
    const three = check({ doc: row({ a: REVIEW, b: REVIEW, c: REVIEW }), recorded: listed(entry) });
    refused(three);
    expect(refusals(three)).toEqual([both("a", "c"), both("b", "c")]);
  });

  it.each([["pack", "@example-org/other-agent"], ["file", "cinatra/other.json"], ["first", "b"], ["second", "a"]])("does not take an entry with another %s for the pair", (key, value) => {
    expect(refused(check({ doc, recorded: listed({ ...entry, [key]: value }) }))).toContain(both("a", "b"));
  });

  it("a step that is recorded as coming back does not cover a pair", () => {
    const step = { ...entry, step: "a", first: undefined, second: undefined };
    expect(refused(check({ doc, recorded: { ...EMPTY, returns: [step] } }))).toContain(both("a", "b"));
  });

  it("fails when a recorded pair is gone", () => {
    const r = check({ doc: row({ a: REVIEW, b: STEP }), recorded: listed(entry) });
    expect(refused(r)).toContain(`- ${FLOW_ITEM} :: a, then b (0 found, 1 listed)`);
  });

  it("wants the pack, the file, both steps, a reason and an issue for each pair, and each pair once", () => {
    for (const key of ["pack", "file", "first", "second"]) {
      expect(refused(check({ doc, recorded: listed({ ...entry, [key]: undefined }) })), key).toContain("pairs[0] needs pack and file and first and second (strings)");
    }
    expect(refused(check({ doc, recorded: listed({ ...entry, reason: " " }) }))).toContain("pairs[0] needs a reason");
    expect(refused(check({ doc, recorded: listed({ ...entry, issue: "" }) }))).toContain("pairs[0] names no issue");
    expect(refused(check({ doc, recorded: listed(entry, entry) }))).toContain("a second time");
    expect(refused(check({ doc, recorded: { ...EMPTY, pairs: undefined } }))).toContain("pairs is not an array");
  });

  it("a new recorded pair with its reason passes against a base that has no such part yet", () => {
    const at = makeRoot({ doc, recorded: { ...EMPTY, pairs: undefined } });
    git(at, "init", "-q");
    git(at, "add", "-A", "--", ".", ":!extensions");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, RECORDED_REL), listed(entry));
    const r = runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("a flow written in another form the loader takes", () => {
  /** A flow with one of each place the check reads. Two review steps in a row stand beside them. */
  const withPair = () => {
    const held = () => graph({ make: STEP }, []);
    return graph(
      {
        start: STEP,
        one: { component_type: "FlowNode", subflow: held() },
        both: { component_type: "ParallelFlowNode", subflows: [held(), held()] },
        guard: { component_type: "PluginCatchExceptionNode", flow: held() },
        first: REVIEW,
        second: REVIEW,
      },
      [["start", "one"], ["one", "both"], ["first", "second"]],
    );
  };
  /** The same flow without the two review steps: ordinary work. */
  const fine = () => {
    const doc = withPair();
    Object.assign(doc.$referenced_components, { first: { ...STEP, id: "first" }, second: { ...STEP, id: "second" } });
    return doc;
  };
  // Each place that holds a component: the object and the key it is written at.
  const PLACES = {
    "an entry of nodes": (doc) => [doc.nodes, 3],
    "an edge": (doc) => [doc.control_flow_connections, 1],
    "the start of an edge": (doc) => [doc.control_flow_connections[1], "from_node"],
    "the end of an edge": (doc) => [doc.control_flow_connections[0], "to_node"],
    "a subflow": (doc) => [doc.$referenced_components.one, "subflow"],
    "an entry of subflows": (doc) => [doc.$referenced_components.both.subflows, 1],
    "the flow of a catch node": (doc) => [doc.$referenced_components.guard, "flow"],
    "the list nodes": (doc) => [doc.$referenced_components["one-subflow"], "nodes"],
    "the list subflows": (doc) => [doc.$referenced_components.both, "subflows"],
  };
  // Each form: what stands in the place (`id` is the name in the registry).
  const FORMS = {
    "a bare id": (id) => id,
    "the component in place": (id, names) => names[id],
    "the component in place, without an id": (id, names) => ({ ...names[id], id: undefined }),
    "one reference": (id) => ref(id),
    "a list of one": (id) => [ref(id)],
    "a list of several": (id) => [ref("start"), id],
    "a reference with something beside it": (id) => ({ $component_ref: id, id }),
    "a name for another name": (id, names) => {
      names.odd = ref(id);
      return ref("odd");
    },
    "a name that is not the id": (id, names) => {
      names.odd = names[id];
      return ref("odd");
    },
    "a name that is not in the flow": () => ref("odd"),
    nothing: () => undefined,
  };
  const CASES = Object.entries(PLACES).flatMap(([place, at]) => Object.entries(FORMS).map(([form, write]) => [place, form, at, write]));
  it.each(CASES)("%s written as %s is no finding, and the rest is read", (_place, _form, at, write) => {
    const written = (doc) => {
      const names = doc.$referenced_components;
      const [object, key] = at(doc);
      const old = object[key];
      if (!old.$component_ref) names.moved = { ...(Array.isArray(old) ? STEP : old), id: "moved" };
      object[key] = write(old.$component_ref ?? "moved", names);
      return doc;
    };
    const r = check({ doc: written(fine()) });
    expect(r.ok, text(r)).toBe(true);
    const twin = check({ doc: written(withPair()) });
    refused(twin);
    expect(refusals(twin)).toEqual([both("first", "second")]);
  });

  it("a parallel node with a flow in place that only calls is fine", () => {
    const doc = graph({ start: STEP, fan: { component_type: "ParallelFlowNode" } }, [["start", "fan"]]);
    doc.$referenced_components.fan.subflows = [{ ...graph({ call: STEP, end: STEP }, [["call", "end"]]), id: undefined }];
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a node or an edge with names of its own: its references pass unread, the node itself is read", () => {
    // The node's own `inner` comes first for the loader; the flow's `inner` would be a wrong reading.
    const doc = graph({ review: REVIEW, one: { ...REVIEW, component_type: "FlowNode" }, end: STEP }, [["one", "end"]]);
    const names = doc.$referenced_components;
    names.inner = { ...graph({ step: REVIEW }, []), id: "inner" };
    names.one.subflow = ref("inner");
    names.one.$referenced_components = { inner: { ...graph({ step: STEP }, []), id: "inner" } };
    doc.control_flow_connections[0].from_node = ref("review");
    doc.control_flow_connections[0].to_node = ref("one");
    doc.control_flow_connections[0].$referenced_components = { one: { ...STEP, id: "one" } };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
    delete doc.control_flow_connections[0].$referenced_components;
    const edge = check({ doc });
    refused(edge);
    expect(refusals(edge)).toEqual([both("review", "one")]);
    delete names.one.$referenced_components;
    const node = check({ doc });
    refused(node);
    expect(refusals(node)).toEqual([both("one", "one/step"), both("review", "one"), both("review", "one/step")]);
  });

  it("the ends of an edge lead on through a node whose own entry passes unread", () => {
    const doc = graph({ a: REVIEW, between: STEP, b: REVIEW }, [["a", "between"], ["between", "b"]]);
    doc.nodes[1] = "between";
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual([both("a", "b")]);
  });

  it("two edges whose ends pass unread are not joined into one way", () => {
    const doc = graph({ a: REVIEW, x: STEP, y: STEP, b: REVIEW }, [["a", "x"], ["y", "b"]]);
    doc.control_flow_connections[0].to_node = "x";
    doc.control_flow_connections[1].from_node = "y";
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a name for another reference, and a held component that is no Flow, are not read as what stands beside them", () => {
    const doc = graph({ a: REVIEW, b: STEP, c: { component_type: "FlowNode" } }, [["a", "b"], ["b", "c"]]);
    const names = doc.$referenced_components;
    names.b = { ...REVIEW, id: "b", $component_ref: "c" };
    names.list = { ...graph({ step: REVIEW }, []), id: "list", component_type: "Swarm" };
    names.c.subflow = ref("list");
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
    names.b = { ...REVIEW, id: "b" };
    names.list.component_type = "Flow";
    const twin = check({ doc });
    refused(twin);
    expect(refusals(twin)).toEqual([both("a", "b"), both("a", "c/step"), both("b", "c/step")]);
  });

  it("an edge that is a reference is not read by the ends that stand beside it", () => {
    const doc = graph({ a: REVIEW, b: REVIEW }, [["a", "b"]]);
    doc.control_flow_connections[0].$component_ref = "edge";
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
    delete doc.control_flow_connections[0].$component_ref;
    const twin = check({ doc });
    refused(twin);
    expect(refusals(twin)).toEqual([both("a", "b")]);
  });

  it("a step is named by its reference, also without an id of its own", () => {
    const doc = graph({ a: REVIEW, b: REVIEW }, [["a", "b"]]);
    delete doc.$referenced_components.a.id;
    doc.$referenced_components.b.id = "other";
    const r = check({ doc });
    refused(r);
    expect(refusals(r)).toEqual([both("a", "b")]);
  });

  it("a component that nothing uses is not judged, and is judged once a step uses it", () => {
    const doc = fine();
    doc.$referenced_components.unused = { ...around(REVIEW), id: "unused" };
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
    doc.$referenced_components.one.subflow = ref("unused");
    const used = check({ doc });
    refused(used);
    expect(refusals(used)).toEqual([returned("one/step")]);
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
