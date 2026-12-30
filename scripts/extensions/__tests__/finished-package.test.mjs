// The rules for the finished package (cinatra#7704). Every package is made up. Where an
// installation has a function for the same question, the case asks it, too.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkExtensionFiles, NODE_MODULES, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { classifyServerEntryArtifact } from "../../../packages/sdk-extensions/src/runtime-loader";
import { validateBundledDependencies } from "../../../src/lib/extension-package-store-core";
import { buildNpmLayoutTarball } from "../../../src/lib/supplied-package-tarball";

const RULES = {
  libraryMissing: "manifest.library-not-in-package",
  startFileNotBuilt: "manifest.start-file-not-built",
  importedLibraryMissing: "imports.library-not-in-package",
  ownNameUnresolved: "imports.own-name-unresolved",
  pathTooLong: "files.path-too-long",
};
const NAME = "@example-org/sample-connector";
const LIBRARY = { "node_modules/made-up/package.json": '{ "name": "made-up" }', "node_modules/made-up/index.js": "export const a = 1;\n" };

const packageOf = ({ start = "export function register() {}\n", at = "register.mjs", pkg = {}, cinatra = {}, files = {} } = {}) => ({
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", ...pkg, cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", serverEntry: `./${at}`, ...cinatra } }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  [at]: start,
  ...files,
});
const listOf = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
const findingsOf = (parts, options = { finished: true }) => checkExtensionFiles(listOf(packageOf(parts)), options).findings;
const ofRules = (findings) => findings.filter((f) => Object.values(RULES).includes(f.rule)).map((f) => [f.rule, f.file, ...(f.item ? [f.item] : [])]);
const own = (parts) => ofRules(findingsOf(parts));

const LONG = `${"a".repeat(101)}.mjs`;
const BAD = {
  [RULES.libraryMissing]: [{ pkg: { dependencies: { "made-up": "^1.0.0" } } }, ["package.json", "made-up"]],
  [RULES.importedLibraryMissing]: [{ start: 'import { a } from "made-up/part";\nexport const register = () => a;\n' }, ["register.mjs", "made-up/part"]],
  [RULES.ownNameUnresolved]: [{ start: `import { a } from "${NAME}/part";\nexport const register = () => a;\n` }, ["register.mjs", `${NAME}/part`]],
  [RULES.startFileNotBuilt]: [{ at: "src/register.ts" }, ["package.json"]],
  [RULES.pathTooLong]: [{ files: { [LONG]: "" } }, [LONG]],
};

describe("each rule", () => {
  it.each(Object.entries(BAD))("%s refuses its made-up package once, names the file and has a sentence for the author", (rule, [parts, where]) => {
    const found = findingsOf(parts);
    expect(ofRules(found)).toEqual([[rule, ...where]]);
    // Without a severity a finding is an error.
    expect(found.find((f) => f.rule === rule)).not.toHaveProperty("severity");
    expect(FIXES[rule]).toMatch(/^[A-Z].*\.$/);
    expect(Object.values(RULE_DAYS).flat()).toContain(rule);
  });

  it("stands above, and a package with nothing wrong has none", () => {
    expect(Object.keys(BAD).sort()).toEqual(Object.values(RULES).sort());
    expect(own()).toEqual([]);
  });

  it.each(Object.entries(BAD))("%s does not run over the files of a repository", (_, [parts]) => {
    expect(ofRules(findingsOf(parts, {}))).toEqual([]);
    expect(ofRules(findingsOf(parts, { finished: false }))).toEqual([]);
  });
});

