// cinatra#7999: a connector asks no model and ships no skill it does not declare.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as check from "../../../packages/extensions/check/src/index.mjs";

const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const ASKS = "connector.asks-model";
const SKILL = "connector.undeclared-skill";
const SDK = "@cinatra-ai/sdk-extensions";

const manifest = (more = {}, block = {}) => ({
  name: "@example-org/report-connector",
  version: "0.1.0",
  license: "MIT",
  files: ["src", "cinatra", "skills"],
  ...more,
  cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", ...block },
});

/** The findings of the rule: `[rule, file, item]` of each. */
function scan(files, pkg = manifest()) {
  expect(check.connectorModelFindings).toBeTypeOf("function");
  const all = { "package.json": JSON.stringify(pkg), ...files };
  return check.connectorModelFindings(pkg, Object.keys(all), (rel) => all[rel]).map((f) => {
    expect(f.severity).toBeUndefined();
    return f.item === undefined ? [f.rule, f.file] : [f.rule, f.file, f.item];
  });
}
const library = (name, file = "src/run.ts") => [[ASKS, file, `library ${name}`]];
const host = (name, file = "src/run.ts") => [[ASKS, file, `host ${name}`]];
const service = (name) => [[ASKS, "src/run.ts", `service ${name}`]];
const OPENAI = "api.openai.com";

// A connector that writes a summary by itself, as such code is normally written.
const SUMMARY = `import { config } from "./config";

export async function summarize(text: string): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: \`Bearer \${config().apiKey}\`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.5", instructions: "You write short summaries.", input: text }),
  });
  return (await response.json()).output_text;
}
`;
const SUMMARY_WITH_LIBRARY = `import Anthropic from "@anthropic-ai/sdk";

export async function summarize(apiKey: string, text: string) {
  const client = new Anthropic({ apiKey });
  return client.messages.create({ model: "claude-opus-5-6", max_tokens: 500, messages: [{ role: "user", content: text }] });
}
`;

