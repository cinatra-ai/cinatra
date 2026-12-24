// core-pack-tree-gate tests (cinatra#4853, stage 1).
//
// The fixture trees are temporary git repositories of made-up test files; the
// scope is the neutral `example-org`, no real pack is named. The last block is
// the TEST OF RECORD over the real tree: the list equals the findings exactly,
// and on a pull request's run it is compared with the base branch. The root
// suite (`pnpm test:root`, job "Perpetual core invariants") runs it.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_REL,
  GATE_REL,
  MARKER,
  flowsOf,
  isFlow,
  parseFloor,
  readFindings,
  runGate,
  writeBaseline,
} from "../core-pack-tree-gate.mjs";
import { REPO_ROOT, ScannerError } from "../core-pack-pin-gate.mjs";
import { GENERATED_HEADER } from "../../extensions/generated-readings.mjs";
import { fixtureGit, makeFloorRepo } from "./floor-base-fixture.mjs";

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** A temporary git repository holding `files`, every file tracked. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "core-pack-tree-"));
  roots.push(root);
  fixtureGit(root, ["init", "-q"]);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  fixtureGit(root, ["add", "-A"]);
  return root;
}

const T = "packages/agents/src/__tests__/"; // four folders below the root
const S = "src/lib/__tests__/"; // three folders below the root
const F = "docker/wayflow/tests/fixtures/";
/** The places one file enters, beside the other `files` of the tree. */
const places = (rel, src, files = {}) => readFindings(tree({ ...files, [rel]: src })).places[rel] ?? [];

const PATH = `import * as path from "node:path";\nimport { join, resolve, dirname } from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { existsSync, readFileSync, readdirSync } from "node:fs";\n`;
const PACK = "extensions/example-org/demo-agent";

