// cinatra#8725: the rules over the source text read the code of a file with its syntax tree: a text
// that is only shown is no use, a use counts however it is written, and a text that is run counts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contextPortFindings, fsAndEnvFindings, importFindings } from "../../../packages/extensions/check/src/source-rules.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const RULES = {
  sdkExtensionsExports: ["."],
  sdkUiExports: ["."],
  hostDesignPrimitivesModule: "@cinatra-ai/design-primitives",
  hostDashboardCompositionModule: "@cinatra-ai/dashboards/composition",
  hostPortNames: new Set(["logger"]),
};
const NAME = "@example-org/made-up-connector";
const manifest = (file) => ({ name: NAME, exports: { "./register": `./${file}` }, cinatra: { serverEntry: "./register" } });

/** What the rules find in the one file of a package: the module names, "fs" and "env", and the ports. */
const found = (code, file = "src/register.ts") => {
  const read = () => code;
  const allowed = { fs: new Set(), env: new Set() };
  return {
    imports: importFindings(manifest(file), [file], read, RULES).map((f) => /"([^"]*)"/.exec(f.detail)[1]),
    uses: fsAndEnvFindings(manifest(file), [file], read, allowed).map((f) => f.rule.split("-")[0]),
    ports: contextPortFindings({ isFile: (rel) => rel === file }, manifest(file), read, RULES).map((f) => /ctx\.(\S+)/.exec(f.detail)[1]),
  };
};
const only = (part = {}) => ({ imports: [], uses: [], ports: [], ...part });
const ENV = only({ uses: ["env"] });
const FS = only({ uses: ["fs"] });
const PORT = only({ ports: ["seed"] });
const CORE = only({ imports: ["@/a"] });

describe("a text that is only shown is no use", () => {
  it.each([
    ["a string in double quotes", "export const a = \"import b from '@/b'; process.env.A; ctx.seed\";"],
    ["a string that shows the loader", "export const a = 'require(\"node:fs\")';"],
    ["a template", 'export const a = `import "@/b"; process.env.A; ctx.seed`;'],
    ["the text of a template around a value", "export const a = (n) => `process.env ${n} ctx.seed`;"],
    ["a pattern", "export const a = /process.env|ctx.seed/;"],
    ["a type that is a text", 'export type A = "process.env";'],
    ["a key in quotes", 'export const a = { "process.env.A": "x" };'],
    ["a text in a file whose timer is called right there", 'setTimeout(done, 1);\nexport const a = "process.env";'],
    ["a text beside a timer whose function writes a text", 'setTimeout(() => log("done"), 1);\nexport const a = "process.env";'],
    ["a text beside a timer whose function has a type that holds a text", 'setTimeout(done as Handlers["done"], 1);\nexport const a = "process.env";'],
    ["a text beside a timer called after a comma, as compiled code calls it", '(0, node_timers_1.setTimeout)(done, 100);\nexport const a = "process.env";'],
    ["a text beside a timer read under a key with a type", 'timers["setTimeout" as const](done, 1);\nexport const a = "process.env";'],
    ["a text beside a key that only ends like a script address", 'export const key = `metadata:${id}`;\nexport const a = "process.env";'],
    ["a text beside a label that only starts like a worker", 'export const label = `Worker${n}`;\nexport const a = "process.env";'],
    ["a text beside a path that only starts like the file system", 'export const path = `fs/${id}`;\nexport const a = "process.env";'],
    ["a text beside a label that only starts like a timer", 'export const late = `setTimeout${n}`;\nexport const a = "process.env";'],
    ["a text beside a label that ends in the word for data", 'export const label = "Input data:";\nexport const a = "process.env";'],
    ["a text beside a prefix that a line is checked for", 'export const parse = (line) => line.startsWith("data:");\nexport const a = "process.env";'],
    ["a text beside a line of an event stream written with a template", 'res.write(`data: ${JSON.stringify(x)}\\n\\n`);\nexport const a = "process.env";'],
    ["a text beside a line of an event stream joined from texts", 'res.write("data: " + JSON.stringify(x) + "\\n\\n");\nexport const a = "process.env";'],
    ["a text beside a label for data that is joined", 'export const label = "Input data: " + value + ", done";\nexport const a = "process.env";'],
    ["a text beside a label for data inside a template, behind a value", 'export const label = `${prefix} data: ${value}`;\nexport const a = "process.env";'],
    ["a text beside a class that declares its constructor", 'class Client {\n  constructor(id) {\n    this.id = id;\n  }\n}\nexport const a = "process.env";'],
    ["a text beside a word and an equals sign before the word for data", 'export const log = `field=data:${value}, done`;\nexport const a = "process.env";'],
    ["a text beside a timer given a function expression", 'setTimeout(function () {}, 1);\nexport const a = "process.env";'],
    ["a text beside a timer given a name in brackets", 'window.setTimeout((done), 1);\nexport const a = "process.env";'],
  ])("%s", (_, code) => {
    expect(found(code)).toEqual(only());
  });

  it.each([
    ["the text between tags", 'export const A = () => <code>process.env.A ctx.seed import "@/b"</code>;'],
    ["an attribute of a tag", 'export const A = () => <Code value="process.env.A" />;'],
  ])("%s", (_, code) => {
    expect(found(code, "src/register.tsx")).toEqual(only());
  });
});

