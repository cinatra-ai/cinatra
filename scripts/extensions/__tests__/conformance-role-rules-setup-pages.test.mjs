// cinatra#3828: the setup page files rule and the setup page exports rule have
// one copy, in the shared conformance check (scripts/extensions/lib/
// conformance-rules.mjs). These cases hold every decision core's former copies
// over the pinned packs made, and the drift checks of their constants against
// the manifest generator and the SDK's export contract. Fixture packages carry
// made-up names on purpose: no rule names an extension.
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConformanceGate } from "../conformance-gate.mjs";
import {
  ROLE_RULES,
  SETUP_PAGE_FILES,
  CONNECTOR_ONLY_EXPORT_SUBPATHS,
  CONTRACT_CONNECTOR_EXPORT_SUBPATHS,
  GENERATOR_CONNECTOR_EXPORT_SUBPATHS,
  OTHER_KIND_EXPORT_SUBPATHS,
  setupPageFileFindings,
  setupPageExportFindings,
} from "../lib/conformance-rules.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const GENERATOR_REL = "scripts/extensions/generate-extension-manifest.mjs";
const REGISTER_REL = "packages/sdk-extensions/src/register.ts";
// Every kind but connector, a kind not known today, and a kind not spelled exactly.
const OTHER_KINDS = ["agent", "skill", "workflow", "artifact", "something-new", "Connector"];
const PAGE = "export default function Page() { return null; }\n";
// Every value form of an `exports` key that the rule can see: [label, value, inScope]. What Node serves for each is NOT
// written here: a test runs real Node (`import()` and `require()`) over each form, as the value of four kinds of key
// (VALUE_CARRIERS), and reads the rule against that. In scope: the rule and Node agree both ways (a finding if and only
// if Node serves some page path). Out of scope, the rule is stricter than Node, for the reasons stated at
// `exportValueServesNothing`: a target under a condition the rule does not know (the host's bundler is not Node; an
// integer-like key is such a condition, though Node refuses the whole object), and a "./" string that Node refuses for
// a `..` segment.
const TARGET = "./a.dat";
const VALUE_FORMS = [
  ["null", null, true],
  ["false", false, true],
  ["true", true, true],
  ["number 1", 1, true],
  ["string target", TARGET, true],
  ["string that is not a ./ target", "a.dat", true],
  ["string with a .. segment", "./../a.dat", false],
  ["array [target]", [TARGET], true],
  ["array [null, target]", [null, TARGET], true],
  ["array [not a target, target]", ["a.dat", TARGET], true],
  ["array [[target]]", [[TARGET]], true],
  ["array [false]", [false], true],
  ["array [null]", [null], true],
  ["array []", [], true],
  ["empty object", {}, true],
  ["{ import: null, default: target }", { import: null, default: TARGET }, true],
  ["{ default: target, import: null }", { default: TARGET, import: null }, true],
  ["{ import: target }", { import: TARGET }, true],
  ["{ default: target }", { default: TARGET }, true],
  ["{ require: target }", { require: TARGET }, true],
  ["{ node: target }", { node: TARGET }, true],
  ["{ module-sync: target }", { "module-sync": TARGET }, true],
  ["{ node-addons: target }", { "node-addons": TARGET }, true],
  ["{ types: target }", { types: TARGET }, true],
  ["{ import: { default: target } }", { import: { default: TARGET } }, true],
  ["{ import: { require: target } }", { import: { require: TARGET } }, true],
  ["{ import: [null, target], default: null }", { import: [null, TARGET], default: null }, true],
  ["{ import: not a target, default: target }", { import: "a.dat", default: TARGET }, true],
  ["{ import: false, default: target }", { import: false, default: TARGET }, true],
  ["{ 0: null }", { 0: null }, true],
  ["{ 1: null, import: target }", { 1: null, import: TARGET }, true],
  ["{ 0: target }", { 0: TARGET }, false],
  ["{ browser: target }", { browser: TARGET }, false],
  ["{ webpack: target }", { webpack: TARGET }, false],
  ["{ import: { browser: target } }", { import: { browser: TARGET } }, false],
  ["{ import: null, browser: target }", { import: null, browser: TARGET }, false],
];

// The four kinds of key whose value the rule reads: [label, build(value), inScope]. Node never reads a key with more than
// one `*` or a folder mapping (`"./lib/"`), so it serves nothing for them whatever the value; the rule gives a finding
// there when the same value would serve as an exact key (the host's bundler is not Node, so such a key stays a form not
// read yet while its value may serve).
const VALUE_CARRIERS = [
  ["an exact page key", (value) => ({ "./setup-page": value }), true],
  ["a selected pattern", (value) => ({ "./skills-*": value }), true],
  ["a key with more than one star", (value) => ({ "./*/*": value }), false],
  ["a folder mapping", (value) => ({ "./": value }), false],
];

// How a value form stands beside a valid target: as an item of an array before and after it, and as the value of a
// condition of an object whose sibling is valid. Node's outcomes differ in combination: an array skips an invalid
// TARGET and goes on, but an invalid package CONFIGURATION (an object with an integer-like key) ends the resolution.
const VALUE_COMBINATIONS = [
  ["an array with the form before a valid target", (value) => [value, TARGET]],
  ["an array with the form after a valid target", (value) => [TARGET, value]],
  ["the form under import beside a valid default", (value) => ({ import: value, default: TARGET })],
  ["the form under default beside a valid import", (value) => ({ default: value, import: TARGET })],
  ["the form under import beside a valid require", (value) => ({ import: value, require: TARGET })],
  ["the form under require beside a valid import", (value) => ({ require: value, import: TARGET })],
  ["the form under node beside a valid default", (value) => ({ node: value, default: TARGET })],
  ["the form in an array under import beside a valid default", (value) => ({ import: [value], default: TARGET })],
];