describe("the code of a connector", () => {
  it.each([
    ["a request to the API", SUMMARY, host(OPENAI)],
    ["the library of a provider", SUMMARY_WITH_LIBRARY, library("@anthropic-ai/sdk")],
    ["a part of a library", 'import { Responses } from "openai/resources/responses";', library("openai")],
    ["a default next to a type", 'import OpenAI, { type Response } from "openai";', library("openai")],
    ["an import for its effect", 'import "openai";', library("openai")],
    ["a re-export", 'export { generateText } from "ai";', library("ai")],
    ["a re-export of all", 'export * from "@google/genai";', library("@google/genai")],
    ["an import at run time", 'const sdk = await import("openai");', library("openai")],
    ["an import at run time by a constant", 'const name = "openai"; const sdk = await import(name);', library("openai")],
    ["require", 'const OpenAI = require("openai");', library("openai")],
    ["require of a module", 'const OpenAI = module.require("openai");', library("openai")],
    ["import and require", 'import OpenAI = require("openai");', library("openai")],
    ["the require a bundler writes", 'var sdk = __require("openai");', library("openai")],
    ["createRequire", 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load("openai");', library("openai")],
    ["createRequire in a function", 'import { createRequire } from "node:module"; function sdk() { const load = createRequire(import.meta.url); return load("openai"); }', library("openai")],
    ["createRequire under the name require", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); require("openai");', library("openai")],
    ["require with a declared var", 'declare var require: any; const OpenAI = require("openai");', library("openai")],
    ["require with a declared const", 'declare const require: any; const OpenAI = require("openai");', library("openai")],
    ["require with a declared function", 'declare function require(id: string): any; require("openai");', library("openai")],
    ["createRequire imported under another name", 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url); require("openai");', library("openai")],
    ["createRequire with as", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url) as NodeJS.Require; require("openai");', library("openai")],
    ["createRequire with satisfies", 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url) satisfies NodeJS.Require; load("openai");', library("openai")],
    ["createRequire with ! and in parentheses", 'import { createRequire } from "node:module"; const load = (createRequire(import.meta.url))!; load("openai");', library("openai")],
    ["the require a bundler declares", 'var __require = ((x) => x)(0); var sdk = __require("openai");', library("openai")],
    ["createRequire in place", 'import module from "node:module"; module.createRequire(import.meta.url)("openai");', library("openai")],
    ["a template with a path", "fetch(`https://api.anthropic.com/v1/${path}`);", host("api.anthropic.com")],
    ["a template that goes on at the host", "fetch(`https://api.anthropic.com${path}`);", host("api.anthropic.com")],
    ["an address in a constant", 'const BASE = "https://api.mistral.ai/v1"; fetch(BASE + "/chat/completions");', host("api.mistral.ai")],
    ["a host option", 'https.request({ hostname: "api.openai.com", path: "/v1/responses" });', host(OPENAI)],
    ["a host with a port", 'connect("api.openai.com:443");', host(OPENAI)],
    ["a host in capitals with an end point", 'fetch("https://API.OpenAI.com./v1");', host(OPENAI)],
    ["a host next to a user", 'fetch("https://me@api.openai.com/v1");', host(OPENAI)],
    ["the default of a parameter", 'function ask(base = "https://api.openai.com") {}', host(OPENAI)],
    ["the default of a setting in code", 'const base = settings.baseUrl ?? "https://api.openai.com/v1";', host(OPENAI)],
    ["a key of a table", 'const limits = { "api.openai.com": 3 };', host(OPENAI)],
    ["a command line", 'execSync("curl https://api.openai.com/v1/responses");', host(OPENAI)],
    ["a domain in a constant", 'const DOMAIN = "openai.com"; fetch(`https://api.${DOMAIN}/v1`);', host(OPENAI)],
    ["a string of two parts", 'fetch("https://api." + "openai.com" + "/v1");', host(OPENAI)],
    ["a string cut inside the name", 'const END = ".com"; fetch("https://api.ope" + "nai" + END);', host(OPENAI)],
    ["an escape in a string", 'fetch("https://api.\\x6fpenai.com/v1");', host(OPENAI)],
    ["a line that goes on", 'fetch("https://api.open\\\nai.com/v1");', host(OPENAI)],
    ["the SDK's service by its id", 'ctx.capabilities.resolveProviders("llm-provider-adapter")[0];', service("llm-provider-adapter")],
    ["the SDK's skill service by its id", 'ctx.capabilities.registerProvider("llm-skill-delivery-adapter", impl);', service("llm-skill-delivery-adapter")],
    ["the SDK's service by its constant", `import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "${SDK}";`, service("LLM_PROVIDER_ADAPTER_CAPABILITY")],
    ["a value next to a type", `import { type Helper, LLM_PROVIDER_ADAPTER_CAPABILITY } from "${SDK}";`, service("LLM_PROVIDER_ADAPTER_CAPABILITY")],
    ["a value under another name", `import { LLM_PROVIDER_ADAPTER_CAPABILITY as id, type Helper } from "${SDK}";`, service("LLM_PROVIDER_ADAPTER_CAPABILITY")],
  ])("is refused: %s", (_form, code, expected) => {
    expect(scan({ "src/run.ts": code })).toEqual(expected);
  });

  it("is refused in shown text, which a build turns into a string", () => {
    expect(scan({ "src/view.tsx": "export const V = () => <p>We call api.openai.com for you.</p>;" })).toEqual(host(OPENAI, "src/view.tsx"));
  });

  it.each([
    ["a comment", '// see https://api.openai.com/v1 and import "openai"\nexport {};'],
    ["a type-only import", 'import type OpenAI from "openai"; export type { Response } from "openai/resources";'],
    ["an import of types alone", 'import { type Response } from "openai";'],
    ["the type of a library", 'let client: import("openai").OpenAI | undefined;'],
    ["a type that names a host", 'type Host = "api.openai.com"; interface Row { host: "api.openai.com" }'],
    ["the name of a provider as a value", 'switch (key) { case "openai": return save("openai"); case "ai": return null; }'],
    ["a site of a provider that is no API", 'const help = "https://platform.openai.com/api-keys";'],
    ["a longer host", 'fetch("https://api.openai.com.example.org/v1"); fetch("https://my-api.openai.com/v1");'],
    ["a library with a longer name", 'import x from "openai-tokens"; import y from "@example-org/openai"; import z from "./openai";'],
    ["another host of the same company", 'fetch("https://www.googleapis.com/calendar/v3");'],
    ["the list of tools for an agent", 'ctx.capabilities.registerProvider("llm-toolbox", { impl }); ctx.capabilities.registerProvider("llm-provider-surface", { impl });'],
    ["data of a person for the chat", 'ctx.capabilities.registerProvider("chat-user-context", { impl: { buildSections: () => [`Addresses: ${list}`] } });'],
    ["the description of a tool", 'server.registerTool("report_save", { description: "Save a report. Use it when the person asks for one." }, save);'],
    ["a type next to a value", `import { helper, type LLM_PROVIDER_ADAPTER_CAPABILITY } from "${SDK}"; export { helper, type LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY } from "${SDK}"; helper();`],
    ["a parameter with the name of a require elsewhere", 'import { createRequire } from "node:module"; function a() { const load = createRequire(import.meta.url); return load("node:fs"); } export const b = (load) => load("ai");'],
    ["another import under a new name", 'import { openArchive as open } from "./archive"; const load = open("reports"); load("ai");'],
    ["a function called require", 'export function run(require) { return require("ai"); }'],
    ["a method called require", 'permissions.require("ai"); ctx.module.require("ai");'],
    ["a declaration", 'declare const LLM_PROVIDER_ADAPTER_CAPABILITY: string; declare module "x" { const at = "api.openai.com"; }'],
    ["the types of the adapter", `import type { LlmProviderAdapter } from "${SDK}/llm-provider-adapter-contract";`],
    ["code that a parser cannot read and that names nothing", "const broken = ;"],
  ])("passes: %s", (_form, code) => {
    expect(scan({ "src/run.ts": code, "src/other.ts": SUMMARY })).toEqual(host(OPENAI, "src/other.ts"));
  });

  it("is read in each kind of code file, and in a JSON file", () => {
    for (const ext of ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]) expect(scan({ [`src/run.${ext}`]: 'fetch("https://api.openai.com/v1");' })).toEqual(host(OPENAI, `src/run.${ext}`));
    expect(scan({ "src/config.json": '{ "base": "https:\\/\\/api.openai.com\\/v1" }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/config.json": '{ "base": "https://api.\\u006fpenai.com/v1" }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/config.json": '{ "note": "Allowed:\\n\\tapi.openai.com" }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/config.json": '{ "api.openai.com": [1] }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/config.json": '{ "base": "https://api.openai.com", }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/run.d.ts": SUMMARY, "docs/setup.md": "https://api.openai.com" })).toEqual([]);
  });

  it("stops with an error when a file that names a provider does not parse", () => {
    expect(() => scan({ "src/run.ts": 'const broken = ; fetch("https://api.openai.com");' })).toThrow(check.ScannerError);
  });

  it("ends on a chain of constants that doubles", () => {
    const chain = Array.from({ length: 60 }, (_, i) => `const c${i + 1} = c${i} + c${i};`).join("\n");
    expect(scan({ "src/run.ts": `const c0 = "openai.com";\n${chain}\nfetch(c60); fetch("https://" + "api." + c0);` })).toEqual(host(OPENAI));
    expect(scan({ "src/run.ts": 'const a = b; const b = a; fetch(a + "https://api.openai.com");' })).toEqual(host(OPENAI));
  });
});

describe("which files count", () => {
  const list = (more) => manifest({ files: ["src"], ...more });
  const at = (file) => host(OPENAI, file);
  it.each([
    ["the source, published or not", "src/run.ts", manifest({ files: ["dist"] })],
    ["the folder cinatra, published or not", "cinatra/run.mjs", manifest({ files: ["dist"] })],
    ["a file the manifest lists", "tools/run.ts", list({ files: ["src", "./tools/run.ts"] })],
    ["a folder the manifest lists", "tools/run.ts", list({ files: ["src", "tools/"] })],
    ["the folder before a pattern", "tools/deep/run.ts", list({ files: ["src", "tools/**/*.ts"] })],
    ["the files with an ending, further down", "tools/deep/run.ts", list({ files: ["tools/**/*.ts"] })],
    ["the files with an ending, in any folder", "tools/run.ts", list({ files: ["**/*.TS"] })],
    ["the files with an ending, at the root", "run.js", list({ files: ["./*.js"] })],
    ["the folder before another pattern", "tools/run.ts", list({ files: ["src", "tools/r*"] })],
    ["every file, with another pattern at the start", "tools/run.ts", list({ files: ["{dist,lib}/**"] })],
    ["a file that an entry with ! takes out", "tools/run.ts", list({ files: ["src", "tools", "!tools/run.ts"] })],
    ["every file, with an empty list", "tools/run.ts", list({ files: [] })],
    ["every file, without a list", "tools/run.ts", list({ files: undefined })],
    ["main without ./", "tools/run.js", list({ main: "tools/run" })],
    ["bin", "tools/run.js", list({ bin: { report: "tools/run.js" } })],
    ["exports", "tools/run.test.js", list({ exports: { ".": { import: "./tools/run.test.js" } } })],
    ["imports", "tools/run.js", list({ imports: { "#run": "./tools/run.js" } })],
    ["the cinatra block", "tools/run.ts", manifest({ files: ["src"] }, { serverEntry: "./tools/run" })],
  ])("reads %s", (_place, file, pkg) => {
    expect(scan({ [file]: SUMMARY }, pkg)).toEqual(at(file));
  });

  it.each([
    ["an import", "../tools/run", "tools/run.ts"],
    ["an import of a test file", "../tools/run.test.ts", "tools/run.test.ts"],
    ["a test file next to it", "./run.test", "src/run.test.ts"],
    ["data of the tests", "./__tests__/data", "src/__tests__/data.ts"],
    ["the source behind a .js", "../tools/run.js", "tools/run.ts"],
    ["the index of a folder", "../tools", "tools/index.ts"],
    ["the index of the folder above", "..", "index.ts"],
    ["a JSON file", "../tools/run.json", "tools/run.json"],
    ["a string of two parts", '../tools/" + "run.ts', "tools/run.ts"],
  ])("follows the path of %s", (_form, path, file) => {
    const text = file.endsWith(".json") ? '{ "base": "https://api.openai.com/v1" }' : SUMMARY;
    expect(scan({ "src/index.ts": `import("${path}");`, [file]: text }, list())).toEqual(at(file));
    expect(scan({ "src/index.ts": "export {};", [file]: text }, list())).toEqual([]);
  });

  it.each([
    ["export ... from", 'export { run } from "../tools/run";'],
    ["export of all", 'export * from "../tools/run";'],
    ["an import for its effect", 'import "../tools/run";'],
    ["require", 'require("../tools/run");'],
    ["import and require", 'import run = require("../tools/run");'],
    ["createRequire", 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load("../tools/run");'],
    ["a path in a constant", 'const at = "../tools/run"; await import(at);'],
  ])("follows %s", (_form, code) => {
    expect(scan({ "src/index.ts": code, "tools/run.ts": SUMMARY }, list())).toEqual(at("tools/run.ts"));
  });

  it("follows a file that a file found so names", () => {
    expect(scan({ "src/index.ts": 'import "../tools/a";', "tools/a.ts": 'import("./deep/b.mjs");', "tools/deep/b.mjs": SUMMARY }, list())).toEqual(at("tools/deep/b.mjs"));
  });

  it.each([
    ["a file with the same end elsewhere", { "src/index.ts": 'import "./run";', "src/run.ts": "export {};", "src/__tests__/run.ts": SUMMARY, "src/deep/run.test.ts": SUMMARY }, list()],
    ["the end of a path of the manifest", { "index.js": "export {};", "src/__tests__/index.js": SUMMARY }, list({ main: "./index.js", exports: "./index.js" })],
    ["a longer name", { "src/index.ts": 'import "../tools/run";', "tools/run.ts": "export {};", "tools/run-all.ts": SUMMARY, "tools/run/index.ts": SUMMARY }, list()],
    ["the other files of a named folder", { "src/index.ts": 'import "../tools";', "tools/index.ts": "export {};", "tools/run.ts": SUMMARY }, list()],
    ["the start of a path put together", { "src/index.ts": 'import("../tools/" + name); import(("../tools/run") + end); import(`../tools/${name}`); import(`../tools/run${end}`);', "tools/index.ts": SUMMARY, "tools/run.ts": SUMMARY }, list()],
    ["a string that loads nothing", { "src/index.ts": 'glob("../tools/run?.ts"); glob("../tools/*.ts"); save("../tools/run"); if (value === "..") stop();', "tools/run.ts": SUMMARY, "index.ts": SUMMARY }, list()],
    ["a path with a query, not read yet", { "src/index.ts": 'import text from "../tools/run.ts?raw";', "tools/run.ts": SUMMARY }, list()],
    ["a pattern of the manifest", { "tools/run.ts": SUMMARY }, list({ exports: { "./*": "./tools/*.ts" } })],
    ["the end of a path after a part put together", { "src/index.ts": 'import(`../tools/${name}/../run`);', "tools/run.ts": SUMMARY }, list()],
    ["the tools of a repository, another pattern in another folder", { "tools/run.ts": SUMMARY }, list({ files: ["src", "dist/r*"] })],
    ["the tools of a repository, files with an ending in and below another folder", { "tools/run.ts": SUMMARY }, list({ files: ["src", "dist/**/*.ts"] })],
    ["the tools of a repository, files with an ending", { "run.ts": SUMMARY, "tools/run.ts": SUMMARY, "tools/SKILL.md": "x", ".claude/skills/release/SKILL.md": "x" }, list({ files: ["src", "*.md", "dist/*.ts"] })],
    ["a type of a test file", { "src/index.ts": 'import type { Data } from "../tools/run.test"; import { type Row } from "./__tests__/data";', "tools/run.test.ts": SUMMARY, "src/__tests__/data.ts": SUMMARY }, list()],
    ["a path above the package", { "src/index.ts": 'import "../../tools/run";', "tools/run.ts": SUMMARY }, list()],
    ["a script of the repository", { "tools/run.mjs": SUMMARY }, list({ scripts: { try: "./tools/run.mjs" } })],
    ["the tools of a repository, a pattern in another folder", { "tools/run.ts": SUMMARY, ".claude/skills/release/SKILL.md": "x" }, list({ files: ["src", "dist/**/*.js"] })],
    ["a test file that does not parse", { "src/run.test.ts": 'const broken = ; fetch("https://api.openai.com");' }, list()],
  ])("leaves out %s", (_form, files, pkg) => {
    expect(scan(files, pkg)).toEqual([]);
  });
});

describe("the manifest and the bundled packages", () => {
  const item = (name) => [[ASKS, "package.json", name]];
  it.each([
    ["dependencies", { dependencies: { openai: "^6" } }, 'dependencies["openai"]'],
    ["optionalDependencies", { optionalDependencies: { ollama: "^1" } }, 'optionalDependencies["ollama"]'],
    ["peerDependencies", { peerDependencies: { "@google/genai": "^1" } }, 'peerDependencies["@google/genai"]'],
    ["an alias", { dependencies: { writer: "npm:openai@^6" } }, 'dependencies["writer"]'],
    ["bundledDependencies", { bundledDependencies: ["groq-sdk"] }, 'bundledDependencies["groq-sdk"]'],
    ["bundleDependencies", { bundleDependencies: ["groq-sdk"] }, 'bundleDependencies["groq-sdk"]'],
    ["imports", { imports: { "#writer": { node: "openai/index.mjs" } } }, 'imports["#writer"]'],
  ])("is refused: %s", (_form, more, expected) => {
    expect(scan({}, manifest(more))).toEqual(item(expected));
  });

  it("passes other packages and development dependencies", () => {
    expect(scan({}, manifest({ devDependencies: { openai: "^6" }, dependencies: { "openai-tokens": "1", zod: "^4", mine: "npm:zod@4" }, imports: { "#x": "./src/x.js" } }))).toEqual([]);
  });

  it("is read for addresses, in any field", () => {
    expect(scan({}, manifest({ config: { base: "https://api.openai.com/v1" } }))).toEqual(host(OPENAI, "package.json"));
    expect(scan({}, manifest({}, { settings: { "api.openai.com": true } }))).toEqual(host(OPENAI, "package.json"));
    expect(scan({}, manifest({ homepage: "https://platform.openai.com" }))).toEqual([]);
  });

  const at = (file, name) => [[ASKS, file, `library ${name}`]];
  it.each([
    ["the folder of a library, no manifest", { "node_modules/openai/index.js": "" }, at("node_modules/openai", "openai")],
    ["the folder of a library, once", { "node_modules/openai/package.json": '{"name":"openai"}', "node_modules/openai/lib/a.js": "", "node_modules/openai/README.md": "" }, at("node_modules/openai", "openai")],
    ["the folder of a library with a scope", { "node_modules/@google/genai/dist/index.mjs": "" }, at("node_modules/@google/genai", "@google/genai")],
    ["the folder of a library deeper down", { "node_modules/a/node_modules/openai/index.js": "" }, at("node_modules/a/node_modules/openai", "openai")],
    ["a folder of the source", { "src/node_modules/openai/index.js": "" }, at("src/node_modules/openai", "openai")],
    ["the name of a library in another folder", { "node_modules/writer/package.json": '{"name":"@anthropic-ai/sdk"}' }, at("node_modules/writer/package.json", "@anthropic-ai/sdk")],
    ["an address in the code", { "node_modules/a/index.js": 'fetch("https://api.openai.com/v1");' }, host(OPENAI, "node_modules/a/index.js")],
    ["an address in a JSON file", { "node_modules/a/config.json": '{"base":"https:\\/\\/api.openai.com"}' }, host(OPENAI, "node_modules/a/config.json")],
    ["an address in the manifest", { "node_modules/a/package.json": '{"name":"a","config":{"base":"https://api.openai.com"}}' }, host(OPENAI, "node_modules/a/package.json")],
  ])("under node_modules is refused: %s", (_form, files, expected) => {
    expect(scan(files)).toEqual(expected);
  });

  it.each([
    ["other packages", { "node_modules/a/package.json": '{"name":"a","dependencies":{"x":"1"}}', "node_modules/a/index.js": '// api.openai.com\nrequire("openai");' }],
    ["a longer name, and a folder inside a package", { "node_modules/openai-tokens/index.js": "", "node_modules/a/openai/index.js": "", "node_modules/@example-org/openai/index.js": "" }],
    ["the name of a library in a manifest inside a package", { "node_modules/a/esm/package.json": '{"name":"openai"}' }],
    ["tests and declarations", { "node_modules/a/run.test.js": SUMMARY, "node_modules/a/index.d.ts": 'declare const at: "api.openai.com";' }],
  ])("under node_modules passes: %s", (_form, files) => {
    expect(scan(files)).toEqual([]);
  });
});

describe("a connector that is a model provider, and packages of another kind", () => {
  const files = { "src/run.ts": `${SUMMARY_WITH_LIBRARY}\n${SUMMARY.replace("summarize", "again")}`, "node_modules/openai/package.json": '{"name":"openai"}' };
  const dependencies = { openai: "^6" };
  it("may ask a model when the manifest declares the provider", () => {
    expect(scan(files, manifest({ dependencies }, { llmProvider: { abiVersion: 2, provider: "example" } }))).toEqual([]);
  });
  it.each([[undefined], [null], [true], [{}], [{ provider: " " }], [{ provider: 1 }]])("may not with cinatra.llmProvider %j", (llmProvider) => {
    expect(scan(files, manifest({ dependencies }, { llmProvider })).length).toBe(4);
  });
  it("reads no other kind", () => {
    for (const kind of ["agent", "skill", "artifact", "workflow"]) expect(scan({ ...files, "skills/x/SKILL.md": "x" }, manifest({ dependencies }, { kind }))).toEqual([]);
  });
});

describe("a skill in a connector", () => {
  const skill = (file) => [[SKILL, file]];
  const declared = (capabilities) => manifest({}, { capabilities });
  it("passes where the manifest declares it", () => {
    expect(scan({ "skills/writer/SKILL.md": "x", "skills/writer/references/style.md": "x" }, declared({ "widget-chat.writer": "writer" }))).toEqual([]);
  });
  it.each([
    ["not declared", "skills/writer/SKILL.md", undefined],
    ["another name declared", "skills/writer/SKILL.md", { "widget-chat.reader": "reader" }],
    ["the key alone declared", "skills/writer/SKILL.md", { writer: true }],
    ["declared as a list", "skills/writer/SKILL.md", ["writer"]],
    ["in the source", "src/writer/SKILL.md", { "x.writer": "writer" }],
    ["one folder too deep", "skills/group/writer/SKILL.md", { "x.writer": "writer" }],
    ["at the root of the skills", "skills/SKILL.md", { "x.writer": "skills" }],
    ["in the folder cinatra", "cinatra/skills/writer/SKILL.md", { "x.writer": "writer" }],
    ["in a bundled package", "node_modules/helper/skills/writer/SKILL.md", { "x.writer": "writer" }],
  ])("is refused: %s", (_form, file, capabilities) => {
    expect(scan({ [file]: "x" }, declared(capabilities))).toEqual(skill(file));
  });
  it("counts in a listed folder, and not among the tools of the repository", () => {
    expect(scan({ "prompts/SKILL.md": "x" }, manifest({ files: ["src", "prompts"] }))).toEqual(skill("prompts/SKILL.md"));
    expect(scan({ ".claude/skills/release/SKILL.md": "x" })).toEqual([]);
  });
  it("is asked of a model provider too", () => {
    expect(scan({ "skills/writer/SKILL.md": "x" }, manifest({}, { llmProvider: { provider: "example" } }))).toEqual(skill("skills/writer/SKILL.md"));
  });
});

// ---- the two ways CI and a submission call the rule ----

const base = {
  "README.md": `# Report connector

This connector lets a team save reports in a shared archive and read them back later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`,
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "src/config.ts": 'export const config = () => ({ apiKey: "" });',
};
const NAMES = [ASKS, SKILL];
const ours = (findings) => findings.filter((f) => NAMES.includes(f.rule)).map((f) => [f.rule, f.file]).sort();

function gate(files) {
  const packageDir = mkdtempSync(join(tmpdir(), "connector-model-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const result = runConformanceGate({ packageDir, sdkRoot, strict: true });
    expect(result.infra).toBe(false);
    return { conform: result.conform, refused: ours(result.blocking), warned: ours(result.advisory) };
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}
const listed = (files) => ours(check.checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings);

it("the check of a repository refuses the connector and passes the correct one", () => {
  const good = { ...base, "package.json": JSON.stringify(manifest()), "src/index.ts": 'export const save = (r) => fetch("https://reports.example.org/v1", r);', "tools/eval.ts": SUMMARY, "node_modules/openai/index.js": SUMMARY };
  expect(gate(good)).toEqual({ conform: true, refused: [], warned: [] });
  expect(gate({ ...good, "src/index.ts": SUMMARY })).toEqual({ conform: false, refused: [[ASKS, "src/index.ts"]], warned: [] });
  expect(gate({ ...good, "skills/writer/SKILL.md": "x", "package.json": JSON.stringify(manifest({ files: ["src", "cinatra"] })) }).refused).toEqual([[SKILL, "skills/writer/SKILL.md"]]);
  expect(gate({ ...good, "src/node_modules/mine/package.json": '{"name":"mine"}', "src/node_modules/mine/index.js": 'fetch("https://api.openai.com");' }).refused).toEqual([[ASKS, "src/node_modules/mine/index.js"]]);
  // A package that bundles another at its root is refused before its files are listed.
  expect(gate({ ...good, "package.json": JSON.stringify(manifest({ dependencies: { mine: "1" }, bundledDependencies: ["mine"] })) }).conform).toBe(false);
});

it("the check of a list of files refuses the same", () => {
  const good = { ...base, "package.json": JSON.stringify(manifest()), "src/index.ts": "export {};" };
  expect(listed(good)).toEqual([]);
  expect(listed({ ...good, "src/index.ts": SUMMARY, "skills/writer/SKILL.md": "x", "node_modules/openai/index.js": "" })).toEqual([
    [ASKS, "node_modules/openai"],
    [ASKS, "src/index.ts"],
    [SKILL, "skills/writer/SKILL.md"],
  ]);
});

it("both checks read the same files", () => {
  const good = { ...base, "package.json": JSON.stringify(manifest({ files: ["src"] })), "src/index.ts": 'import "../tools/run.test.ts"; import "./save";', "src/save.ts": "export {};" };
  for (const [files, expected] of [
    [{ "tools/run.test.ts": SUMMARY, "tools/eval.ts": SUMMARY, "src/__tests__/save.ts": SUMMARY }, [[ASKS, "tools/run.test.ts"]]],
    [{ "cinatra/run.mjs": SUMMARY, "tools/skills/x/SKILL.md": "x" }, [[ASKS, "cinatra/run.mjs"]]],
    [{ "package.json": JSON.stringify(manifest({ files: ["src"], config: { base: "https://api.openai.com" } })) }, [[ASKS, "package.json"]]],
  ]) {
    expect(gate({ ...good, ...files }).refused).toEqual(expected);
    expect(listed({ ...good, ...files })).toEqual(expected);
  }
});

it("the table names each provider, library and host once, with a reason", () => {
  const rows = check.MODEL_PROVIDERS;
  expect(rows).toBeDefined();
  const names = rows.flatMap((row) => [...row.libraries, ...row.hosts]);
  expect(new Set(names).size).toBe(names.length);
  expect(new Set(rows.map((row) => row.provider)).size).toBe(rows.length);
  for (const row of rows) {
    expect(row.reason.length, row.provider).toBeGreaterThan(20);
    for (const name of row.hosts) expect(new URL(`https://${name}/`).hostname).toBe(name);
  }
});