describe("a use that is written another way is found", () => {
  it.each([
    ["an import without blanks", 'import{a}from"@/a";'],
    ["an import for its effect without a blank", 'import"@/a";'],
    ["a re-export without blanks", 'export{a}from"@/a";'],
    ["a re-export of all without blanks", 'export*from"@/a";'],
    ["a name with a dollar sign", 'import { $a } from "@/a";'],
    ["a name with a letter outside a to z", 'import { é } from "@/a";'],
    ["a name in quotes", 'import { "a b" as c } from "@/a";'],
    ["a blank before the bracket of require", 'const a = require ("@/a");'],
    ["a module name in a template without a value", "const a = await import(`@/a`);"],
    ["a module name with a type", 'const a = require("@/a" as const);'],
    ["a loader read under a key with a type", 'module["require" as const]("@/a");'],
    ["a second argument", 'const a = await import("@/a", { with: {} });'],
    ["brackets around the module name", 'const a = require(("@/a"));'],
  ])("the module of %s", (_, code) => {
    expect(found(code)).toEqual(CORE);
  });

  it.each([
    ["an import for its effect", 'import "node:fs";'],
    ["an import without blanks", 'import{readFile}from"fs/promises";'],
    ["a template without a value", "await import(`node:fs`);"],
    ["a blank before the bracket of require", 'require ("fs");'],
  ])("the file system by %s", (_, code) => {
    expect(found(code)).toEqual(FS);
  });

  it.each([
    ["an optional access", "export const a = process?.env.A;"],
    ["a value marked as there", "export const a = process!.env.A;"],
    ["a cast", "export const a = (process as any).env.A;"],
    ["a blank before the dot", "export const a = process .env.A;"],
    ["a line break before the dot", "export const a = process\n  .env.A;"],
  ])("the environment by %s", (_, code) => {
    expect(found(code)).toEqual(ENV);
  });

  it.each([
    ["an optional access", "ctx?.seed;"],
    ["a value marked as there", "ctx!.seed;"],
    ["a cast", "(ctx as any).seed;"],
    ["a blank before the dot", "ctx .seed;"],
    ["a line break before the dot", "ctx\n  .seed;"],
    ["an optional access on a member", "class A { m() { return this.ctx?.seed; } }"],
  ])("a port by %s", (_, code) => {
    expect(found(code)).toEqual(PORT);
  });
});

