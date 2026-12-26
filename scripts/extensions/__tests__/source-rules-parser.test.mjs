import { expect, it } from "vitest";
import { ScannerError } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkCtxPorts, checkFsAndEnvBans, checkImports } from "../../../packages/extensions/check/src/source-rules.mjs";

const pkg = { name: "@example/widget", cinatra: { serverEntry: "./src/entry" } };
const rules = { hostPortNames: new Set(["logger"]), sdkExtensionsExports: ["."] };
const file = "src/entry.ts";
const imports = (text) => checkImports(() => text, pkg, rules, [file]);
const bans = (text) => checkFsAndEnvBans(pkg, [file], () => text, new Set(), new Set());

function ports(entry, siblings = {}, target) {
  const files = { [file]: entry, ...siblings };
  return checkCtxPorts({
    isFile: (rel) => Object.hasOwn(files, rel),
    readText: (rel) => files[rel],
  }, rules, target ? { ...pkg, exports: { "./src/entry": target } } : pkg);
}

const unknownPort = (file) => [{
  rule: "ctx-ports.undocumented-access",
  file,
  detail: "ctx.unknown is not one of the documented host ports (logger) — register(ctx) may only use documented ports.",
}];

it.each([
  'import{x}from "MOD"',
  'import type {x} from "MOD"',
  'import "MOD"',
  'export{x}from"MOD"',
  'export * from "MOD"',
  'export * as ns from "MOD"',
  'export type {x} from "MOD"',
  'import x = require("MOD")',
  'require("MOD")',
  'module.require("MOD")',
  'import("MOD")',
  'type X = import("MOD").X',
])("checks module references in %s", (source) => {
  const code = (name) => source.replace("MOD", name);
  expect(imports(code("@cinatra-ai/agents"))).toMatchObject([{ file, rule: "imports.non-sdk-first-party" }]);
  expect(imports(code("@cinatra-ai/sdk-extensions"))).toEqual([]);
  expect(bans(code("fs"))).toMatchObject([{ file, rule: "fs-ban.direct-filesystem-access" }]);
  expect(bans(code("fs-extra"))).toEqual([]);
});

it.each([
  'import{readFile}from"node:fs"',
  'import "fs/promises"',
  'import "node:fs/promises"',
])("refuses %s", (source) => {
  expect(bans(source)).toMatchObject([{ file, rule: "fs-ban.direct-filesystem-access" }]);
});

it.each([
  "process.env",
  "config.process.env",
  'var process = require("node:process"); process.env',
  "const sample = 'process.env';",
])("reads process.env as the text shows it: %s", (source) => {
  expect(bans(source)).toEqual([{
    file,
    rule: "env-ban.direct-process-env-access",
    detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
  }]);
});

it.each(["// process.env", "const processEnv = 1;"])("has no environment finding for %s", (source) => {
  expect(bans(source)).toEqual([]);
});

it("reports each ban once per file", () => {
  expect(bans('import "fs"; require("node:fs"); process.env; global.process.env;')).toMatchObject([
    { file, rule: "fs-ban.direct-filesystem-access" },
    { file, rule: "env-ban.direct-process-env-access" },
  ]);
});

it("keeps what the text patterns find and the syntax tree does not", () => {
  const sample = `const sample = 'import "@cinatra-ai/agents"; require("fs")';`;
  expect(imports(sample)).toMatchObject([{ file, rule: "imports.non-sdk-first-party" }]);
  expect(bans(sample)).toMatchObject([{ file, rule: "fs-ban.direct-filesystem-access" }]);
  expect(imports('// import "@cinatra-ai/agents"')).toEqual([]);
  expect(bans('// require("fs")')).toEqual([]);
});

it.each([
  ['export{register}from "./register.js"', "src/register.ts"],
  ['export * from "../register"', "register.ts"],
  ['export * as ns from "./register"', "src/register/index.ts"],
  ['export {type T, register} from "./register"', "src/register.ts"],
  ['export {} from "./register"', "src/register.ts"],
  ['export * from "./register.mjs"', "src/register.mts"],
  ['export * from "./register.cjs"', "src/register.cts"],
  ['export * from "./register.jsx"', "src/register.tsx"],
  ['export * from "./register.js"', "src/register.js.ts"],
])("checks the local target of %s in %s", (entry, target) => {
  expect(ports(entry, { [target]: "ctx.unknown()" })).toEqual(unknownPort(target));
});

