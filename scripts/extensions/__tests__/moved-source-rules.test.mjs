// cinatra#7012: the rules over a package's source text live in the check package. These cases state
// their findings in full; what the gate makes of them stands in conformance-gate.test.mjs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { ruleNamesInCode, SOURCE_RULES } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
// Loaded inside the tests, so that this file also loads in a tree where the rules have not moved.
const moved = () => import("../../../packages/extensions/check/src/source-rules.mjs");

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

it("the suite gate reads the names of these rules in the checkout, and the gate defines none of them", () => {
  const { names, reason } = readSharedRules({ repoRoot, sha: "HEAD" });
  const file = "scripts/extensions/conformance-gate.mjs";
  const kept = ruleNamesInCode(file, readFileSync(join(repoRoot, file), "utf8"));
  for (const rule of [
    "imports.core-internal", "imports.deep-dist", "imports.undeclared-sdk-subpath", "imports.non-sdk-first-party",
    "ctx-ports.undocumented-access", "fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access",
  ]) {
    expect(names, reason).toContain(rule);
    expect(kept).not.toContain(rule);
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
it("a name in a list of types and values is given on: the file behind it is read", async () => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": 'export { type Boot, bootstrap } from "./boot";', "src/boot.ts": "ctx.seed;" };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([portFinding("src/boot.ts", "seed")]);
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

it.each([
  ["a name with a dot in it", "./boot.service", "src/boot.service.ts"],
  ["a name with a dot and the ending of the built file", "./boot.service.js", "src/boot.service.ts"],
  ["the file of that name before a source file beside it", "./end.js", "src/end.js"],
  ["the ending of the source file", "./leaf.ts", "src/leaf.ts"],
  ["the file of that ending before one of another ending", "./start.cjs", "src/start.cjs"],
])("the file a start file exports from is found: %s", async (_, from, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": `export * from "${from}";` };
  for (const rel of ["src/boot.ts", "src/boot.service.ts", "src/end.js", "src/end.ts", "src/leaf.ts", "src/start.mjs", "src/start.cjs"]) files[rel] = "ctx.seed;";
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([portFinding(file, "seed")]);
});

it.each([
  ["types only", 'export type { Boot } from "./boot";'],
  ["all of its types", 'export type * from "./boot";'],
  ["names that are types each", 'export { type Boot, type Seed } from "./boot";'],
  ["all of it under one name", 'export * as boot from "./boot";'],
  ["a file that is no code", 'export { default as data } from "./data.json";'],
  ["another package", 'export * from "react";'],
])("a start file gives on %s: the file behind it is not read", async (_, code) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": code, "src/boot.ts": "ctx.seed;", "src/data.json": '{ "a": "ctx.seed" }' };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([]);
});

it("a file that does not parse is an error of the import, file and environment rules only when its text contains what they look for", async () => {
  const { fsAndEnvFindings, importFindings } = await moved();
  const none = { fs: new Set(), env: new Set() };
  const files = { "src/a.ts": "const a = ; (" };
  expect([...importFindings(pkg, ["src/a.ts"], reader(files), RULES), ...fsAndEnvFindings(pkg, ["src/a.ts"], reader(files), none)]).toEqual([]);
  expect(() => importFindings(pkg, ["src/a.ts"], () => 'import "@/a"; (', RULES)).toThrow("does not parse");
  expect(() => fsAndEnvFindings(pkg, ["src/a.ts"], () => 'import "fs"; (', none)).toThrow("does not parse");
});

const at = (exports, serverEntry = "./register") => ({ ...pkg, exports, cinatra: { serverEntry } });
it.each([
  ["a built name for a source file", at({ "./register": "./src/register.js" }), "src/register.ts"],
  ["the default of the conditions", at({ "./register": { types: "./src/a.d.ts", default: "./src/register.ts" } }), "src/register.ts"],
  ["import beside a condition that names no file", at({ "./register": { node: {}, import: "./src/register.ts" } }), "src/register.ts"],
  ["a path without exports", at(undefined, "./src/register"), "src/register.ts"],
  ["a path beside exports of another name", at({ ".": "./src/a.ts" }, "src/register"), "src/register.ts"],
  ["the index file of a folder", at(undefined, "./src/start"), "src/start/index.mjs"],
  ["a file that is not there", at({ "./register": "./src/none.ts" }), null],
  ["import before default, whatever stands first", at({ "./register": { default: "./src/a.ts", import: "./src/register.ts" } }), "src/register.ts"],
  ["default before require", at({ "./register": { require: "./src/a.ts", default: "./src/register.ts" } }), "src/register.ts"],
  ["no code file", at({ "./register": "./src/register.md" }), null],
  ["no start file", { ...pkg, cinatra: {} }, null],
  ["a package without a block", { name: "@cinatra-ai/plum" }, null],
])("the start file is found: %s", async (_, manifest, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": "ctx.seed;", "src/start/index.mjs": "ctx.seed;", "src/a.ts": "ctx.other;", "src/a.d.ts": "ctx.other;", "src/register.md": "# ctx.other" };
  expect(contextPortFindings(tree(files), manifest, reader(files), RULES)).toEqual(file ? [portFinding(file, "seed")] : []);
});

it.each([
  "ctx?.seed;", "ctx!.seed;", "(<Host>ctx).seed;", "(ctx as Host).seed;", "(ctx satisfies Host)?.seed();", "this.ctx.seed;", "this.ctx?.seed;", "type Seed = typeof ctx.seed;", "const a = `${ctx.seed}`;",
])("a port is read in each of these ways to write a member: %s", async (code) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": code };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([portFinding("src/register.ts", "seed")]);
});

it.each([
  "import '@/a';", "import type { A } from '@/a';", "import a, { b as $c } from '@/a';", "import a from '@/a' with { type: 'json' };", "export * as a from '@/a';", "import a = require('@/a');",
  "module.require('@/a');", "await import(`@/a`);", "type A = import('@/a').A;",
  "await import('@/a' as const);", "await import(('@/a' satisfies string)!);", "require(<string>'@/a');",
])("an import is read in each of these ways to write it: %s", async (code) => {
  const { importFindings } = await moved();
  expect(importFindings(pkg, ["src/a.ts"], reader({ "src/a.ts": code }), RULES).map((f) => f.rule)).toEqual(["imports.core-internal"]);
});

it.each([
  "import 'node:fs';", "import 'fs/promises';", "import type { Stats } from 'fs';", "import fs = require('fs');", "export { readFile } from 'node:fs/promises';", "_require('fs');", "await import(`node:fs`);", "await import('node:fs' as const);", "await import('node:fs' as string);",
])("the file system is read in each of these ways to import it: %s", async (code) => {
  const { fsAndEnvFindings } = await moved();
  const found = fsAndEnvFindings(pkg, ["src/a.ts"], reader({ "src/a.ts": code }), { fs: new Set(), env: new Set() });
  expect(found.map((f) => f.rule)).toEqual(["fs-ban.direct-filesystem-access"]);
});

it.each([
  "process?.env.A;", "process!.env.A;", "(process as any).env.A;", "globalThis.process.env.A;", "globalThis.process?.env;", "const a = `${process.env.A}`;", "type Env = typeof process.env;", "const { A } = process.env;",
  "var process = require('node:process'); process.env.A;",
])("process.env is read in each of these ways to write it: %s", async (code) => {
  const { fsAndEnvFindings } = await moved();
  const found = fsAndEnvFindings(pkg, ["src/a.ts"], reader({ "src/a.ts": code }), { fs: new Set(), env: new Set() });
  expect(found.map((f) => f.rule)).toEqual(["env-ban.direct-process-env-access"]);
});

it.each([
  ["a text in quotes", (code) => `export const a = ${JSON.stringify(code)};`],
  ["a template", (code) => `export const a = \`${code}\`;`],
  ["a comment", (code) => `/* ${code} */ export const a = 1; // ${code}`],
  ["a text between tags", (code) => `export const A = () => <p>${code.replace(/[{}]/g, "")}</p>;`],
])("code that is only shown is no finding of any rule: %s", async (_, shown) => {
  const { contextPortFindings, fsAndEnvFindings, importFindings } = await moved();
  const file = "src/register.tsx";
  const rulesFound = (text) => {
    const files = { [file]: text, "src/boot.ts": "ctx.seed;" };
    const read = reader(files);
    return [
      ...importFindings(pkg, [file], read, RULES), ...fsAndEnvFindings(pkg, [file], read, { fs: new Set(), env: new Set() }),
      ...contextPortFindings(tree(files), at({ "./register": `./${file}` }), read, RULES),
    ].map((f) => f.rule);
  };
  const uses = [
    "ctx.seed", "import '@/a';", "import a from '@cinatra-ai/pear';", "import a from 'react/dist/a';", "import a from '@cinatra-ai/sdk-extensions/other';",
    "import a from '@cinatra-ai/sdk-ui/other';", "import 'node:fs';", "process.env.A", "export { a } from './boot';",
  ];
  // Each of them is a finding as code, and together they meet all seven rules.
  for (const code of uses) expect(rulesFound(code), code).toHaveLength(1);
  expect(new Set(uses.flatMap(rulesFound))).toEqual(new Set(Object.values(SOURCE_RULES)));
  for (const code of uses) expect(rulesFound(shown(code)), code).toEqual([]);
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

it("the gate hands its two lists of files on, each for its own rule; a file that does not parse is an error of the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "moved-source-rules-"));
  const run = (name, files) => {
    const manifest = { name, version: "0.0.1", files: ["src"], exports: { "./register": "./src/register.ts" }, cinatra: { kind: "connector", serverEntry: "./register" } };
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(manifest), ...files })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const { blocking, message } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
    if (message) return message;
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
    // Each rule reads the broken file for itself: an import, a port, the environment.
    for (const [rel, code] of [["src/nango.ts", 'import "@/a"; ('], ["src/register.ts", "ctx.seed; ("], ["src/nango.ts", "process.env.A; ("]]) {
      expect(run("@cinatra-ai/plum", { "src/nango.ts": "", "src/register.ts": "", [rel]: code })).toContain(`${rel} does not parse`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["a pattern of files", ["src/**/*.ts"], ["src/a.ts", "src/deep/b.ts", "src/deep/b.test.ts"]],
  ["a pattern that leaves files out", ["src", "!src/**/*.test.ts"], ["src/a.ts", "src/c.mjs", "src/deep/b.ts"]],
  ["a folder with a dot before it", ["./src"], ["src/a.ts", "src/c.mjs", "src/deep/b.test.ts", "src/deep/b.ts"]],
  ["a folder", ["src/deep/"], ["src/deep/b.test.ts", "src/deep/b.ts"]],
  ["a file list that npm does not make for this package: only the plain names count", ["src/deep", "lib/*.ts"], ["src/deep/b.test.ts", "src/deep/b.ts"], { workspaces: ["a"] }],
  ["no files: the folders src and cinatra", undefined, ["cinatra/d.ts", "src/a.ts", "src/c.mjs", "src/deep/b.test.ts", "src/deep/b.ts"]],
  ["no files, and .npmignore leaves some out", undefined, ["cinatra/d.ts", "src/a.ts", "src/c.mjs", "src/deep/b.ts"], {}, "*.test.ts\n"],
])("the gate reads the source files that npm publishes: %s", (_, files, read, more = {}, npmignore = null) => {
  const dir = mkdtempSync(join(tmpdir(), "moved-source-rules-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@cinatra-ai/plum", version: "0.0.1", files, cinatra: { kind: "connector" }, ...more }));
    if (npmignore) writeFileSync(join(dir, ".npmignore"), npmignore);
    for (const rel of ["src/a.ts", "src/c.mjs", "src/deep/b.ts", "src/deep/b.test.ts", "lib/e.ts", "cinatra/d.ts", "tools/f.ts"]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), 'import "node:fs"; import "@/a"; process.env.A;');
    }
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
    for (const rule of [SOURCE_RULES.fileSystem, SOURCE_RULES.processEnv, SOURCE_RULES.coreInternal]) {
      expect(blocking.filter((f) => f.rule === rule).map((f) => f.file).sort(), rule).toEqual([...read].sort());
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