describe("(A) a core test that builds a path into the extensions tree, in every form core's tests use", () => {
  const forms = {
    "one string below a root constant": `const ROOT = path.resolve(__dirname, "../../../.."); readFileSync(path.join(ROOT, "extensions/example-org/demo-agent/cinatra/oas.json"));`,
    "separate segments": `const ROOT = path.resolve(__dirname, "..", "..", "..", ".."); readFileSync(join(ROOT, "extensions", "example-org", "demo-agent", "package.json"));`,
    "one call from __dirname": `const PACK = join(__dirname, "..", "..", "..", "..", "extensions", "example-org", "demo-agent"); readFileSync(join(PACK, "package.json"));`,
    "import.meta.url through dirname": `const HERE = dirname(fileURLToPath(import.meta.url)); readFileSync(resolve(HERE, "../../../../extensions/example-org/demo-agent/package.json"));`,
    "import.meta.dirname": `readFileSync(join(import.meta.dirname, "../../../../extensions/example-org/demo-agent/package.json"));`,
    "new URL": `readFileSync(new URL("../../../../extensions/example-org/demo-agent/package.json", import.meta.url));`,
    "new URL of the root": `const ROOT = fileURLToPath(new URL("../../../../", import.meta.url)); readFileSync(join(ROOT, "extensions/example-org/demo-agent/package.json"));`,
    "a template": "const ROOT = resolve(__dirname, '../../../..'); readFileSync(`${ROOT}/extensions/example-org/demo-agent/package.json`);",
    "a sum of strings": `const ROOT = resolve(__dirname, "../../../.."); readFileSync(ROOT + "/extensions/" + "example-org/demo-agent" + "/package.json");`,
    "a joined array": `const ROOT = resolve(__dirname, "../../../.."); readFileSync([ROOT, "extensions", "example-org", "demo-agent"].join("/"));`,
    "the working directory at the root": `readFileSync(join(process.cwd(), "extensions/example-org/demo-agent/package.json"));`,
    "the working directory at the package": `readFileSync(join(process.cwd(), "..", "..", "extensions", "example-org", "demo-agent"));`,
    "a path relative to the working directory": `readFileSync("extensions/example-org/demo-agent/package.json");`,
    "a path from a cwd option": `import { globSync } from "node:fs"; const ROOT = resolve(__dirname, "../../../.."); globSync("extensions/example-org/demo-agent/**", { cwd: ROOT });`,
    "an import": `import { x } from "../../../../extensions/example-org/demo-agent/src/index";`,
    "a type import": `type X = typeof import("../../../../extensions/example-org/demo-agent/src/index");`,
    "a dynamic import": `await import("../../../../extensions/example-org/demo-agent/src/index");`,
    "an import through the source alias": `import x from "@/../extensions/example-org/demo-agent/src/index";`,
    // `vi` is spliced in: see the note on the same splice in core-pack-pin-gate.test.mjs.
    "a module mock": `${"vi"}.mock("../../../../extensions/example-org/demo-agent/src/deps", () => ({}));`,
    "a created require": `import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("../../../../extensions/example-org/demo-agent/package.json");`,
    "a loop over names": `const ROOT = resolve(__dirname, "../../../.."); for (const slug of ["demo-agent"]) readFileSync(join(ROOT, "extensions/example-org", slug));`,
    "a table of paths": `const ROOT = resolve(__dirname, "../../../.."); const FILES = { a: "extensions/example-org/demo-agent/a.ts" }; it.each(Object.values(FILES))("%s", (rel) => { readFileSync(join(ROOT, rel)); });`,
    "a table of rows": `const ROOT = resolve(__dirname, "../../../.."); describe.each([{ slug: "demo-agent" }])("$slug", ({ slug }) => { readFileSync(resolve(ROOT, "extensions", "example-org", slug)); });`,
    "a function that takes the relative path": `const ROOT = resolve(__dirname, "../../../.."); const read = (rel) => readFileSync(join(ROOT, rel), "utf8"); read("extensions/example-org/demo-agent/package.json");`,
    "a function that takes the pack's name": `const ROOT = resolve(__dirname, "../../../.."); function dirOf(name) { return join(ROOT, "extensions", name.replace(/^@/, "")); } const DIR = dirOf("@example-org/demo-agent"); readdirSync(DIR);`,
    "a function that takes the root": `const scan = (root) => readdirSync(join(root, "extensions", "example-org", "demo-agent")); scan(resolve(__dirname, "../../../.."));`,
    "a loop that walks up to the root": `function rootOf() { let dir = __dirname; while (!existsSync(join(dir, "pnpm-workspace.yaml"))) dir = dirname(dir); return dir; } readFileSync(join(rootOf(), "extensions", "example-org", "demo-agent"));`,
    "node:path imported at run time": `const p = await import("node:path"); readFileSync(p.join(process.cwd(), "extensions", "example-org", "demo-agent"));`,
  };

  it.each(Object.entries(forms))("%s", (_, src) => {
    expect(places(`${T}form.test.ts`, PATH + src)).toContain(PACK);
  });

  it("is a finding by its structure: a pack's name is not needed, an unknown part is `*`", () => {
    const root = `const ROOT = resolve(__dirname, "../../..");\n`;
    expect(places(`${S}a.test.ts`, `${PATH}${root}readdirSync(join(ROOT, "extensions"));`)).toEqual(["extensions"]);
    expect(places(`${S}a.test.ts`, `${PATH}${root}export const at = (scope, name) => join(ROOT, "extensions", scope, name, "package.json");`)).toEqual(["extensions/*/*"]);
    expect(places(`${S}a.test.ts`, `${PATH}${root}for (const top of ["src", "extensions"]) readdirSync(join(ROOT, top));`)).toEqual(["extensions"]);
  });

  it("names each place once, and a constant where it is used: moving a path into a constant changes nothing", () => {
    const inline = `readFileSync(join(__dirname, "../../..", "extensions", "example-org", "demo-agent", "a"));`;
    const named = `const TREE = join(__dirname, "../../..", "extensions"); const DIR = join(TREE, "example-org", "demo-agent"); readFileSync(join(DIR, "a")); readFileSync(join(DIR, "b"));`;
    expect(places(`${S}a.test.ts`, PATH + inline)).toEqual([PACK]);
    expect(places(`${S}a.test.ts`, PATH + named)).toEqual([PACK]);
  });

  describe("a test helper", () => {
    const helper = `${T}helpers/tree.ts`;
    const helperSrc = `${PATH}const ROOT = resolve(__dirname, "../../../../..");\nexport const TREE = join(ROOT, "extensions");\nexport function packDir(name) { return join(TREE, "example-org", name); }\nexport const readFlow = (name) => JSON.parse(readFileSync(join(packDir(name), "cinatra", "oas.json"), "utf8"));\nexport const hello = () => "hello";`;

    it("that hands out the tree's root is a finding itself", () => {
      expect(places(helper, helperSrc)).toEqual(["extensions", "extensions/example-org/*"]);
    });

    it("makes a finding of the test that uses its constant, its path function or its reader", () => {
      const from = (body) => places(`${T}user.test.ts`, `import { TREE, packDir, readFlow, hello } from "./helpers/tree";\nimport { readFileSync } from "node:fs";\n${body}`, { [helper]: helperSrc });
      expect(from(`readFileSync(TREE + "/example-org/demo-agent/package.json");`)).toEqual([PACK]);
      expect(from(`readFileSync(packDir("demo-agent"));`)).toEqual([PACK]);
      expect(from(`expect(readFlow("demo-agent").id).toBe("x");`)).toEqual([PACK]);
      expect(from(`expect(hello()).toBe("hello");`)).toEqual([]);
    });
  });
});

