// cinatra#7012: the rules over a package's source text live in the check package. These cases state
// their findings in full; what the gate makes of them stands in conformance-gate.test.mjs.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const RULES_FILE = "packages/extensions/check/src/source-rules.mjs";
// Loaded inside the tests, so that this file also loads in a tree where the rules have not moved.
const moved = () => {
  expect(existsSync(join(repoRoot, RULES_FILE)), `${RULES_FILE} is there`).toBe(true);
  return import("../../../packages/extensions/check/src/source-rules.mjs");
};

const RULES = {
  sdkExtensionsExports: [".", "./runtime"],
  sdkUiExports: ["."],
  hostDesignPrimitivesModule: "@cinatra-ai/design-primitives",
  hostDashboardCompositionModule: "@cinatra-ai/dashboards/composition",
  hostPortNames: new Set(["logger", "settings"]),
};
const pkg = { name: "@cinatra-ai/plum", exports: { "./register": "./src/register.ts" }, cinatra: { serverEntry: "./register" } };
const reader = (files) => (rel) => files[rel];
const tree = (files) => ({ isFile: (rel) => Object.hasOwn(files, rel) });

it("the suite gate reads the names of these rules in the checkout", () => {
  const { names, reason } = readSharedRules({ repoRoot, sha: "HEAD" });
  for (const rule of [
    "imports.core-internal", "imports.deep-dist", "imports.undeclared-sdk-subpath", "imports.non-sdk-first-party",
    "ctx-ports.undocumented-access", "fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access",
  ]) {
    expect(names, reason).toContain(rule);
  }
});

const FIRST_PARTY = 'the only first-party package(s) an extension may depend on are @cinatra-ai/sdk-extensions and @cinatra-ai/sdk-ui (and the host-served modules "@cinatra-ai/design-primitives" and "@cinatra-ai/dashboards/composition", exactly).';
it.each([
  ["a path of core", 'import { a, type B } from "@/lib/a";', "imports.core-internal", 'imports core-internal path "@/lib/a" — extensions may only reach the host through register(ctx) ports.'],
  ["a path of core for its effect", 'import "@/lib/a";', "imports.core-internal", 'imports core-internal path "@/lib/a" — extensions may only reach the host through register(ctx) ports.'],
  ["a built file of a package", 'export * from "react/dist/a";', "imports.deep-dist", 'imports a deep "dist/" path ("react/dist/a") — only a package\'s declared subpath exports are a stable contract.'],
  ["an SDK path that is not exported", 'const a = require("@cinatra-ai/sdk-extensions/other");', "imports.undeclared-sdk-subpath", 'imports "@cinatra-ai/sdk-extensions/other" — not one of @cinatra-ai/sdk-extensions\'s declared exports (., ./runtime).'],
  ["an SDK UI path that is not exported", 'import * as a from "@cinatra-ai/sdk-ui/other";', "imports.undeclared-sdk-subpath", 'imports "@cinatra-ai/sdk-ui/other" — not one of @cinatra-ai/sdk-ui\'s declared exports (.).'],
  ["another package of the vendor", 'const a = await import("@cinatra-ai/pear");', "imports.non-sdk-first-party", `imports "@cinatra-ai/pear" — ${FIRST_PARTY}`],
  ["a path of a module the host serves", 'import a from "@cinatra-ai/design-primitives/a";', "imports.non-sdk-first-party", `imports "@cinatra-ai/design-primitives/a" — ${FIRST_PARTY}`],
])("an import is a finding: %s", async (_, code, rule, detail) => {
  const { importFindings } = await moved();
  expect(importFindings(pkg, ["src/a.ts"], reader({ "src/a.ts": code }), RULES)).toEqual([{ rule, file: "src/a.ts", detail }]);
});

it("an import the package may make is none, and each file is read for itself", async () => {
  const { importFindings } = await moved();
  const allowed = [
    "./a", "../dist/a", "/a", "node:fs", "react", "@cinatra-ai/plum", "@cinatra-ai/plum/a", "@cinatra-ai/sdk-extensions", "@cinatra-ai/sdk-extensions/runtime",
    "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives", "@cinatra-ai/dashboards/composition",
  ].map((name) => `import a from "${name}";`).join("\n");
  const files = { "src/a.ts": allowed, "src/b.ts": 'import a from "@/b";', "src/c.ts": 'import a from "@/c";', "src/d.ts": 'import a from "@/d";' };
  expect(importFindings(pkg, ["src/a.ts", "src/c.ts", "src/b.ts"], reader(files), RULES).map((f) => f.file)).toEqual(["src/c.ts", "src/b.ts"]);
});

