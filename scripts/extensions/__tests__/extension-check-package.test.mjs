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
import { agentFilesShippedFromTree, builtInRules, checkExtensionFiles, checkManifest as checkManifestOfList, checkMoreRoleRules, FILE_LIST_LIMITS, fileListFindings, isInScope, licenseDeclarationFindings, packageTree, readmeBlocks, readmeContractProblems, ScannerError } from "../../../packages/extensions/check/src/index.mjs";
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
    cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2", serverEntry: "./src/index.ts", logo: "./logo.svg" },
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
  // `node:crypto` only for the digest of the rules.
  if (rel === join("src", "version.mjs")) allowed.add("node:crypto").add("node:util/types");
  if (rel === join("src", "read-tarball.mjs")) allowed.add("tar").add("node:zlib");
  if (rel === join("src", "submission-hints.mjs")) allowed.add("marked");
  if (rel === join("src", "submission-rules.mjs")) for (const name of ["node:util/types", "@secretlint/core", "@secretlint/core/builtin"]) allowed.add(name);
  // A run is a worker thread of its own, so that the time limit ends whatever it does.
  if (rel === join("src", "run-supervisor.mjs")) allowed.add("node:worker_threads");
  if (rel === join("src", "run-worker.mjs")) allowed.add("node:worker_threads");
  if (rel === join("src", "run-supervisor.mjs")) allowed.add("node:util/types");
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
      // The reader stays apart from the rules; only a run reads a tarball and then checks it.
      if (from && rel !== join("src", "run-findings.mjs") && resolve(PACKAGE_DIR, dirname(rel), from.text) === join(PACKAGE_DIR, "src", "read-tarball.mjs")) refuse(node);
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

/** The code without the lines that only give a finding its text: such a text can mention what the package may not use. */
const withoutFindingTexts = (code) => code.replace(/^[ \t]*detail: "(?:[^"\\\n]|\\.)*",$/gm, "");