describe("what the start file exports from", () => {
  const filesRead = (entry) => {
    const files = { "src/register.ts": entry, "src/boot.ts": "ctx.seed;" };
    const tree = { isFile: (rel) => Object.hasOwn(files, rel) };
    return contextPortFindings(tree, manifest("src/register.ts"), (rel) => files[rel], RULES).map((f) => f.file);
  };

  it.each([
    ["a re-export of all without blanks", 'export*from"./boot";'],
    ["a re-export of all under a name", 'export * as life from "./boot";'],
    ["a re-export of a name without blanks", 'export{a}from"./boot";'],
    ["an import that the file then exports", 'import { a } from "./boot";\nexport { a };'],
    ["an import exported under another name", 'import { a } from "./boot";\nexport { a as register };'],
    ["an import exported as the default", 'import a from "./boot";\nexport default a;'],
    ["an import exported as the default in brackets", 'import a from "./boot";\nexport default (a);'],
    ["an import exported as the default with its type given", 'import a from "./boot";\nexport default a<Ctx>;'],
    ["an import exported as the default with a check of its type", 'import a from "./boot";\nexport default a satisfies unknown;'],
    ["all of a file imported and then exported", 'import * as life from "./boot";\nexport { life };'],
    ["an import by require that the file then exports", 'import register = require("./boot");\nexport { register };'],
    ["an import by require that is exported at once", 'export import boot = require("./boot");'],
    ["an import by require given out as the whole module", 'import boot = require("./boot");\nexport = boot;'],
    ["a member of an import exported as the default", 'import * as boot from "./boot";\nexport default boot.default;'],
    ["a member of an import under a key", 'import * as boot from "./boot";\nexport = boot["register"];'],
    ["an import given a name that is exported", 'import boot from "./boot";\nexport const register = boot;'],
    ["a member of an import given a name first", 'import * as boot from "./boot";\nconst register = boot.register;\nexport { register };'],
    ["a member taken out of an import", 'import * as boot from "./boot";\nexport const { register } = boot;'],
    ["a member taken out of a member", 'import * as boot from "./boot";\nexport const { hooks: { register } } = boot;'],
    ["a name given above its import", 'export const register = boot.register;\nimport * as boot from "./boot";'],
    ["a member of an import named with import", 'import * as boot from "./boot";\nexport import register = boot.register;'],
    ["a member named with import and then exported", 'import * as boot from "./boot";\nimport register = boot.hooks.register;\nexport { register };'],
    ["what is taken out of a file loaded by import", 'export const { register } = await import("./boot");'],
    ["what is taken out of a file loaded by require", 'export const { register } = require("./boot");'],
    ["a member of a file loaded for the default", 'export default (await import("./boot")).default;'],
    ["a member of a file loaded under a name", 'const boot = require("./boot");\nexport default boot.register;'],
    ["a member of a file loaded by the import of a loader", 'export const register = (await loader.import("./boot")).register;'],
    ["a member of a file loaded by the loader of a bundle", 'export default __require("./boot").register;'],
    ["a re-export that a running file writes", 'await writeFile(target, \'export { register } from "./boot";\');\nawait import(target);'],
    ["a re-export of all under a name in a running file", 'export * as life from "./boot";\neval(source);'],
  ])("is read: %s", (_, entry) => {
    expect(filesRead(entry)).toEqual(["src/boot.ts"]);
  });

  it.each([
    ["a re-export of types only", 'export { type T } from "./boot";'],
    ["a re-export of types only in a running file", 'export { type T } from "./boot";\nconst worker = new Worker(url);'],
    ["a re-export that is only shown", "export const a = 'export * from \"./boot\";';"],
  ])("is not read: %s", (_, entry) => {
    expect(filesRead(entry)).toEqual([]);
  });

  it.each([
    ["an import that is not exported", 'import { a } from "./boot";\na();'],
    ["what a call of an import returns", 'import { a } from "./boot";\nexport const value = a();'],
    ["what another call returns", 'export default load("./boot");'],
    ["a name inside a namespace that an import has too", 'import { a } from "./boot";\na();\nnamespace Demo {\n  export const a = 1;\n}'],
    ["an alias inside a namespace under a name that an import has too", 'import { a } from "./boot";\na();\nnamespace Demo {\n  export import a = Other.b;\n}'],
    ["what a namespace exports", 'import { a } from "./boot";\nnamespace Demo {\n  export const b = a;\n  export import c = a.d;\n}'],
    ["an export inside a namespace that only declares", 'import { a } from "./boot";\ndeclare namespace Demo {\n  export { a };\n}\na();'],
    ["a re-export inside a declared module", 'declare module "demo" {\n  export * from "./boot";\n}'],
    ["an export assignment inside a declared module", 'import a = require("./boot");\ndeclare module "demo" {\n  export = a;\n}\na();'],
    ["a type that is imported and then exported", 'import type { T } from "./boot";\nexport type { T };'],
    ["a type imported by require and then exported", 'import type T = require("./boot");\nexport type { T };'],
  ])("stays unread: %s", (_, entry) => {
    expect(filesRead(entry)).toEqual([]);
  });
});