const portFinding = (file, name) => ({
  rule: "ctx-ports.undocumented-access", file,
  detail: `ctx.${name} is not one of the documented host ports (logger, settings) — register(ctx) may only use documented ports.`,
});
it("a port that is not documented is one finding per file, in the start file and what it exports from beside it", async () => {
  const { contextPortFindings } = await moved();
  const files = {
    "src/register.ts": 'export { bootstrap } from "./boot.js";\nexport * from "../lib/end";\nctx.logger.a; ctx.abiVersion; ctx.packageName; ctx.seed; ctx.seed;',
    "src/boot.ts": "ctx.seed; ctx.settings;", "lib/end/index.ts": "ctx.leaf;", "src/other.ts": "ctx.other;",
  };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([
    portFinding("src/register.ts", "seed"), portFinding("src/boot.ts", "seed"), portFinding("lib/end/index.ts", "leaf"),
  ]);
});

const at = (exports, serverEntry = "./register") => ({ ...pkg, exports, cinatra: { serverEntry } });
it.each([
  ["a built name for a source file", at({ "./register": "./src/register.js" }), "src/register.ts"],
  ["the default of the conditions", at({ "./register": { types: "./src/a.d.ts", default: "./src/register.ts" } }), "src/register.ts"],
  ["the first text of the conditions", at({ "./register": { node: {}, import: "./src/register.ts", require: "./src/a.ts" } }), "src/register.ts"],
  ["a path without exports", at(undefined, "./src/register"), "src/register.ts"],
  ["a path beside exports of another name", at({ ".": "./src/a.ts" }, "src/register"), "src/register.ts"],
  ["the index file of a folder", at(undefined, "./src/start"), "src/start/index.mjs"],
  ["a file that is not there", at({ "./register": "./src/none.ts" }), null],
  ["no start file", { ...pkg, cinatra: {} }, null],
  ["a package without a block", { name: "@cinatra-ai/plum" }, null],
])("the start file is found: %s", async (_, manifest, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": "ctx.seed;", "src/start/index.mjs": "ctx.seed;", "src/a.ts": "ctx.other;", "src/a.d.ts": "ctx.other;" };
  expect(contextPortFindings(tree(files), manifest, reader(files), RULES)).toEqual(file ? [portFinding(file, "seed")] : []);
});

