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
  "process.env", "process?.env", 'process["env"]', "globalThis.process.env", "global.process.env",
  "typeof process.env",
  "(globalThis as any).process.env", "(globalThis as any).process?.env", "globalThis.process!.env",
  "window.process.env", "(process as any).env",
  "declare const process: any; process.env",
  "declare const window: any; window.process.env",
  'import process from "node:process"; process.env',
  'import * as process from "process"; process.env',
  'import process = require("node:process"); process.env',
  'const process = require("process"); process.env',
  "function inspect(process) { return process?.env } process.env",
])("refuses the runtime access %s", (source) => {
  expect(bans(source)).toEqual([{
    file,
    rule: "env-ban.direct-process-env-access",
    detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
  }]);
});

it.each([
  "function inspect(process) { return process?.env }",
  "const process = config; process.env",
  "const {process} = config; process.env",
  "function process() {} process.env",
  "class process {} process.env",
  'import process from "./local"; process.env',
  'const process = require("other"); process.env',
  ...["globalThis", "global", "window", "self"].map((root) =>
    `function inspect(${root}) { return ${root}.process.env }`),
])("ignores a local binding in %s", (source) => {
  expect(bans(source)).toEqual([]);
});

it("reports each ban once per file", () => {
  expect(bans('import "fs"; require("node:fs"); process.env; global.process.env;')).toMatchObject([
    { file, rule: "fs-ban.direct-filesystem-access" },
    { file, rule: "env-ban.direct-process-env-access" },
  ]);
});

it("ignores prose, other receivers and type queries", () => {
  const source = `
    // import "@cinatra-ai/agents"; require("fs"); process.env
    const sample = 'import "@cinatra-ai/agents"; require("fs"); process.env';
    config.process.env;
    other.process?.env;
    config.global.process.env;
    process[env];
    type Env = typeof process.env;
  `;
  expect(imports(source)).toEqual([]);
  expect(bans(source)).toEqual([]);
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

it("skips JSON as a re-export and as the entry", () => {
  const files = { "src/metadata.json": '{"value":"ctx.unknown()"}' };
  expect(ports('export { default as x } from "./metadata.json" with { type: "json" }', files)).toEqual([]);
  expect(ports("ctx.unknown()", files, "./src/metadata.json")).toEqual([]);
});

it("takes import before default and default before require", () => {
  const files = { "src/main.ts": "ctx.unknown()", "src/fallback.js": "ctx.logger.info()" };
  const target = { default: "./src/fallback.js", require: "./src/main.ts" };
  expect(ports("", files, { ...target, import: "./src/main.js" })).toEqual(unknownPort("src/main.ts"));
  expect(ports("", files, target)).toEqual([]);
  expect(ports("", files, { require: "./src/main.ts" })).toEqual(unknownPort("src/main.ts"));
});

it("prefers the named JavaScript file over its TypeScript sibling", () => {
  expect(ports('export{register}from "./register.js"', {
    "src/register.js": "ctx.unknown()",
    "src/register.ts": "ctx.logger.info()",
  })).toEqual(unknownPort("src/register.js"));
});

it("follows only direct local value re-exports", () => {
  expect(ports(`
    export type {T} from "./hidden";
    export {type A, type B} from "./hidden";
    export * from "hidden";
    import "./hidden";
    // export * from "./hidden";
    const sample = 'export * from "./hidden"';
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
  expect(() => ports('export * from "./broken"', { "src/broken.ts": broken })).toThrow(ScannerError);
});