describe("the extension check package stands alone", () => {
  it("only the text of a finding mentions process.env in the code of the rules over the source files, comments aside", () => {
    expect(readdirSync(join(PACKAGE_DIR, "src"))).toContain("source-rules.mjs");
    const code = readFileSync(join(PACKAGE_DIR, "src", "source-rules.mjs"), "utf8");
    expect(code).toContain('detail: "reads process.env directly');
    expect(withoutFindingTexts(code)).not.toMatch(/^[^/*]*\bprocess\./m);
    expect(withoutFindingTexts('  detail: "a",\n  detail: process.env.A,\n')).toContain("process.env.A");
  });

  it("imports no Node module for files, processes or network and keeps the tarball reader separate", () => {
    const modules = readdirSync(PACKAGE_DIR, { recursive: true })
      .map(String)
      .filter((rel) => /\.[cm]?[jt]s$/.test(rel) && !rel.split("/").includes("node_modules"));
    expect(modules.length).toBeGreaterThanOrEqual(5);
    for (const rel of modules) {
      const code = withoutFindingTexts(readFileSync(join(PACKAGE_DIR, rel), "utf8"));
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
    ['export * from "./read-tarball.mjs";'],
    ['import "tar";'],
    ['import "node:zlib";'],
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

  it("pins the parsers and the detector to the exact versions core installs", () => {
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies });
    expect(names.sort()).toEqual(["@secretlint/core", "marked", "tar", "typescript"]);
    for (const name of names) {
      const installed = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", name, "package.json"), "utf8")).version;
      expect(manifest.dependencies[name]).toBe(installed);
    }
  });

  it("writes in the values of the SDK sources", () => {
    const live = loadLiveRules(REPO_ROOT);
    expect(live.ok).toBe(true);
    const written = builtInRules();
    for (const [name, value] of Object.entries(written)) expect(value, name).toEqual(live[name]);
    const rules = readFileSync(join(PACKAGE_DIR, "src", "conformance-rules.mjs"), "utf8");
    for (const [, name] of rules.matchAll(/\brules\??\.([A-Za-z]+)/g)) {
      // A record of the application, which the caller gives; without it the rule takes none.
      if (name === "hiddenInputsFilledByCallers") continue;
      expect(Object.keys(written), name).toContain(name);
    }
  });
});

describe("the built-in provider id pattern", () => {
  const found = (provider) => {
    const pkg = JSON.parse(connector["package.json"]);
    pkg.cinatra.llmProvider = {
      provider,
      abiVersion: 2,
      defaultCapable: false,
      wizardEligible: false,
      capabilities: { function_tools: false, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "example", allowed: ["example"] },
    };
    return checkExtensionFiles(fileList({ ...connector, "package.json": JSON.stringify(pkg) })).findings;
  };

  it("accepts a made-up provider without options", () => {
    expect(found("made-up-provider")).toEqual([]);
  });

  it("refuses a malformed provider id and a number", () => {
    for (const provider of ["made_up", 7]) {
      const findings = found(provider);
      expect(findings.map((f) => f.rule)).toEqual(["manifest.llm-provider-provider"]);
      expect(findings[0].detail).toContain("lowercase");
    }
  });
});

describe("license declarations", () => {
  const pkg = JSON.parse(connector["package.json"]);
  delete pkg.license;
  const files = (fields, extra = {}) => fileList({ ...connector, ...extra, "package.json": JSON.stringify({ ...pkg, ...fields }) });
  const missing = ["manifest.license-missing"];
  const list = ["manifest.license-list"];
  const noFile = ["manifest.license-file-missing"];

  it.each([
    [{}, {}, missing],
    [{ license: " \t", licenses: "MIT" }, {}, missing],
    [{ license: null, licenses: { type: " MIT " } }, {}, []],
    [{ license: [] }, {}, missing],
    [{ licenses: [null, " ", { type: 1 }, { type: "\n" }] }, {}, missing],
    [{ licenses: ["", { type: "ISC" }] }, {}, list],
    [{ license: ["MIT", "ISC"] }, {}, list],
    [{ license: "A free name", licenses: [] }, {}, []],
    [{ license: "MIT OR UNLICENSED" }, {}, []],
    [{ license: "SEE LICENSE INSIDE" }, {}, []],
    [{ license: "SEE LICENSE IN " }, {}, noFile],
    [{ license: "SEE LICENSE IN terms" }, { Terms: "ok" }, ["manifest.file-name-case", ...noFile]],
    [{ license: "SEE LICENSE IN dir/terms" }, { "dir/terms": "ok" }, noFile],
    [{ license: "SEE LICENSE IN terms" }, { terms: " \n" }, noFile],
    [{ license: { type: " See\tLicence  IN\n./My Terms " } }, { "My Terms": "ok" }, []],
    [{ license: "SEE LICENSE IN package.json" }, {}, noFile],
    [{ license: "SEE LICENSE IN Manifest.JSON" }, { "Manifest.JSON": "ok" }, noFile],
    [{ license: "SEE LICENSE IN agent.json" }, { "agent.json": "ok" }, noFile],
    [{ license: "SEE LICENSE IN .ENV.local" }, { ".ENV.local": "ok" }, noFile],
    [{ license: "UNLICENSED" }, { "dir/LICENSE": "ok", "LICENSE.md": " " }, noFile],
    [{ license: " Unlicenced " }, { "License.MD": "ok" }, []],
    [{ license: "unlicensed" }, { "license.txt": "ok" }, []],
    [{ license: "UNLICENSED" }, { COPYING: "ok" }, []],
  ])("checks %j with %j", (fields, extra, expected) => {
    expect(rulesOf(checkExtensionFiles(files(fields, extra)))).toEqual(expected);
  });

  it.each([
    ["Buffer", (text) => Buffer.from(text)],
    ["Uint8Array", bytes],
    ["ArrayBuffer", (text) => bytes(text).buffer],
  ])("reads LICENSE as %s", (_, encode) => {
    const check = (text) => rulesOf(checkExtensionFiles([...files({ license: "UNLICENSED" }), { path: "LICENSE", bytes: encode(text) }]));
    expect(check("terms")).toEqual([]);
    expect(check("")).toEqual(noFile);
  });

  it("reads only candidate files", () => {
    const paths = [".env", "package.json", "dir/LICENSE", "terms", "LICENSE"];
    const reads = [];
    const readBytes = (path) => {
      reads.push(path);
      return Buffer.from("terms");
    };
    const found = ["MIT", "SEE LICENSE IN .env", "SEE LICENSE IN package.json", "SEE LICENSE IN terms", "UNLICENSED"].map((license) =>
      licenseDeclarationFindings({ license }, paths, readBytes).map((finding) => finding.rule));
    expect(reads).toEqual(["terms", "LICENSE"]);
    expect(found).toEqual([[], ["manifest.license-file-missing"], ["manifest.license-file-missing"], [], []]);
  });

  it.each([
    ["Buffer", (text) => Buffer.from(text)],
    ["Uint8Array", (text) => new TextEncoder().encode(text)],
    ["ArrayBuffer", (text) => new TextEncoder().encode(text).buffer],
  ])("reads the license file of an agent through the one reader, as %s", (_, encode) => {
    // The fields, the file they lead to, a content that answers them, and the finding for a blank one.
    for (const [fields, file, content, rule] of [
      [{ license: "UNLICENSED" }, "LICENSE", "terms", "manifest.license-file-missing"],
      [{ license: "SEE LICENSE IN terms.txt" }, "terms.txt", "terms", "manifest.license-file-missing"],
      [{ licenses: "MIT" }, "LICENSE", "SPDX-License-Identifier: MIT\n", "manifest.license-missing"],
    ]) {
      for (const [text, expected] of [[content, []], [" \n", [rule]]]) {
        const asked = new Set();
        const readBytes = (path) => {
          asked.add(path);
          return encode(text);
        };
        let found;
        const call = () => (found = licenseDeclarationFindings({ ...fields, cinatra: { kind: "agent" } }, ["package.json", file], readBytes));
        expect(call).not.toThrow();
        expect([...asked]).toEqual([file]);
        expect(found.map((finding) => finding.rule)).toEqual(expected);
      }
    }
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

  // red-first-pin: checks cinatra when it is missing with and without an accepted kind
  const missing = ["manifest.missing"];
  const unknown = ["manifest.kind-missing-or-unknown"];
  const bare = ["manifest.connector-missing-access-config", "manifest.connector-start-file-missing"];
  it.each([
    ["missing", undefined, missing, missing],
    ["null", null, missing, missing],
    ["a list", [], [...unknown, ...missing], missing],
    ["text", "connector", missing, missing],
    ["a number", 7, missing, missing],
    ["an object without a kind", { sdkAbiRange: "^2" }, unknown, bare],
    ["an object with the wrong kind", { sdkAbiRange: "^2", kind: "skill" }, ["manifest.skill-not-in-package"], bare],
  ])("checks cinatra when it is %s with and without an accepted kind", (_, cinatra, original, accepted) => {
    const files = fileList({ "package.json": JSON.stringify({ name: "@example-org/x", version: "0.1.0", license: "MIT", cinatra }), "README.md": readme });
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
    ["a dotted module", "./ui/detail.v2", "./ui/detail.v2.tsx", { "ui/detail.v2.tsx": display }, []],
    ["a built extension the generator cannot resolve", "./ui/detail.js", "./ui/detail.tsx", { "ui/detail.tsx": display }, ["manifest.artifact-ui-entry-not-exported"]],
    ["an index with a file target", "./ui/detail", "./ui/detail/index.tsx", { "ui/detail/index.tsx": display }, []],
    ["an index with a folder target", "./ui/detail", "./ui/detail", { "ui/detail/index.tsx": display }, []],
    ["a dotted folder with an index", "./ui/detail.v2", "./ui/detail.v2", { "ui/detail.v2/index.tsx": display }, []],
    ["a dotted name with only a file the generator does not try", "./ui/detail.v2", "./ui/detail.v2.jsx", { "ui/detail.v2.jsx": display }, UNRESOLVED],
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

  // cinatra#8725: npm publishes every file of a package without `files`, and none of `ui/` with `files: ["src"]`.
  it("asks npm's list for a package folder", () => {
    const rules = builtInRules();
    const found = (fields) => {
      const files = { "package.json": artifact("./ui/detail.tsx", fields), "ui/detail.tsx": display };
      return checkManifest(onDisk(files), JSON.parse(files["package.json"]), rules).map((f) => f.rule).sort();
    };
    expect(found({})).toEqual([]);
    expect(found({ files: ["src"] })).toEqual(OUT);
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

const missingLogo = { ...connector };
delete missingLogo["logo.svg"];

it("reads file bytes only when a rule reads the file", () => {
  let reads = 0;
  const tree = packageTree([{
    path: "cinatra/oas.json",
    get bytes() {
      reads++;
      return bytes("{}");
    },
  }]);

  expect(tree.isFile("cinatra/oas.json")).toBe(true);
  expect(tree.packedFiles().files).toEqual(["cinatra/oas.json"]);
  expect(reads).toBe(0);
  expect(tree.readText("cinatra/oas.json")).toBe("{}");
  expect(reads).toBe(1);
});

describe("the limits of a file list", () => {
  const rules = (entries) => fileListFindings(entries).map((f) => f.rule);
  const MIB = 1024 * 1024;

  it("passes a list at the limits", () => {
    expect(FILE_LIST_LIMITS).toEqual({ entries: 20_000, fileBytes: 64 * MIB, totalBytes: 128 * MIB });
    expect(rules(Array.from({ length: 20_000 }, (_, i) => ({ path: `f${i}`, size: 0 })))).toEqual([]);
    expect(rules([{ path: "a", size: 64 * MIB }, { path: "b", size: 64 * MIB }])).toEqual([]);
  });

  it("reports each limit that a list is beyond", () => {
    expect(rules(Array.from({ length: 20_001 }, (_, i) => ({ path: `f${i}`, size: 0 })))).toEqual(["files.too-many-entries"]);
    expect(rules([{ path: "a", size: 64 * MIB + 1 }])).toEqual(["files.file-too-large"]);
    expect(rules([{ path: "a", size: 64 * MIB }, { path: "b", size: 64 * MIB }, { path: "c", size: 1 }])).toEqual(["files.total-too-large"]);
  });

  it.each([
    ["a", true],
    ["a..b/c", true],
    [".env", true],
    ["C:/outside.txt", false],
    ["c:outside.txt", false],
    ["", false],
    ["a\0b", false],
    ["/a", false],
    ["a/", false],
    ["a//b", false],
    ["./a", false],
    ["../a", false],
    ["a/../b", false],
    ["a\\b", false],
    ["a\nb", false],
    ["a\u007f", false],
  ])("checks whether %j is a plain path", (path, plain) => {
    expect(rules([{ path, size: 0 }])).toEqual(plain ? [] : ["files.unsafe-path"]);
  });

  it("reads the bytes of every file once, and judges that copy", () => {
    const reads = new Map();
    const once = fileList(missingLogo).map(({ path, bytes: data }) => ({
      path,
      get bytes() {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        if (reads.get(path) > 1) throw new Error(`${path} was read again`);
        return data;
      },
    }));
    expect(rulesOf(checkExtensionFiles(once))).toEqual(["manifest.logo-unresolved"]);
    expect([...reads.values()]).toEqual(once.map(() => 1));
  });

  it.each([
    ["an ArrayBuffer", (data) => data.buffer],
    ["a view over a shared buffer", (data) => { const view = new Uint8Array(new SharedArrayBuffer(data.length)); view.set(data); return view; }],
  ])("judges its own copy of %s, so a later getter cannot change an earlier file", (_, give) => {
    const files = fileList(missingLogo);
    const first = files.find((file) => file.path === "package.json");
    const own = Uint8Array.from(first.bytes);
    const given = give(own);
    const original = given instanceof ArrayBuffer ? own : given;
    const changing = { path: "notes.txt", get bytes() { original.fill(0x7b); return bytes("x"); } };
    const rest = files.filter((file) => file !== first);
    const result = checkExtensionFiles([{ path: "package.json", bytes: given }, ...rest, changing]);
    expect(original.at(-1)).toBe(0x7b);
    expect(rulesOf(result)).toEqual(["manifest.logo-unresolved"]);
  });

  it("takes the size from the bytes, not from a stated size", () => {
    const large = { path: "large.bin", size: 0, bytes: new Uint8Array(FILE_LIST_LIMITS.fileBytes + 1) };
    expect(rulesOf(checkExtensionFiles([...fileList(connector), large]))).toEqual(["files.file-too-large"]);
  });

  it.each(["cinatra/flow.json", "cinatra/config.json", "notes.txt"])("throws where the bytes of %s cannot be read, whatever size is stated", (path) => {
    const files = fileList(connector).filter((file) => file.path !== path);
    const unreadable = { path, size: 2, get bytes() { throw new Error("made-up read failure"); } };
    expect(() => checkExtensionFiles([...files, unreadable])).toThrow("made-up read failure");
  });

  it.each(["../out.ts", "/etc/out.ts", "src\\out.ts", "C:/out.ts"])("is the whole result of the entry for %j, and no other rule runs", (path) => {
    expect(rulesOf(checkExtensionFiles(fileList(missingLogo)))).toEqual(["manifest.logo-unresolved"]);
    const answer = checkExtensionFiles(fileList({ ...missingLogo, [path]: "" }));
    expect(rulesOf(answer)).toEqual(["files.unsafe-path"]);
    expect(answer.endedEarly).toBe(true);
    expect(checkExtensionFiles(fileList(missingLogo))).not.toHaveProperty("endedEarly");
  });
});

// The install road gives the rules a list whose bytes are read from the disk when
// a rule reads them, so a rule must not take a failed read for a judged file.
describe("a rule that reads a JSON file passes a failed read on", () => {
  const failWith = (code) => () => { throw Object.assign(new Error("made-up read failure"), { code }); };
  // ENOENT and EISDIR: a listed file that is gone, or became a folder, after the listing.
  const codes = ["EACCES", "ENOENT", "EISDIR"];
  const agent = {
    ...connector,
    "package.json": JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", sdkAbiRange: "^2" } }),
    "cinatra/oas.json": "{}",
  };
  const unpublished = { ...agent, "package.json": JSON.stringify({ ...JSON.parse(agent["package.json"]), files: ["logo.svg"] }) };

  it.each([
    ["the access declaration of a connector", connector, "cinatra/config.json"],
    ["the agent definition", agent, "cinatra/oas.json"],
    ["the configuration of an agent", agent, "cinatra/config.json"],
    ["a configuration the package does not publish", unpublished, "cinatra/config.json"],
    ["the agent definition a connector must not declare from", connector, "cinatra/oas.json"],
  ])("for %s", (_, files, path) => {
    const pkg = JSON.parse(files["package.json"]);
    for (const code of codes) {
      const tree = packageTree([
        ...fileList(files).filter((file) => file.path !== path),
        { path, get bytes() { return failWith(code)(); } },
      ]);
      // A list of files ships every file; one case asks about a package that publishes less.
      const published = pkg.files.join() === "logo.svg" ? { ...tree, shipsEveryFile: false, packedFiles: () => ({ files: ["package.json", "logo.svg"] }) } : tree;
      expect(() => checkManifestOfList(published, pkg, builtInRules()), code).toThrow("made-up read failure");
    }
  });

  it("for a flow file", () => {
    for (const code of codes) {
      expect(() => checkMoreRoleRules({ cinatra: { kind: "agent" } }, ["cinatra/flow.json"], failWith(code)), code).toThrow("made-up read failure");
    }
  });

  it.each([
    ["the access declaration", connector, "cinatra/config.json", ["manifest.connector-access-config-invalid-json"]],
    ["the agent definition", agent, "cinatra/oas.json", ["manifest.agent-oas-unpublished"]],
    ["the agent definition a connector must not declare from", missingLogo, "cinatra/oas.json", ["manifest.logo-unresolved"]],
  ])("still answers a folder in place of %s", (_, files, path, expected) => {
    const list = fileList(files).filter((file) => file.path !== path);
    const tree = packageTree([...list, { path: `${path}/a`, bytes: bytes("x") }]);
    const found = checkManifestOfList(tree, JSON.parse(files["package.json"]), builtInRules());
    expect(found.map((finding) => finding.rule)).toEqual(expected);
  });
});