it("the file system and process.env are a finding each, but for the files the caller names", async () => {
  const { fsAndEnvFindings } = await moved();
  const both = 'import { readFileSync } from "node:fs";\nprocess.env.A;';
  const files = {
    "src/a.ts": both, "src/b.ts": both, "src/c.ts": both, "src/d.ts": 'await import("fs/promises");', "src/e.ts": "require('fs');",
    "src/f.ts": 'import a from "fs-extra"; process.environment; import b from "node:path";',
  };
  const fsAt = (file) => ({ rule: "fs-ban.direct-filesystem-access", file, detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).' });
  const envAt = (file) => ({ rule: "env-ban.direct-process-env-access", file, detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982)." });
  const allowed = { fs: new Set(["@cinatra-ai/plum:src/b.ts", "@cinatra-ai/pear:src/a.ts"]), env: new Set(["@cinatra-ai/plum:src/c.ts"]) };
  expect(fsAndEnvFindings(pkg, Object.keys(files), reader(files), allowed)).toEqual([
    fsAt("src/a.ts"), envAt("src/a.ts"), envAt("src/b.ts"), fsAt("src/c.ts"), fsAt("src/d.ts"), fsAt("src/e.ts"),
  ]);
});

it("the gate hands its two lists of files on, each for its own rule, and takes comments out first", () => {
  const dir = mkdtempSync(join(tmpdir(), "moved-source-rules-"));
  const run = (name, files) => {
    const manifest = { name, version: "0.0.1", files: ["src"], exports: { "./register": "./src/register.ts" }, cinatra: { kind: "connector", serverEntry: "./register" } };
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(manifest), ...files })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
    return blocking.filter((f) => /^(?:imports\.(?!host)|ctx-ports|fs-ban|env-ban)/.test(f.rule)).map((f) => `${f.rule} ${f.file}`).sort();
  };
  const both = 'import { readFileSync } from "node:fs";\nexport const a = process.env.A;\n';
  const commented = '// import a from "@/a"; ctx.seed; process.env.A; import b from "node:fs";\nexport const register = () => {};\n';
  try {
    expect(run("@cinatra-ai/gemini-connector", { "src/index.ts": both, "src/register.ts": commented })).toEqual(["env-ban.direct-process-env-access src/index.ts"]);
    rmSync(join(dir, "src"), { recursive: true });
    expect(run("@cinatra-ai/nango-connector", { "src/nango.ts": both, "src/register.ts": 'import "@/a";\nexport const register = (ctx) => ctx.seed;\n' })).toEqual([
      "ctx-ports.undocumented-access src/register.ts", "fs-ban.direct-filesystem-access src/nango.ts", "imports.core-internal src/register.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The grid of the ordinary forms (extension-coupling-gates.md, "The rules over the source text of
// a package"): each form goes to every rule it concerns, and once with a name that is no finding.
// ---------------------------------------------------------------------------

// These cases pass before the change too:
// red-first-pin: a module is named by type A = import("M").A;
// red-first-pin: a module is named by type A = typeof import("M");
// red-first-pin: the start file with export { type A, a } from "./boot";: the other file is read for ports: true
// red-first-pin: the start file with export type { A } from "./boot";: the other file is read for ports: false
// red-first-pin: the start file with export type * from "./boot";: the other file is read for ports: false
// red-first-pin: the start file with export type * as boot from "./boot";: the other file is read for ports: false
// red-first-pin: the start file with export { a } from "./data.json";: the other file is read for ports: false
// red-first-pin: the start file with export * from "react";: the other file is read for ports: false
// red-first-pin: a member is taken by "class A { a() { this.#O.N; } }"
// red-first-pin: a built start file is read with the file beside it
// red-first-pin: the file a start file exports from is found: a name with a dot and the ending of the built file
// red-first-pin: the file a start file exports from is found: the ending of the source file
// red-first-pin: the file a start file exports from is found: the index file, past a file that is no code
// red-first-pin: the file a start file exports from is found: the plain source of a built plain file
// red-first-pin: the start file by the order of the loader: default before require
// red-first-pin: a file that is one long chain is read to its end
// red-first-pin: the gate reads the source files that npm publishes: no list: the folders src and cinatra
// red-first-pin: the gate reads the source files that npm publishes: a package npm makes no list for: the plain names

const NOTHING_ALLOWED = { fs: new Set(), env: new Set() };
const rulesOf = (findings) => findings.map((f) => f.rule);

it.each([
  'import"M";', 'import{a}from"M";', 'import*as a from"M";', 'import a from"M";', 'import type{A}from"M";', 'import "M";', "import 'M';",
  'import { a as $b } from "M";', 'import größe from "M";', 'import { "a b" as b } from "M";', 'export{a}from"M";', 'export*from"M";', 'export * as $a from "M";', 'export { "a b" as b } from "M";', 'export type{A}from"M";',
  'require ("M");', 'require("M",);', 'module.require ("M");', "require(`M`);", 'require?.("M");', 'require(<string>"M");',
  'await import ("M");', "await import(`M`);", 'await import("M", { with: { type: "json" } });', 'await import("M" as const);', 'await import(("M" satisfies string)!);', 'import a = require(`M`);',
  'type A = import("M").A;', 'type A = typeof import("M");',
])("a module is named by %s", async (form) => {
  const { fsAndEnvFindings, importFindings } = await moved();
  const found = (name) => {
    const files = { "src/a.ts": form.replace("M", () => name) };
    return [rulesOf(importFindings(pkg, ["src/a.ts"], reader(files), RULES)), rulesOf(fsAndEnvFindings(pkg, ["src/a.ts"], reader(files), NOTHING_ALLOWED))];
  };
  expect(found("@/lib/a")).toEqual([["imports.core-internal"], []]);
  expect(found("react/dist/a")).toEqual([["imports.deep-dist"], []]);
  expect(found("@cinatra-ai/pear")).toEqual([["imports.non-sdk-first-party"], []]);
  expect(found("@cinatra-ai/sdk-ui/other")).toEqual([["imports.undeclared-sdk-subpath"], []]);
  for (const name of ["fs", "node:fs", "fs/promises", "node:fs/promises"]) expect(found(name), name).toEqual([[], ["fs-ban.direct-filesystem-access"]]);
  for (const name of ["react", "node:path", "@cinatra-ai/sdk-ui", "fs-extra", "./fs"]) expect(found(name), name).toEqual([[], []]);
});

it.each([
  "O?.N;", "O!.N;", "(O).N;", "(O as Host).N;", "(<Host>O).N;", "(O satisfies Host).N;", "O .N;", "O. N;", "O\n  .N;", "O?.\n  N;", "this.O?.N;", "this.O!.N;", "class A { a() { this.#O.N; } }", "type A = typeof O . N;",
])("a member is taken by %j", async (form) => {
  const { contextPortFindings, fsAndEnvFindings } = await moved();
  const found = (owner, name) => {
    const files = { "src/register.ts": form.replace("O", () => owner).replace("N", () => name) };
    return [contextPortFindings(tree(files), pkg, reader(files), RULES), rulesOf(fsAndEnvFindings(pkg, ["src/register.ts"], reader(files), NOTHING_ALLOWED))];
  };
  expect(found("ctx", "seed")).toEqual([[portFinding("src/register.ts", "seed")], []]);
  expect(found("process", "env")).toEqual([[], ["env-ban.direct-process-env-access"]]);
  for (const [owner, name] of [["ctx", "logger"], ["ctx", "abiVersion"], ["context", "seed"], ["process", "argv"], ["processes", "env"]]) expect(found(owner, name), `${owner}.${name}`).toEqual([[], []]);
});

it.each([
  ['export*from"./boot";', true], ['export{a}from"./boot";', true], ['export * as boot from "./boot";', true], ['export { type A, a } from "./boot";', true], ['export { "a b" as b }from"./boot";', true],
  ['export { type A, type B } from "./boot";', false], ['export type { A } from "./boot";', false], ['export type * from "./boot";', false], ['export type * as boot from "./boot";', false], ['export {} from "./boot";', false],
  ['export * from "./dist/boot";', false], ['export * from "../build/boot.js";', false], ['export { a } from "./data.json";', false], ['export * from "react";', false],
])("the start file with %s: the other file is read for ports: %s", async (code, read) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": code, "src/boot.ts": "ctx.seed;", "src/dist/boot.js": "ctx.seed;", "build/boot.js": "ctx.seed;", "src/data.json": '{ "a": "ctx.seed" }' };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual(read ? [portFinding("src/boot.ts", "seed")] : []);
});

it("a file beside the start file with the name of a folder that is not entered is read, and the folder is not", async () => {
  const { contextPortFindings } = await moved();
  const found = (files) => contextPortFindings(tree(files), pkg, reader(files), RULES);
  const start = { "src/register.ts": 'export*from"./build"; export*from"./dist";' };
  expect(found({ ...start, "src/build.ts": "ctx.seed;", "src/dist/index.ts": "ctx.leaf;" })).toEqual([portFinding("src/build.ts", "seed")]);
});

it("a built start file is read with the file beside it", async () => {
  const { contextPortFindings } = await moved();
  const files = { "dist/register.js": 'export * from "./boot.js";', "dist/boot.js": "ctx.seed;" };
  expect(contextPortFindings(tree(files), at({ "./register": "./dist/register.js" }), reader(files), RULES)).toEqual([portFinding("dist/boot.js", "seed")]);
});

it.each([
  ["a name with a dot in it", "./boot.service", "src/boot.service.ts"],
  ["a name with a dot and the ending of the built file", "./boot.service.js", "src/boot.service.ts"],
  ["the file of that name before a source file beside it", "./end.js", "src/end.js"],
  ["the ending of the source file", "./leaf.ts", "src/leaf.ts"],
  ["the file of that ending before one of another ending", "./start.cjs", "src/start.cjs"],
  ["the module source of a built module", "./port.mjs", "src/port.mts"],
  ["the CommonJS source of a built CommonJS file", "./port.cjs", "src/port.cts"],
  ["the plain source of a built plain file", "./port.js", "src/port.ts"],
  ["the index file, past a file that is no code", "./look", "src/look/index.ts"],
  ["a query behind the name", "./start.mjs?v=2", "src/start.mjs"],
  ["a fragment behind the name", "./start.mjs#a", "src/start.mjs"],
  ["a query with a path in it", "./start.mjs?from=../../leaf.ts", "src/start.mjs"],
  ["a query behind a name with no ending", "./boot?v=2", "src/boot.ts"],
])("the file a start file exports from is found: %s", async (_, from, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": `export * from "${from}";` };
  for (const rel of ["src/boot.ts", "src/boot.service.ts", "src/end.js", "src/end.ts", "src/leaf.ts", "src/start.ts", "src/start.mjs", "src/start.cjs", "src/port.ts", "src/port.mts", "src/port.cts", "src/look.css", "src/look/index.ts"]) files[rel] = "ctx.seed;";
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([portFinding(file, "seed")]);
});

it.each([
  ["import before default, whatever stands first", { default: "./src/a.ts", import: "./src/register.ts" }, "src/register.ts"],
  ["default before require", { require: "./src/a.ts", default: "./src/register.ts" }, "src/register.ts"],
  ["require when it stands alone, whatever stands before it", { node: "./src/a.ts", require: "./src/register.ts" }, "src/register.ts"],
  ["none for a file that is no code", "./src/register.md", null],
])("the start file by the order of the loader: %s", async (_, target, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": "ctx.seed;", "src/a.ts": "ctx.other;", "src/register.md": "# ctx.other" };
  expect(contextPortFindings(tree(files), at({ "./register": target }), reader(files), RULES)).toEqual(file ? [portFinding(file, "seed")] : []);
});

it.each([
  ["a text in quotes", (code) => `export const a = ${JSON.stringify(code)};`],
  ["a template", (code) => `export const a = \`${code}\`;`],
  ["a comment", (code) => `/* ${code} */ export const a = 1; // ${code}`],
  ["a text between tags", (code) => `export const A = () => <p>${code.replace(/[{}]/g, "")}</p>;`],
])("code that is only shown is no finding of any of the seven rules: %s", async (_, shown) => {
  const { contextPortFindings, fsAndEnvFindings, importFindings } = await moved();
  const file = "src/register.tsx";
  const found = (text) => {
    const files = { [file]: text, "src/boot.ts": "ctx.seed;" };
    const read = reader(files);
    return rulesOf([...importFindings(pkg, [file], read, RULES), ...fsAndEnvFindings(pkg, [file], read, NOTHING_ALLOWED), ...contextPortFindings(tree(files), at({ "./register": `./${file}` }), read, RULES)]);
  };
  const uses = {
    "import a from '@/a';": "imports.core-internal", "import a from 'react/dist/a';": "imports.deep-dist", "import a from '@cinatra-ai/sdk-ui/other';": "imports.undeclared-sdk-subpath",
    "import a from '@cinatra-ai/pear';": "imports.non-sdk-first-party", "ctx.seed;": "ctx-ports.undocumented-access", "export { a } from './boot';": "ctx-ports.undocumented-access",
    "import a from 'node:fs';": "fs-ban.direct-filesystem-access", "process.env.A;": "env-ban.direct-process-env-access",
  };
  expect(new Set(Object.values(uses)).size).toBe(7);
  for (const [code, rule] of Object.entries(uses)) {
    expect(found(code), code).toEqual([rule]);
    expect(found(shown(code)), code).toEqual([]);
  }
});

it("a file that is one long chain is read to its end", async () => {
  const { contextPortFindings, fsAndEnvFindings, importFindings } = await moved();
  const files = { "src/register.ts": `export const a = ${"1 + ".repeat(20000)}1;\nctx.seed; process.env.A; import("@/a"); import("fs");` };
  expect(rulesOf([
    ...importFindings(pkg, ["src/register.ts"], reader(files), RULES), ...contextPortFindings(tree(files), pkg, reader(files), RULES), ...fsAndEnvFindings(pkg, ["src/register.ts"], reader(files), NOTHING_ALLOWED),
  ])).toEqual(["imports.core-internal", "ctx-ports.undocumented-access", "fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access"]);
});

it("a file that does not parse is an error when its text holds what a rule looks for, and the start file always", async () => {
  const { contextPortFindings, fsAndEnvFindings, importFindings } = await moved();
  const of = (text) => ({ "src/register.ts": text });
  const imports = (text) => importFindings(pkg, ["src/register.ts"], reader(of(text)), RULES);
  const fsAndEnv = (text) => fsAndEnvFindings(pkg, ["src/register.ts"], reader(of(text)), NOTHING_ALLOWED);
  const broken = "const a = ; (";
  expect([...imports(broken), ...fsAndEnv(broken)]).toEqual([]);
  for (const code of ['import "@/a"; (', 'import "react/dist/a"; (', 'import "@cinatra-ai/pear"; (']) expect(() => imports(code), code).toThrow("src/register.ts does not parse");
  for (const code of ['import "fs"; (', "process.env.A; ("]) expect(() => fsAndEnv(code), code).toThrow("src/register.ts does not parse");
  expect(() => contextPortFindings(tree(of(broken)), pkg, reader(of(broken)), RULES)).toThrow("src/register.ts does not parse");
});

/** The answer of the gate for a package of these files, in a folder of its own. */
function gateOn(manifest, files) {
  const dir = mkdtempSync(join(tmpdir(), "moved-source-rules-"));
  try {
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify({ name: "@cinatra-ai/plum", version: "0.0.1", ...manifest }), ...files })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("the gate ends with an error, not with a pass, for a file that does not parse", () => {
  const manifest = { files: ["src"], exports: { "./register": "./src/register.ts" }, cinatra: { kind: "connector", serverEntry: "./register" } };
  for (const [rel, code] of [["src/a.ts", 'import "@/a"; ('], ["src/a.ts", "process.env.A; ("], ["src/register.ts", "ctx.seed; ("]]) {
    const answer = gateOn(manifest, { "src/a.ts": "", "src/register.ts": "", [rel]: code });
    expect(answer.infra, code).toBe(true);
    expect(answer.message).toContain(`${rel} does not parse`);
  }
});

const ALL_OF_SRC = ["src/a.ts", "src/c.mjs", "src/deep/b.test.ts", "src/deep/b.ts"];
it.each([
  ["a pattern", { files: ["src/**/*.ts"] }, ["src/a.ts", "src/deep/b.test.ts", "src/deep/b.ts"]],
  ["a pattern that leaves files out", { files: ["src", "!src/**/*.test.ts"] }, ["src/a.ts", "src/c.mjs", "src/deep/b.ts"]],
  ["a folder with a dot before it", { files: ["./src"] }, ALL_OF_SRC],
  ["a folder with a slash before it", { files: ["/src"] }, ALL_OF_SRC],
  ["a file named again after its folder is left out", { files: ["src", "!src/deep", "src/deep/b.ts"] }, ["src/a.ts", "src/c.mjs", "src/deep/b.ts"]],
  ["an empty list, and the file of main", { files: [], main: "lib/e.ts" }, ["lib/e.ts"]],
  ["the files of main and bin beside the list", { files: ["src/deep"], main: "lib/e.ts", bin: { plum: "./tools/f.ts" } }, ["lib/e.ts", "src/deep/b.test.ts", "src/deep/b.ts", "tools/f.ts"]],
  ["no list: the folders src and cinatra", {}, ["cinatra/d.ts", ...ALL_OF_SRC]],
  ["no list, and .npmignore leaves some out", {}, ["cinatra/d.ts", "src/a.ts", "src/c.mjs", "src/deep/b.ts"], "*.test.ts\n"],
  ["a package npm makes no list for: the plain names", { files: ["src/deep", "lib/*.ts"], workspaces: ["a"] }, ["src/deep/b.test.ts", "src/deep/b.ts"]],
])("the gate reads the source files that npm publishes: %s", (_, manifest, read, npmignore = null) => {
  const all = [...ALL_OF_SRC, "lib/e.ts", "cinatra/d.ts", "tools/f.ts"];
  const files = Object.fromEntries(all.map((rel) => [rel, 'import a from "node:fs"; import "@/a"; process.env.A;']));
  const { blocking } = gateOn({ cinatra: { kind: "connector" }, ...manifest }, npmignore ? { ...files, ".npmignore": npmignore } : files);
  for (const rule of ["fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access", "imports.core-internal"]) {
    expect(blocking.filter((f) => f.rule === rule).map((f) => f.file).sort(), rule).toEqual([...read].sort());
  }
});

it("the gate reads a connector for the border to artifacts in the files the fleet's reading takes", () => {
  const write = 'import type { ObjectsProvider } from "@cinatra-ai/sdk-extensions";\nexport const ROAD = "@cinatra-ai/host:objects-integration";\nexport const write = (p: ObjectsProvider) => p.saveObject({ typeHint: "@example-org/plum:pear" });\n';
  const files = { "src/a.ts": write, "src/b.ts": write };
  const manifest = { files: ["src"], cinatra: { kind: "connector" } };
  // npm leaves b.ts out; this rule goes by the plain names in `files`.
  const { blocking } = gateOn(manifest, { ...files, ".npmignore": "b.ts\n", "src/.npmignore": "b.ts\n" });
  expect(blocking.filter((f) => f.rule === "border.connector-writes-object").map((f) => f.file).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  expect(gateOn(manifest, { "src/b.ts": 'import "@/b";', "src/.npmignore": "b.ts\n" }).blocking.filter((f) => f.rule === "imports.core-internal")).toEqual([]);
});