describe("(A) work that is fine is no finding", () => {
  const fine = {
    "the word in a label, a list of segments and a skip list": `it("lists extensions/example-org/demo-agent", () => {}); const skip = new Set(["dist", "extensions"]); expect(crumbs(["configuration", "extensions", "x"])).toBe(true);`,
    "a path given as data": `const row = { sourceDir: "extensions/example-org/demo-agent" }; expect(kindOf("extensions/example-org/demo-agent/src/index.ts")).toBe("pack");`,
    "core's own folders of that name": `const ROOT = resolve(__dirname, "../../../.."); readFileSync(join(ROOT, "src/lib/extensions/index.ts")); readFileSync(join(ROOT, "packages", "extensions", "src", "index.ts")); readFileSync(resolve(__dirname, "../../../extensions/src/store.ts")); readdirSync(join(ROOT, "src", "components", "extensions"));`,
    "core's modules of that name": `import { a } from "@/lib/extensions"; import { b } from "../../../extensions/src/store"; import { c } from "@cinatra-ai/extensions/store"; ${"vi"}.mock("../../../extensions/src/audit-log", () => ({}));`,
    "a tree of its own in a temporary folder": `import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; const root = mkdtempSync(join(tmpdir(), "x-")); mkdirSync(join(root, "extensions", "example-org", "demo-agent"), { recursive: true }); writeFileSync(join(root, "extensions/example-org/demo-agent/package.json"), "{}");`,
    "a temporary folder set before each test": `import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; let root = ""; beforeEach(() => { root = mkdtempSync(join(tmpdir(), "x-")); }); it("x", () => { readFileSync(join(root, "extensions", "example-org", "demo-agent")); });`,
    "a made-up tree given as a table of files": `import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; const tree = (files) => { const root = mkdtempSync(join(tmpdir(), "x-")); for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text); return root; }; tree({ "extensions/example-org/demo-agent/package.json": "{}" });`,
    "the working directory moved into a temporary folder": `import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; process.chdir(mkdtempSync(join(tmpdir(), "x-"))); readFileSync(join(process.cwd(), "extensions", "example-org", "demo-agent"));`,
    "the working directory replaced": `${"vi"}.spyOn(process, "cwd").mockReturnValue("/x"); readFileSync(join(process.cwd(), "extensions", "example-org", "demo-agent"));`,
    "an address": `const at = "https://example.org/api/a2a/extensions/example-org/demo-agent"; new URL("/extensions/example-org/demo-agent", "https://example.org"); fetch(at);`,
    "an absolute path of another machine": `readFileSync("/data/extensions/example-org/demo-agent/package.json"); resolve("/repo/extensions", "example-org", "demo-agent");`,
    "a comment": `// readFileSync(join(ROOT, "extensions/example-org/demo-agent"))`,
  };

  it.each(Object.entries(fine))("%s", (_, src) => {
    expect(places(`${T}fine.test.ts`, PATH + src)).toEqual([]);
  });

  it("a file outside the core tests, and the manifest generator's own output", () => {
    const reads = `${PATH}readFileSync(join(process.cwd(), "extensions/example-org/demo-agent"));`;
    const generated = `${GENERATED_HEADER}\nexport const DIRS = ["extensions/example-org/demo-agent"];\n${reads}`;
    const user = `${PATH}import { DIRS } from "@/lib/generated/maps"; for (const d of DIRS) readFileSync(join(process.cwd(), d));`;
    expect(readFindings(tree({ "src/lib/reader.ts": reads, "src/lib/generated/maps.ts": generated, "src/lib/generated/maps.test.ts": generated, [`${S}user.test.ts`]: user }))).toEqual({ places: {}, flows: {} });
  });

  it("fails closed on a test file that does not parse", () => {
    expect(() => places(`${T}broken.test.ts`, `const extensions = ;`)).toThrow(ScannerError);
  });
});

