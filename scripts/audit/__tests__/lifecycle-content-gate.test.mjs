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
const EMPTY = { note: "fixture", code: [], flows: [], returns: [] };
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

/** A flow from its nodes (by id) and its control edges `[from, to]`. */
const graph = (nodes, edges, id = "f") => ({
  component_type: "Flow",
  id,
  nodes: Object.keys(nodes).map((n) => ({ $component_ref: n })),
  control_flow_connections: edges.map(([from, to]) => ({
    component_type: "ControlFlowEdge",
    from_node: { $component_ref: from },
    to_node: { $component_ref: to },
  })),
  $referenced_components: Object.fromEntries(Object.entries(nodes).map(([n, node]) => [n, { id: n, ...node }])),
});
const STEP = { component_type: "ApiNode" };
const BRANCH = { component_type: "BranchingNode" };
const ASK = { component_type: "InputMessageNode" };
const REVIEW = { component_type: "InputMessageNode", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } };
const PUBLISH = { component_type: "ApiNode", metadata: { cinatra: { publishes: true } } };
/** `make`, then `step`, then a branch that goes back to `make` or on. */
const around = (step) => graph({ make: STEP, step, more: BRANCH, end: STEP }, [["make", "step"], ["step", "more"], ["more", "make"], ["more", "end"]]);
const FLOW_ITEM = "@example-org/plain-agent :: cinatra/oas.json";
const returned = (step) => `+ ${FLOW_ITEM} :: ${step} (comes back to one review or publish step)`;