describe("a declared library", () => {
  const missingByInstaller = (dependencies, files) => {
    const present = new Set(Object.keys(files).filter((path) => path.startsWith("node_modules/")).map((path) => path.split("/").slice(1, path.startsWith("node_modules/@") ? 3 : 2).join("/")));
    return validateBundledDependencies({ dependencies }, present).missing ?? [];
  };

  it.each([
    ["is in the package", { "made-up": "1" }, LIBRARY, []],
    ["is in the package, with a scope", { "@made/up": "1" }, { "node_modules/@made/up/index.js": "" }, []],
    ["is not there", { "made-up": "1" }, {}, ["made-up"]],
    ["has only a neighbour with a longer name", { made: "1" }, LIBRARY, ["made"]],
    ["has only a neighbour in its scope", { "@made/up": "1" }, { "node_modules/@made/other/index.js": "" }, ["@made/up"]],
    ["lies only below another library", { deep: "1" }, { "node_modules/made-up/node_modules/deep/index.js": "" }, ["deep"]],
  ])("%s: as validateBundledDependencies decides", (_, dependencies, files, missing) => {
    expect(missingByInstaller(dependencies, files)).toEqual(missing);
    expect(own({ pkg: { dependencies }, files })).toEqual(missing.map((name) => [RULES.libraryMissing, "package.json", name]));
  });

  it("is judged without a start file, too, and in every kind", () => {
    const parts = { pkg: { dependencies: { "made-up": "1" } }, cinatra: { kind: "skill", serverEntry: undefined } };
    expect(own(parts)).toEqual([[RULES.libraryMissing, "package.json", "made-up"]]);
  });

  it("that the application provides has its rule already, and not this one", () => {
    const found = findingsOf({ pkg: { dependencies: { "@cinatra-ai/sdk-extensions": "^2.0.0" } } });
    expect(ofRules(found)).toEqual([]);
    expect(found.filter((f) => f.rule === "manifest.sdk-copy-in-package")).toHaveLength(1);
  });

  it("is not judged when a signed plan brings it; one that is not declared is", () => {
    const parts = (start) => ({ start, pkg: { dependencies: { "made-up": "1" } }, cinatra: { dependencyMode: "closure" } });
    expect(own(parts('import "made-up";\n'))).toEqual([]);
    expect(own(parts('import "made-up";\nimport "other";\n'))).toEqual([[RULES.importedLibraryMissing, "register.mjs", "other"]]);
  });
});

describe("an import of a library", () => {
  const from = (start, files = {}, more = {}) => own({ start, files, ...more });
  const MISSING = [[RULES.importedLibraryMissing, "register.mjs", "made-up"]];

  it.each([
    ["import with a name", 'import { a } from "made-up";', MISSING],
    ["import of the file alone", 'import "made-up";', MISSING],
    ["export from", 'export * from "made-up";', MISSING],
    ["import()", 'export const register = () => import("made-up");', []],
    ["require() in a part that never runs", 'export function register() { try { require("made-up"); } catch { /* not there */ } }', []],
    ["a text that only looks like one", 'export const text = `import "made-up";`;', []],
    ["a # name", 'import "#made-up";', []],
    ["an address", 'import "data:text/javascript,1";', []],
  ])("by %s", (_, code, expected) => {
    expect(from(`${code}\n`)).toEqual(expected);
  });

  it("passes with the library in the package, and with the modules of Node", () => {
    expect(from('import "made-up";\nimport "made-up/part";\n', LIBRARY)).toEqual([]);
    expect(from('import "node:fs";\nimport "fs";\nimport "fs/promises";\nimport "node:test";\n')).toEqual([]);
  });

  it("is found in a file behind the start file, and not in one that nothing loads", () => {
    const files = { "lib/a.mjs": 'export { b } from "./b.mjs";\n', "lib/b.mjs": 'import "made-up";\nexport const b = 1;\n', "lib/alone.mjs": 'import "other";\n' };
    expect(from('import "./lib/a.mjs";\n', files)).toEqual([[RULES.importedLibraryMissing, "lib/b.mjs", "made-up"]]);
  });

  it("ends in a circle of files", () => {
    expect(from('import "./a.mjs";\n', { "a.mjs": 'import "./register.mjs";\nimport "made-up";\n' })).toEqual([[RULES.importedLibraryMissing, "a.mjs", "made-up"]]);
  });

  it("does not follow a library into the package", () => {
    expect(from('import "made-up";\n', { ...LIBRARY, "node_modules/made-up/index.js": 'import "other";\n' })).toEqual([]);
  });

  it("of a declared library that is missing has one finding, and not two", () => {
    expect(from('import "made-up";\n', {}, { pkg: { dependencies: { "made-up": "1" } } })).toEqual([[RULES.libraryMissing, "package.json", "made-up"]]);
  });

  it("knows the modules of this version of Node", () => {
    expect([...NODE_MODULES].sort()).toEqual(builtinModules.filter((name) => !name.startsWith("node:")).sort());
  });
});