const SETUP_PAGE_SUBPATHS = [...CONNECTOR_ONLY_EXPORT_SUBPATHS];

/**
 * Node itself, over one package per `exports` map: for each of `subpaths` (`"./setup-page"`), whether
 * `import("<pkg>/<subpath>")` resolves and whether `require.resolve` does (an unknown file extension error
 * at import means the specifier resolved; the target `./a.dat` exists, and is never run). Returns, per map
 * in order, `{ [subpath]: { import, require } }`.
 */
function nodeResolution(exportsMaps, subpaths) {
  const names = exportsMaps.map((_, i) => `p${i}`);
  const dir = mkdtempSync(join(tmpdir(), "conformance-node-exports-"));
  try {
    exportsMaps.forEach((map, i) => {
      mkdirSync(join(dir, "node_modules", names[i]), { recursive: true });
      writeFileSync(join(dir, "node_modules", names[i], "package.json"), JSON.stringify({ name: names[i], exports: map }));
      writeFileSync(join(dir, "node_modules", names[i], "a.dat"), "");
    });
    const child = [
      'import { createRequire } from "node:module";',
      "const require = createRequire(process.cwd() + '/x.js');",
      "const { names, subpaths } = JSON.parse(process.argv[1]);",
      "const out = {};",
      "for (const n of names) {",
      "  out[n] = {};",
      "  for (const s of subpaths) {",
      "    let esm, cjs;",
      "    try { await import(n + s.slice(1)); esm = true; } catch (e) { esm = e.code === 'ERR_UNKNOWN_FILE_EXTENSION'; }",
      "    try { require.resolve(n + s.slice(1)); cjs = true; } catch { cjs = false; }",
      "    out[n][s] = { import: esm, require: cjs };",
      "  }",
      "}",
      "console.log(JSON.stringify(out));",
    ].join("\n");
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", child, JSON.stringify({ names, subpaths })], { cwd: dir, encoding: "utf8" }));
    return names.map((n) => out[n]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Packages of SEVERAL top-level `exports` keys, for the question the rule is about: which key does Node select for
// each page path, and is its value null. Rows: [label, exports, inScope]. In scope: every key has one `*` or none,
// no folder mapping, and every non-null value is a string target; there the rule and Node agree both ways (a finding
// only where Node resolves some page path). The out of scope rows (a key with more than one `*`, a folder mapping) are
// keys Node never reads: the rule may give a finding where Node resolves nothing, never the reverse.
const T = "./a.dat";
const PAGE_PATH_FIXTURES = [
  ["a broad pattern beside a more specific null pattern", { "./*": T, "./*-page": null }, true],
  ["a broad pattern beside a more specific null pattern, null first", { "./*-page": null, "./*": T }, true],
  ["a broad null pattern beside a more specific target pattern", { "./*": null, "./*-page": T }, true],
  ["a broad null pattern beside a more specific target pattern, target first", { "./*-page": T, "./*": null }, true],
  ["a broad null pattern beside a more specific target pattern, for one page path", { "./*": null, "./skills-*": T }, true],
  ["a broad null pattern beside a more specific target pattern, for one page path, target first", { "./skills-*": T, "./*": null }, true],
  ["an exact page key beside a null pattern", { "./setup-page": T, "./*-page": null }, true],
  ["an exact page key beside a null pattern, null first", { "./*-page": null, "./setup-page": T }, true],
  ["an exact page key beside a target pattern", { "./setup-page": T, "./*-page": T }, true],
  ["an exact null page key beside a target pattern", { "./setup-page": null, "./*-page": T }, true],
  ["an exact null key for each page path beside a target pattern", { "./setup-page": null, "./settings-page": null, "./skills-settings-page": null, "./*": T }, true],
  ["an exact page key beside a null pattern that does not match it", { "./setup-page": T, "./skills-*": null }, true],
  ["two patterns of one prefix length, the longer one null", { "./set*": T, "./set*-page": null }, true],
  ["two patterns of one prefix length, the longer one null, null first", { "./set*-page": null, "./set*": T }, true],
  ["two patterns of one prefix length, the longer one a target", { "./set*": null, "./set*-page": T }, true],
  ["three patterns of one prefix, the longest suffix a target", { "./*": T, "./*page": null, "./*-page": T }, true],
  ["three patterns of one prefix, the longest suffix null", { "./*": T, "./*page": T, "./*-page": null }, true],
  ["a pattern that matches no page path", { "./lib/*": T }, true],
  ["a pattern that matches no page path beside a null one that does", { "./lib/*": T, "./*-page": null }, true],
  ["a pattern longer than the page path it starts like", { "./setup-page-*": T }, true],
  ["a key with more than one star, set to null (not read)", { "./*/*": null }, false],
  ["a folder mapping (not read)", { "./": T }, false],
];

const pkgOf = (kind, extra = {}) => ({
  name: `@example-org/made-up-${kind.toLowerCase()}`,
  version: "0.0.1",
  license: "Apache-2.0",
  files: ["src", "cinatra"],
  ...extra,
  cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [] },
});

/** The setup page files findings of the whole shared check over a fixture package; `prepare(dir)` adds links or modes. */
function pageFileHits(pkg, files = {}, prepare = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "conformance-setup-pages-"));
  try {
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n", ...files })) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    prepare(root);
    const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT });
    expect(result.infra, result.message).toBe(false);
    return [...result.blocking, ...result.known, ...result.advisory].filter((f) => f.rule === ROLE_RULES.setupPageFiles).map((f) => f.file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("rule: only a connector ships setup page files (every decision of core's former copy)", () => {
  it.each(OTHER_KINDS)("a %s: each exact path counts, a folder of that name counts, similar names do not", (kind) => {
    const f = (...rels) => setupPageFileFindings(pkgOf(kind), rels).map((x) => x.file);
    for (const path of SETUP_PAGE_FILES) expect(f(path), path).toEqual([path]);
    expect(f("src/skills-settings-page.tsx", "package.json", "src/setup-page.tsx")).toEqual(["src/setup-page.tsx", "src/skills-settings-page.tsx"]);
    expect(f("src/setup-page.tsx/index.tsx")).toEqual(["src/setup-page.tsx"]);
    expect(f("package.json", "src/index.ts")).toEqual([]);
    expect(f("setup-page.tsx", "src/setup-page.jsx", "src/setup-page.ts", "src/pages/x-settings-page.tsx", "lib/src/setup-page.tsx", "src/setup-page.tsx.bak", "src/setup-page.tsxx")).toEqual([]);
  });
  it("a connector is never read, whatever it ships", () => {
    expect(setupPageFileFindings(pkgOf("connector"), [...SETUP_PAGE_FILES, "src/setup-page.tsx/index.tsx"])).toEqual([]);
    expect(pageFileHits(pkgOf("connector", { files: ["cinatra"] }), Object.fromEntries(SETUP_PAGE_FILES.map((p) => [p, PAGE])))).toEqual([]);
  });
  it.each(OTHER_KINDS)("a %s with page files it does not publish, one of them executable, fails on each", (kind) => {
    const files = { "src/setup-page.tsx": PAGE, "src/skills-settings-page.tsx": PAGE, "src/settings-page.tsx/index.tsx": PAGE };
    const hits = pageFileHits(pkgOf(kind, { files: ["cinatra"] }), files, (dir) => chmodSync(join(dir, "src/setup-page.tsx"), 0o755));
    expect([...hits].sort()).toEqual([...SETUP_PAGE_FILES].sort());
  });
  it("a page file under a build folder or a test folder of the tree is no exact path and is not read", () => {
    expect(pageFileHits(pkgOf("agent"), { "dist/src/setup-page.tsx": PAGE, "src/__tests__/setup-page.test.ts": "export {};\n" })).toEqual([]);
  });
  it("a folder at an exact path that holds only a link counts", () => {
    const hits = pageFileHits(pkgOf("skill", { files: ["cinatra"] }), { "src/real.tsx": PAGE }, (dir) => {
      mkdirSync(join(dir, "src/settings-page.tsx"));
      symlinkSync(join(dir, "src/real.tsx"), join(dir, "src/settings-page.tsx/index.tsx"));
    });
    expect(hits).toEqual(["src/settings-page.tsx"]);
  });
  it("a link at an exact path and an empty folder there (a submodule not checked out) are not read", () => {
    const hits = pageFileHits(pkgOf("workflow"), { "src/real.tsx": PAGE }, (dir) => {
      symlinkSync(join(dir, "src/real.tsx"), join(dir, "src/setup-page.tsx"));
      mkdirSync(join(dir, "src/settings-page.tsx"));
    });
    expect(hits).toEqual([]);
  });
});

// red-first-pin: a agent with an empty folder at each exact page path
// red-first-pin: a skill with an empty folder at each exact page path
// red-first-pin: a workflow with an empty folder at each exact page path
// red-first-pin: a artifact with an empty folder at each exact page path
// red-first-pin: a something-new with an empty folder at each exact page path
// red-first-pin: a Connector with an empty folder at each exact page path
it.each(OTHER_KINDS)("a %s with an empty folder at each exact page path (what a submodule entry of the pinned commit leaves) is not read", (kind) => {
  const hits = pageFileHits(pkgOf(kind), { "src/real.tsx": PAGE }, (dir) => {
    for (const path of SETUP_PAGE_FILES) mkdirSync(join(dir, path));
  });
  expect(hits).toEqual([]);
});

describe("rule: only a connector has setup page exports (every decision of core's former copy)", () => {
  const items = (kind, exportsValue) => setupPageExportFindings(pkgOf(kind, { exports: exportsValue })).map((f) => f.item);
  it.each(OTHER_KINDS)("a %s: each connector-only subpath key counts, whatever its value; nothing else", (kind) => {
    expect(items(kind, { "./setup-page": "./a.js" })).toEqual(['exports["./setup-page"]']);
    expect(items(kind, { "./settings-page": { import: "./a.js" } })).toEqual(['exports["./settings-page"]']);
    expect(items(kind, { "./settings-page": { import: "./b.js" }, ".": "./i.js", "./setup-page": { default: "./a.js" } })).toEqual(['exports["./settings-page"]', 'exports["./setup-page"]']);
    expect(items(kind, undefined)).toEqual([]);
    expect(items(kind, "./index.js")).toEqual([]);
    expect(items(kind, {})).toEqual([]);
    expect(items(kind, { import: "./a.js", require: "./b.cjs", default: "./c.js" })).toEqual([]);
    expect(
      items(kind, { ".": "./i.js", "./register": "./r.js", "./mcp-module": "./m.js", "./setup-pages": "./x.js", "./setup-page.js": "./x.js", "./skills-settings-page.js": "./x.js", "./skills-settings-pages": "./x.js", "./skills-settings-page/*": "./x/*.js", "./lib/*": "./lib/*.js", "./*.css": "./*.css", "./setup-page/*": "./x/*.js", "./lib/": "./src/" }),
    ).toEqual([]);
  });
  // red-first-pin: a agent: the skills settings page subpath counts, whatever its value
  // red-first-pin: a skill: the skills settings page subpath counts, whatever its value
  // red-first-pin: a workflow: the skills settings page subpath counts, whatever its value
  // red-first-pin: a artifact: the skills settings page subpath counts, whatever its value
  // red-first-pin: a something-new: the skills settings page subpath counts, whatever its value
  // red-first-pin: a Connector: the skills settings page subpath counts, whatever its value
  it.each(OTHER_KINDS)("a %s: the skills settings page subpath counts, whatever its value", (kind) => {
    for (const value of ["./a.js", { import: "./a.js" }, { default: "./a.js" }, { require: "./a.js" }]) {
      expect(items(kind, { ".": "./i.js", "./skills-settings-page": value }), JSON.stringify(value)).toEqual(['exports["./skills-settings-page"]']);
    }
    expect(items(kind, { "./skills-settings-page": "./a.js", "./settings-page": "./b.js", "./setup-page": "./c.js" })).toEqual([
      'exports["./settings-page"]',
      'exports["./setup-page"]',
      'exports["./skills-settings-page"]',
    ]);
  });
  // red-first-pin: a agent: a page subpath set to null is blocked (nothing is exported) and is no finding
  // red-first-pin: a skill: a page subpath set to null is blocked (nothing is exported) and is no finding
  // red-first-pin: a workflow: a page subpath set to null is blocked (nothing is exported) and is no finding
  // red-first-pin: a artifact: a page subpath set to null is blocked (nothing is exported) and is no finding
  // red-first-pin: a something-new: a page subpath set to null is blocked (nothing is exported) and is no finding
  // red-first-pin: a Connector: a page subpath set to null is blocked (nothing is exported) and is no finding
  it.each(OTHER_KINDS)("a %s: a page subpath set to null is blocked (nothing is exported) and is no finding, for each of the three keys", (kind) => {
    for (const key of CONNECTOR_ONLY_EXPORT_SUBPATHS) {
      expect(items(kind, { ".": "./i.js", [key]: null }), key).toEqual([]);
    }
    // Only the null key is dropped: a page subpath beside it that exports something is still a finding.
    expect(items(kind, { "./setup-page": null, "./settings-page": null, "./skills-settings-page": "./a.js" })).toEqual(['exports["./skills-settings-page"]']);
    // null exempts one path from a broader pattern that is itself read as a finding (a form not read yet): the exact key adds no finding of its own.
    expect(items(kind, { "./*-page": "./x.js", "./skills-settings-page": null })).toEqual(["exports"]);
  });
  // red-first-pin: a agent: a pattern that could match the skills settings page subpath is a form not read yet
  // red-first-pin: a skill: a pattern that could match the skills settings page subpath is a form not read yet
  // red-first-pin: a workflow: a pattern that could match the skills settings page subpath is a form not read yet
  // red-first-pin: a artifact: a pattern that could match the skills settings page subpath is a form not read yet
  // red-first-pin: a something-new: a pattern that could match the skills settings page subpath is a form not read yet
  // red-first-pin: a Connector: a pattern that could match the skills settings page subpath is a form not read yet
  it.each(OTHER_KINDS)("a %s: a pattern that could match the skills settings page subpath is a form not read yet", (kind) => {
    for (const key of ["./skills-*", "./*-settings-page", "./skills-settings-*"]) {
      expect(items(kind, { [key]: "./x.js" }), key).toEqual(["exports"]);
    }
    expect(setupPageExportFindings(pkgOf(kind, { exports: { "./skills-*": "./x.js" } }))[0].detail).toMatch(/the subpath pattern "\.\/skills-\*" could match "\.\/skills-settings-page", a form not read yet/);
  });
  // red-first-pin: a agent: a pattern key whose value is null exports nothing and is no finding
  // red-first-pin: a skill: a pattern key whose value is null exports nothing and is no finding
  // red-first-pin: a workflow: a pattern key whose value is null exports nothing and is no finding
  // red-first-pin: a artifact: a pattern key whose value is null exports nothing and is no finding
  // red-first-pin: a something-new: a pattern key whose value is null exports nothing and is no finding
  // red-first-pin: a Connector: a pattern key whose value is null exports nothing and is no finding
  it.each(OTHER_KINDS)("a %s: a pattern key whose value is null exports nothing and is no finding, whatever page path it could match", (kind) => {
    for (const key of ["./skills-*", "./*-settings-page", "./skills-settings-*", "./*", "./set*", "./*-page", "./*page", "./settings-*", "./setup-*"]) {
      expect(items(kind, { ".": "./i.js", [key]: null }), `${key} null`).toEqual([]);
    }
  });
  it("every value form of an exports key, as an exact page key, a selected pattern, a key with several stars and a folder mapping, is read against real Node", () => {
    const maps = [];
    const rows = [];
    for (const [label, value, formInScope] of VALUE_FORMS) {
      for (const [carrier, build, carrierInScope] of VALUE_CARRIERS) {
        maps.push(build(value));
        rows.push({ label, carrier, formInScope, carrierInScope, value, form: label });
      }
    }
    const node = nodeResolution(maps, SETUP_PAGE_SUBPATHS);
    const served = (i) => SETUP_PAGE_SUBPATHS.some((page) => node[i][page].import || node[i][page].require);
    rows.forEach((row, i) => {
      // The same value form as an exact page key shows what Node would serve if the key were read: the carriers that Node never reads must give a finding exactly then.
      const asExact = served(rows.findIndex((r) => r.form === row.form && r.carrier === "an exact page key"));
      for (const kind of OTHER_KINDS) {
        const found = items(kind, maps[i]).length > 0;
        const message = `${row.carrier}, ${kind}, ${row.label}`;
        // Node serves a page path: the rule gives a finding (never a pass for what the product serves).
        if (served(i)) expect(found, `Node serves it, the rule, ${message}`).toBe(true);
        // The rule gives no finding: Node serves nothing at any page path.
        if (!found) expect(served(i), `no finding, Node, ${message}`).toBe(false);
        // In scope the two agree both ways. A key Node never reads (several stars, a folder mapping) serves nothing
        // in Node whatever its value: there the rule gives a finding exactly when the same value would serve as an exact key.
        if (row.formInScope && row.carrierInScope) expect(found, `in scope, the rule against Node, ${message}`).toBe(served(i));
        if (row.formInScope && !row.carrierInScope) {
          expect(served(i), `Node never reads this key, ${message}`).toBe(false);
          // red-first-expect: the key Node never reads, the rule, a key with more than one star, agent, null: expected true to be false
          expect(found, `the key Node never reads, the rule, ${message}`).toBe(asExact);
        }
      }
    });
  });
  it("every value form in combination, as an item of an array before and after a valid target and under a condition of an object beside a valid sibling, is read against real Node", () => {
    const rows = [];
    for (const [label, value, formInScope] of VALUE_FORMS) {
      for (const [combination, build] of VALUE_COMBINATIONS) {
        for (const [carrier, carry] of VALUE_CARRIERS.slice(0, 2)) rows.push({ label, combination, carrier, formInScope, map: carry(build(value)) });
      }
    }
    const node = nodeResolution(rows.map((r) => r.map), SETUP_PAGE_SUBPATHS);
    rows.forEach((row, i) => {
      const served = SETUP_PAGE_SUBPATHS.some((page) => node[i][page].import || node[i][page].require);
      for (const kind of OTHER_KINDS) {
        const found = items(kind, row.map).length > 0;
        const message = `${row.combination}, ${row.carrier}, ${kind}, ${row.label}`;
        // Node serves a page path: the rule gives a finding. The rule gives no finding: Node serves nothing.
        // red-first-expect: Node serves it, the rule, an array with the form before a valid target, an exact page key, agent, null: expected false to be true
        if (served) expect(found, `Node serves it, the rule, ${message}`).toBe(true);
        if (!found) expect(served, `no finding, Node, ${message}`).toBe(false);
        // In scope the two agree both ways. A form outside the scope (a target under a condition the rule does not
        // know, a "./" string with a `..` segment) is a finding where Node serves nothing, never the reverse.
        if (row.formInScope) expect(found, `in scope, the rule against Node, ${message}`).toBe(served);
      }
    });
  });
  // The case of the review of the pull request: an invalid package configuration (an object with an integer-like key)
  // ends the whole resolution, also inside an array that goes on after an invalid TARGET.
  it("an invalid package configuration inside an array ends the resolution: Node serves nothing and the rule gives no finding", () => {
    const values = [[{ 0: null }, TARGET], [{ 0: null }, [TARGET]], [{ 1: null, import: TARGET }, TARGET], ["a.dat", { 0: null }, TARGET], { default: { 0: null }, import: TARGET }];
    const maps = values.flatMap((value) => VALUE_CARRIERS.slice(0, 2).map(([carrier, carry]) => ({ carrier, value, map: carry(value) })));
    const node = nodeResolution(maps.map((m) => m.map), SETUP_PAGE_SUBPATHS);
    maps.forEach((m, i) => {
      const served = SETUP_PAGE_SUBPATHS.filter((page) => node[i][page].import || node[i][page].require);
      for (const kind of OTHER_KINDS) {
        const name = `${m.carrier}, ${kind}, ${JSON.stringify(m.value)}`;
        // red-first-expect: the rule, a selected pattern, agent, [{"0":null},"./a.dat"]: expected [ 'exports' ] to deeply equal []
        expect(served, `Node, ${name}`).toEqual([]);
        expect(items(kind, m.map), `the rule, ${name}`).toEqual([]);
      }
    });
  });
  // red-first-pin: the rule asks which exports key Node selects for each page path: a fixture of several keys, read against Node
  it("the rule asks which exports key Node selects for each page path: a fixture of several keys, read against Node", () => {
    const maps = PAGE_PATH_FIXTURES.map(([, map]) => map);
    const node = nodeResolution(maps, SETUP_PAGE_SUBPATHS);
    PAGE_PATH_FIXTURES.forEach(([label, map, inScope], i) => {
      const resolved = SETUP_PAGE_SUBPATHS.filter((page) => node[i][page].import || node[i][page].require);
      for (const kind of OTHER_KINDS) {
        const found = items(kind, map);
        // Node resolves a page path: the rule gives a finding (never a pass for what the product serves).
        if (resolved.length > 0) expect(found.length, `Node resolves ${resolved.join(" ")}, the rule, ${kind}, ${label}`).toBeGreaterThan(0);
        // No finding: Node resolves nothing at any page path. In scope (one `*` per key, every non-null value a string
        // target) the two agree both ways: a finding only where Node resolves a page path.
        if (found.length === 0) expect(resolved, `the rule gives no finding, Node, ${kind}, ${label}`).toEqual([]);
        if (inScope) expect(found.length > 0, `in scope, the rule against Node, ${kind}, ${label}`).toBe(resolved.length > 0);
      }
    });
    // The fixtures that carry the precedence read by the rule, so a change that drops a row is seen.
    const labelOf = (label) => PAGE_PATH_FIXTURES.findIndex(([l]) => l === label);
    expect(SETUP_PAGE_SUBPATHS.filter((p) => node[labelOf("a broad pattern beside a more specific null pattern")][p].import)).toEqual([]);
    expect(SETUP_PAGE_SUBPATHS.filter((p) => node[labelOf("a broad null pattern beside a more specific target pattern, for one page path")][p].import)).toEqual(["./skills-settings-page"]);
  });
  // red-first-pin: a agent: a null pattern key beside a real page export leaves the real finding
  // red-first-pin: a skill: a null pattern key beside a real page export leaves the real finding
  // red-first-pin: a workflow: a null pattern key beside a real page export leaves the real finding
  // red-first-pin: a artifact: a null pattern key beside a real page export leaves the real finding
  // red-first-pin: a something-new: a null pattern key beside a real page export leaves the real finding
  // red-first-pin: a Connector: a null pattern key beside a real page export leaves the real finding
  it.each(OTHER_KINDS)("a %s: a null pattern key beside a real page export leaves the real finding, whatever the key order", (kind) => {
    expect(items(kind, { "./skills-*": null, "./setup-page": "./a.js" }), "a null pattern beside a real page export").toEqual(['exports["./setup-page"]']);
    expect(items(kind, { "./setup-page": "./a.js", "./*-page": null }), "a null pattern after a real page export").toEqual(['exports["./setup-page"]']);
    expect(items(kind, { "./*": null, "./skills-settings-page": { import: "./a.js" }, "./set*": null }), "two null patterns around a real page export").toEqual(['exports["./skills-settings-page"]']);
  });
  // red-first-pin: a null pattern key beside a pattern that resolves to a target keeps the form not read yet finding
  it("a null pattern key beside a pattern that resolves to a target keeps the form not read yet finding", () => {
    for (const kind of OTHER_KINDS) {
      for (const target of ["./x.js", { import: "./x.js" }, { default: "./x.js" }, ["./x.js"], [null, "./x.js"], { node: "./x.js" }, { import: { default: "./x.js" } }]) {
        expect(items(kind, { "./skills-*": null, "./*-page": target }), `${kind} ${JSON.stringify(target)}`).toEqual(["exports"]);
        expect(items(kind, { "./*-page": target, "./skills-*": null }), `${kind} ${JSON.stringify(target)} first`).toEqual(["exports"]);
      }
    }
  });
  // red-first-pin: a connector exporting the skills settings page subpath, or a pattern that could match it, is never read
  it("a connector exporting the skills settings page subpath, or a pattern that could match it, is never read", () => {
    for (const value of [{ "./skills-settings-page": "./a.js" }, { "./skills-*": "./x.js" }, { "./*": "./*.js" }]) {
      expect(items("connector", value), JSON.stringify(value)).toEqual([]);
    }
  });
  it.each(OTHER_KINDS)("a %s: every form not read yet is a finding, never a pass", (kind) => {
    for (const value of [1, true]) expect(items(kind, value), JSON.stringify(value)).toEqual(["exports"]);
    expect(items(kind, { ".": "./a.js", import: "./b.js" })).toEqual(["exports"]);
    for (const key of ["./*", "./set*", "./*-page", "./*page", "./settings-*", "./*/*"]) expect(items(kind, { [key]: "./x.js" }), key).toEqual(["exports"]);
    expect(items(kind, { "./": "./src/" })).toEqual(["exports"]);
  });
  // red-first-pin: a null or an array as exports is the package root only: no subpath key, no finding
  it("a null or an array as exports is the package root only: no subpath key, no finding", () => {
    for (const kind of OTHER_KINDS) {
      for (const value of [null, ["./a.js"], ["./a.js", "./b.js"], [], [{ "./setup-page": "./a.js" }]]) expect(items(kind, value), `${kind} ${JSON.stringify(value)}`).toEqual([]);
    }
  });
  it("the finding of a form not read yet names it", () => {
    const detail = (v) => setupPageExportFindings(pkgOf("agent", { exports: v }))[0].detail;
    expect(detail(true)).toMatch(/^package\.json `exports` is a boolean, a form not read yet/);
    expect(detail({ "./*page": "./x.js" })).toMatch(/the subpath pattern "\.\/\*page" could match "\.\/(setup|settings)-page", a form not read yet/);
    expect(detail({ "./*/*": "./x.js" })).toMatch(/the subpath pattern "\.\/\*\/\*" has more than one `\*`, a form not read yet/);
    expect(detail({ "./": "./src/" })).toMatch(/the folder mapping "\.\/" could match "\.\/setup-page", a form not read yet/);
  });
  it("a connector is never read, whatever its exports", () => {
    for (const value of [{ "./setup-page": "./a.js", "./settings-page": "./b.js", "./*": "./*.js" }, [1, 2], null, true, { ".": "./a.js", import: "./b.js" }]) {
      expect(items("connector", value), JSON.stringify(value)).toEqual([]);
    }
  });
});

const PAGE_FLAGS = Object.freeze(["hasSetupPage", "hasSettingsPage", "hasSkillsSettingsPage"]);
const typescript = () => createRequire(import.meta.url)("typescript");

/**
 * Parses `source` with the TypeScript parser and reads the body of
 * `classifyUiSurface` only: `{ ok: true }` when its connector guard
 * (`if (rec.kind !== "connector") return null;`) ends before the first
 * mention of any page flag (an identifier or a string literal naming it) in
 * that body; else `{ ok: false, reason }`.
 */
function classifierGuardsFirst(source) {
  const ts = typescript();
  const sf = ts.createSourceFile("generator.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let fn = null;
  const find = (node) => {
    if (fn) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === "classifyUiSurface") fn = node;
    else ts.forEachChild(node, find);
  };
  find(sf);
  if (!fn?.body) return { ok: false, reason: "no classifyUiSurface body" };
  const isGuard = (st) =>
    ts.isIfStatement(st) &&
    st.expression.getText(sf).replace(/\s+/g, " ") === 'rec.kind !== "connector"' &&
    ((ts.isReturnStatement(st.thenStatement) && st.thenStatement.expression?.kind === ts.SyntaxKind.NullKeyword) ||
      (ts.isBlock(st.thenStatement) && st.thenStatement.statements.length === 1 && ts.isReturnStatement(st.thenStatement.statements[0]) && st.thenStatement.statements[0].expression?.kind === ts.SyntaxKind.NullKeyword));
  const guard = fn.body.statements.find(isGuard);
  if (!guard) return { ok: false, reason: "no connector guard in classifyUiSurface" };
  let firstRead = null;
  const scan = (node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && PAGE_FLAGS.includes(node.text)) {
      if (firstRead === null || node.getStart(sf) < firstRead) firstRead = node.getStart(sf);
    }
    ts.forEachChild(node, scan);
  };
  scan(fn.body);
  if (firstRead !== null && firstRead < guard.getEnd()) return { ok: false, reason: "a page flag is read before the connector guard" };
  return { ok: true };
}

