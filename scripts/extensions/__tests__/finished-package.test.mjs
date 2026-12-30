// The rules for the finished package (cinatra#7704). Every package is made up. Where an
// installation has a function for the same question, the case asks it, too.

import { builtinModules } from "node:module";
import { describe, expect, it } from "vitest";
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
    const names = builtinModules.filter((name) => !name.startsWith("_") && !name.startsWith("node:")).map((name) => name.split("/")[0]);
    expect([...NODE_MODULES].sort()).toEqual([...new Set(names)].sort());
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