describe("(B) a flow fixture says it is made up", () => {
  const flow = (metadata) => ({
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "demo",
    name: "demo",
    ...(metadata ? { metadata } : {}),
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }],
    control_flow_connections: [],
    $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start" } },
  });
  const made = { [MARKER]: true, cinatra: { type: "flow" } };
  const unmarked = (rel, doc) => readFindings(tree({ [rel]: doc })).flows[rel] ?? 0;

  it("finds a flow without the marker, by its shape and at any depth; the marked one passes", () => {
    expect(unmarked(`${F}flow.json`, flow())).toBe(1);
    expect(unmarked(`${F}flow.json`, flow({ cinatra: { type: "flow" } }))).toBe(1);
    expect(unmarked(`${F}flow.json`, flow(made))).toBe(0);
    expect(unmarked(`${T}fixtures/wrapped.json`, { cases: [], flow: flow() })).toBe(1);
    expect(unmarked(`${T}fixtures/wrapped.json`, { flows: [{ flow: flow() }, { flow: flow(made) }, { flow: flow() }] })).toBe(2);
    const untyped = flow();
    delete untyped.component_type;
    expect(unmarked(`${F}untyped.json`, untyped)).toBe(1);
  });

  it("asks for the marker as `true` in the flow's own metadata, not elsewhere in the file", () => {
    expect(unmarked(`${F}flow.json`, flow({ [MARKER]: "true" }))).toBe(1);
    expect(unmarked(`${F}flow.json`, { ...flow(), [MARKER]: true })).toBe(1);
    expect(unmarked(`${F}flow.json`, { metadata: made, flow: flow() })).toBe(1);
  });

  it("counts a flow inside a flow with the outer one", () => {
    const outer = flow(made);
    outer.$referenced_components.child = { component_type: "FlowNode", id: "child", subflow: flow() };
    expect(flowsOf(outer)).toHaveLength(1);
    expect(unmarked(`${F}outer.json`, outer)).toBe(0);
  });

  it("is silent on JSON that is no flow", () => {
    for (const doc of [{ nodes: [], rootDependencies: {} }, { component_type: "StartNode", id: "x" }, { name: "@example-org/demo", version: "1.0.0" }, [], null, "Flow"]) {
      expect(isFlow(doc)).toBe(false);
      expect(unmarked(`${F}other.json`, JSON.stringify(doc)), JSON.stringify(doc)).toBe(0);
    }
  });
});