describe("an import of the package's own name", () => {
  const start = `import "${NAME}/part";\n`;
  it.each([
    ["leads to a file", { "./part": "./lib/part.mjs" }, []],
    ["leads to a file by a condition", { "./part": { import: "./lib/part.mjs" } }, []],
    ["leads to a file that is not there", { "./part": "./lib/other.mjs" }, [[RULES.ownNameUnresolved, "register.mjs", `${NAME}/part`]]],
    ["is not in exports", { "./other": "./lib/part.mjs" }, [[RULES.ownNameUnresolved, "register.mjs", `${NAME}/part`]]],
  ])("%s", (_, exports, expected) => {
    expect(own({ start, pkg: { exports }, files: { "lib/part.mjs": "export const a = 1;\n" } })).toEqual(expected);
  });

  it("is followed into the file it leads to", () => {
    const parts = { start, pkg: { exports: { "./part": "./lib/part.mjs" } }, files: { "lib/part.mjs": 'import "made-up";\n' } };
    expect(own(parts)).toEqual([[RULES.importedLibraryMissing, "lib/part.mjs", "made-up"]]);
  });
});

// Each case is written to a folder, and Node itself imports its start file.
describe("an import is resolved as Node does it", () => {
  const PART = { "lib/part.mjs": "export const a = 1;\n" };
  const own1 = (exports, spec = `${NAME}/part`, files = PART) => ({ pkg: { exports }, start: `import "${spec}";\n`, files });
  const CASES = {
    "exports leads to a built file, and only its source is there": [own1({ "./part": "./part.js" }, undefined, { "part.ts": "export const a = 1;\n" }), false],
    "exports leads to a path without its ending": [own1({ "./part": "./lib/part" }), false],
    "exports leads to a folder": [own1({ "./part": "./lib" }, undefined, { "lib/index.js": "" }), false],
    "the condition node stands before import, and its file is missing": [own1({ "./part": { node: "./missing.mjs", import: "./lib/part.mjs" } }), false],
    "the condition node stands behind import, and its file is missing": [own1({ "./part": { import: "./lib/part.mjs", node: "./missing.mjs" } }), true],
    "the condition default stands before import, and its file is missing": [own1({ "./part": { default: "./missing.mjs", import: "./lib/part.mjs" } }), false],
    "conditions that do not fit stand first": [own1({ "./part": { types: "./missing.d.ts", browser: "./missing.mjs", require: "./missing.cjs", default: "./lib/part.mjs" } }), true],
    "only require": [own1({ "./part": { require: "./lib/part.mjs" } }), false],
    "a condition inside another that fits in no part": [own1({ "./part": { node: { require: "./missing.cjs" }, default: "./lib/part.mjs" } }), true],
    "a closed condition stands first": [own1({ "./part": { node: null, default: "./lib/part.mjs" } }), false],
    "a closed path": [own1({ "./part": null }), false],
    "a list whose first target has a wrong form": [own1({ "./part": ["lib/part.mjs", "./lib/part.mjs"] }), true],
    "a list whose first file is missing": [own1({ "./part": ["./missing.mjs", "./lib/part.mjs"] }), false],
    "a list whose first item is closed": [own1({ "./part": [null, "./lib/part.mjs"] }), true],
    "an empty list": [own1({ "./part": [] }), false],
    "a pattern": [own1({ "./*": "./lib/*.mjs" }), true],
    "a pattern with a longer head": [own1({ "./*": "./lib/*.mjs", "./pa*": "./missing/*.mjs" }), false],
    "an exact name before a pattern": [own1({ "./*": "./missing/*.mjs", "./part": "./lib/part.mjs" }), true],
    "a pattern that is closed for the path": [own1({ "./*": "./lib/*.mjs", "./par*": null }), false],
    "exports is a text": [own1("./lib/part.mjs", NAME), true],
    "exports is conditions": [own1({ import: "./lib/part.mjs" }, NAME), true],
    "exports is a text, and a path behind the name is asked for": [own1("./lib/part.mjs"), false],
    "exports mixes paths and conditions": [own1({ "./part": "./lib/part.mjs", import: "./lib/part.mjs" }), false],
    "no exports": [own1(undefined), false],
    "a target outside of the package": [own1({ "./part": "./lib/../../part.mjs" }), false],
    "a target with a step back": [own1({ "./part": "./lib/../lib/part.mjs" }), false],
    "a target without ./": [own1({ "./part": "lib/part.mjs" }), false],
    "a target with an encoded sign": [own1({ "./part": "./a%20b.mjs" }, undefined, { "a b.mjs": "" }), true],
    "a query behind the own name": [own1({ "./part": "./lib/part.mjs" }, `${NAME}/part?v=1`), false],
    "a number as target": [own1({ "./part": 1 }), false],
    "a number as condition": [own1({ "./part": { 0: "./lib/part.mjs", default: "./lib/part.mjs" } }), false],
    "a module of Node": [{ start: 'import "events";\nimport "fs/promises";\n' }, true],
    "the package with the name of a module of Node": [{ start: 'import "events/";\n' }, false],
    "a path behind a module of Node that it does not have": [{ start: 'import "fs/other";\n' }, false],
    "a missing library behind a path with a query": [{ start: 'import "./worker.mjs?v=1";\n', files: { "worker.mjs": 'import "made-up";\n' } }, false],
    "a missing library behind a path with a mark": [{ start: 'import "./worker.mjs#one";\n', files: { "worker.mjs": 'import "made-up";\n' } }, false],
    "a missing library behind an encoded path": [{ start: 'import "./a%20b.mjs";\n', files: { "a b.mjs": 'import "made-up";\n' } }, false],
    "a file with a query": [{ start: 'import "./worker.mjs?v=1";\n', files: { "worker.mjs": "export const a = 1;\n" } }, true],
  };

  const root = mkdtempSync(join(tmpdir(), "finished-package-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const starts = Object.values(CASES).map(([parts], i) => {
    for (const [rel, text] of Object.entries(packageOf(parts))) {
      mkdirSync(dirname(join(root, `${i}`, rel)), { recursive: true });
      writeFileSync(join(root, `${i}`, rel), text);
    }
    return pathToFileURL(join(root, `${i}`, "register.mjs")).href;
  });
  const RUN = "const out = []; for (const start of JSON.parse(process.argv[1])) out.push(await import(start).then(() => true, () => false)); console.log(JSON.stringify(out));";
  const inNode = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", RUN, JSON.stringify(starts)], { encoding: "utf8", env: {}, stdio: ["ignore", "pipe", "ignore"] }));

  it.each(Object.entries(CASES).map(([name, [parts, loads]], i) => [name, parts, loads, inNode[i]]))("%s", (_, parts, loads, node) => {
    expect(node).toBe(loads);
    expect(own(parts).length).toBe(loads ? 0 : 1);
  });
});

