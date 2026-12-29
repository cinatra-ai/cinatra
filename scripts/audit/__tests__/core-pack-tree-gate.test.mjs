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
import { dropContentAtBase, fixtureGit, makeFloorRepo } from "./floor-base-fixture.mjs";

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
  // One pair per form: what builds the path, and the same form where it leads elsewhere.
  const ROOT = `const ROOT = resolve(__dirname, "../../../..");`;
  const forms = {
    "__dirname, one string": [`${ROOT} readFileSync(path.join(ROOT, "extensions/example-org/demo-agent/cinatra/oas.json"));`, `${ROOT} readFileSync(path.join(ROOT, "src/lib/extensions/index.ts"));`],
    "__dirname, separate segments": [`readFileSync(join(__dirname, "..", "..", "..", "..", "extensions", "example-org", "demo-agent"));`, `readFileSync(join(__dirname, "..", "..", "..", "extensions", "example-org", "demo-agent"));`],
    "__filename": [`readFileSync(join(__filename, "../../../../../extensions/example-org/demo-agent"));`, `readFileSync(join(__filename, "../../../../extensions/example-org/demo-agent"));`],
    "import.meta.url": [`const HERE = dirname(fileURLToPath(import.meta.url)); readFileSync(resolve(HERE, "../../../../extensions/example-org/demo-agent/a"));`, `const HERE = dirname(fileURLToPath(import.meta.url)); readFileSync(resolve(HERE, "../../../extensions/example-org/demo-agent/a"));`],
    "import.meta.dirname and import.meta.filename": [`readFileSync(join(import.meta.dirname, "../../../../extensions/example-org/demo-agent"));`, `readFileSync(join(import.meta.filename, "../../../../extensions/example-org/demo-agent"));`],
    "process.cwd() at the root": [`readFileSync(join(process.cwd(), "extensions/example-org/demo-agent"));`, `readFileSync(join(process.cwd(), "packages/extensions/example-org/demo-agent"));`],
    "process.cwd() at the package": [`readFileSync(join(process.cwd(), "..", "..", "extensions", "example-org", "demo-agent"));`, `readFileSync(join(process.cwd(), "..", "extensions", "example-org", "demo-agent"));`],
    "resolve of a relative path": [`readFileSync(resolve("extensions", "example-org", "demo-agent"));`, `readFileSync(resolve("/srv", "extensions", "example-org", "demo-agent"));`],
    "normalize": [`readFileSync(path.normalize(__dirname + "/../../../../extensions/example-org/demo-agent"));`, `readFileSync(path.normalize(__dirname + "/../../../extensions/example-org/demo-agent"));`],
    "dirname of a path": [`readdirSync(dirname(join(process.cwd(), "extensions/example-org/demo-agent/package.json")));`, `readdirSync(dirname(join(process.cwd(), "src/extensions/example-org/demo-agent")));`],
    "new URL on the file": [`readFileSync(new URL("../../../../extensions/example-org/demo-agent/package.json", import.meta.url));`, `readFileSync(new URL("../../../extensions/example-org/demo-agent/package.json", import.meta.url));`],
    "new URL on a folder's address": [`readFileSync(new URL("extensions/example-org/demo-agent", new URL("../../../../", import.meta.url)));`, `readFileSync(new URL("extensions/example-org/demo-agent", new URL("../../../../src/", import.meta.url)));`],
    "text after a folder's address": [`readFileSync(fileURLToPath(new URL("../../../../", import.meta.url)) + "extensions/example-org/demo-agent");`, `readFileSync(fileURLToPath(new URL("../../../", import.meta.url)) + "extensions/example-org/demo-agent");`],
    "a template": ["const ROOT = resolve(__dirname, '../../../..'); readFileSync(`${ROOT}/extensions/example-org/demo-agent/package.json`);", "const ROOT = resolve(__dirname, '../../../..'); readFileSync(`${ROOT}/src/extensions/example-org/demo-agent/package.json`);"],
    "a sum of strings and concat": [`${ROOT} readFileSync(ROOT + "/extensions/".concat("example-org", "/demo-agent"));`, `${ROOT} readFileSync(ROOT + "/src/extensions/".concat("example-org", "/demo-agent"));`],
    "a joined array, with a spread": [`${ROOT} const T = ["extensions", "example-org"]; readFileSync([ROOT, ...T, "demo-agent"].join("/"));`, `${ROOT} readdirSync([ROOT, ...["src", "extensions"]].join("/"));`],
    "trim": [`readFileSync(" extensions/example-org/demo-agent ".trim());`, `readFileSync(" src/extensions/example-org/demo-agent ".trim());`],
    "replace": [`${ROOT} readFileSync(join(ROOT, "extensions", "@example-org/demo-agent".replace("@", "")));`, `${ROOT} readFileSync(join(ROOT, "extensions/example-org/demo-agent".replace(/^extensions/, "src")));`],
    "a variable set later": [`let dir; dir = join(process.cwd(), "extensions/example-org/demo-agent"); readdirSync(dir);`, `${ROOT} let r = ROOT; beforeEach(() => { r = makeTemp(); }); it("x", () => { readdirSync(join(r, "extensions/example-org/demo-agent")); });`],
    "an object by name and by a listed key": [`${ROOT} const D = { a: "src", b: "extensions/example-org/demo-agent" }; for (const k of ["a", "b"]) readdirSync(join(ROOT, D[k]));`, `${ROOT} const D = { a: "src", b: "extensions/example-org/demo-agent" }; readdirSync(join(ROOT, D.a)); readdirSync(join(ROOT, D["a"]));`],
    "an array by number": [`${ROOT} readdirSync(join(ROOT, ["extensions/example-org/demo-agent", "src"][0]));`, `${ROOT} readdirSync(join(ROOT, ["extensions/example-org/demo-agent", "src"][1]));`],
    "destructuring": [`${ROOT} const { dir } = { dir: "extensions/example-org/demo-agent" }; const [a] = [dir]; readdirSync(join(ROOT, a));`, `${ROOT} const [, b] = ["extensions/example-org/demo-agent", "src"]; readdirSync(join(ROOT, b));`],
    "a choice": [`${ROOT} readdirSync(join(ROOT, process.env.X ? "src" : "extensions/example-org/demo-agent"));`, `${ROOT} readdirSync(join(ROOT, process.env.X ? "src" : "packages")); readdirSync(join(ROOT, "extensions" && "src"));`],
    "?? and ||": [`readdirSync(process.env.A ?? join(process.cwd(), "extensions/example-org/demo-agent")); readdirSync(process.env.B || "src");`, `readdirSync(process.env.A ?? join(process.cwd(), "src/extensions")); readdirSync(process.env.B || "src");`],
    "realpathSync": [`import { realpathSync } from "node:fs"; readdirSync(join(realpathSync("."), "extensions", "example-org", "demo-agent"));`, `import { realpathSync } from "node:fs"; readdirSync(join(realpathSync("src"), "extensions", "example-org", "demo-agent"));`],
    "Object.keys": [`${ROOT} for (const rel of Object.keys({ "extensions/example-org/demo-agent": 1 })) readFileSync(join(ROOT, rel));`, `${ROOT} for (const rel of Object.keys({ src: "extensions" })) readFileSync(join(ROOT, rel));`],
    "for ... of": [`${ROOT} for (const slug of new Set(["demo-agent"])) readFileSync(join(ROOT, "extensions/example-org", slug));`, `${ROOT} for (const dir of ["src", "packages"]) readFileSync(join(ROOT, dir, "extensions"));`],
    "map and forEach": [`${ROOT} ["demo-agent"].map((s) => "extensions/example-org/" + s).forEach((rel) => readFileSync(join(ROOT, rel)));`, `${ROOT} ["src", "extensions"].filter((d) => d !== "extensions").forEach((d) => readdirSync(join(ROOT, d)));`],
    "a named function handed to forEach": [`["extensions/example-org/demo-agent/file"].forEach(read); function read(p) { readFileSync(p); }`, `["src/extensions/example-org/demo-agent/file"].forEach(read); function read(p) { readFileSync(p); }`],
    "Object.entries and values": [`${ROOT} const F = { "extensions/example-org/demo-agent": 1 }; for (const [rel] of Object.entries(F)) readFileSync(join(ROOT, rel));`, `${ROOT} const F = { "extensions/example-org/demo-agent": "src" }; for (const rel of Object.values(F)) readFileSync(join(ROOT, rel));`],
    "it.each and describe.each": [`${ROOT} describe.each([{ slug: "demo-agent" }])("$slug", ({ slug }) => { it.each([[slug, 1]])("%s", (s) => { readFileSync(resolve(ROOT, "extensions", "example-org", s)); }); });`, `${ROOT} it.each([["src", "extensions"]])("%s", (dir) => { readdirSync(join(ROOT, dir)); });`],
    "a named function handed to it.each": [`it.each([["extensions/example-org/demo-agent", 1]])("%s", read); function read(p) { readFileSync(p); }`, `it.each([["src", "extensions/example-org/demo-agent"]])("%s", read); function read(p) { readFileSync(p); }`],
    "a function's parameter": [`${ROOT} const read = (rel) => readFileSync(join(ROOT, rel), "utf8"); read("extensions/example-org/demo-agent/package.json");`, `const scan = (root) => readdirSync(join(root, "extensions", "example-org", "demo-agent")); scan(makeTemp());`],
    "a function's result": [`${ROOT} function dirOf(name) { return join(ROOT, "extensions", name.replace(/^@/, "")); } readdirSync(dirOf("@example-org/demo-agent"));`, `${ROOT} function dirOf(name) { return join(ROOT, "src", name.replace(/^@/, "")); } readdirSync(dirOf("@extensions/demo-agent"));`],
    "a default in a pattern": [`const TREE = join(process.cwd(), "extensions/example-org/demo-agent"); const scan = ({ dir = TREE }) => readdirSync(dir);`, `const TREE = join(process.cwd(), "src/extensions"); const scan = ({ dir = TREE }) => readdirSync(dir);`],
    "node:path imported at run time, not another module's join": [`const { join: j } = await import("node:path"); readFileSync(j(process.cwd(), "extensions", "example-org", "demo-agent"));`, `import { join as gather } from "some-list-library"; gather(process.cwd(), "extensions", "example-org", "demo-agent");`],
    "an import": [`import { x } from "../../../../extensions/example-org/demo-agent/src/index";`, `import { x } from "../../../extensions/example-org/demo-agent/src/index";`],
    "a re-export": [`export * from "../../../../extensions/example-org/demo-agent/src/index";`, `export * from "../../../extensions/src/index";`],
    "a type import": [`import type { Y } from "../../../../extensions/example-org/demo-agent/src/y";`, `import type { Y } from "@/lib/extensions";`],
    "typeof import()": [`type X = typeof import("../../../../extensions/example-org/demo-agent/src/index");`, `type X = typeof import("../../../extensions/src/index");`],
    "import()": [`await import("../../../../extensions/example-org/demo-agent/src/index");`, `await import("../../../extensions/src/index");`],
    "the source alias": [`import x from "@/../extensions/example-org/demo-agent/src/index";`, `import x from "@/extensions/example-org/demo-agent/src/index";`],
    // `vi` is spliced in: see the note on the same splice in core-pack-pin-gate.test.mjs.
    "a module mock": [`${"vi"}.mock("../../../../extensions/example-org/demo-agent/src/deps", () => ({}));`, `${"vi"}.mock("../../../extensions/src/deps", () => ({}));`],
    "require": [`require("../../../../extensions/example-org/demo-agent/package.json");`, `const load = (require) => require("../../../../extensions/example-org/demo-agent");`],
    "require.resolve": [`require.resolve("../../../../extensions/example-org/demo-agent");`, `require.resolve("../../../extensions/package.json");`],
    "a created require, from the file": [`import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req.resolve("../../../../extensions/example-org/demo-agent/package.json");`, `import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("../../../extensions/package.json");`],
    "a created require, from the root's package.json": [`import { createRequire } from "node:module"; ${ROOT} const req = createRequire(join(ROOT, "package.json")); req("./extensions/example-org/demo-agent/package.json");`, `import { createRequire } from "node:module"; ${ROOT} const req = createRequire(join(ROOT, "src/package.json")); req("./extensions/example-org/demo-agent/package.json");`],
    "a relative path given to node:fs": [`import fs from "node:fs"; fs.promises.readFile("extensions/example-org/demo-agent/package.json");`, `const readFile = (p) => api.get(p); readFile("extensions/example-org/demo-agent");`],
    "the path arguments of node:fs, not its contents and options": [`import { cpSync } from "node:fs"; cpSync("src/a", "extensions/example-org/demo-agent");`, `import { writeFileSync } from "node:fs"; writeFileSync(tmpFile, "extensions/example-org/demo-agent"); readFileSync("src/a", "extensions/example-org/demo-agent");`],
  };

  it.each(Object.entries(forms))("%s", (_, [enters, elsewhere]) => {
    expect(places(`${T}form.test.ts`, PATH + enters)).toContain(PACK);
    expect(places(`${T}form.test.ts`, PATH + elsewhere)).toEqual([]);
  });

  // Forms the check does not read. Each is a stated limit of the documentation section, not a promise.
  const unread = {
    "a constant of a core module that is no test helper": [`import { PACK_DIR } from "@/lib/paths"; readFileSync(PACK_DIR);`, { "src/lib/paths.ts": `import { join } from "node:path";\nexport const PACK_DIR = join(process.cwd(), "extensions/example-org/demo-agent");` }],
    "a relative glob and its cwd option": [`import { globSync } from "node:fs"; globSync("extensions/example-org/*", { cwd: "." });`],
    "a relative path given to a command": [`import { execFileSync } from "node:child_process"; execFileSync("git", ["ls-files", "extensions/example-org"], { cwd: process.cwd() });`],
    "a loop that walks up to the root": [`let dir = __dirname; while (!existsSync(join(dir, "pnpm-workspace.yaml"))) dir = dirname(dir); readdirSync(join(dir, "extensions"));`],
    "a filtered, sorted, sliced or changed list": [`const L = ["extensions"]; L.push("src"); for (const d of [...L, ...["extensions"].filter(Boolean), ...["extensions"].toSorted(), ...["extensions"].slice(0)]) readdirSync(join(process.cwd(), d));`],
  };
  it.each(Object.entries(unread))("does not read %s", (_, [src, files]) => {
    expect(places(`${S}limit.test.ts`, PATH + src, files)).toEqual([]);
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

    it("that builds on the working directory is not read for a test that moves it", () => {
      const at = `${T}helpers/at.ts`;
      const user = (body) => places(`${T}user.test.ts`, `import { at } from "./helpers/at";\nimport { readdirSync } from "node:fs";\n${body}`, { [at]: `import { join } from "node:path";\nexport const at = (name) => join(process.cwd(), name);` });
      expect(user(`readdirSync(at("extensions"));`)).toEqual(["extensions"]);
      expect(user(`process.chdir(makeTemp()); readdirSync(at("extensions"));`)).toEqual([]);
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
    "a relative path after the working directory moved": `process.chdir(tmp); path.resolve("extensions/demo"); readFileSync("extensions/demo/file");`,
    "a relative path given to a replaced node:fs": `${"vi"}.mock("node:fs", () => ({ readFileSync: () => "{}" })); readFileSync("extensions/example-org/demo-agent");`,
    "one step up, that is not the root": `let d = __dirname; d = dirname(d); readdirSync(join(d, "extensions"));`,
    "a root made longer, and its name used for another value": `const R = resolve(__dirname, "../../../.."); let p = R; p += "/src"; readdirSync(join(p, "extensions")); const parts = [R]; parts.push("src"); readdirSync(join(...parts, "extensions")); class A { constructor(R) { join(R, "extensions"); } }`,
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

  it("fails closed when the base holds the list and cannot read it, also without the check", () => {
    const root = repo({ [TEST]: src("demo-agent"), [BASELINE_REL]: list({}) }, { ...check, [BASELINE_REL]: held });
    dropContentAtBase(root, BASELINE_REL);
    const r = runGate({ root, env });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain(`${BASELINE_REL} cannot be read on the base`);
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