describe("a use that the text reading finds stays found", () => {
  it.each([
    ["a process that the file loads itself", 'var process = require("node:process");\nprocess.env.A;', ENV],
    ["a private member named process", "class A { m() { return this.#process.env.A; } }", ENV],
    ["a private method named require", 'class A { m() { this.#require("node:fs"); } }', FS],
    ["a private member named ctx", "class A { m() { return this.#ctx.seed; } }", PORT],
    ["the loader of a bundle", '__require("fs");', FS],
    ["a module name put together", 'require("fs" + "/promises");', FS],
    ["a parameter named require", 'export function load(require) { require("@/a"); }', CORE],
    ["the loader of a bundle inside a template", 'export const a = `x ${__require("fs")} y`;', FS],
    ["the code inside a template", 'export const a = `x ${process.env.A} y ${require("@/a")}`;', only({ imports: ["@/a"], uses: ["env"] })],
  ])("%s", (_, code, read) => {
    expect(found(code)).toEqual(read);
  });

  it("the code between tags", () => {
    expect(found("export const A = () => <p>{process.env.A}</p>;", "src/register.tsx")).toEqual(ENV);
  });
});

describe("beside a timer, a text stays read unless the timer is called right there with a function or a plain name", () => {
  it.each([
    ["a text beside a type that names a timer", 'let t: ReturnType<typeof setTimeout> | typeof window.setInterval;\nexport const a = "process.env";'],
    ["a text beside a timer given a member that holds its function", 'window.setTimeout(this.handlers["start"], 1);\nexport const a = "process.env";'],
    ["a text beside a socket's time limit written as a number", 'socket.setTimeout(5000);\nexport const a = "process.env";'],
    ["a text beside a socket's time limit that is counted", 'socket.setTimeout(seconds * 1000);\nexport const a = "process.env";'],
    ["a text beside a time limit made a number", 'socket.setTimeout(+limit);\nexport const a = "process.env";'],
    ["a text beside a timer given a member of the class above", 'class A extends B { m() { setTimeout(super.tick, 1); } }\nexport const a = "process.env";'],
    ["a text beside a timer given a bound function", 'setTimeout(this.tick.bind(this), 1);\nexport const a = "process.env";'],
    ["a text beside a timer that chooses between two functions", 'setTimeout(ready ? done : fail, 1);\nexport const a = "process.env";'],
    ["a text beside a timer given one of two functions", 'setTimeout(onDone ?? noop, 1);\nexport const a = "process.env";'],
    ["a text beside a timer given a function that it keeps", 'setTimeout((pending = resolve), 1);\nexport const a = "process.env";'],
    ["a text beside a timer given nothing", 'setTimeout(null);\nsetTimeout(void 0);\nexport const a = "process.env";'],
    ["a text beside a time limit made by shifting bits", 'socket.setTimeout(1000 << retry);\nexport const a = "process.env";'],
    ["a text beside a time limit made by joining bits", 'socket.setTimeout(ms | 0);\nexport const a = "process.env";'],
    ["a text beside a timer given a function bound on what a call returns", 'setTimeout(getHandlers().tick.bind(null), 1);\nexport const a = "process.env";'],
    ["a text beside a time limit worked out by Math", 'socket.setTimeout(Math.min(30000, ms));\nexport const a = "process.env";'],
    ["a text beside a time limit turned into a number", 'socket.setTimeout(Number(limit));\nexport const a = "process.env";'],
    ["a text beside a time limit read by a method of Number", 'socket.setTimeout(Number.parseInt(limit, 10));\nexport const a = "process.env";'],
    ["a text beside a time limit added from two numbers", 'socket.setTimeout(1_000 + 500);\nexport const a = "process.env";'],
    ["a text beside a time limit counted and then added", 'socket.setTimeout(30 * 1000 + 500);\nexport const a = "process.env";'],
    ["a text beside a time limit chosen between two numbers and then added", 'socket.setTimeout((retry ? 1000 : 5000) + 100);\nexport const a = "process.env";'],
    ["a text beside a time limit that is a number or else a number, and then added", 'socket.setTimeout((parseInt(raw, 10) || 500) + 5);\nexport const a = "process.env";'],
    ["a text beside a time limit multiplied in place and then added", 'socket.setTimeout((ms *= 2) + 10);\nexport const a = "process.env";'],
    ["a text beside a time limit set in place and then added", 'socket.setTimeout((ms = 500) + 10);\nexport const a = "process.env";'],
    ["a text beside a time limit added to a truth value", 'socket.setTimeout(true + 500);\nexport const a = "process.env";'],
    ["a text beside a time limit chosen by a comparison", 'socket.setTimeout(((retry > 0 && 1000) || 500) + 10);\nexport const a = "process.env";'],
    ["a text beside a time limit chosen by a truth value made from one", 'socket.setTimeout(((Boolean(retry) && 500) || 1000) + 10);\nexport const a = "process.env";'],
    ["a text beside a timer given the function that stays or is set", 'setTimeout((handler ??= fallback), 0);\nexport const a = "process.env";'],
    ["a text beside a timer given a member", 'setTimeout(this.tick, 1);\nexport const a = "process.env";'],
    ["a text beside a look at the kind of a timer", 'export const live = typeof setTimeout === "function";\nexport const a = "process.env";'],
    ["a text beside a timer given a method of Number that writes a text", 'setTimeout(Number.toString(), 1);\nexport const a = "process.env";'],
    ["a text beside a timer given its arguments as a spread", 'setTimeout(...args);\nexport const a = "process.env";'],
    ["a text beside a timer given a name behind a call and a comma", 'setTimeout((recordRetry(), retry), 100);\nexport const a = "process.env";'],
    ["a text beside a timer given a function behind a comma", 'setTimeout((0, () => {}), 1);\nexport const a = "process.env";'],
    ["a text beside a timer called with nothing", 'setTimeout();\nexport const a = "process.env";'],
  ])("%s", (_, code) => {
    expect(found(code)).toEqual(ENV);
  });
});