/** The generator's source and the text of its `entryFlags` function. */
function entryFlagsBody() {
  const source = readFileSync(join(REPO_ROOT, GENERATOR_REL), "utf8");
  const start = source.indexOf("function entryFlags(");
  expect(start, `${GENERATOR_REL} has no entryFlags`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return { source, body: source.slice(start, end) };
}

describe("the page paths against the generator", () => {
  it("each path of SETUP_PAGE_FILES is a has() of the generator's entryFlags, and entryFlags names no other page file", () => {
    const { body } = entryFlagsBody();
    for (const path of SETUP_PAGE_FILES) expect(body.includes(`has(${JSON.stringify(path)})`), `entryFlags no longer looks for ${path}`).toBe(true);
    const looked = [...body.matchAll(/has\("([^"]+)"\)/g)].map((x) => x[1]).filter((p) => /page/i.test(p));
    expect([...looked].sort(), "entryFlags looks for a page file the rule does not read").toEqual([...SETUP_PAGE_FILES].sort());
  });
  it("the generator uses each page flag for a connector only", () => {
    const { source } = entryFlagsBody();
    for (const flag of PAGE_FLAGS) {
      expect(source.includes(`.filter((r) => r.kind === "connector" && r.${flag})`), `the loader map of ${flag} no longer filters to connectors`).toBe(true);
    }
    expect(classifierGuardsFirst(source)).toEqual({ ok: true });
  });
  it("the classifier reading is bounded to classifyUiSurface and fails when any page flag is read before the connector guard", () => {
    const { source } = entryFlagsBody();
    const guardLine = 'if (rec.kind !== "connector") return null;';
    expect(source.includes(guardLine)).toBe(true);
    // In-memory copies of the source, never written to disk.
    for (const read of ['if (flags.hasSettingsPage) return "bundled-react";', 'if (flags.hasSkillsSettingsPage) return "bundled-react";', 'if (flags["hasSetupPage"]) return "bundled-react";', "const { hasSettingsPage } = flags;"]) {
      expect(classifierGuardsFirst(source.replace(guardLine, `${read}\n  ${guardLine}`)).ok, read).toBe(false);
    }
    expect(classifierGuardsFirst(source.replace(guardLine, "")).ok).toBe(false);
    expect(classifierGuardsFirst(`function before(flags) { return flags.hasSettingsPage; }\n${source}`)).toEqual({ ok: true });
  });
});

/**
 * Parses `source` with the TypeScript parser and returns the string elements
 * of the array literal that initialises `EXTENSION_PACKAGE_EXPORT_CONTRACTS`
 * (through an `as const`), or null when there is no such literal or an
 * element is not a string literal.
 */
function contractSubpaths(source) {
  const ts = typescript();
  const sf = ts.createSourceFile("register.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let init;
  const find = (node) => {
    if (init !== undefined) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "EXTENSION_PACKAGE_EXPORT_CONTRACTS") init = node.initializer ?? null;
    else ts.forEachChild(node, find);
  };
  find(sf);
  while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init))) init = init.expression;
  if (!init || !ts.isArrayLiteralExpression(init)) return null;
  const out = [];
  for (const el of init.elements) {
    if (!ts.isStringLiteral(el) && !ts.isNoSubstitutionTemplateLiteral(el)) return null;
    out.push(el.text);
  }
  return out;
}

