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
function scan(files, pkg = manifest(), options) {
  expect(check.connectorModelFindings).toBeTypeOf("function");
  const all = { "package.json": JSON.stringify(pkg), ...files };
  return check.connectorModelFindings(pkg, Object.keys(all), (rel) => all[rel], options).map((f) => {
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
    ["the types of the adapter", `import type { LlmProviderAdapter } from "${SDK}/llm-provider-adapter-contract";`],
    ["code that a parser cannot read and that names nothing", "const broken = ;"],
  ])("passes: %s", (_form, code) => {
    expect(scan({ "src/run.ts": code, "src/other.ts": SUMMARY })).toEqual(host(OPENAI, "src/other.ts"));
  });

  it("is read in each kind of code file, and in a JSON file", () => {
    for (const ext of ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]) expect(scan({ [`src/run.${ext}`]: 'fetch("https://api.openai.com/v1");' })).toEqual(host(OPENAI, `src/run.${ext}`));
    expect(scan({ "src/config.json": '{ "base": "https:\\/\\/api.openai.com\\/v1" }' })).toEqual(host(OPENAI, "src/config.json"));
    expect(scan({ "src/config.json": '{ "base": "https://api.\\u006fpenai.com/v1" }' })).toEqual(host(OPENAI, "src/config.json"));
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

describe("a test file", () => {
  const files = { "src/run.test.ts": SUMMARY, "src/__tests__/data.ts": SUMMARY };
  it("counts only when the manifest or the code names it", () => {
    expect(scan({ ...files, "src/index.ts": "export {};" })).toEqual([]);
    expect(scan({ ...files, "src/index.ts": 'import "./run.test"; import "./__tests__/data";' })).toEqual([...host(OPENAI, "src/__tests__/data.ts"), ...host(OPENAI, "src/run.test.ts")]);
    expect(scan({ "register.test.js": 'fetch("https://api.openai.com");' }, manifest({ exports: { "./register": "./register.test.js" } }))).toEqual(host(OPENAI, "register.test.js"));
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

  it("reads the packages that ship under node_modules", () => {
    const at = (file, name) => [[ASKS, file, `library ${name}`]];
    expect(scan({ "node_modules/openai/package.json": '{"name":"openai"}' })).toEqual(at("node_modules/openai/package.json", "openai"));
    expect(scan({ "node_modules/openai/package.json": "{" })).toEqual(at("node_modules/openai/package.json", "openai"));
    expect(scan({ "node_modules/writer/package.json": '{"name":"@anthropic-ai/sdk"}' })).toEqual(at("node_modules/writer/package.json", "@anthropic-ai/sdk"));
    expect(scan({ "node_modules/a/node_modules/@google/genai/package.json": '{"name":"@google/genai"}' })).toEqual(at("node_modules/a/node_modules/@google/genai/package.json", "@google/genai"));
    expect(scan({ "node_modules/a/index.js": 'fetch("https://api.openai.com/v1");' })).toEqual(host(OPENAI, "node_modules/a/index.js"));
    expect(scan({ "node_modules/a/package.json": '{"name":"a","dependencies":{"x":"1"}}', "node_modules/a/index.js": '// api.openai.com\nrequire("openai");', "node_modules/a/SKILL.md": "x" })).toEqual([]);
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
  ])("is refused: %s", (_form, file, capabilities) => {
    expect(scan({ [file]: "x" }, declared(capabilities))).toEqual(skill(file));
  });
  it("is asked of a model provider too", () => {
    expect(scan({ "skills/writer/SKILL.md": "x" }, manifest({}, { llmProvider: { provider: "example" } }))).toEqual(skill("skills/writer/SKILL.md"));
  });
});

describe("a whole repository", () => {
  const files = { "tools/eval.ts": SUMMARY, ".claude/skills/release/SKILL.md": "x", "AGENTS.md": "x", "src/index.ts": "export {};" };
  it("is read for the files that ship", () => {
    expect(scan(files, manifest(), { wholeTree: true })).toEqual([]);
    expect(scan({ ...files, "src/index.ts": 'import "../tools/eval";' }, manifest(), { wholeTree: true })).toEqual(host(OPENAI, "tools/eval.ts"));
    expect(scan({ ...files, "src/run.ts": SUMMARY, "skills/x/SKILL.md": "x" }, manifest({ files: ["dist"] }), { wholeTree: true })).toEqual([...host(OPENAI), [SKILL, "skills/x/SKILL.md"]]);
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
  const good = { ...base, "package.json": JSON.stringify(manifest()), "src/index.ts": 'export const save = (r) => fetch("https://reports.example.org/v1", r);', "tools/eval.ts": SUMMARY };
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
  expect(listed({ ...good, "src/index.ts": SUMMARY, "skills/writer/SKILL.md": "x", "node_modules/openai/package.json": "{}" })).toEqual([
    [ASKS, "node_modules/openai/package.json"],
    [ASKS, "src/index.ts"],
    [SKILL, "skills/writer/SKILL.md"],
  ]);
});

it("the table names each provider, library and host once, with a reason", () => {
  const rows = check.MODEL_PROVIDERS;
  expect(rows).toBeDefined();
  const names = rows.flatMap((row) => [...row.libraries, ...row.hosts]);
  expect(new Set(names).size).toBe(names.length);
  for (const row of rows) {
    expect(row.reason.length, row.provider).toBeGreaterThan(20);
    for (const name of row.hosts) expect(new URL(`https://${name}/`).hostname).toBe(name);
  }
});
