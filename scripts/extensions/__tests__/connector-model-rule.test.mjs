// cinatra#7999: a connector asks no model. What belongs to a model is read from
// the connectors that declare a model provider, so no provider is named here.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { pinnedPacks, readPinnedPack } from "../../audit/lib/assert-extensions-cloned.mjs";
import { optionalPackages, requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

// The check is run with a list of made-up names, so that a new pin, which can take any name from the list that ships or
// add one, changes no result here. One test below reads the list that ships and compares it with the pins.
vi.mock("../../../packages/extensions/check/src/model-provider-facts.mjs", () => ({
  PINNED_MODEL_FACTS: { libraries: ["@spark/sdk"], hosts: ["api.spark.example"] },
}));

const root = fileURLToPath(new URL("../../../", import.meta.url));
const RULE = "connector.asks-model";

const README = `# Report Connector

Reads the reports of a made-up service, so that an agent can work with them. It lists the reports that a person may see and hands the text of one report over. It changes nothing at the service and it writes nothing itself.

## Capabilities

- List the reports that a person may see.
- Read the text of one report.
`;

/** A made-up connector: the code of `src/index.ts`, more of its manifest, more of its `cinatra` block, more files. */
const connector = (code, { manifest = {}, block = {}, more = {} } = {}) => ({
  "package.json": JSON.stringify({
    name: "@example-org/report-connector",
    version: "0.1.0",
    license: "MIT",
    files: ["src", "cinatra"],
    ...manifest,
    cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", serverEntry: "./src/index.ts", ...block },
  }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "README.md": README,
  "src/index.ts": code,
  ...more,
});

const NONE = "export {};\n";
/** A declaration of a model provider as the manifest check asks for it. */
const llmProvider = {
  abiVersion: 2,
  provider: "made-up",
  capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
  models: { default: "made-up-1", allowed: ["made-up-1"] },
  defaultCapable: false,
  wizardEligible: false,
};
const DOCS = "https://docs.spark.example/start";
/** A made-up connection to a model: a library, a host, a general library, a link in a page, a comment and a test. */
const PROVIDER = connector('import { Spark } from "@spark/sdk";\nconst API = "https://api.spark.example";\nexport const list = () => [new Spark(), fetch(`${API}/v1/models`)];\n', {
  manifest: { name: "@example-org/spark-connector", dependencies: { "@spark/sdk": "^1.0.0", zod: "^4.0.0" } },
  block: { llmProvider: { ...llmProvider, provider: "spark" }, serverExternalPackages: ["@spark/sdk"] },
  more: {
    "src/page.tsx": `// ${DOCS}\nexport const Page = () => <a href="${DOCS}">Help</a>;\n`,
    "src/index.test.ts": 'export const OTHER = "https://test.example/v1";\n',
  },
});

const asPackage = (all) => ({ pkg: JSON.parse(all["package.json"]), files: Object.keys(all), readText: (rel) => all[rel] });
const refusals = (findings) => findings.filter((f) => f.rule === RULE).map((f) => [f.file, f.item]);

/** The same manifest without its declaration of a model provider. */
const undeclared = (pkg) => ({ ...pkg, cinatra: Object.fromEntries(Object.entries(pkg.cinatra).filter(([key]) => key !== "llmProvider")) });

/** What a declared provider names, and which of it is not refused when the same package does not declare itself. */
function namedBy({ pkg, files, readText }) {
  const facts = rules.modelFactsOf(pkg, files, readText);
  const items = rules.connectorModelFindings(undeclared(pkg), files, readText, facts).map((f) => f.item);
  // A library is a dependency of its provider, so its manifest is refused however the code loads it.
  const libraryPasses = (name) => !items.some((item) => item === `library ${name}` || item.endsWith(`ependencies ${name}`));
  return { ...facts, passing: [...facts.libraries.filter(libraryPasses), ...facts.hosts.filter((host) => !items.includes(`host ${host}`))] };
}

/** What the rule refuses in `all`, a connector that stands beside the made-up provider, or beside these providers. */
const beside = (all, ...providers) => refusals(rules.connectorModelFindingsTogether([...(providers.length ? providers : [PROVIDER]), all].map(asPackage)));

const LIBRARY = ["src/index.ts", "library @spark/sdk"];
const HOST = ["src/index.ts", "host api.spark.example"];

// The violation as it is written every day.
const SUMMARY = `import { Spark } from "@spark/sdk";
export async function summary(text: string) {
  const answer = await new Spark().ask({ input: "Summarize: " + text });
  return answer.text;
}
`;
const REQUEST = `export const summary = (text: string) =>
  fetch("https://api.spark.example/v1/ask", { method: "POST", body: JSON.stringify({ input: text }) });
`;
const SERVICE = `export const adapter = (ctx: any) => ctx.capabilities.resolveProviders("llm-provider-adapter")[0]?.impl.createAdapter();
`;

describe("a connector that uses what a declared model provider names", () => {
  it("the provider's facts are its external library and the host it calls, no general library, link, comment or test", () => {
    const { pkg, files, readText } = asPackage(PROVIDER);
    expect(rules.modelFactsOf(pkg, files, readText)).toEqual({ libraries: ["@spark/sdk"], hosts: ["api.spark.example"] });
    expect(rules.modelFactsOf(undeclared(pkg), files, readText)).toEqual({ libraries: [], hosts: [] });
  });

  it.each([
    ["an import", PROVIDER["src/index.ts"]],
    ["require()", 'import { createRequire } from "node:module";\nexport const load = () => createRequire(import.meta.url)("@spark/sdk");\nexport const API = "https://api.spark.example";\n'],
  ])("a provider that loads its library with %s is refused when it does not declare itself", (_how, code) => {
    expect(namedBy(asPackage({ ...PROVIDER, "src/index.ts": code }))).toEqual({ libraries: ["@spark/sdk"], hosts: ["api.spark.example"], passing: [] });
  });

  it.each([
    ["a summary with a library", SUMMARY, LIBRARY],
    ["a summary with a request", REQUEST, HOST],
    ["a subpath of a library", 'import { files } from "@spark/sdk/files";\nexport default files;\n', LIBRARY],
    ["a library passed on", 'export { Spark } from "@spark/sdk";\n', LIBRARY],
    ["a library passed on whole", 'export * from "@spark/sdk";\n', LIBRARY],
    ["a library loaded for its effect", 'import "@spark/sdk";\n', LIBRARY],
    ["a value beside a type", 'import { type Options, Spark } from "@spark/sdk";\nexport default Spark;\n', LIBRARY],
    ["a default beside a type", 'import Spark, { type Options } from "@spark/sdk";\nexport default Spark;\n', LIBRARY],
    ["an address that ends in a value", "export const ask = (path: string) => fetch(`https://api.spark.example${path}`);\n", HOST],
    ["an address with a value in its path", "export const ask = (id: string) => fetch(`https://api.spark.example/v1/ask/${id}`);\n", HOST],
    ["an address held in a constant", 'const BASE = "https://api.spark.example";\nexport default BASE;\n', HOST],
    ["an address with upper-case letters", 'export const ask = () => fetch("https://API.Spark.Example/v1/ask");\n', HOST],
    ["a socket", 'export const open = () => new WebSocket("wss://api.spark.example/v1/live");\n', HOST],
  ])("is refused: %s", (_what, code, finding) => {
    expect(beside(connector(code))).toEqual([finding]);
  });

  it.each([
    ["the name", 'export const ask = async () => new (await import("@spark/sdk")).Spark();\n'],
    ["a subpath", "export const ask = () => import(`@spark/sdk/client`);\n"],
    ["the name with a type", 'export const ask = () => import("@spark/sdk" as const);\n'],
    ["the name in brackets with another type", 'export const ask = () => import(("@spark/sdk" satisfies string));\n'],
  ])("is refused with a library that is loaded with import(), by %s", (_what, code) => {
    expect(beside(connector(code))).toEqual([LIBRARY]);
  });

  it.each(rules.SOURCE_EXTENSIONS)("is refused with a library that a file with the ending %s loads with import()", (ending) => {
    const file = `dist/a${ending}`;
    const code = 'export const load = () => import("@spark/sdk");\n';
    expect(beside(connector(NONE, { manifest: { files: ["dist"] }, more: { [file]: code } }))).toEqual([[file, "library @spark/sdk"]]);
  });

  // red-first-pin: passes with an import() of another module, or one that is only a type
  it("passes with an import() of another module, or one that is only a type", () => {
    const code = `export type Sdk = typeof import("@spark/sdk");
export const others = [import("@spark/sdk-colors"), import("zod"), import("./lib")];
`;
    expect(beside(connector(code))).toEqual([]);
  });

  it("is refused with a host whose letters an address writes in another form", () => {
    const provider = Object.fromEntries(Object.entries(PROVIDER).map(([path, text]) => [path, text.replaceAll("api.spark.example", "api.fünke.example")]));
    expect(beside(connector('export const ask = () => fetch("https://api.fünke.example/v1/ask");\n'), provider)).toEqual([["src/index.ts", "host api.xn--fnke-0ra.example"]]);
  });

  it.each(["dependencies", "optionalDependencies", "peerDependencies"])("is refused with a library in %s", (field) => {
    expect(beside(connector(NONE, { manifest: { [field]: { "@spark/sdk": "^1.0.0" } } }))).toEqual([["package.json", `${field} @spark/sdk`]]);
  });

  it("is refused in every file it ships, each fault once", () => {
    const all = connector(SUMMARY + REQUEST + REQUEST.replace("summary", "again"), {
      manifest: { files: ["src", "cinatra", "lib"] },
      more: { "lib/ask.mjs": REQUEST.replace(": string", "") },
    });
    expect(beside(all)).toEqual([["lib/ask.mjs", "host api.spark.example"], HOST, LIBRARY]);
  });

  it.each([
    ["dist", ["dist/ask.mjs"]],
    ["dist/*", ["dist/ask.mjs"]],
    ["dist/**", ["dist/ask.mjs"]],
    ["dist/**/*", ["dist/ask.mjs"]],
    [".//dist//", ["dist/ask.mjs"]],
    // Any other pattern counts as everything.
    ["dist/*/*", ["dist/ask.mjs", "tools/ask.mjs"]],
    ["dist/**/*.mjs", ["dist/ask.mjs", "tools/ask.mjs"]],
    ["*", ["dist/ask.mjs", "tools/ask.mjs"]],
  ])("reads what `files` publishes with the entry %s", (entry, read) => {
    const ask = SERVICE.replace(": any", "");
    const all = connector(NONE, { manifest: { files: [entry] }, more: { "dist/ask.mjs": ask, "tools/ask.mjs": ask } });
    expect(beside(all)).toEqual(read.map((file) => [file, "service llm-provider-adapter"]));
  });

  it("is read to its end in a packed file, where thousands of calls stand in one expression", () => {
    const calls = Array.from({ length: 20_000 }, (_, index) => `f(${index})`);
    const packed = (first, last) => connector(NONE, { manifest: { files: ["dist"] }, more: { "dist/index.js": `${[first, ...calls, last].join(",")};\n` } });
    const [service, address] = ['ask("llm-provider-adapter")', 'fetch("https://api.spark.example/v1")'];
    const refused = [["dist/index.js", "host api.spark.example"], ["dist/index.js", "service llm-provider-adapter"]];
    expect(beside(packed("f()", "f()"))).toEqual([]);
    expect(beside(packed(service, address))).toEqual(refused);
    expect(beside(packed(address, service))).toEqual(refused);
  });

  it("reads a folder below another that an entry writes with two slashes", () => {
    const all = connector(NONE, { manifest: { files: ["dist//web"] }, more: { "dist/web/ask.mjs": SERVICE.replace(": any", "") } });
    expect(beside(all)).toEqual([["dist/web/ask.mjs", "service llm-provider-adapter"]]);
  });

  it("a provider that joins is covered beside the first, with nothing changed here", () => {
    const joined = Object.fromEntries(Object.entries(PROVIDER).map(([path, text]) => [path, text.replaceAll("spark", "ember")]));
    const both = connector(SUMMARY + REQUEST + (SUMMARY + REQUEST).replaceAll("spark", "ember"));
    const first = [HOST, LIBRARY];
    const second = [["src/index.ts", "host api.ember.example"], ["src/index.ts", "library @ember/sdk"]];
    expect(beside(both, PROVIDER)).toEqual(first);
    for (const order of [[PROVIDER, joined], [joined, PROVIDER]]) expect(beside(both, ...order).sort()).toEqual([...first, ...second].sort());
  });

  it("a provider may name neither a library nor a host, and then adds nothing to the rule", () => {
    const code = "export const ask = (address: string) => fetch(address);\n";
    const plain = connector(code, { block: { llmProvider } });
    expect(namedBy(asPackage(plain))).toEqual({ libraries: [], hosts: [], passing: [] });
    expect(beside(connector(code), plain)).toEqual([]);
    expect(beside(connector(SUMMARY + REQUEST), plain, PROVIDER)).toEqual([HOST, LIBRARY]);
  });

  it("a file with an address that does not parse is an error beside the providers, also when they name no host, and in one package alone", () => {
    // red-first-expect: to throw an error
    const broken = connector('export const ask = () => fetch("https://api.spark.example/v1/ask";\n');
    const hostless = { ...PROVIDER, "src/index.ts": 'import { Spark } from "@spark/sdk";\nexport default Spark;\n' };
    const nameless = connector(NONE, { block: { llmProvider } });
    expect(namedBy(asPackage(hostless))).toEqual({ libraries: ["@spark/sdk"], hosts: [], passing: [] });
    for (const provider of [PROVIDER, hostless, nameless]) expect(() => beside(broken, provider)).toThrow("src/index.ts does not parse");
    expect(() => listed(broken)).toThrow("src/index.ts does not parse");
  });

  // Every file parses first, whatever the connector declares; only then a declared provider is exempt from the question who asks a model.
  describe.each([
    ["declares a model provider", { llmProvider }, []],
    ["declares none", {}, [HOST, LIBRARY]],
  ])("a connector that %s", (_who, block, asks) => {
    const facts = { libraries: ["@spark/sdk"], hosts: ["api.spark.example"] };
    const check = (code, more) => {
      const { pkg, files, readText } = asPackage(connector(code, { block, more }));
      return refusals(rules.connectorModelFindings(pkg, files, readText, facts));
    };
    const BROKEN = { "src/broken.ts": "export const x = ;\n" };

    // red-first-pin: a connector that declares a model provider is read for what it asks when every file parses
    // red-first-pin: a connector that declares none is read for what it asks when every file parses
    it("is read for what it asks when every file parses", () => {
      expect(check(NONE, { "src/other.ts": NONE })).toEqual([]);
      expect(check(SUMMARY + REQUEST, { "src/other.ts": NONE })).toEqual(asks);
    });

    it.each([
      ["that nothing imports", NONE],
      ["that its start file imports", 'export { x } from "./broken";\n'],
    ])("is an error with a broken file %s", (_how, code) => {
      // red-first-expect: to throw an error
      expect(() => check(code, BROKEN)).toThrow("src/broken.ts does not parse");
    });
  });

  it("is refused with an address whose slashes are escaped, and a provider that writes its own so is fine", () => {
    const escaped = 'export const BASE = "https:\\/\\/api.spark.example\\/v1";\n';
    expect(beside(connector(escaped))).toEqual([HOST]);
    expect(namedBy(asPackage({ ...PROVIDER, "src/index.ts": escaped }))).toEqual({ libraries: ["@spark/sdk"], hosts: ["api.spark.example"], passing: [] });
  });

  it("passes when the connector declares a model provider itself", () => {
    const own = (block) => beside(connector(SUMMARY + REQUEST + SERVICE, { block, manifest: { dependencies: { "@spark/sdk": "^1.0.0" } } }));
    expect(own({ llmProvider })).toEqual([]);
    expect(own({})).toEqual([["package.json", "dependencies @spark/sdk"], HOST, LIBRARY, ["src/index.ts", "service llm-provider-adapter"]]);
  });

  it("passes with a general library that the provider uses too", () => {
    expect(beside(connector('import { z } from "zod";\nexport default z;\n', { manifest: { dependencies: { zod: "^4.0.0" } } }))).toEqual([]);
  });

  it("passes with an external package that the provider lists and does not depend on", () => {
    const provider = { ...PROVIDER, "package.json": PROVIDER["package.json"].replace('["@spark/sdk"]', '["@spark/sdk","sharp"]') };
    expect(beside(connector('import sharp from "sharp";\nexport default sharp;\n', { manifest: { dependencies: { sharp: "^1.0.0" } } }), provider)).toEqual([]);
  });

  it("passes with a library that is a development dependency only", () => {
    expect(beside(connector(NONE, { manifest: { devDependencies: { "@spark/sdk": "^1.0.0" } } }))).toEqual([]);
  });

  // Every folder but `scripts` is published here, so only the name of the file or of its folder keeps it from being read.
  it.each([
    ["a test beside the code", "src/index.test.ts"],
    ["a spec beside the code", "src/index.spec.ts"],
    ["a file in __tests__", "src/__tests__/helper.ts"],
    ["a file in tests", "tests/helper.ts"],
    ["a file in test", "test/helper.ts"],
    ["a type declaration", "src/spark.d.ts"],
    ["an installed package", "src/node_modules/helper/index.js"],
    ["a tool that is not published", "scripts/ask.mjs"],
  ])("does not read %s", (_what, file) => {
    const manifest = { files: ["src", "cinatra", "tests", "test", "lib"] };
    const code = 'import { Spark } from "@spark/sdk";\nexport default Spark;\n';
    expect(beside(connector(NONE, { manifest, more: { [file]: code } }))).toEqual([]);
    expect(beside(connector(NONE, { manifest, more: { "lib/ask.mjs": code } }))).toEqual([["lib/ask.mjs", "library @spark/sdk"]]);
  });

  it.each([
    ["the whole import", 'import type { Spark } from "@spark/sdk";\nexport type Client = Spark;\n'],
    ["a default import", 'import type Spark from "@spark/sdk";\nexport type Client = Spark;\n'],
    ["the module as a whole", 'import type * as sdk from "@spark/sdk";\nexport type Client = sdk.Spark;\n'],
    ["each name", 'import { type Options, type Spark } from "@spark/sdk";\nexport type Both = [Options, Spark];\n'],
    ["a type passed on", 'export type { Options } from "@spark/sdk";\n'],
    ["each name passed on", 'export { type Options } from "@spark/sdk";\n'],
    ["all types passed on", 'export type * from "@spark/sdk";\n'],
  ])("passes with an import of types only: %s", (_what, code) => {
    expect(beside(connector(code, { manifest: { devDependencies: { "@spark/sdk": "^1.0.0" } } }))).toEqual([]);
  });

  // The text stands in the code and is gone when it runs.
  it.each([
    ["a comment", (text) => `// "${text}"\nexport const x = 1;\n`],
    ["the type of a constant", (text) => `export const x = (id: string) => { const own: "${text}" | string = id; return own; };\n`],
    ["a type alias", (text) => `export type Id = "${text}";\n`],
    ["an interface", (text) => `export interface Row { id: "${text}" }\n`],
    ["an export of types only", (text) => `type Id = string;\nexport type { Id as "${text}" };\n`],
    ["a type in a mixed export", (text) => `type Id = string;\nconst x = 1;\nexport { x, type Id as "${text}" };\n`],
    ["types passed on whole under a name", (text) => `export type * as "${text}" from "./names";\n`],
    ["an import of types only", (text) => `import type { "${text}" as Id } from "./names";\nexport type Own = Id;\n`],
    ["a type in a mixed import", (text) => `import { x, type "${text}" as Id } from "./names";\nexport const own = (id: Id) => [x, id];\n`],
    ["the module of an import of types only", (text) => `import type { Id } from "${text}";\nexport type Own = Id;\n`],
    ["the module of a type import with require", (text) => `import type names = require("${text}");\nexport type Own = names.Id;\n`],
    ["a module that is only declared", (text) => `declare module "${text}" {\n  export const x: string;\n}\nexport const own = 1;\n`],
    ["an enum that is only declared", (text) => `declare enum Id { Own = "${text}" }\nexport type Own = Id;\n`],
    ["the name of an interface's member", (text) => `export interface Row { "${text}": string }\n`],
    ["the name of a type's member", (text) => `export type Row = { "${text}"(): void };\n`],
    ["the name of an abstract method", (text) => `export abstract class Own { abstract "${text}"(): void }\n`],
    ["the name of an abstract field", (text) => `export abstract class Own { abstract "${text}": string }\n`],
    ["the name of an abstract getter", (text) => `export abstract class Own { abstract get "${text}"(): string }\n`],
    ["the name of a field that is only declared", (text) => `export class Own { declare "${text}": string }\n`],
    ["the name of a field without a value", (text) => `export class Own { "${text}"?: string }\n`],
    ["the name of a field in brackets", (text) => `export class Own { ["${text}"]?: string }\n`],
    ["the name of a static field in brackets", (text) => `export class Own { static ["${text}"]: string }\n`],
    ["the name of a field in brackets and backticks", (text) => `export class Own { [\`${text}\`]?: string }\n`],
    ["the name of a field in brackets with a type beside it", (text) => `export class Own { [("${text}" as const)]?: string }\n`],
    ["the name of a field of a class without a name", (text) => `export const Own = class { ["${text}"]?: string };\n`],
    ["the name of an interface's member in brackets", (text) => `export interface Row { ["${text}"]: string }\n`],
    ["the name of a type's member in brackets", (text) => `export type Row = { ["${text}"](): void };\n`],
    ["the name of an abstract member in brackets", (text) => `export abstract class Own { abstract ["${text}"]: string }\n`],
    ["the name of a declared field in brackets", (text) => `export class Own { declare ["${text}"]: string }\n`],
    ["the name of a declared enum's member", (text) => `declare enum Id { "${text}" }\nexport type Own = Id;\n`],
    ["the name of a declared enum's member in brackets", (text) => `declare enum Id { ["${text}"] = 1 }\nexport type Own = Id;\n`],
    ["the name of an optional method in brackets", (text) => `export class Own { ["${text}"]?(): void }\n`],
    ["the name of an optional method", (text) => `export class Own { "${text}"?(): void }\n`],
    ["a class that is only declared", (text) => `declare class Own { "${text}"(): void }\nexport type Row = Own;\n`],
    ["an overload of a method", (text) => `export class Own {\n  read(row: { "${text}": string }): void;\n  read(row: object) { return row; }\n}\n`],
    ["an overload of a constructor", (text) => `export class Own {\n  constructor({ "${text}": id }: Row);\n  constructor(row: object) { void row; }\n}\ntype Row = Record<string, string>;\n`],
    ["an overload of a function", (text) => `export function read({ "${text}": id }: Row): void;\nexport function read(row: object) { return row; }\ntype Row = Record<string, string>;\n`],
  ])("passes with a service or an address in %s", (_what, code) => {
    for (const text of ["llm-provider-adapter", "https://api.spark.example"]) expect(beside(connector(code(text))), text).toEqual([]);
  });

  it.each([
    ["a method", 'export class Own { "llm-provider-adapter"() {} }\n'],
    ["a method with an overload", 'export class Own {\n  "llm-provider-adapter"(id: string): void;\n  "llm-provider-adapter"(id: unknown) { return id; }\n}\n'],
    ["a field with a value", 'export class Own { "llm-provider-adapter" = 1 }\n'],
    ["a field with a value and its name in brackets", 'export class Own { ["llm-provider-adapter"] = 1 }\n'],
    ["a call in the brackets of a field without a value", 'export class Own { [use("llm-provider-adapter")]?: object }\n'],
    ["the value of an enum's member", 'export enum Id { Own = "llm-provider-adapter" }\n'],
    ["the value of a field", 'export class Own { id = "llm-provider-adapter" }\n'],
    ["a decorator of a field without a value", 'export class Own { @use("llm-provider-adapter") adapter?: object }\n'],
    ["a decorator of a field that is only declared", 'export class Own { @use("llm-provider-adapter") declare adapter: object }\n'],
    ["a method of an abstract class", 'export abstract class Own { read() { return "llm-provider-adapter"; } }\n'],
    ["a default value beside an overload", 'export function read(id: string): void;\nexport function read(id = "llm-provider-adapter") { return id; }\n'],
  ])("is refused with a service in what is kept: %s", (_what, code) => {
    expect(beside(connector(code))).toEqual([["src/index.ts", "service llm-provider-adapter"]]);
  });

  it("is refused with a service whose name also stands as a type in the same file", () => {
    const all = connector(`${SERVICE}type Id = string;\nexport { type Id as "llm-provider-adapter" };\n`);
    expect(beside(all)).toEqual([["src/index.ts", "service llm-provider-adapter"]]);
  });

  it.each([
    ["the website", "https://spark.example/pricing"],
    ["the documentation", DOCS],
    ["another page with the address in its query", "https://www.example.com/?next=https://api.spark.example/v1"],
  ])("passes with a string that is a link to %s", (_what, link) => {
    expect(beside(connector(`export const LINK = "${link}";\n`))).toEqual([]);
  });

  it.each([
    ["as an option of a request", 'import { request } from "node:https";\nexport const ask = () => request({ hostname: "api.spark.example", path: "/v1/ask" });\n'],
    ["as a constant", "const HOST = `api.spark.example`;\nexport const ask = () => fetch(`https://${HOST}/v1/ask`);\n"],
  ])("is refused with the provider's host without a scheme, %s", (_what, code) => {
    expect(beside(connector(code))).toEqual([HOST]);
  });

  it.each(["spark.4models", "4.spark", "api.spark.4m", "10-20.30-40"])("is refused with the host %s without a scheme, which has digits in it", (host) => {
    const provider = { ...PROVIDER, "src/index.ts": `${PROVIDER["src/index.ts"]}\nexport const more = "https://${host}/v1";\n` };
    expect(beside(connector(`export const options = { hostname: "${host}" };\n`), provider)).toEqual([["src/index.ts", `host ${host}`]]);
  });

  // red-first-pin: passes with a number with dots, also when a provider has it as its host
  it("passes with a number with dots, also when a provider has it as its host", () => {
    const { pkg, files, readText } = asPackage(connector('export const versions = ["1.2.3", "1.5"];\n'));
    expect(rules.connectorModelFindings(pkg, files, readText, { libraries: [], hosts: ["1.2.3", "1.5"] })).toEqual([]);
  });

  // red-first-pin: passes with a text that is not as a whole a host of the provider's addresses
  it("passes with a text that is not as a whole a host of the provider's addresses", () => {
    const code = `// "api.spark.example"
type Host = "api.spark.example";
export const texts: Array<Host | string> = ["spark.example", "docs.api.spark.example", "api.spark.example.org", "Ask api.spark.example for it", "node.spark.example", "localhost"];
`;
    const provider = { ...PROVIDER, "src/index.ts": `${PROVIDER["src/index.ts"]}\nexport const more = ["http://localhost:1234/v1", "node.spark.example"];\n` };
    const { pkg, files, readText } = asPackage(provider);
    expect(rules.modelFactsOf(pkg, files, readText).hosts).toEqual(["api.spark.example", "localhost"]);
    expect(beside(connector(code), provider)).toEqual([]);
  });

  it("passes with the provider's host in a link of a page, as the plain value of an attribute", () => {
    const page = (value) => connector(NONE, { more: { "src/help.tsx": `export const Help = () => <a href=${value}>Help</a>;\n` } });
    expect(beside(page('"https://api.spark.example/start"'))).toEqual([]);
    expect(beside(page('{"https://api.spark.example/start"}'))).toEqual([["src/help.tsx", "host api.spark.example"]]);
  });

  it.each([
    ["a sentence that begins with an address", 'export const TEXT = "https://api.spark.example/v1 is not called here";\n'],
    ["a library whose name only begins the same", 'import { x } from "@spark/sdk-colors";\nexport default x;\n'],
    ["a request to another host", 'export const read = () => fetch("https://api.example.com/v1");\n'],
    ["a host that is a setting", "export const read = (host: string) => fetch(`https://${host}/v1`);\n"],
  ])("passes with %s", (_what, code) => {
    expect(beside(connector(code))).toEqual([]);
  });

  it("is not looked for in a package of another kind", () => {
    expect(beside(connector(SUMMARY, { block: { kind: "artifact" }, manifest: { dependencies: { "@spark/sdk": "^1.0.0" } } }))).toEqual([]);
  });
});

/** What the rule refuses, by the check of a list of files. */
const listed = (all) =>
  refusals(checkExtensionFiles(Object.entries(all).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings);

/** What the rule refuses, by the check of an extension repository. */
function repository(all, others = []) {
  const packageDir = mkdtempSync(join(tmpdir(), "connector-model-"));
  try {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const result = runConformanceGate({ packageDir, sdkRoot: root, strict: true });
    expect(result.infra).toBe(false);
    // Nothing else is wrong with the made-up connector, unless the test says so with null.
    if (others) expect(result.blocking.filter((f) => f.rule !== RULE)).toEqual(others);
    return refusals(result.blocking);
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}

describe.each([
  ["a list of files", listed],
  ["an extension repository", repository],
])("a connector that asks a model through the host, read by the check of %s", (_road, refused) => {
  it.each(["llm-provider-adapter", "llm-skill-delivery-adapter"])("is refused with the service %s", (id) => {
    expect(refused(connector(SERVICE.replace("llm-provider-adapter", id)))).toEqual([["src/index.ts", `service ${id}`]]);
  });

  it("passes when the manifest declares a model provider", () => {
    expect(refused(connector(SERVICE, { block: { llmProvider } }))).toEqual([]);
  });

  it.each([
    ["the settings of a log", 'export const register = (ctx: any) => ctx.capabilities.registerProvider("llm-provider-surface", { impl: { providerId: "made-up" } });\n'],
    ["tools for a model", 'export const register = (ctx: any) => ctx.capabilities.registerProvider("llm-toolbox", { impl: {} });\n'],
    ["the SDK's types of a model provider", 'import type { LlmTool } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";\nexport type Tool = LlmTool;\n'],
    ["the id in a type", 'export type Id = "llm-provider-adapter";\n'],
  ])("passes with %s", (_what, code) => {
    expect(refused(connector(code))).toEqual([]);
  });
});

/**
 * Every pinned extension of the tree at `base`, read from its pinned commit, never from its working tree. One that does
 * not hold that commit fails the test. Only an optional one may be absent, and only when `requiredOnly`, the signal of
 * the run with only the required extensions; it is absent when its folder is not there, so a damaged one is never left out.
 */
function pinnedExtensions(base = root, requiredOnly = requiredOnlyTree(), read = readPinnedPack) {
  const packs = pinnedPacks(base);
  const missing = packs.map((pack) => pack.name).filter((name) => !existsSync(join(base, `extensions/${name.slice(1)}`)));
  const mayBeAbsent = requiredOnly ? optionalPackages(base) : [];
  expect(missing.filter((name) => !mayBeAbsent.includes(name)), "Missing pinned extensions").toEqual([]);
  return packs.filter((pack) => !missing.includes(pack.name)).map((pack) => read(base, pack));
}

/**
 * Fails, with the right values, unless `list` is what the pinned providers of the tree at `base` name. Only in the run with
 * only the required extensions may the list hold more, for an optional provider that is absent; never less.
 */
function expectListOfPins(list, base = root, requiredOnly = requiredOnlyTree()) {
  const pinned = pinnedExtensions(base, requiredOnly);
  const facts = pinned.map(({ pkg, files, readText }) => rules.modelFactsOf(pkg, files, readText));
  const named = Object.fromEntries(["libraries", "hosts"].map((key) => [key, [...new Set(facts.flatMap((f) => f[key]))].sort()]));
  const absent = requiredOnly && pinned.length < pinnedPacks(base).length;
  const right = Object.entries(named).every(([key, values]) => (absent ? values.every((v) => list[key].includes(v)) : JSON.stringify(list[key]) === JSON.stringify(values)));
  if (right) return;
  throw new Error(`packages/extensions/check/src/model-provider-facts.mjs does not hold what the pinned model providers name. ${absent ? "It must hold at least" : "It must hold exactly"} ${JSON.stringify(named)}`);
}

describe("the pinned extensions", () => {
  const REQUIRED = "@example-org/needed-connector";
  const OPTIONAL = "@example-org/further-connector";
  const TREE = [REQUIRED, OPTIONAL];
  const RED = "Missing pinned extensions";
  it.each([
    ["with only the required ones", "every one is there", true, TREE, TREE],
    ["with only the required ones", "an optional one is absent", true, [REQUIRED], [REQUIRED]],
    ["with only the required ones", "a required one is absent", true, [OPTIONAL], RED],
    ["with all of them", "an optional one is absent", false, [REQUIRED], RED],
    ["with all of them", "a required one is absent", false, [OPTIONAL], RED],
  ])("in the run %s, when %s", (_run, _what, requiredOnly, onDisk, result) => {
    const base = mkdtempSync(join(tmpdir(), "connector-model-tree-"));
    try {
      const pin = (packageName) => ({ packageName, resolvedSha: "a".repeat(40) });
      const files = {
        "package.json": { cinatra: { extensions: [`${REQUIRED}@1.0.0`], devExtensions: { [OPTIONAL]: "https://example.invalid/x.git" } } },
        "cinatra-required-extensions.lock.json": { packages: [pin(REQUIRED)] },
        "cinatra-dev-extensions.lock.json": { packages: [pin(OPTIONAL)] },
        ...Object.fromEntries(onDisk.map((name) => [`extensions/${name.slice(1)}/package.json`, { name }])),
      };
      for (const [path, value] of Object.entries(files)) {
        mkdirSync(dirname(join(base, path)), { recursive: true });
        writeFileSync(join(base, path), JSON.stringify(value));
      }
      const read = () => pinnedExtensions(base, requiredOnly, (_base, { name }) => ({ pkg: { name } })).map(({ pkg }) => pkg.name).sort();
      if (result === RED) expect(read).toThrow(RED);
      else expect(read()).toEqual([...result].sort());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  /** A tree with one pinned provider, a git checkout whose commit names `@spark/sdk`. */
  function providerTree(name, run) {
    const base = mkdtempSync(join(tmpdir(), "connector-model-tree-"));
    try {
      const dir = join(base, "extensions", name.slice(1));
      const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      const provider = (library) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name, dependencies: { [library]: "1" }, cinatra: { kind: "connector", llmProvider, serverExternalPackages: [library] } }));
      const pin = (sha) => {
        const lock = (kind) => JSON.stringify({ packages: (name === REQUIRED) === (kind === "required") ? [{ packageName: name, resolvedSha: sha }] : [] });
        for (const kind of ["required", "dev"]) writeFileSync(join(base, `cinatra-${kind}-extensions.lock.json`), lock(kind));
        writeFileSync(join(base, "package.json"), JSON.stringify({ cinatra: { extensions: [`${REQUIRED}@1.0.0`], devExtensions: name === OPTIONAL ? { [OPTIONAL]: "https://example.invalid/x.git" } : {} } }));
      };
      mkdirSync(dir, { recursive: true });
      git("init", "-q");
      provider("@spark/sdk");
      git("add", "-A");
      git("commit", "-qm", "one");
      const head = git("rev-parse", "HEAD");
      pin(head);
      run({ base, dir, git, head, pin, provider, libraries: (requiredOnly) => pinnedExtensions(base, requiredOnly).flatMap(({ pkg, files, readText }) => rules.modelFactsOf(pkg, files, readText).libraries) });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  describe.each([
    ["with all of them", false, REQUIRED],
    ["with only the required ones, for an optional one that is there", true, OPTIONAL],
  ])("in the run %s", (_run, requiredOnly, name) => {
    it("the pinned commit is read, not an edit on disk", () => {
      // red-first-expect: is not a function
      providerTree(name, ({ provider, libraries }) => {
        provider("@edited/sdk");
        expect(libraries(requiredOnly)).toEqual(["@spark/sdk"]);
      });
    });

    it("the pinned commit is read when the manifest on disk is deleted", () => {
      // red-first-expect: is not a function
      providerTree(name, ({ dir, libraries }) => {
        rmSync(join(dir, "package.json"));
        expect(libraries(requiredOnly)).toEqual(["@spark/sdk"]);
      });
    });

    it("a checkout one revision behind fails", () => {
      // red-first-expect: to throw error including
      providerTree(name, ({ head, pin, libraries }) => {
        const next = "b".repeat(40);
        pin(next);
        expect(() => libraries(requiredOnly)).toThrow(`does not contain the pinned commit ${next} of ${name}; the checkout is at ${head}`);
      });
    });

    it("an emptied folder fails, it does not count as absent", () => {
      // red-first-expect: to throw error including
      providerTree(name, ({ dir, libraries }) => {
        rmSync(dir, { recursive: true });
        mkdirSync(dir);
        expect(() => libraries(requiredOnly)).toThrow(`the pinned pack ${name} is not checked out`);
      });
    });

    it("a provider whose code does not parse fails", () => {
      // red-first-expect: to throw error including
      providerTree(name, ({ base, dir, git, pin }) => {
        mkdirSync(join(dir, "src"));
        writeFileSync(join(dir, "src/index.ts"), 'fetch("https://api.spark.example"');
        git("add", "-A");
        git("commit", "-qm", "two");
        pin(git("rev-parse", "HEAD"));
        expect(() => expectListOfPins({ libraries: ["@spark/sdk"], hosts: [] }, base, requiredOnly)).toThrow("src/index.ts does not parse");
      });
    });

    it("a list that lacks what a package that is there names fails and prints the right values", () => {
      // red-first-expect: is not a function
      providerTree(name, ({ base }) => {
        expectListOfPins({ libraries: ["@spark/sdk"], hosts: [] }, base, requiredOnly);
        expect(() => expectListOfPins({ libraries: [], hosts: [] }, base, requiredOnly)).toThrow('{"libraries":["@spark/sdk"],"hosts":[]}');
      });
    });

    it("a folder that is no git checkout fails", () => {
      // red-first-expect: to throw error including
      providerTree(name, ({ dir, libraries }) => {
        rmSync(join(dir, ".git"), { recursive: true });
        expect(() => libraries(requiredOnly)).toThrow("is not a git checkout of its own");
      });
    });
  });

  it("the list may hold more only while an optional package is absent in the run with only the required ones", () => {
    // red-first-expect: to throw error including
    providerTree(REQUIRED, ({ base, head }) => {
      const list = { libraries: ["@further/sdk", "@spark/sdk"], hosts: [] };
      const MORE = "It must hold exactly";
      for (const requiredOnly of [true, false]) expect(() => expectListOfPins(list, base, requiredOnly)).toThrow(MORE);
      writeFileSync(join(base, "cinatra-dev-extensions.lock.json"), JSON.stringify({ packages: [{ packageName: OPTIONAL, resolvedSha: head }] }));
      expectListOfPins(list, base, true);
      expect(() => expectListOfPins({ ...list, libraries: ["@further/sdk"] }, base, true)).toThrow("It must hold at least");
      expect(() => expectListOfPins(list, base, false)).toThrow(RED);
    });
  });

  /** What the rule says of packages that stand together: what each declared provider names is refused without its declaration, and the findings. */
  const judge = (packages) => {
    const providers = packages.filter(({ pkg }) => pkg.cinatra?.kind === "connector" && pkg.cinatra.llmProvider);
    return { passing: providers.flatMap((provider) => namedBy(provider).passing), findings: rules.connectorModelFindingsTogether(packages).map((f) => [f.package, f.file, f.item]) };
  };
  const ACCEPTED = { passing: [], findings: [] };

  it.each([
    ["no provider names a library or a host", [connector(NONE, { block: { llmProvider } }), connector(REQUEST)]],
    ["no connector declares a model provider", [connector(REQUEST)]],
  ])("a tree is fine in which %s, and the host's services are still refused in it", (_what, tree) => {
    expect(judge(tree.map(asPackage))).toEqual(ACCEPTED);
    expect(judge([...tree, connector(SERVICE)].map(asPackage)).findings).toEqual([["@example-org/report-connector", "src/index.ts", "service llm-provider-adapter"]]);
  });

  it("the list that ships with the check is what the pinned providers name", async () => {
    // red-first-expect: Cannot find module
    const { PINNED_MODEL_FACTS } = await vi.importActual("../../../packages/extensions/check/src/model-provider-facts.mjs");
    expectListOfPins(PINNED_MODEL_FACTS);
  }, 120_000);

  it("no connector asks a model but the declared providers, and what these name is refused in any other connector", () => {
    expect(judge(pinnedExtensions())).toEqual(ACCEPTED);
  }, 120_000);
});

describe.each([
  ["a list of files", listed, (all) => listed(all).map(([file]) => file)],
  ["an extension repository", repository, (all) => repository(all, null).map(([file]) => file)],
])("a connector that uses what the list names, read by the check of %s", (_road, refused, refusedFiles) => {
  const names = { library: "@spark/sdk", host: "api.spark.example" };
  const load = (library) => `import Client from ${JSON.stringify(library)};\nexport default Client;\n`;

  it.each([
    ["a static import", (library) => load(library), "library"],
    ["a re-export of a subpath", (library) => `export * from ${JSON.stringify(`${library}/sub`)};\n`, "library"],
    ["import()", (library) => 'export const client = () => import("LIBRARY");\n'.replace("LIBRARY", library), "library"],
    ["an address", (_library, host) => `export const BASE = ${JSON.stringify(`https://${host}/v1`)};\n`, "host"],
    ["the start of a template", (_library, host) => "export const at = (p: string) => `https://" + host + "/v1/${p}`;\n", "host"],
    ["the host as a whole string", (_library, host) => `export const options = { hostname: ${JSON.stringify(host)} };\n`, "host"],
  ])("is refused with %s", (_what, code, kind) => {
    // red-first-expect: to deeply equal
    expect(refused(connector(code(names.library, names.host)))).toEqual([["src/index.ts", `${kind} ${names[kind]}`]]);
  });

  // red-first-pin: read by the check of a list of files passes with a sentence that begins with an address of a listed host
  // red-first-pin: read by the check of an extension repository passes with a sentence that begins with an address of a listed host
  it("passes with a sentence that begins with an address of a listed host, also one whose first part ends in a blank", () => {
    const { host } = names;
    const template = "export const help = (d: string) => `https://" + host + "/help ${d}`;\n";
    const plain = `export const hint = ${JSON.stringify(`https://${host}/help has the whole story`)};\n`;
    expect(refused(connector(template))).toEqual([]);
    expect(refused(connector(plain))).toEqual([]);
  });

  // `src/` is always read. Outside it npm's list decides in the check of an extension repository (cinatra#8725). The
  // check of a list of files runs no npm: there `files` decides, as npm reads it, but for the last rows: what that check
  // does not read counts as published.
  const [SRC, LIB, TOOLS] = ["src/in.mjs", "lib/out.mjs", "tools/other.mjs"];
  it.each([
    ["no list", undefined, [SRC, LIB, TOOLS], [SRC, LIB, TOOLS]],
    ["an empty list", [], [SRC], [SRC]],
    ["a list with src", ["src"], [SRC], [SRC]],
    ["a list without src", ["lib"], [SRC, LIB], [SRC, LIB]],
    ["a list with src and another folder", ["src", "lib"], [SRC, LIB], [SRC, LIB]],
    ["a folder with a slash at its end", ["lib/"], [SRC, LIB], [SRC, LIB]],
    ["a folder with ./ before it", ["./lib"], [SRC, LIB], [SRC, LIB]],
    ["a folder in capitals", ["LIB"], [SRC, LIB], [SRC]],
    ["one file", ["lib/out.mjs"], [SRC, LIB], [SRC, LIB]],
    ["the pattern dir/*", ["lib/*"], [SRC, LIB], [SRC, LIB]],
    ["the pattern dir/**", ["lib/**"], [SRC, LIB], [SRC, LIB]],
    ["the pattern dir/**/*", ["lib/**/*"], [SRC, LIB], [SRC, LIB]],
    ["the pattern *", ["*"], [SRC, LIB, TOOLS], [SRC, LIB, TOOLS]],
    ["an empty text", [""], [SRC, LIB, TOOLS], [SRC, LIB, TOOLS]],
    ["only a negation", ["!lib"], [SRC], [SRC]],
    ["a list with src and a negation", ["src", "!lib"], [SRC], [SRC]],
    ["a negation of a published file, more than npm", ["lib", "!lib/out.mjs"], [SRC, LIB], [SRC]],
    ["another pattern, more than npm", ["lib/*.mjs"], [SRC, LIB, TOOLS], [SRC, LIB]],
    ["the folder itself, more than npm", ["."], [SRC, LIB, TOOLS], [SRC]],
    ["no text in the list, more than npm", ["lib", 1], [SRC, LIB, TOOLS], [SRC, LIB]],
  ])("reads the files that `files` publishes: %s", (_what, list, byList, byNpm) => {
    // red-first-expect: to deeply equal
    const all = connector(NONE, { manifest: { files: list }, more: Object.fromEntries([SRC, LIB, TOOLS].map((file) => [file, load(names.library)])) });
    expect(refusedFiles(all).sort()).toEqual([...(_road === "a list of files" ? byList : byNpm)].sort());
  });

  // `files` as this check reads it today: an entry that starts with "!" is dropped before anything else is asked of it.
  it.each([
    ["a folder left out", "!docs/(drafts)"],
    // npm reads this one as a pattern that publishes; the check does not (a stated gap).
    ["a pattern with a group", "!(docs)"],
  ])("does not read an unpublished file when `files` holds %s as an entry that starts with !", (_what, entry) => {
    // red-first-expect: to deeply equal
    const { library } = names;
    const manifest = { files: ["src", "cinatra", entry] };
    expect(refused(connector(NONE, { manifest, more: { "tools/client.ts": load(library) } }))).toEqual([]);
    expect(refused(connector(NONE, { manifest, more: { "src/client.ts": load(library) } }))).toEqual([["src/client.ts", `library ${library}`]]);
  });
});

describe("a connector that declares a library of the list", () => {
  it.each(["dependencies", "optionalDependencies", "peerDependencies"])("is refused for %s by the check of a list of files", (field) => {
    // red-first-expect: to deeply equal
    expect(listed(connector(NONE, { manifest: { [field]: { "@spark/sdk": "^1.0.0" } } }))).toEqual([["package.json", `${field} @spark/sdk`]]);
  });
});