describe("a flow that comes back to a review or publish step", () => {
  const inner = graph({ review: REVIEW }, [], "inner");
  const REFUSED = {
    "a review step on a loop": [around(REVIEW), "step"],
    "a publish step on a loop": [around(PUBLISH), "step"],
    "a review step that leads to itself": [graph({ review: REVIEW }, [["review", "review"]]), "review"],
    "a review step in a flow that a MapNode runs for each part": [graph({ each: { component_type: "MapNode", subflow: inner } }, []), "each/review"],
    "a review step in a flow that a ParallelMapNode runs for each part": [graph({ each: { component_type: "ParallelMapNode", subflow: inner } }, []), "each/review"],
    "a review step in a flow that stands on a loop": [around({ component_type: "FlowNode", subflow: inner }), "step/review"],
    "a loop inside an embedded flow": [graph({ child: { component_type: "FlowNode", subflow: around(REVIEW) } }, []), "child/step"],
    "a loop inside one of several parallel flows": [graph({ both: { component_type: "ParallelFlowNode", subflows: [inner, around(REVIEW)] } }, []), "both[1]/step"],
    "a loop inside the flow of a catch node": [graph({ guard: { component_type: "PluginCatchExceptionNode", flow: around(REVIEW) } }, []), "guard/step"],
  };
  it.each(Object.entries(REFUSED))("refuses %s", (_name, [doc, step]) => {
    const r = check({ doc });
    expect(refused(r)).toContain(returned(step));
    expect(r.ok).toBe(false);
  });

  // Every form in which the loader takes a held component (`_component_ref_or_id`,
  // `_resolve_held` and `_subtree_of` in docker/wayflow/agent_loader.py), in every
  // place the check reads one.
  const FORMS = {
    "a reference object": (id) => ({ $component_ref: id }),
    "a bare id": (id) => id,
    "the component in place": (id, refs) => refs[id],
    "a reference to an entry that is a reference": (id, refs) => {
      refs[`to-${id}`] = { $component_ref: id };
      return { $component_ref: `to-${id}` };
    },
    "a bare id of an entry that is a reference": (id, refs) => {
      refs[`to-${id}`] = { $component_ref: id };
      return `to-${id}`;
    },
    "a list in a list": (id) => [[id]],
    "one of several": (id, refs) => {
      refs.beside = { component_type: "Flow", id: "beside", nodes: [] };
      return ["beside", id, "beside"];
    },
  };
  const inChild = (key, value, kind = "FlowNode") => {
    const doc = graph({ child: { component_type: kind, [key]: value } }, []);
    doc.$referenced_components.held = around(REVIEW);
    return doc;
  };
  const PLACES = {
    "an entry of nodes": [(write) => {
      const doc = around(REVIEW);
      doc.nodes = ["make", "step", "more", "end"].map((id) => write(id, doc.$referenced_components));
      return doc;
    }, "step"],
    "an edge": [(write) => {
      const doc = around(REVIEW);
      doc.control_flow_connections = doc.control_flow_connections.map((edge, n) => {
        doc.$referenced_components[`edge${n}`] = edge;
        return write(`edge${n}`, doc.$referenced_components);
      });
      return doc;
    }, "step"],
    "an end of an edge": [(write) => {
      const doc = around(REVIEW);
      for (const edge of doc.control_flow_connections) {
        for (const end of ["from_node", "to_node"]) edge[end] = write(edge[end].$component_ref, doc.$referenced_components);
      }
      return doc;
    }, "step"],
    "a subflow": [(write) => {
      const doc = inChild("subflow");
      doc.$referenced_components.child.subflow = write("held", doc.$referenced_components);
      return doc;
    }, "child/step"],
    "an entry of subflows": [(write) => {
      const doc = inChild("subflows", [], "ParallelFlowNode");
      doc.$referenced_components.child.subflows = [write("held", doc.$referenced_components)];
      return doc;
    }, "child[0]/step"],
    "the flow of a catch node": [(write) => {
      const doc = inChild("flow", undefined, "PluginCatchExceptionNode");
      doc.$referenced_components.child.flow = write("held", doc.$referenced_components);
      return doc;
    }, "child/step"],
  };
  const REFERENCES = Object.entries(PLACES).flatMap(([place, [build, step]]) => Object.entries(FORMS).map(([form, write]) => [place, form, build, write, step]));
  it.each(REFERENCES)("reads %s written as %s", (_place, _form, build, write, step) => {
    // A flow that is one of several is named by its place in the list.
    const name = write === FORMS["one of several"] ? step.replace(/^child(\[0\])?/, "child[1]") : step;
    expect(refused(check({ doc: build(write) }))).toContain(returned(name));
  });

  it("follows every end of an edge that ends in a list", () => {
    const doc = graph({ review: REVIEW, branch: BRANCH, end: STEP }, [["review", "branch"], ["branch", "end"]]);
    doc.control_flow_connections[1].to_node = [{ $component_ref: "end" }, { $component_ref: "review" }];
    expect(refused(check({ doc }))).toContain(returned("review"));
  });

  it("knows a node by its id where it is listed under another name", () => {
    for (const own of [false, true]) {
      const doc = graph({ review: { ...REVIEW, id: "r1" }, more: { ...BRANCH, id: "m1" } }, [["review", "more"], ["more", "review"]]);
      for (const edge of doc.control_flow_connections) {
        const [from, to] = [edge.from_node, edge.to_node].map((end) => ({ ...doc.$referenced_components[end.$component_ref] }));
        // The ends are copies written in place, or entries of the edge's own registry.
        Object.assign(edge, own ? { from_node: "from", to_node: "to", $referenced_components: { from, to } } : { from_node: from, to_node: to });
      }
      expect(refused(check({ doc }))).toContain(returned("review"));
    }
  });

  it("takes two components without an id for two nodes", () => {
    const doc = graph({ review: REVIEW, a: STEP, b: STEP }, [["review", "a"], ["a", "b"]]);
    for (const node of Object.values(doc.$referenced_components)) delete node.id;
    doc.nodes = ["review"];
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  it("reads no component that nothing uses", () => {
    const unused = () => ({ loop: around(REVIEW), each: { component_type: "MapNode", subflow: around(PUBLISH) } });
    const doc = graph({ make: STEP, child: { component_type: "FlowNode", subflow: graph({ review: REVIEW }, []) } }, [["make", "child"]]);
    Object.assign(doc.$referenced_components, unused());
    Object.assign(doc.$referenced_components.child.subflow.$referenced_components, unused());
    doc.$referenced_components.child.$referenced_components = unused();
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
    // The same flow is refused as soon as a step uses one of them.
    doc.nodes.push("each");
    expect(refused(check({ doc }))).toContain(returned("each/step"));
  });

  it("reads a flow written as bare ids at every level, and a name from the flow around", () => {
    const doc = graph({ child: { component_type: "FlowNode", subflow: "mid" }, review: REVIEW }, []);
    doc.nodes = ["child"];
    const mid = around({ component_type: "FlowNode", subflow: "inner" });
    mid.nodes = ["make", "step", "more", "end"];
    mid.$referenced_components.inner = { component_type: "Flow", id: "inner", nodes: ["review"] };
    doc.$referenced_components.mid = mid;
    expect(refused(check({ doc }))).toContain(returned("child/step/review"));
  });

  it("reads the names a node or an edge brings itself", () => {
    const each = { component_type: "MapNode", subflow: "own", $referenced_components: { own: inner } };
    expect(refused(check({ doc: graph({ each }, []) }))).toContain(returned("each/review"));
    const doc = around(REVIEW);
    for (const edge of doc.control_flow_connections) {
      edge.$referenced_components = { from: edge.from_node, to: edge.to_node };
      Object.assign(edge, { from_node: "from", to_node: "to" });
    }
    expect(refused(check({ doc }))).toContain(returned("step"));
  });

  it("takes the nearest of two flows with one name", () => {
    const plain = graph({ make: STEP }, []);
    const nested = (near, far) => {
      const mid = graph({ in: { component_type: "FlowNode", subflow: "same" } }, []);
      mid.$referenced_components.same = near;
      const doc = graph({ child: { component_type: "FlowNode", subflow: mid } }, []);
      doc.$referenced_components.same = far;
      return doc;
    };
    expect(refused(check({ doc: nested(around(REVIEW), plain) }))).toContain(returned("child/in/step"));
    const r = check({ doc: nested(plain, around(REVIEW)) });
    expect(r.ok, text(r)).toBe(true);
  });

  it("ends on a flow that holds itself, and still reads its steps", () => {
    const again = around(REVIEW);
    again.nodes.push("deeper");
    again.$referenced_components.deeper = { component_type: "FlowNode", subflow: "again" };
    const doc = graph({ child: { component_type: "FlowNode", subflow: "again" } }, []);
    doc.$referenced_components.again = again;
    expect(refused(check({ doc }))).toContain(returned("child/step"));
  });

  it("ends on entries that refer to each other, and accepts a name that no flow has", () => {
    const doc = graph({ make: STEP }, []);
    Object.assign(doc.$referenced_components, { a: { $component_ref: "b" }, b: { $component_ref: "a" } });
    doc.nodes = ["a", "nowhere", { $component_ref: 1 }, "make"];
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  const ACCEPTED = {
    "one review and one publish step in a row": graph({ make: STEP, review: REVIEW, publish: PUBLISH }, [["make", "review"], ["review", "publish"]]),
    "two reviews, one after the other": graph({ first: REVIEW, second: REVIEW }, [["first", "second"]]),
    "two ways that meet at one review": graph({ pick: BRANCH, a: STEP, b: STEP, review: REVIEW }, [["pick", "a"], ["pick", "b"], ["a", "review"], ["b", "review"]]),
    "a loop before the review": graph({ make: STEP, more: BRANCH, review: REVIEW }, [["make", "more"], ["more", "make"], ["more", "review"]]),
    "a loop through an input step that reviews no item": around(ASK),
    "a MapNode whose flow holds no review": graph({ each: { component_type: "MapNode", subflow: graph({ make: STEP }, [], "inner") }, review: REVIEW }, [["each", "review"]]),
    "a review in an embedded flow that runs once": graph({ child: { component_type: "FlowNode", subflow: inner } }, []),
  };
  it.each(Object.entries(ACCEPTED))("accepts %s", (_name, doc) => {
    const r = check({ doc });
    expect(r.ok, text(r)).toBe(true);
  });

  const entry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", step: "step", issue: "cinatra#1", reason: "A refused item comes back as a new revision." };
  const listed = (e) => ({ ...EMPTY, returns: [e] });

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