it.each(["./register.js?v=1", "./register.js#a", ".?v=1", "..#a"])("refuses %s before following it", (specifier) => {
  const entry = `export { register } from "${specifier}"`;
  const files = {
    "src/register.js": "ctx.unknown()",
    "src/register.ts": "ctx.unknown()",
    "src/index.ts": "ctx.unknown()",
    "index.ts": "ctx.unknown()",
  };
  const expected = [{ rule: "ctx-ports.import-with-query", file, detail: expect.stringContaining(specifier) }];
  const findings = ports(entry, files);
  expect(findings).toEqual(expected);
  expect(findings[0].detail.endsWith("write the import without a query.")).toBe(true);
  expect(ports(`const sample = '${entry}'`, files)).toEqual(expected);
  expect(ports(`export{register}from "${specifier}"`, files)).toEqual(expected);

  const clean = specifier.split(/[?#]/)[0];
  expect(ports(`export { register } from "${clean}"`, {
    "src/register.js": "ctx.logger.info()",
    "src/index.ts": "ctx.logger.info()",
    "index.ts": "ctx.logger.info()",
  })).toEqual([]);
});

it("does not parse a JSON file a re-export names, and still reads a JSON entry", () => {
  const files = { "src/metadata.json": '{"value":"ctx.unknown()"}' };
  expect(ports('export { default as x } from "./metadata.json" with { type: "json" }', files)).toEqual([]);
  expect(ports("", files, "./src/metadata.json")).toEqual(unknownPort("src/metadata.json"));
});

it("reads the entry the loader takes and the default entry", () => {
  const files = { "src/main.ts": "ctx.unknown()", "src/fallback.js": "ctx.logger.info()" };
  const target = { default: "./src/fallback.js", require: "./src/main.ts" };
  expect(ports("", files, { ...target, import: "./src/main.js" })).toEqual(unknownPort("src/main.ts"));
  expect(ports("", files, target)).toEqual([]);
  expect(ports("", files, { require: "./src/main.ts" })).toEqual(unknownPort("src/main.ts"));
  expect(ports("", files, { import: "./src/fallback.js", default: "./src/main.ts" })).toEqual(unknownPort("src/main.ts"));
});

it.each([
  ["./register.js", ["src/register.js", "src/register.ts"], "src/register.js"],
  ["./register.mjs", ["src/register.ts", "src/register.mts"], "src/register.mts"],
  ["./register.cjs", ["src/register.ts", "src/register.cts"], "src/register.cts"],
])("reads only the file the bundler takes for %s", (specifier, paths, taken) => {
  const entry = `export { register } from "${specifier}"`;
  const files = (bad) => Object.fromEntries(paths.map((path) => [path, path === bad ? "ctx.unknown()" : "ctx.logger.info()"]));
  expect(ports(entry, files(taken))).toEqual(unknownPort(taken));
  expect(ports(entry, files(paths.find((path) => path !== taken)))).toEqual([]);
});

it.each([
  ['export { register } from "."', "src/index.ts"],
  ['export * from ".."', "index.ts"],
])("follows the folder that %s names", (entry, target) => {
  expect(ports(entry, { [target]: "ctx.unknown()" })).toEqual(unknownPort(target));
});

it("still reads what the text names and the bundler cannot resolve", () => {
  expect(ports('export * from "./helpers"', { "src/helpers.mts": "ctx.unknown()" })).toEqual(unknownPort("src/helpers.mts"));
});

it("follows only direct local value re-exports", () => {
  expect(ports(`
    export type {T} from "./hidden";
    export * from "hidden";
    import "./hidden";
    // export * from "./hidden";
    export * from "./first";
    ctx.logger.info();
  `, {
    "src/first.ts": 'export * from "./hidden"; // ctx.unknown()',
    "src/hidden.ts": "ctx.unknown()",
  })).toEqual([]);
});

it("fails closed on malformed source", () => {
  const broken = "const = ;";
  expect(() => imports(broken)).toThrow(ScannerError);
  expect(() => bans(broken)).toThrow(ScannerError);
  expect(() => ports(broken)).toThrow(ScannerError);
});