describe("the start file", () => {
  it.each(["mjs", "cjs", "js", "ts", "tsx", "mts", "cts", "jsx"])("that ends in .%s is taken or refused as classifyServerEntryArtifact decides", (ending) => {
    const at = `dist/register.${ending}`;
    expect(own({ at })).toEqual(classifyServerEntryArtifact(`./${at}`) === "importable" ? [] : [[RULES.startFileNotBuilt, "package.json"]]);
  });

  it("is judged by the file that exports leads to", () => {
    const parts = (target) => ({ at: target, cinatra: { serverEntry: "./register" }, pkg: { exports: { "./register": `./${target}` } } });
    expect(own(parts("src/register.ts"))).toEqual([[RULES.startFileNotBuilt, "package.json"]]);
    expect(own(parts("dist/register.mjs"))).toEqual([]);
  });

  it("that is not there has its rule already, and not this one", () => {
    const found = findingsOf({ cinatra: { serverEntry: "./other.ts" } });
    expect(ofRules(found)).toEqual([]);
    expect(found.filter((f) => f.rule === "manifest.server-entry-unresolved")).toHaveLength(1);
  });

  it("of sources is not read for its imports", () => {
    expect(own({ at: "register.ts", start: 'import "made-up";\n' })).toEqual([[RULES.startFileNotBuilt, "package.json"]]);
  });
});

describe("the length of a path", () => {
  const packs = (path) => {
    try {
      buildNpmLayoutTarball([[path, new Uint8Array(0)]]);
      return true;
    } catch (err) {
      expect(err.message).toContain("too long for the tar header");
      return false;
    }
  };
  it.each([
    ["100 bytes without a folder", "a".repeat(100), true],
    ["101 bytes without a folder", "a".repeat(101), false],
    ["a folder of 147 bytes and a name of 100", `${"f".repeat(147)}/${"a".repeat(100)}`, true],
    ["a folder of 148 bytes and a name of 100", `${"f".repeat(148)}/${"a".repeat(100)}`, false],
    ["a short folder and a name of 101", `f/${"a".repeat(101)}`, false],
    ["many folders that split in the middle", `${"folder/".repeat(30)}a`, true],
    ["50 signs of two bytes", "\u00e4".repeat(50), true],
    ["51 signs of two bytes", "\u00e4".repeat(51), false],
  ])("%s: as buildNpmLayoutTarball decides", (_, path, fits) => {
    expect(packs(path)).toBe(fits);
    expect(own({ files: { [path]: "" } })).toEqual(fits ? [] : [[RULES.pathTooLong, path]]);
  });
});
