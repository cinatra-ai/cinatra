// cinatra#7999: a connector asks no model. What belongs to a model is read from
// the connectors that declare a model provider, so no provider is named here.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { pinnedPacks } from "../../audit/lib/assert-extensions-cloned.mjs";
import { pinnedExtensionsNotOnDisk } from "../../audit/lib/tool-names-stale-entries.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const RULE = "connector.asks-model";

/** A made-up connector: the code of `src/index.ts`, more of its manifest, more of its `cinatra` block, more files. */
const connector = (code, { manifest = {}, block = {}, more = {} } = {}) => ({
  "package.json": JSON.stringify({
    name: "@example-org/report-connector",
    version: "0.1.0",
    license: "MIT",
    files: ["src", "cinatra"],
    ...manifest,
    cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", ...block },
  }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "src/index.ts": code,
  ...more,
});

const NONE = "export {};\n";
const DOCS = "https://docs.spark.example/start";
/** A made-up connection to a model: a library, a host, a general library, a link in a page, a comment and a test. */
const PROVIDER = connector('import { Spark } from "@spark/sdk";\nconst API = "https://api.spark.example";\nexport const list = () => [new Spark(), fetch(`${API}/v1/models`)];\n', {
  manifest: { name: "@example-org/spark-connector", dependencies: { "@spark/sdk": "^1.0.0", zod: "^4.0.0" } },
  block: { llmProvider: { abiVersion: 2, provider: "spark" }, serverExternalPackages: ["@spark/sdk"] },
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

/** What the rule refuses in `all`, a connector that stands beside the made-up provider. */
const beside = (all, provider = PROVIDER) => refusals(rules.connectorModelFindingsTogether([asPackage(provider), asPackage(all)]));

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

  it("reads a folder below another that an entry writes with two slashes", () => {
    const all = connector(NONE, { manifest: { files: ["dist//web"] }, more: { "dist/web/ask.mjs": SERVICE.replace(": any", "") } });
    expect(beside(all)).toEqual([["dist/web/ask.mjs", "service llm-provider-adapter"]]);
  });

  it("a provider that joins is covered with nothing changed here", () => {
    const joined = Object.fromEntries(Object.entries(PROVIDER).map(([path, text]) => [path, text.replaceAll("spark", "ember")]));
    const code = (SUMMARY + REQUEST).replaceAll("spark", "ember");
    expect(beside(connector(code))).toEqual([]);
    expect(beside(connector(code), joined)).toEqual([["src/index.ts", "host api.ember.example"], ["src/index.ts", "library @ember/sdk"]]);
  });

  it("passes when the connector declares a model provider itself", () => {
    const block = { llmProvider: { abiVersion: 2, provider: "made-up" } };
    expect(beside(connector(SUMMARY + REQUEST + SERVICE, { block, manifest: { dependencies: { "@spark/sdk": "^1.0.0" } } }))).toEqual([]);
  });

  it("passes with a general library that the provider uses too", () => {
    expect(beside(connector('import { z } from "zod";\nexport default z;\n', { manifest: { dependencies: { zod: "^4.0.0" } } }))).toEqual([]);
  });

  it("passes with a library that is a development dependency only, used by a test and by a tool that is not shipped", () => {
    const more = {
      "src/index.test.ts": SUMMARY,
      "src/__tests__/helper.ts": SUMMARY,
      "tests/helper.ts": SUMMARY,
      "scripts/translate.mjs": 'import { Spark } from "@spark/sdk";\nexport default Spark;\n',
    };
    expect(beside(connector(NONE, { manifest: { devDependencies: { "@spark/sdk": "^1.0.0" } }, more }))).toEqual([]);
  });

  it.each([
    ["the whole import", 'import type { Spark } from "@spark/sdk";\nexport type Client = Spark;\n'],
    ["each name", 'import { type Options, type Spark } from "@spark/sdk";\nexport type Both = [Options, Spark];\n'],
    ["a type passed on", 'export type { Options } from "@spark/sdk";\n'],
    ["each name passed on", 'export { type Options } from "@spark/sdk";\n'],
  ])("passes with an import of types only: %s", (_what, code) => {
    expect(beside(connector(code, { manifest: { devDependencies: { "@spark/sdk": "^1.0.0" } } }))).toEqual([]);
  });

  it.each([
    ["the website", "https://spark.example/pricing"],
    ["the documentation", DOCS],
    ["another page with the address in its query", "https://www.example.com/?next=https://api.spark.example/v1"],
  ])("passes with a link to a provider: %s", (_what, link) => {
    const more = { "src/help.tsx": `export const Help = () => <a href="${link}">Help</a>;\nexport const LINK = "${link}";\n` };
    expect(beside(connector(NONE, { more }))).toEqual([]);
  });

  it.each([
    ["a sentence and a comment", '// See https://api.spark.example/v1.\nexport const TEXT = "https://api.spark.example/v1 is not called here";\n'],
    ["a link to the website beside such a sentence", 'export const TEXT = "https://api.spark.example/v1 is not called here";\nexport const LINK = "https://spark.example/pricing";\n'],
    ["an address in a type", 'export type Base = "https://api.spark.example";\n'],
    ["a library whose name only begins the same", 'import { x } from "@spark/sdk-colors";\nexport default x;\n'],
    ["another host", "export const read = (host: string) => [fetch(`https://${host}/v1`), fetch(`https://api.${host}`), fetch('https://api.example.com')];\n"],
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
function repository(all) {
  const packageDir = mkdtempSync(join(tmpdir(), "connector-model-"));
  try {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const result = runConformanceGate({ packageDir, sdkRoot: root, strict: true });
    expect(result.infra).toBe(false);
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
    expect(refused(connector(SERVICE, { block: { llmProvider: { abiVersion: 2, provider: "made-up" } } }))).toEqual([]);
  });

  it.each([
    ["the settings of a log", 'export const register = (ctx: any) => ctx.capabilities.registerProvider("llm-provider-surface", { impl: { providerId: "made-up" } });\n'],
    ["tools for a model", 'export const register = (ctx: any) => ctx.capabilities.registerProvider("llm-toolbox", { impl: {} });\n'],
    ["the SDK's types of a model provider", 'import type { LlmTool } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";\nexport type Tool = LlmTool;\n'],
    ["the id in a comment and in a type", '// "llm-provider-adapter"\nexport type Id = "llm-provider-adapter";\nexport interface Row { id: "llm-provider-adapter" }\n'],
  ])("passes with %s", (_what, code) => {
    expect(refused(connector(code))).toEqual([]);
  });
});

/**
 * Every pinned extension, read from its folder. One that is not on disk fails the test, but in the run with only the
 * required extensions: there the ones on disk are read.
 */
function pinnedExtensions() {
  const names = pinnedPacks(root).map((pack) => pack.name);
  const missing = pinnedExtensionsNotOnDisk(root, names);
  if (!requiredOnlyTree()) expect(missing, "Missing pinned extensions").toEqual([]);
  return names.filter((name) => !missing.includes(name)).map((name) => {
    const dir = join(root, "extensions", name.slice(1));
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
      .filter((rel) => !/(?:^|\/)(?:node_modules|\.git)\//.test(rel));
    return { pkg: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), files, readText: (rel) => readFileSync(join(dir, rel), "utf8") };
  });
}

describe("the pinned extensions", () => {
  it("no connector asks a model but the declared providers, and each of these names a library or a host", () => {
    const packages = pinnedExtensions();
    const providers = packages.filter(({ pkg }) => pkg.cinatra?.kind === "connector" && pkg.cinatra.llmProvider);
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      const { libraries, hosts, passing } = namedBy(provider);
      const { name } = provider.pkg;
      expect(libraries.length + hosts.length, `${name} names neither a library in cinatra.serverExternalPackages nor a host in its code`).toBeGreaterThan(0);
      // The same code in a connector that does not declare itself is refused.
      expect(passing, name).toEqual([]);
    }
    expect(rules.connectorModelFindingsTogether(packages)).toEqual([]);
  });
});
