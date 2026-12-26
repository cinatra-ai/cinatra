// The extension check package (packages/extensions/check): the shared rules over
// a list of files. It names no other package of this repository, starts no
// process, reads no disk and needs no network, and the values written into it
// are those of the SDK.

import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { agentFilesShippedFromTree, builtInRules, checkExtensionFiles, checkManifest as checkManifestOfList, isInScope, licenseDeclarationFindings, packageTree, readLicenseMarker, readmeBlocks, readmeContractProblems, ScannerError } from "../../../packages/extensions/check/src/index.mjs";
import { checkManifest, loadLiveRules } from "../lib/conformance-rules.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PACKAGE_DIR = join(REPO_ROOT, "packages", "extensions", "check");
const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"));

const bytes = (text) => new TextEncoder().encode(text);
const fileList = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: bytes(text) }));

const readme = `# Example extension

This package lets a workspace store a short report and open it again later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`;

const connector = {
  "README.md": readme,
  "package.json": JSON.stringify({
    name: "@example-org/made-up-connector",
    version: "0.1.0",
    license: "MIT",
    files: ["src", "cinatra", "logo.svg"],
    cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2", logo: "./logo.svg" },
  }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "src/index.ts": "export const made = 1;\n",
  "logo.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
};

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function onDisk(files) {
  const root = mkdtempSync(join(tmpdir(), "extension-check-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const rulesOf = (result) => result.findings.map((f) => f.rule).sort();

/**
 * What `code` (the package file `rel`) loads that the package must not, read from
 * its syntax tree: an import or re-export from outside the folder other than the
 * allowed Node modules, a dynamic `import()`, a `require()` of anything but the
 * parser, and every use of `createRequire` but the load of the parser.
 */
function forbiddenLoads(rel, code) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true);
  expect(sf.parseDiagnostics, rel).toEqual([]);
  // `node:module` stays: the parser is loaded through it, on demand.
  const allowed = new Set(["node:module", "node:path"]);
  const inside = (specifier) => specifier.startsWith(".") && resolve(PACKAGE_DIR, dirname(rel), specifier).startsWith(PACKAGE_DIR + sep);
  const constants = new Map();
  const found = [];
  const text = (node) => (node && ts.isStringLiteralLike(node) ? node.text : node && ts.isIdentifier(node) ? constants.get(node.text) : undefined);
  const refuse = (node) => found.push(node.getText(sf));
  const isLoaderCall = (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createRequire";
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      constants.set(node.name.text, node.initializer.text);
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      if (from && !inside(from.text) && !allowed.has(from.text)) refuse(node);
      // Of `node:module` only `createRequire`, under its own name.
      if (from?.text === "node:module" && !/^import \{ createRequire \} from "node:module";$/.test(node.getText(sf))) refuse(node);
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) refuse(node);
    if (ts.isImportTypeNode(node)) refuse(node);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) refuse(node);
      if (isLoaderCall(callee)) {
        if (text(node.arguments[0]) !== "typescript") refuse(node);
        ts.forEachChild(callee, (child) => (child === callee.expression ? undefined : visit(child)));
        for (const argument of node.arguments) visit(argument);
        return;
      }
      const required = (ts.isIdentifier(callee) && callee.text === "require") || (ts.isPropertyAccessExpression(callee) && callee.name.text === "require");
      if (required && text(node.arguments[0]) !== "typescript") refuse(node);
    }
    // Any other use of the two names, such as a loader kept in a variable. A
    // property of that name (`entry.require`, not `module.require`) loads nothing.
    if (ts.isIdentifier(node) && (node.text === "createRequire" || node.text === "require")) {
      const up = node.parent;
      const called = node.text === "require" && ts.isCallExpression(up) && up.expression === node;
      const property = up.name === node && (ts.isPropertyAssignment(up) || (ts.isPropertyAccessExpression(up) && up.expression.getText(sf) !== "module"));
      if (!called && !property) refuse(up);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("the extension check package stands alone", () => {
  it("imports no Node module for files, processes or network, and nothing from outside its folder but the parser", () => {
    const modules = readdirSync(PACKAGE_DIR, { recursive: true })
      .map(String)
      .filter((rel) => /\.[cm]?[jt]s$/.test(rel) && !rel.split("/").includes("node_modules"));
    expect(modules.length).toBeGreaterThanOrEqual(5);
    for (const rel of modules) {
      const code = readFileSync(join(PACKAGE_DIR, rel), "utf8");
      expect(forbiddenLoads(rel, code), rel).toEqual([]);
      expect(code.replace(/^[ \t]*(?:\/\/|\/\*|\*).*$/gm, "").match(/\bprocess\.|\bfetch\(/g), rel).toBeNull();
    }
  });

  it.each([
    ['import fs from "node:fs";'],
    ['  import fs from "node:fs";'],
    ['\timport { readFileSync } from "fs";'],
    ['const a = 1; import fs from "fs";'],
    ['import "node:child_process";'],
    ['import {\n  b,\n} from "@scope/w";'],
    ['import a from "../../x.mjs";'],
    ['export * from "node:fs";'],
    ['  export { readFile } from "fs/promises";'],
    ["export * as y from '../../y.mjs';"],
    ['const a = await import("node:fs");'],
    ['  await import("fs");'],
    ['await import("./inside.mjs");'],
    ['export const load = (name) => import(name);'],
    ['const fs = require("node:fs");'],
    ['  require("fs");'],
    ['module.require("net");'],
    ['export const load = (name) => require(name);'],
    ['const load = require;'],
    ['const load = module.require;'],
    ['createRequire(import.meta.url)("node:fs");'],
    ['createRequire(import.meta.url)("fs");'],
    ['const load = createRequire(import.meta.url);\nload("fs");'],
    ['import { createRequire as make } from "node:module";'],
    ['import * as loader from "node:module";'],
    ['import path from "path";'],
  ])("refuses %j", (code) => {
    expect(forbiddenLoads("src/x.mjs", code)).not.toEqual([]);
  });

  it.each([
    ['import { createRequire } from "node:module";\nconst NAME = "typescript";\nexport const load = () => createRequire(import.meta.url)(NAME);'],
    ['import { posix } from "node:path";'],
    ['  export * from "./rules.mjs";'],
    ['require("typescript");'],
    ['export const of = (entry) => entry.require ?? { require: entry };'],
    ['// import fs from "node:fs";\nexport const text = \'import fs from "node:fs"; require("fs")\';'],
  ])("takes %j", (code) => {
    expect(forbiddenLoads("src/x.mjs", code)).toEqual([]);
  });

  it("names no other package of this repository, and the parser at one exact version, the one core installs", () => {
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies });
    expect(names).toEqual(["typescript"]);
    const installed = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", "typescript", "package.json"), "utf8")).version;
    expect(manifest.dependencies.typescript).toBe(installed);
  });

  it("writes in the values of the SDK sources", () => {
    const live = loadLiveRules(REPO_ROOT);
    expect(live.ok).toBe(true);
    const written = builtInRules();
    for (const [name, value] of Object.entries(written)) expect(value, name).toEqual(live[name]);
    // Every value the rules read is written, except the one the caller hands in.
    const rules = readFileSync(join(PACKAGE_DIR, "src", "conformance-rules.mjs"), "utf8");
    for (const [, name] of rules.matchAll(/\brules\??\.([A-Za-z]+)/g)) {
      if (name !== "llmProviders") expect(Object.keys(written), name).toContain(name);
    }
    expect(Object.keys(written)).not.toContain("llmProviders");
  });
});

describe("the list of known providers is handed in by the caller", () => {
  const found = (provider, options) => {
    const pkg = JSON.parse(connector["package.json"]);
    pkg.cinatra.llmProvider = {
      provider,
      abiVersion: 2,
      defaultCapable: false,
      wizardEligible: false,
      capabilities: { function_tools: false, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "example", allowed: ["example"] },
    };
    return checkExtensionFiles(fileList({ ...connector, "package.json": JSON.stringify(pkg) }), options).findings;
  };

  it("refuses a provider outside the list", () => {
    const findings = found("another-provider", { llmProviders: ["made-up-provider"] });
    expect(findings.map((f) => f.rule)).toEqual(["manifest.llm-provider-provider"]);
    expect(findings[0].detail).toContain("must be one of made-up-provider");
  });

  it("passes a provider inside the list", () => {
    expect(found("made-up-provider", { llmProviders: ["made-up-provider"] })).toEqual([]);
  });

  it("says that no list was given, and refuses no provider name for it", () => {
    for (const options of [undefined, { llmProviders: [] }]) {
      const findings = found("another-provider", options);
      expect(findings.map((f) => f.rule)).toEqual(["manifest.llm-provider-list-not-given"]);
      expect(findings[0].severity).toBe("advisory");
      expect(findings[0].detail).toContain("the list of known providers was not given");
    }
  });

  it("still refuses a provider that is not a name, without a list", () => {
    expect(found(7, undefined).map((f) => f.rule)).toEqual(["manifest.llm-provider-provider", "manifest.llm-provider-list-not-given"]);
  });

  it("says nothing about the list for a package that declares no provider", () => {
    expect(rulesOf(checkExtensionFiles(fileList(connector)))).toEqual([]);
  });
});

describe("the entry checks a package that has no folder", () => {
  it("reports the same findings as the folder gate for a list as the cinatra block", () => {
    const files = { "package.json": JSON.stringify({ name: "example", version: "1.0.0", license: "MIT", files: ["src"], cinatra: [] }) };
    const entry = checkExtensionFiles(fileList(files));
    const gate = runConformanceGate({ packageDir: onDisk(files), sdkRoot: REPO_ROOT, baseline: {} });
    expect(rulesOf(entry)).toEqual(["manifest.kind-missing-or-unknown", "manifest.missing"]);
    expect(gate.blocking).toEqual(entry.findings);
  });

  it("finds nothing about the manifest files of a complete connector", () => {
    const found = rulesOf(checkExtensionFiles(fileList(connector)));
    expect(found).toEqual([]);
  });

  it("finds a missing file of the list", () => {
    const { "cinatra/config.json": _config, ...without } = connector;
    expect(rulesOf(checkExtensionFiles(fileList(without)))).toEqual(["manifest.connector-missing-access-config"]);
  });

  it("cannot resolve a logo omitted from the file list", () => {
    const { "logo.svg": _logo, ...without } = connector;
    expect(rulesOf(checkExtensionFiles(fileList(connector)))).toEqual([]);
    expect(rulesOf(checkExtensionFiles(fileList(without)))).toEqual(["manifest.logo-unresolved"]);
  });

  it("reports missing connector fields for a null config in a file list and a folder", () => {
    const files = { ...connector, "cinatra/config.json": "null" };
    const expected = ["manifest.connector-access-config-format-version", "manifest.connector-access-config-scope-xor"];
    expect(rulesOf(checkExtensionFiles(fileList(files)))).toEqual(expected);
    const findings = checkManifest(onDisk(files), JSON.parse(files["package.json"]), builtInRules());
    expect(findings.map((f) => f.rule)).toEqual(expected);
  });

  it("throws a scanner error for a null package.json", () => {
    const check = () => checkExtensionFiles(fileList({ "package.json": "null" }));
    expect(check).toThrow(ScannerError);
    expect(check).toThrow("package.json is not a JSON object");
  });

  const missing = ["manifest.missing"];
  const unknown = ["manifest.kind-missing-or-unknown"];
  const noConfig = ["manifest.connector-missing-access-config"];
  it.each([
    ["missing", undefined, missing, missing],
    ["null", null, missing, missing],
    ["a list", [], [...unknown, ...missing], missing],
    ["text", "connector", missing, missing],
    ["a number", 7, missing, missing],
    ["an object without a kind", { sdkAbiRange: "^2" }, unknown, noConfig],
    ["an object with the wrong kind", { sdkAbiRange: "^2", kind: "skill" }, [], noConfig],
  ])("checks cinatra when it is %s with and without an accepted kind", (_, cinatra, original, accepted) => {
    const files = fileList({ "package.json": JSON.stringify({ name: "@example-org/x", license: "MIT", cinatra }), "README.md": readme });
    expect(rulesOf(checkExtensionFiles(files))).toEqual(original);
    expect(rulesOf(checkExtensionFiles(files, { expectedKind: "connector" }))).toEqual(accepted);
  });

  it("throws for a list it cannot read, never an empty result", () => {
    expect(() => checkExtensionFiles([])).toThrow(ScannerError);
    expect(() => checkExtensionFiles(fileList({ "package.json": "{" }))).toThrow(ScannerError);
  });
});

describe("a display module ships when the file list holds it", () => {
  const OUT = ["manifest.artifact-ui-entry-out-of-scope", "manifest.artifact-ui-registry-item-entry-out-of-scope", "manifest.chat-views-entry-out-of-scope"];
  const artifact = (entry, fields = {}, target = entry) =>
    JSON.stringify({
      name: "@example-org/made-up-artifact",
      version: "0.1.0",
      license: "MIT",
      exports: { [entry.replace(/\.tsx?$/, "")]: target },
      ...fields,
      cinatra: {
        apiVersion: "cinatra.ai/v1",
        kind: "artifact",
        artifact: {
          accepts: { dashboard: true },
          ui: {
            abiVersion: 1,
            sdkAbiRange: "^2",
            renderers: { detail: { entry, propsApiVersion: 1 } },
            registryItems: [{ name: "item", entry, type: "registry:ui", description: "A made-up item." }],
          },
        },
        views: { abiVersion: 1, entries: [{ viewType: "chart", entry, propsApiVersion: 1 }] },
      },
    });
  const UNRESOLVED = ["manifest.artifact-ui-entry-unresolved", "manifest.artifact-ui-registry-item-entry-unresolved", "manifest.chat-views-entry-unresolved"];
  const display = "export default 1;\n";

  it.each(["./src/detail.tsx", "./src/detail"])("cannot resolve %s omitted from the list even when the files field includes src", (entry) => {
    const files = { "package.json": artifact(entry, { files: ["src"] }), "README.md": readme };
    expect(rulesOf(checkExtensionFiles(fileList(files)))).toEqual(UNRESOLVED);
  });

  it.each([
    ["a module outside src/", "./ui/detail.tsx", "./ui/detail.tsx", { "ui/detail.tsx": display }, []],
    ["a built extension the generator cannot resolve", "./ui/detail.js", "./ui/detail.tsx", { "ui/detail.tsx": display }, ["manifest.artifact-ui-entry-not-exported"]],
    ["an index with a file target", "./ui/detail", "./ui/detail/index.tsx", { "ui/detail/index.tsx": display }, []],
    ["an index with a folder target", "./ui/detail", "./ui/detail", { "ui/detail/index.tsx": display }, []],
    ["a dotted folder with an index", "./ui/detail.v2", "./ui/detail.v2", { "ui/detail.v2/index.tsx": display }, []],
    ["a module beside a folder", "./ui/detail", "./ui/detail.tsx", { "ui/detail.tsx": display, "ui/detail/view.tsx": display }, []],
    ["a folder without a module", "./ui/detail", "./ui/detail", { "ui/detail/view.tsx": display }, UNRESOLVED],
  ])("checks %s regardless of the files field", (_, entry, target, modules, expected) => {
    for (const fields of [{}, { files: ["src"] }]) {
      const files = { "package.json": artifact(entry, fields, target), "README.md": readme, ...modules };
      expect(rulesOf(checkExtensionFiles(fileList(files)))).toEqual(expected);
    }
  });

  it("finds a connector access declaration and a server entry omitted from the file list", () => {
    const fields = JSON.parse(connector["package.json"]);
    const files = { ...connector, "package.json": JSON.stringify({ ...fields, cinatra: { ...fields.cinatra, serverEntry: "./src/index.ts" } }) };
    const found = (left) => rulesOf(checkExtensionFiles(fileList(files).filter(({ path }) => path !== left)));
    expect(found(undefined)).toEqual([]);
    expect(found("cinatra/config.json")).toEqual(["manifest.connector-missing-access-config"]);
    expect(found("src/index.ts")).toEqual(["manifest.server-entry-unresolved"]);
  });

  it("keeps the \"files\" answer for a package folder", () => {
    const files = { "package.json": artifact("./ui/detail.tsx"), "ui/detail.tsx": display };
    const rules = builtInRules();
    expect(checkManifest(onDisk(files), JSON.parse(files["package.json"]), rules).map((f) => f.rule).sort()).toEqual(OUT);
  });
});

describe("a file list and a folder give the manifest rules the same answers", () => {
  const variants = {
    complete: connector,
    "no access config": Object.fromEntries(Object.entries(connector).filter(([rel]) => rel !== "cinatra/config.json")),
    "no logo file": Object.fromEntries(Object.entries(connector).filter(([rel]) => rel !== "logo.svg")),
    "a logo outside the package": { ...connector, "package.json": connector["package.json"].replace("./logo.svg", "../logo.svg") },
  };
  for (const [label, files] of Object.entries(variants)) {
    it(label, () => {
      const rules = builtInRules();
      const pkg = JSON.parse(files["package.json"]);
      const read = (findings) => findings.map((f) => `${f.rule} ${f.file}`).sort();
      expect(read(checkManifestOfList(packageTree(fileList(files)), pkg, rules))).toEqual(read(checkManifest(onDisk(files), pkg, rules)));
    });
  }
});

// These cases follow the marketplace submission rule. The package check also
// requires UTF-8 text with at least one visible character. The unpacking step
// handles links, duplicate paths and paths outside the package folder.
const MISSING = "manifest.license-missing";
const LIST = "manifest.license-list";
const TOO_LONG = "manifest.license-too-long";
const UNCLEAR = "manifest.license-unclear";
const NO_TEXT = "manifest.license-file-missing";
const TOO_LARGE = "manifest.license-file-too-large";
const MIB = 1024 * 1024;

const one = (license) => ({ license });
const list = (...licenses) => ({ licenses });
const own = { LICENSE: "Terms." };
const eula = { "EULA.txt": "Terms." };
const file = (path, data = "Terms.") => ({ [path]: data });
const mark = (...head) => Uint8Array.from(head);
const U = one("UNLICENSED");
const SEE = one("SEE LICENSE IN EULA.txt");

// [what it shows, the fields of package.json, the files, the finding or null]
const LICENSE_CASES = [
  // nothing that a person can see
  ["no field", {}, own, MISSING],
  ["null", one(null), own, MISSING],
  ["null, and a list", { license: null, licenses: ["MIT"] }, {}, LIST],
  ["empty, and a list", { license: "", licenses: ["MIT"] }, {}, MISSING],
  ["number", one(5), own, MISSING],
  ["true", one(true), own, MISSING],
  ["false", one(false), own, MISSING],
  ["empty list", one([]), own, MISSING],
  ["object without a type", one({ url: "https://example.com" }), own, MISSING],
  ["object, type is a list", one({ type: ["MIT"] }), own, MISSING],
  ["tab and line break", one("\t\n"), own, MISSING],
  ["no-break and zero-width space", one("\u{A0}\u{200B}\u{FEFF}"), own, MISSING],
  ["Hangul filler", one("\u{3164}"), own, MISSING],
  ["other filler letters", one("\u{115F}\u{1160}\u{FFA0}\u{2800}"), own, MISSING],
  ["a combining mark alone", one("\u{301}"), own, MISSING],
  ["list, all entries empty", list("", null), own, MISSING],

  // every other text
  ["MIT", one("MIT"), {}, null],
  ["blanks around it", one(" MIT\n"), {}, null],
  ["object form", one({ type: "MIT", url: "x" }), {}, null],
  ["expression", one("(MIT OR(Apache-2.0)) AND ISC"), {}, null],
  ["AND, OR and WITH", one("(MIT OR ISC) AND GPL-2.0-only WITH Classpath-exception-2.0"), {}, null],
  ["Unlicense is a license", one("Unlicense"), {}, null],
  ["The Unlicense, in an expression", one("MIT OR Unlicense"), {}, null],
  ["a reference with the word in it", one("LicenseRef-Unlicensed OR MIT"), {}, null],
  ["LicenseRef alone", one("LicenseRef-Unlicensed"), {}, null],
  ["DocumentRef alone", one("DocumentRef-Unlicensed"), {}, null],
  ["external license in an expression", one("MIT OR DocumentRef-Unlicensed:LicenseRef-A"), {}, null],
  ["addition in an expression", one("MIT WITH AdditionRef-Unlicensed"), {}, null],
  ["prose", one("Freeware; see the licence on our site"), {}, null],
  ["one word of the phrase", one("See our site"), {}, null],
  ["words apart", one("See our license terms in README"), {}, null],
  ["reference between words", one("See license LicenseRef-A in README"), {}, null],
  ["punctuation between words", one("Please see license, in README"), {}, null],
  ["words that begin alike", one("See license information; UNLICENSEDX"), {}, null],
  ["a phrase cannot wrap to the start", one("In this package see license"), {}, null],
  ["not Latin", one("\u041B\u0438\u0446\u0435\u043D\u0437\u0438\u044F Acme"), {}, null],
  ["255 bytes", one("a".repeat(255)), {}, null],
  ["256 bytes", one("a".repeat(256)), {}, TOO_LONG],
  ["128 letters of two bytes", one("\u00E4".repeat(128)), {}, TOO_LONG],
  ["blanks do not count as length", one(`${" ".repeat(300)}MIT`), {}, null],

  // a list is not a declaration
  ["a list in license", one(["MIT", "ISC"]), own, LIST],
  ["a list of one in license", one(["MIT"]), own, LIST],
  ["a list in the old licenses field", list("MIT", "ISC"), own, LIST],
  ["list, second entry invisible", list("MIT", "\u{3164}"), own, LIST],
  ["list, nested list", list("MIT", ["MIT"]), own, LIST],

  // a whole value inside another text
  ["OR", one("MIT OR UNLICENSED"), own, UNCLEAR],
  ["OR and a bracket, no space", one("MIT OR(UNLICENSED)"), own, UNCLEAR],
  ["bracket around it", one("(UNLICENSED)"), own, UNCLEAR],
  ["quotes around it", one('"UNLICENSED"'), own, UNCLEAR],
  ["slash", one("MIT/UNLICENCED"), own, UNCLEAR],
  ["tab and line break as separators", one("MIT\tOR\nunlicensed"), own, UNCLEAR],
  ["no-break space as separator", one("MIT\u{A0}OR\u{A0}UNLICENSED"), own, UNCLEAR],
  ["full stop", one("UNLICENSED."), own, UNCLEAR],
  ["invisible letter inside", one("UNLI\u{200B}CENSED"), own, UNCLEAR],
  ["filler behind it", one("UNLICENSED\u{3164}"), own, UNCLEAR],
  ["file phrase behind OR", one("MIT OR SEE LICENSE IN EULA.txt"), eula, UNCLEAR],
  ["file phrase in brackets", one("(SEE LICENSE IN EULA.txt)"), eula, UNCLEAR],
  ["file phrase in prose", one("Commercial, see licence in EULA.txt"), eula, UNCLEAR],
  ["no intervening reference", one("Please see license in README"), {}, UNCLEAR],
  ["file phrase with mixed blanks in prose", one("Please see\tlicense\nin README"), {}, UNCLEAR],
  ["UNLICENSED in prose", one("This package is UNLICENSED"), own, UNCLEAR],
  ["both markers", one("UNLICENSED OR SEE LICENSE IN EULA.txt"), eula, UNCLEAR],
  ["reference beside the whole value", one("LicenseRef-A OR(UNLICENSED)"), own, UNCLEAR],

  // UNLICENSED
  ["UNLICENSED, no file", U, {}, NO_TEXT],
  ["UNLICENCED, no file", one("UNLICENCED"), {}, NO_TEXT],
  ["small letters, no file", one("unlicensed"), {}, NO_TEXT],
  ["UNLICENSED, LICENSE", U, own, null],
  ["unlicensed, LICENSE", one("unlicensed"), own, null],
  ["UNLICENCED, LICENSE", one("UNLICENCED"), own, null],
  ["zero-width space behind it", one("UNLICENSED\u{200B}"), own, null],
  ["License.TXT", U, file("License.TXT"), null],
  ["copying", U, file("copying"), null],
  ["LICENCE is no known name", U, file("LICENCE"), NO_TEXT],
  ["LICENSE in a folder", U, file("docs/LICENSE"), NO_TEXT],
  ["empty file", U, file("LICENSE", ""), NO_TEXT],
  ["filler letters only", U, file("LICENSE", "\u{3164}\n\u{2800}"), NO_TEXT],
  ["one byte 0xff", U, file("LICENSE", mark(0xff)), NO_TEXT],
  ["a binary head", U, file("LICENSE", mark(0x89, 0x50, 0x4e, 0x47)), NO_TEXT],
  ["control characters only", U, file("LICENSE", mark(0x01, 0x02, 0x7f)), NO_TEXT],
  ["UTF-8 text in another script", U, file("LICENSE", "\u{423}\u{441}\u{43B}\u{43E}\u{432}\u{438}\u{44F}"), null],
  ["one unreadable file and a good one", U, { LICENSE: mark(0xff), COPYING: "Terms." }, null],
  ["UTF-8 byte order mark only", U, file("LICENSE", mark(0xef, 0xbb, 0xbf)), NO_TEXT],
  ["UTF-16 byte order mark only", U, file("LICENSE", mark(0xff, 0xfe)), NO_TEXT],
  ["the other UTF-16 mark only", U, file("LICENSE", mark(0xfe, 0xff)), NO_TEXT],
  ["byte order mark and blanks", U, file("LICENSE", mark(0xef, 0xbb, 0xbf, 0x20, 0x09, 0x0d, 0x0a)), NO_TEXT],
  ["UTF-16 mark and blanks", U, file("LICENSE", mark(0xff, 0xfe, 0x20, 0x00, 0x0d, 0x00, 0x0a, 0x00)), NO_TEXT],
  ["byte order mark and text", U, file("LICENSE", mark(0xef, 0xbb, 0xbf, 0x54)), null],
  ["UTF-16 mark and text", U, file("LICENSE", mark(0xff, 0xfe, 0x54, 0x00)), NO_TEXT],
  ["an old encoding", U, file("LICENSE", mark(0xcb, 0xe8, 0xf6)), NO_TEXT],
  ["named file, mark only", SEE, file("EULA.txt", mark(0xef, 0xbb, 0xbf)), NO_TEXT],
  ["named file, mark and text", SEE, file("EULA.txt", mark(0xef, 0xbb, 0xbf, 0x54)), null],
  ["exactly 1 MiB", U, file("LICENSE", "T".padEnd(MIB)), null],
  ["over 1 MiB", U, file("LICENSE", "T".padEnd(MIB + 1)), TOO_LARGE],
  ["over 1 MiB, and a good one", U, { LICENSE: "T".padEnd(MIB + 1), COPYING: "Terms." }, null],

  // SEE LICENSE IN <file>
  ["named file present", SEE, eula, null],
  ["named file absent", SEE, own, NO_TEXT],
  ["lowercase file phrase", one("see license in EULA.txt"), eula, null],
  ["tab and line break between words", one("SEE\tLICENSE\nIN EULA.txt"), eula, null],
  ["other spelling, small letters", one("see licence in EULA.txt"), eula, null],
  ["tab and line break in the phrase", one("SEE\tLICENSE  IN\nEULA.txt"), eula, null],
  ["no file named", one("SEE LICENSE IN"), own, UNCLEAR],
  ['name with "and", whole', one("SEE LICENSE IN Terms and Conditions.txt"), file("Terms and Conditions.txt"), null],
  ['name with "and", only a part', one("SEE LICENSE IN Terms and Conditions.txt"), file("Terms"), NO_TEXT],
  ["text behind the name", one("SEE LICENSE IN EULA.txt OR MIT"), eula, NO_TEXT],
  ["two phrases", one("SEE LICENSE IN EULA.txt OR SEE LICENSE IN B"), eula, NO_TEXT],
  ["name with brackets", one("SEE LICENSE IN EULA (EU).txt"), file("EULA (EU).txt"), null],
  ["name in <>", one("SEE LICENSE IN <EULA.txt>"), eula, NO_TEXT],
  ["name in quotes", one('SEE LICENSE IN "./EULA.txt"'), eula, UNCLEAR],
  ["one quote only", one('SEE LICENSE IN "EULA.txt'), eula, NO_TEXT],
  ["name with an apostrophe", one("SEE LICENSE IN Acme's terms"), file("Acme's terms"), null],
  ["file called UNLICENSED", one("SEE LICENSE IN UNLICENSED"), file("UNLICENSED"), null],
  ["folder", one("SEE LICENSE IN legal/EULA.txt"), file("legal/EULA.txt"), UNCLEAR],
  ["the folder itself", one("SEE LICENSE IN legal"), file("legal/EULA.txt"), NO_TEXT],
  ["path out of the package", one("SEE LICENSE IN ../EULA.txt"), eula, UNCLEAR],
  ["path from the root", one("SEE LICENSE IN /EULA.txt"), eula, UNCLEAR],
  ["wrong case", one("SEE LICENSE IN eula.txt"), eula, NO_TEXT],
  ["web address", one("SEE LICENSE IN https://example.com"), own, UNCLEAR],
  ["named file is blank", SEE, file("EULA.txt", " \n"), NO_TEXT],
  ["named file over 1 MiB", SEE, file("EULA.txt", "a".repeat(MIB + 1)), TOO_LARGE],
  ["the name with ./", one("SEE LICENSE IN ./EULA.txt"), eula, null],
  ["twice ./", one("SEE LICENSE IN ././EULA.txt"), eula, UNCLEAR],
  ["a dot segment inside", one("SEE LICENSE IN legal/./EULA.txt"), file("legal/EULA.txt"), UNCLEAR],
  ["backslash", one("SEE LICENSE IN legal\\EULA.txt"), file("legal/EULA.txt"), UNCLEAR],
  ["only a dot", one("SEE LICENSE IN ."), own, UNCLEAR],
  ["only two dots", one("SEE LICENSE IN .."), own, UNCLEAR],
  ["package.json", one("SEE LICENSE IN package.json"), {}, NO_TEXT],
  ["package.json in a folder", one("SEE LICENSE IN docs/package.json"), file("docs/package.json"), UNCLEAR],
  [".env", one("SEE LICENSE IN .env.local"), file(".env.local"), NO_TEXT],
  ["a name of digits", one("SEE LICENSE IN 2026"), file("2026"), null],
  ["NUL bytes only", SEE, file("EULA.txt", "\0\0 \n"), NO_TEXT],
  [".env in a folder", one("SEE LICENSE IN config/.env.local"), file("config/.env.local"), UNCLEAR],
  ["Package.json", one("SEE LICENSE IN Package.json"), file("Package.json"), NO_TEXT],
  // An agent definition beside the program file of the connector is judged too.
  ["cinatra/oas.json", one("SEE LICENSE IN cinatra/oas.json"), file("cinatra/oas.json"), [UNCLEAR, "roles.extension-tool-step", "roles.program-file-in-agent"]],

  // the old field, when it holds no list
  ["the old field as one string", { licenses: "MIT" }, {}, null],
  ["the old field as one object", { licenses: { type: "UNLICENSED" } }, {}, NO_TEXT],
];

describe("the license declaration of a package", () => {
  // A sound connector with the declaration and the files of the case, so the
  // whole list holds only what the license rule says.
  const found = (fields, files) => {
    const { license: _license, ...rest } = JSON.parse(connector["package.json"]);
    const all = { ...connector, "package.json": JSON.stringify({ ...rest, ...fields }), ...files };
    return checkExtensionFiles(Object.entries(all).map(([path, data]) => ({ path, bytes: typeof data === "string" ? bytes(data) : data }))).findings;
  };

  it.each(LICENSE_CASES)("%s", (_label, fields, files, expected) => {
    expect(found(fields, files).map((f) => f.rule)).toEqual(expected === null ? [] : [expected].flat());
  });

  it("keeps the missing file detail on one line", () => {
    const [finding] = found(one("SEE LICENSE\nIN missing.txt"), {});
    expect(finding.rule).toBe(NO_TEXT);
    expect(finding.detail).toContain("SEE LICENSE\\u{000a}IN missing.txt");
    expect(finding.detail).not.toMatch(/[\r\n]/);
  });

  it("says how to write a list as one text", () => {
    expect(found(one(["MIT", "ISC"]), {})[0].detail).toContain('"MIT OR ISC"');
  });

  it("says what a name with a folder lacks", () => {
    expect(found(one("SEE LICENSE IN docs/LICENSE"), file("docs/LICENSE"))[0].detail).toContain("not a name with a folder");
    expect(readLicenseMarker("SEE LICENSE IN ")).toEqual({ kind: "unclear", why: "no-file" });
    expect(readLicenseMarker("SEE LICENSE IN terms OR conditions AND notes.txt")).toEqual({ kind: "see-file", file: "terms OR conditions AND notes.txt" });
  });

  it("reads only the files needed by the license declaration", () => {
    const others = ["README.md", "EULA.txt"];
    const paths = [...others, "LICENSE"];
    function reads(pkg, files) {
      const read = [];
      licenseDeclarationFindings(pkg, files, (path) => {
        read.push(path);
        return Buffer.from("Terms.");
      });
      return read;
    }
    expect(reads(U, others)).toEqual([]);
    expect(reads(U, paths)).toEqual(["LICENSE"]);
    expect(reads(SEE, paths)).toEqual(["EULA.txt"]);
    expect(reads(one("MIT"), paths)).toEqual([]);
  });
});

// The rules read the files of a foreign package, so a long hostile text has to
// end quickly. Each text here made an expression go back over it again and again.
describe("a long hostile input ends quickly", () => {
  const LONG = 100_000;
  const quickly = (run) => {
    const start = process.hrtime.bigint();
    const result = run();
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(2000);
    return result;
  };
  const slashes = `src${"/".repeat(LONG)}x`;

  it.each([
    ["a heading of blanks", `# a${" ".repeat(LONG)}b`],
    ["a bullet of blanks", `-${" ".repeat(LONG)}a\u{2028}b`],
    ["tags that never close", "<a ".repeat(LONG)],
    ["many sections", "## a\n".repeat(LONG)],
  ])("in a README: %s", (_, text) => {
    quickly(() => readmeContractProblems(text));
  });

  it("in the \"files\" field", () => {
    expect(quickly(() => isInScope("src/a.ts", [slashes]))).toBe(false);
    const manifest = { name: "@example-org/made-up-agent", files: [slashes], cinatra: { kind: "agent" } };
    quickly(() => agentFilesShippedFromTree(manifest, ["package.json", "src/a.ts"], () => "{}"));
  });
});

// The scans give the answers that the expressions before them gave.
describe("the headings, bullets and tags of a README", () => {
  it.each([
    ["# Title", { type: "heading", level: 1, text: "Title" }],
    ["## Title ##", { type: "heading", level: 2, text: "Title" }],
    ["## Title##", { type: "heading", level: 2, text: "Title" }],
    ["## a # b", { type: "heading", level: 2, text: "a # b" }],
    ["# #", { type: "heading", level: 1, text: "#" }],
    ["# ###", { type: "heading", level: 1, text: "#" }],
    ["###### six", { type: "heading", level: 6, text: "six" }],
    ["####### seven", { type: "para", text: "####### seven" }],
    ["#no blank", { type: "para", text: "#no blank" }],
    ["##", { type: "para", text: "##" }],
    ["- one", { type: "bullet", text: "one" }],
    ["*\t two", { type: "bullet", text: "two" }],
    ["+ three", { type: "bullet", text: "three" }],
    ["-none", { type: "para", text: "-none" }],
    ["-", { type: "para", text: "-" }],
    ["- a\u{2028}b", { type: "para", text: "- a\u{2028}b" }],
  ])("reads %j", (line, block) => {
    expect(readmeBlocks(line)).toEqual([block]);
  });

  it.each([
    ["<br>", ["<br>"]],
    ["<br/> and <img src='a'>", ["<br/>", "<img src='a'>"]],
    ["<a\nhref='x'>text</a>", ["<a\nhref='x'>"]],
    ["<a <b> c>", ["<a <b>"]],
    ["<a<b> <c-1 /> < d> <1> <e", ["<b>", "<c-1 />"]],
    ["<a href=1 and <b never", []],
  ])("finds the tags of %j", (text, tags) => {
    const found = readmeContractProblems(readme.replace("This package", `${text} This package`));
    expect(found).toEqual(tags.length === 0 ? [] : [`it has raw HTML outside code: ${tags.slice(0, 3).join(", ")}`]);
  });
});