describe("the list: shrink-only, compared with the base branch (CORE_PACK_TREE_BASE)", () => {
  const TEST = `${S}demo.test.ts`;
  const OTHER = `${S}other.test.ts`;
  const FLOW = `${F}flow.json`;
  const src = (...names) => `import { join } from "node:path";\n${names.map((n) => `f(join(process.cwd(), "extensions", "example-org", "${n}"));`).join("\n")}\n`;
  const list = (treeReads, unmarkedFlows = {}) => ({ note: "test", treeReads, unmarkedFlows });
  const held = list({ [TEST]: 1 });
  const env = { CORE_PACK_TREE_BASE: "origin/main" };
  const repo = (base, head) => {
    const r = makeFloorRepo({ base, head });
    roots.push(r.root);
    return r.root;
  };
  const check = { [GATE_REL]: "// check" };
  const listAt = (root) => JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"));

  it("passes what it holds; fails a new place in a listed file, a new file, a new flow, and an entry whose finding is gone", () => {
    expect(runGate({ root: tree({ [TEST]: src("demo-agent"), [BASELINE_REL]: held }), env: {} }).ok).toBe(true);
    const grown = runGate({ root: tree({ [TEST]: src("demo-agent", "new-agent"), [OTHER]: src("demo-agent"), [FLOW]: { component_type: "Flow" }, [BASELINE_REL]: held }), env: {} });
    expect(grown.ok).toBe(false);
    expect(grown.added).toEqual([
      `treeReads :: ${TEST} (1 -> 2)`,
      `treeReads :: ${OTHER} (0 -> 1)`,
      `unmarkedFlows :: ${FLOW} (0 -> 1)`,
    ]);
    // The list holds counts and names no pack; the failure prints the places.
    expect(grown.lines.join("\n")).toMatch(/demo\.test\.ts \(1 -> 2\)\n +extensions\/example-org\/demo-agent\n +extensions\/example-org\/new-agent/);
    const gone = runGate({ root: tree({ [TEST]: "const extensions = 1;\n", [BASELINE_REL]: held }), env: {} });
    expect(gone.ok).toBe(false);
    expect(gone.stale).toEqual([`treeReads :: ${TEST} (1 -> 0)`]);
  });

  it("fails closed on an absent or malformed list", () => {
    expect(runGate({ root: tree({}), env: {} }).ok).toBe(false);
    for (const bad of [{ treeReads: {} }, { unmarkedFlows: {} }, list({ [TEST]: 0 }), list({ [TEST]: [PACK] }), list({}, { [FLOW]: 0 })]) {
      expect(() => parseFloor(JSON.stringify(bad)), JSON.stringify(bad)).toThrow();
      expect(runGate({ root: tree({ [BASELINE_REL]: bad }), env: {} }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("lets the list shrink and refuses a list that grew, even when the tree matches it", () => {
    const base = { ...check, [TEST]: src("demo-agent"), [OTHER]: src("demo-agent"), [BASELINE_REL]: list({ [TEST]: 1, [OTHER]: 1 }) };
    const shrunk = runGate({ root: repo(base, { [OTHER]: "// moved to the pack\n", [BASELINE_REL]: held }), env });
    expect(shrunk.lines.join("\n")).toMatch(/does not grow/);
    expect(shrunk.ok).toBe(true);
    const grown = runGate({ root: repo({ ...check, [TEST]: src("demo-agent"), [BASELINE_REL]: held }, { [FLOW]: { component_type: "Flow" }, [BASELINE_REL]: list({ [TEST]: 1 }, { [FLOW]: 1 }) }), env });
    expect(grown.added).toEqual([]);
    expect(grown.ok).toBe(false);
    expect(grown.lines.join("\n")).toMatch(/GREW[\s\S]*flow\.json \(0 -> 1\)/);
  });

  it("is seeded once, by the change whose base holds neither the list nor the check", () => {
    const root = repo({ [TEST]: src("demo-agent") }, { ...check, [FLOW]: { component_type: "Flow" } });
    expect(writeBaseline({ root, env }).ok).toBe(true);
    expect(listAt(root)).toMatchObject({ treeReads: { [TEST]: 1 }, unmarkedFlows: { [FLOW]: 1 } });
    const seeded = runGate({ root, env });
    expect(seeded.lines.join("\n")).toMatch(/introducing change/);
    expect(seeded.ok).toBe(true);
    // A base that holds the check but no list, and a base that does not resolve, fail closed.
    expect(runGate({ root: repo({ ...check, [TEST]: src("demo-agent") }, { [BASELINE_REL]: held }), env }).ok).toBe(false);
    expect(runGate({ root, env: { CORE_PACK_TREE_BASE: "origin/nope" } }).ok).toBe(false);
  });

  it("the writer lowers the list, never raises it, and seeds nothing without a base", () => {
    const root = repo(
      { ...check, [TEST]: src("demo-agent"), [OTHER]: src("demo-agent"), [BASELINE_REL]: list({ [TEST]: 1, [OTHER]: 1 }) },
      { [TEST]: src("demo-agent", "new-agent"), [OTHER]: "// moved to the pack\n" },
    );
    const r = writeBaseline({ root, env });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/REFUSED 1 finding[\s\S]*demo\.test\.ts \(1 -> 2\)/);
    expect(listAt(root).treeReads).toEqual({ [TEST]: 1 });
    const bare = tree({ [TEST]: src("demo-agent") });
    expect(writeBaseline({ root: bare, env: {} }).ok).toBe(false);
    expect(existsSync(join(bare, BASELINE_REL))).toBe(false);
  });
});

describe("test of record: core's tests enter no place and hold no unmarked flow beyond the list", () => {
  it("the list equals the findings of the real tree exactly, and did not grow against the base", () => {
    // The command itself, as a person runs it: exit 1 on a new finding, on a stale entry and on a grown list.
    const r = spawnSync(process.execPath, [join(REPO_ROOT, GATE_REL)], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/OK — .* all inside the shrink-only list/);
  }, 180_000);
});