describe("the export subpaths against the contract and the generator", () => {
  it("the contract is exactly the connector-only subpaths plus the subpaths of other kinds, each with a reason", () => {
    const contract = contractSubpaths(readFileSync(join(REPO_ROOT, REGISTER_REL), "utf8"));
    expect(contract, `${REGISTER_REL} has no readable EXTENSION_PACKAGE_EXPORT_CONTRACTS array`).not.toBeNull();
    const others = Object.keys(OTHER_KIND_EXPORT_SUBPATHS);
    for (const k of others) expect(OTHER_KIND_EXPORT_SUBPATHS[k], k).toMatch(/\S/);
    for (const k of CONNECTOR_ONLY_EXPORT_SUBPATHS) expect(others.includes(k), k).toBe(false);
    expect([...contract].sort(), "the contract's subpaths changed: classify each one in the shared rules").toEqual([...CONTRACT_CONNECTOR_EXPORT_SUBPATHS, ...others].sort());
    expect([...CONTRACT_CONNECTOR_EXPORT_SUBPATHS].sort()).toEqual(["./settings-page", "./setup-page"]);
    // The rule reads the contract's connector subpaths and the one the generator loads that the contract does not list.
    expect([...GENERATOR_CONNECTOR_EXPORT_SUBPATHS]).toEqual(["./skills-settings-page"]);
    expect([...CONNECTOR_ONLY_EXPORT_SUBPATHS].sort()).toEqual(["./settings-page", "./setup-page", "./skills-settings-page"]);
  });
  it("the contract reading fails on a changed contract", () => {
    const source = readFileSync(join(REPO_ROOT, REGISTER_REL), "utf8");
    const line = '  "./settings-page",\n';
    expect(source.includes(line)).toBe(true);
    const all = [...CONTRACT_CONNECTOR_EXPORT_SUBPATHS, ...Object.keys(OTHER_KIND_EXPORT_SUBPATHS)].sort();
    // In-memory copies of the source, never written to disk.
    expect([...contractSubpaths(source.replace(line, `${line}  "./skills-settings-page",\n`))].sort()).not.toEqual(all);
    expect([...contractSubpaths(source.replace(line, ""))].sort()).not.toEqual(all);
    expect(contractSubpaths(source.replace(line, "  `./settings-${'page'}`,\n"))).toBeNull();
    expect(contractSubpaths(source.replace("EXTENSION_PACKAGE_EXPORT_CONTRACTS = [", "OTHER_NAME = ["))).toBeNull();
  });
  // red-first-pin: the subpaths the generator loads in emitConnectorSetupPages are exactly the connector-only subpaths of the rule
  it("the subpaths the generator loads in emitConnectorSetupPages are exactly the connector-only subpaths of the rule", () => {
    const source = readFileSync(join(REPO_ROOT, GENERATOR_REL), "utf8");
    const start = source.indexOf("function emitConnectorSetupPages(");
    expect(start, `${GENERATOR_REL} has no emitConnectorSetupPages`).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\n}\n", start);
    expect(end).toBeGreaterThan(start);
    const loaded = [...source.slice(start, end).matchAll(/emitLoaderEntry\(p\.resolution, `\$\{p\.packageName\}\/([^`]+)`\)/g)].map((m) => `./${m[1]}`);
    expect(loaded.length, "the generator loads no page subpath of a connector, or the reading of it is stale").toBeGreaterThan(0);
    expect([...loaded].sort(), "the generator loads a subpath the rule does not read, or the rule reads one the generator does not load").toEqual([...CONNECTOR_ONLY_EXPORT_SUBPATHS].sort());
  });
  it("the generator names the three subpaths only in the loader maps of connector records", () => {
    const source = readFileSync(join(REPO_ROOT, GENERATOR_REL), "utf8");
    expect(source.match(/\/setup-page`/g), "the generator emits <pkg>/setup-page once").toHaveLength(1);
    expect(source.match(/[^-]\/settings-page`/g), "the generator emits <pkg>/settings-page once").toHaveLength(1);
    expect(source.match(/\/skills-settings-page`/g), "the generator emits <pkg>/skills-settings-page once").toHaveLength(1);
    expect(source).toContain("function emitConnectorSetupPages(setupPages, settingsPages, skillsSettingsTabs = []) {");
    expect(source).toMatch(/const setupBody = setupPages\n\s*\.map\(\(p\) => `[^\n]*\$\{emitLoaderEntry\(p\.resolution, `\$\{p\.packageName\}\/setup-page`\)\}/);
    expect(source).toMatch(/const settingsBody = settingsPages\n\s*\.map\(\(p\) => `[^\n]*\$\{emitLoaderEntry\(p\.resolution, `\$\{p\.packageName\}\/settings-page`\)\}/);
    expect(source.match(/emitConnectorSetupPages\(/g), "emitConnectorSetupPages is defined once and called once").toHaveLength(2);
    expect(source).toContain("emitConnectorSetupPages(connectorSetupPages, connectorSettingsPages, connectorSkillsSettingsTabs)");
    expect(source).toContain('const connectorSetupPages = records\n    .filter((r) => r.kind === "connector" && r.hasSetupPage)');
    expect(source).toContain('const connectorSettingsPages = records\n    .filter((r) => r.kind === "connector" && r.hasSettingsPage)');
    expect(source).toContain('const connectorSkillsSettingsTabs = records\n    .filter((r) => r.kind === "connector" && r.hasSkillsSettingsPage)');
  });
});
