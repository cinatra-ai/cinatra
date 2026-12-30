// The rules for the finished package (cinatra#7704). Every package is made up, and the cases
// about one question go through the installation, too.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { materializeSuppliedPackageToStore } from "../../../src/lib/extension-package-store";
import { buildNpmLayoutTarball } from "../../../src/lib/supplied-package-tarball";

const RULES = {
  libraryMissing: "manifest.library-not-in-package",
  startFileNotBuilt: "manifest.start-file-not-built",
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

// The installation itself: the files are packed as an upload is, and put into a store of their own.
const root = mkdtempSync(join(tmpdir(), "finished-package-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
async function refusalOf(parts) {
  try {
    const tarball = buildNpmLayoutTarball(listOf(packageOf(parts)).map(({ path, bytes }) => [path, bytes]));
    await materializeSuppliedPackageToStore({ packageName: NAME, version: "0.1.0", tarball, storeRoot: mkdtempSync(join(root, "store-")) });
    return null;
  } catch (err) {
    return err.message;
  }
}

describe("a declared library", () => {
  it.each([
    ["is in the package", { "made-up": "1" }, LIBRARY, []],
    ["is in the package, with a scope", { "@made/up": "1" }, { "node_modules/@made/up/index.js": "" }, []],
    ["is not there", { "made-up": "1" }, {}, ["made-up"]],
    ["is one of two that are not there", { "made-up": "1", one: "1", two: "1" }, LIBRARY, ["one", "two"]],
    ["has only a neighbour with a longer name", { made: "1" }, LIBRARY, ["made"]],
    ["has only a neighbour in its scope", { "@made/up": "1" }, { "node_modules/@made/other/index.js": "" }, ["@made/up"]],
    ["lies only below another library", { deep: "1" }, { "node_modules/made-up/node_modules/deep/index.js": "" }, ["deep"]],
    ["lies only in the node_modules of a folder", { "made-up": "1" }, { "dist/node_modules/made-up/index.js": "" }, ["made-up"]],
    ["is asked for in a list", ["made-up"], LIBRARY, ["0"]],
    ["is not asked for: null", null, {}, []],
    ["is not asked for: a text", "made-up", {}, []],
    ["has a name that starts with a point", { ".made": "1" }, { "node_modules/.made/index.js": "" }, [".made"]],
  ])("%s: as an installation decides", async (_, dependencies, files, missing) => {
    const refusal = await refusalOf({ pkg: { dependencies }, files });
    if (missing.length === 0) expect(refusal).toBeNull();
    else expect(refusal).toContain(`nor covered by a signed materialization plan (${missing.join(", ")})`);
    expect(own({ pkg: { dependencies }, files })).toEqual(missing.map((name) => [RULES.libraryMissing, "package.json", name]));
  });

  it.each(["agent", "artifact", "connector", "skill"])("is judged without a start file, too, in the kind %s", async (kind) => {
    const parts = { pkg: { dependencies: { "made-up": "1" } }, cinatra: { kind, serverEntry: undefined } };
    expect(await refusalOf(parts)).toContain("nor covered by a signed materialization plan (made-up)");
    expect(own(parts)).toEqual([[RULES.libraryMissing, "package.json", "made-up"]]);
  });

  it.each(["sdk-extensions", "sdk-ui", "mcp-client"])("that the application provides, %s, has its rule already, and not this one", (name) => {
    const found = findingsOf({ pkg: { dependencies: { [`@cinatra-ai/${name}`]: "^2.0.0" } } });
    expect(ofRules(found)).toEqual([]);
    expect(found.filter((f) => f.rule === "manifest.sdk-copy-in-package")).toHaveLength(1);
  });

  it("is not judged in a package that says it comes from a signed plan", () => {
    const parts = (dependencyMode) => ({ pkg: { dependencies: { "made-up": "1" } }, cinatra: { dependencyMode } });
    expect(own(parts("closure"))).toEqual([]);
    expect(own(parts("other"))).toEqual([[RULES.libraryMissing, "package.json", "made-up"]]);
  });

  it("that a file imports and that is not declared is not read", () => {
    expect(own({ start: 'import "made-up";\n' })).toEqual([]);
  });
});

describe("the start file", () => {
  const FORM = /a TypeScript source entry|has no importable extension/;
  it.each([
    ...["mjs", "cjs", "js"].map((ending) => [`dist/register.${ending}`, undefined, `./dist/register.${ending}`, true]),
    ...["ts", "tsx", "mts", "cts", "jsx"].map((ending) => [`dist/register.${ending}`, undefined, `./dist/register.${ending}`, false]),
    ["src/register.ts", { "./register": "./src/register.ts" }, "./register", false],
    ["dist/register.mjs", { "./register": "./dist/register.mjs" }, "./register", true],
    ["dist/register.mjs", { "./register": { import: "./dist/register.mjs/" } }, "./register", false],
    ["register.mjs", undefined, "./register.mjs/", false],
    ["register.mjs", undefined, "./register.mjs/.", false],
    ["register.mjs", undefined, "register.mjs", true],
    ["register.mjs", undefined, "././register.mjs", true],
  ])("%s with exports %j, written as %s: as an installation decides", async (at, exports, serverEntry, built) => {
    const parts = { at, pkg: { exports }, cinatra: { serverEntry } };
    const refusal = await refusalOf(parts);
    if (built) expect(refusal).toBeNull();
    else expect(refusal).toMatch(FORM);
    expect(own(parts)).toEqual(built ? [] : [[RULES.startFileNotBuilt, "package.json"]]);
  });

  it("that is not there has its rule already, and not this one", () => {
    const found = findingsOf({ cinatra: { serverEntry: "./other.ts" } });
    expect(ofRules(found)).toEqual([]);
    expect(found.filter((f) => f.rule === "manifest.server-entry-unresolved")).toHaveLength(1);
  });
});

describe("the length of a path", () => {
  it.each([
    ["100 bytes without a folder", "a".repeat(100), true],
    ["101 bytes without a folder", "a".repeat(101), false],
    ["a folder of 147 bytes and a name of 100", `${"f".repeat(147)}/${"a".repeat(100)}`, true],
    ["a folder of 148 bytes and a name of 100", `${"f".repeat(148)}/${"a".repeat(100)}`, false],
    ["a short folder and a name of 101", `f/${"a".repeat(101)}`, false],
    ["many folders that split in the middle", `${"folder/".repeat(30)}a`, true],
    ["a folder of 73 signs of two bytes and a name of 100", `${"\u00e4".repeat(73)}/${"a".repeat(100)}`, true],
    ["a folder of 74 signs of two bytes and a name of 100", `${"\u00e4".repeat(74)}/${"a".repeat(100)}`, false],
    ["50 signs of two bytes", "\u00e4".repeat(50), true],
    ["51 signs of two bytes", "\u00e4".repeat(51), false],
  ])("%s: as an installation of an upload decides", async (_, path, fits) => {
    const refusal = await refusalOf({ files: { [path]: "" } });
    if (fits) expect(refusal).toBeNull();
    else expect(refusal).toContain("too long for the tar header");
    expect(own({ files: { [path]: "" } })).toEqual(fits ? [] : [[RULES.pathTooLong, path]]);
  });
});