describe("a text that is run is not only shown", () => {
  it.each([
    ["eval", "eval('process.env.A');", ENV],
    ["eval behind a comma", '(0, eval)("process.env.A");', ENV],
    ["eval through call", 'eval.call(null, "process.env.A");', ENV],
    ["a new function", 'new Function("return process.env.A")();', ENV],
    ["a function with parameters", 'Function("a", "return ctx.seed");', PORT],
    ["a timer that is given a text", 'setTimeout("process.env.A", 1);', ENV],
    ["an interval that is given a text", 'window.setInterval("ctx.seed", 1);', PORT],
    ["a call of vm", 'vm.runInNewContext("process.env.A");', ENV],
    ["a script of vm", "new vm.Script('require(\"fs\")');", FS],
    ["a call of vm under another name", 'import { runInThisContext as run } from "node:vm";\nrun("process.env.A");', ENV],
    ["a worker made from a text", 'new Worker("process.env.A", { eval: true });', ENV],
    ["a worker made from a blob", "new Worker(URL.createObjectURL(new Blob(['require(\"fs\")'])));", FS],
    ["node with -e in a list of words", "spawn(\"node\", [\"-e\", 'require(\"fs\")']);", FS],
    ["node with --eval= in one word", 'spawn(binary, ["--eval=process.env.A"]);', ENV],
    ["node -e in a command", "execSync(\"node -e \\\"require('fs')\\\"\");", FS],
    ["node -p joined from texts", 'execSync("node -p " + "process.env.A");', ENV],
    ["node -e in a template", "execSync(`node -e \"process.env.A\" ${file}`);", ENV],
    ["node with a value before its flag", "execSync(`node --max-old-space-size=${mb} -e \"require('fs')\"`);", FS],
    ["node started by its own path", "execSync(`${process.execPath} -e \"require('fs')\"`);", FS],
    ["the path of node joined with its flag", 'execSync(process.execPath + " -p \\"process.env.A\\"");', ENV],
    ["--eval= in a template with a value", "spawn(process.execPath, [`--eval=require('fs').readFileSync('${file}')`]);", FS],
    ["a module written into its address", "await import(`data:text/javascript,import fs from 'node:fs'; export default fs`);", FS],
    ["code given on the standard input", 'import { execFileSync } from "node:child_process";\nexecFileSync("node", { input: "require(\'fs\')" });', FS],
    ["a runner that a bundle loads", '__require("child_process").execSync(binary, { input: "process.env.A" });', ENV],
    ["a module registered from its address", 'register("data:text/javascript,import fs from \'node:fs\'");', FS],
    ["the constructor of a function", '(async () => {}).constructor("return require(\'fs\')")();', FS],
    ["a text kept and run later in the same file", 'const source = "process.env.A";\neval(source);', ENV],
    ["eval read by its name in quotes", 'globalThis["eval"]("process.env.A");', ENV],
    ["a module written to a file and loaded by its path", 'import { writeFile } from "node:fs/promises";\nawait writeFile(target, "export default process.env.A");\nawait import("./generated.mjs");', only({ uses: ["fs", "env"] })],
    ["a file written by Bun and loaded by its path", 'await Bun.write("./generated.mjs", "export default process.env.A");\nawait import("./generated.mjs");', ENV],
    ["a timer that chooses between two texts", 'window.setTimeout(debug ? "process.env.A" : "start()", 0);', ENV],
    ["a timer given texts that a function builds", 'window.setTimeout(keys.map((key) => `process.env[${key}]`).join(), 0);', ENV],
    ["a timer given what a call builds", 'setTimeout(build(), 1);\nexport const a = "process.env";', ENV],
    ["a timer given a text that is joined", 'setTimeout("run(" + name, 1);\nexport const a = "process.env";', ENV],
    ["a timer that chooses between a function and a text", 'setTimeout(ready ? done : "process.env.A", 1);', ENV],
    ["a timer given a function or else a text", 'setTimeout(done ?? "process.env.A", 1);', ENV],
    ["a timer given what is made of a name", 'setTimeout(script.trim(), 1);\nexport const a = "process.env";', ENV],
    ["a timer given a text that it keeps if it has none", 'setTimeout((code ||= "process.env.A"), 1);', ENV],
    ["a timer given what a function named bind returns", 'setTimeout(bind(script), 1);\nexport const a = "process.env";', ENV],
    ["a timer given an item of a list written there", 'setTimeout(["process.env.A"][0], 1);', ENV],
    ["a timer given a member of an object written there", 'setTimeout({ run: "process.env.A" }.run, 1);', ENV],
    ["a timer given a text joined with a number", 'setTimeout("wait(" + 500, 1);\nexport const a = "process.env";', ENV],
    ["a timer given a value of an object in a list written there", 'setTimeout([{ code: "process.env.A" }, { code: "start()" }][index].code, 10);', ENV],
    ["a timer given what a list written there holds of a call", 'setTimeout([build()][0], 1);\nexport const a = "process.env";', ENV],
    ["a timer given an item of one of two lists written there", 'setTimeout((debug ? ["process.env.A"] : ["start()"])[0], 1);', ENV],
    ["a timer given an item of a list spread into a list", 'setTimeout([...["process.env.A"]][0], 1);', ENV],
    ["a timer given a list, which is read as its text", 'setTimeout(["process.env.A"], 1);', ENV],
    ["a timer given a text that is set if there is none", 'setTimeout((code ??= "process.env.A"), 1);', ENV],
    ["a timer given a text that replaces what is there", 'setTimeout((code &&= "process.env.A"), 1);', ENV],
    ["a timer given a value that an object takes over from another", 'window.setTimeout(({ ...defaults, ...(debug && { code: "process.env.DEBUG" }) }).code, 1);', ENV],
    ["a timer given a value that a getter returns", 'window.setTimeout({ get code() { return "process.env.A"; } }.code, 1);', ENV],
    ["a timer given an item that a method picks from a list written there", 'window.setTimeout([{ code: "process.env.A" }, { code: "start()" }].at(index).code, 1);', ENV],
    ["a text beside a timer given a member of what a call returns", 'setTimeout(getHandlers().tick, 1);\nexport const a = "process.env";', ENV],
    ["a text beside a timer that picks one of the functions written there", 'window.setTimeout({ dev: showDebug, prod: start, stop() {} }[mode], 10);\nexport const a = "process.env";', ENV],
    ["a text beside a timer given an item of a list of functions", 'setTimeout([done, ...more][index], 1);\nexport const a = "process.env";', ENV],
    ["a timer called through call", 'setTimeout.call(window, "process.env.A", 1);', ENV],
    ["a timer bound to its text", 'window.setTimeout.bind(window, "process.env.A", 1)();', ENV],
    ["a timer given its text through apply", 'setTimeout.apply(window, ["process.env.A", 1]);', ENV],
    ["a timer bound first and given its text later", 'window.setTimeout.bind(window)("process.env.A", 1);', ENV],
    ["a timer kept under another name", 'const later = setTimeout;\nlater("process.env.A", 1);', ENV],
    ["a timer applied through Reflect", 'Reflect.apply(setTimeout, window, ["process.env.A"]);', ENV],
    ["a call of vm kept under another name", 'const run = host.runInThisContext;\nrun("process.env.A");', ENV],
    ["a text that a timer passes on through call", 'setTimeout.call(window, console.log, 100, "process.env.A");', ENV],
    ["a constructor kept under a name", 'const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;\nawait new AsyncFn("return process.env.A")();', ENV],
    ["a constructor taken out of a value", 'const { constructor: Make } = async () => {};\nMake("return process.env.A")();', ENV],
    ["a constructor called through call", '(() => {}).constructor.call(null, "return process.env.A")();', ENV],
    ["a constructor read by its name in quotes", 'const Make = (() => {})["constructor"];\nMake("return process.env.A")();', ENV],
    ["the names that zx puts in reach", 'import "zx/globals";\nawait $({ input: "console.log(process.env.A)" })`node`;', ENV],
    ["the inspector", 'import { Session } from "node:inspector/promises";\nawait new Session().post("Runtime.evaluate", { expression: "process.env.A" });', ENV],
    ["the input of a repl", 'import repl from "node:repl";\nrepl.start({ input: Readable.from(["process.env.A"]) });', ENV],
    ["a module written and then loaded", 'await writeFile(path, "export default process.env.A");\nawait import(path);', ENV],
    ["a script address whose type is a value", "const address = `data:${mime},process.env.A`;\nregister(address);", ENV],
    ["a script address with a blank before its type", "register(`data: text/javascript,export default process.env.A`);", ENV],
    ["a script address after the sign of a flag", 'register("--import=data:" + rest);\nexport const a = "process.env";', ENV],
    ["a script address that a text starts with", 'register(" data:" + rest);\nexport const a = "process.env";', ENV],
    ["a script address after a flag and a quote", 'register(`--import="data:${mime},process.env.A"`);', ENV],
    ["the loader of a bundle given a name from a variable", '__require(moduleName);\nexport const a = "process.env";', ENV],
    ["the import of a loader given a name from a variable", 'loader.import(moduleName);\nexport const a = "process.env";', ENV],
    ["a loader given a name behind a comma", 'require((prepare(), "a"));\nexport const a = "process.env";', ENV],
    ["a loader called with nothing", 'db.import();\nexport const a = "process.env";', ENV],
    ["a private member named eval", 'class Sandbox {\n  #eval;\n  run() { return this.#eval("process.env.HOME"); }\n}', ENV],
    ["a script address after a flag and a blank", "execSync(`node --import data:${mime},process.env.A app.js`);", ENV],
    ["a script address joined behind a flag and a blank", 'execSync("node --import data:" + mime + ",1");\nexport const a = "process.env";', ENV],
    ["a script address whose type is joined, before its parameter", 'register("data:" + mime + ";base64," + body);\nexport const a = "process.env";', ENV],
    ["a script address put in behind a value of a template", "register(`${flag} --import=data:${mime},1`);\nexport const a = 'process.env';", ENV],
    ["a script address joined from written texts", 'register("data:" + "text/javascript," + "process.env.A");', ENV],
    ["a script address with a blank after the type put in", "register(`data:${mime} ;charset=utf-8,process.env.A`);", ENV],
    ["a script address that a template starts and a plus goes on", 'execSync(`${process.execPath} --import=data:` + mime + ",process.env.A app.js");', ENV],
    ["a script address whose start has a type around it", 'register(("data:" as string) + mime + ",process.env.A");', ENV],
  ])("%s", (_, code, read) => {
    expect(found(code)).toEqual(read);
  });
});

describe("a file that the parser cannot read is read as its text", () => {
  it.each([
    ["a text that is shown", 'const a = "process.env"; ((', ENV],
    ["an import", 'import "@/a"; ((', CORE],
    ["tags in a file of types", "const a = <p>ctx.seed</p>;", PORT],
  ])("%s", (_, code, read) => {
    expect(found(code)).toEqual(read);
  });
});

it("the gate reads the code so", () => {
  const dir = mkdtempSync(join(tmpdir(), "source-rules-reading-"));
  const files = {
    "package.json": JSON.stringify({ ...manifest("src/register.ts"), version: "0.0.1", files: ["src"], cinatra: { kind: "connector", serverEntry: "./register" } }),
    "src/register.ts": 'export const note = "process.env.A";\nexport const register = (ctx) => ctx?.seed;\n',
    "src/a.ts": 'import "node:fs";\n',
  };
  try {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
    expect(blocking.filter((f) => /^(?:ctx-ports|fs-ban|env-ban)/.test(f.rule)).map((f) => `${f.rule} ${f.file}`).sort()).toEqual([
      "ctx-ports.undocumented-access src/register.ts",
      "fs-ban.direct-filesystem-access src/a.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
