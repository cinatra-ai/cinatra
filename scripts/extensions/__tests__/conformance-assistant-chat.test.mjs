// cinatra#8000: an extension of one assistant brings no chat function of its own.
// One row per written form the rule reads or does not read; each fault is written
// out as an extension would write it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const FIELD = "assistant.chat-manifest-field";
const PORT = "assistant.chat-port";
const PROVIDER = "assistant.chat-provider";

const MODEL = { llmProvider: { abiVersion: 2, provider: "openai" } };
const WIDGET = { widgetStream: { agentSlug: "site-editor" } };
const ACCESS = { formatVersion: 1, access: { scope: { default: "workspace" } } };

/** The findings of the rule over a made-up connector, through the function all callers run. */
function findings(cinatra, files = {}, config = ACCESS, fields = {}) {
  const pkg = { name: "@example-org/helper-connector", ...fields, cinatra: { kind: "connector", ...cinatra } };
  const all = { "package.json": JSON.stringify(pkg), "cinatra/config.json": typeof config === "string" ? config : JSON.stringify(config), ...files };
  return rules.checkMoreRoleRules(pkg, Object.keys(all), (rel) => all[rel]).filter((f) => f.rule.startsWith("assistant."));
}
const judge = (...args) => findings(...args).map((f) => [f.rule, f.file]);

/** A queue of waiting messages of one assistant's own, as an extension would write it. */
const OWN_QUEUE = `
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
export function register(ctx: ExtensionHostContext): void {
  ctx.jobs.registerWorker("waiting-message", async (payload) => { await answer(payload); });
  ctx.ui.registerAction({ id: "sendLater", handler: (input) => ctx.jobs.enqueue("waiting-message", input) });
}
`;
/** Text of one assistant's own in every conversation. */
const OWN_TEXT = `
export function register(ctx) {
  ctx.capabilities.registerProvider("chat-user-context", { packageName: "@example-org/helper-connector", impl: { buildSections: () => ["The last run failed."] } });
}
`;

describe("which package is an assistant", () => {
  const jobs = { requestedHostPorts: ["jobs"] };
  const refused = [[PORT, "package.json"]];
  it("one with cinatra.llmProvider", () => expect(judge({ ...MODEL, ...jobs })).toEqual(refused));
  it("one with cinatra.widgetStream", () => expect(judge({ ...WIDGET, ...jobs })).toEqual(refused));
  it.each(["agent", "connector"])("one of kind %s with an assistant block", (kind) => {
    expect(judge({ kind, ...jobs }, {}, { formatVersion: 1, assistant: {} })).toEqual(refused);
    expect(judge({ kind }, { "src/register.ts": OWN_TEXT }, { formatVersion: 1, assistant: {} })).toEqual([[PROVIDER, "src/register.ts"]]);
  });
  it("no other package: the same faults pass", () => {
    expect(judge({ ...MODEL, ...jobs })).toEqual(refused);
    expect(judge({ ...jobs, views: {} }, { "src/register.ts": OWN_TEXT })).toEqual([]);
    expect(judge({ ...jobs, llmProvider: null, widgetStream: null }, {}, { ...ACCESS, assistant: null })).toEqual([]);
    expect(judge(jobs, {}, "{ no json")).toEqual([]);
  });
});

describe("the manifest", () => {
  it.each(["db", "jobs", "notifications", "objects"])("refuses the port %s", (port) => {
    expect(judge({ ...MODEL, requestedHostPorts: ["capabilities", port, port] })).toEqual([[PORT, "package.json"]]);
  });
  it("passes every other port of the SDK", () => {
    const { hostPortNames } = rules.loadLiveRules(fileURLToPath(new URL("../../../", import.meta.url)));
    const refused = findings({ ...MODEL, requestedHostPorts: [...hostPortNames] }).map((f) => f.item);
    expect(refused.sort()).toEqual(["db", "jobs", "notifications", "objects"]);
  });
  it("names the port, the reason, and where the function belongs", () => {
    const [f] = findings({ ...MODEL, requestedHostPorts: ["jobs"] });
    expect(f?.detail).toContain("requests the host port jobs: it can queue the waiting messages.");
    expect(f?.detail).toContain("is built once in core's chat");
  });
  it("refuses a view the chat draws, and passes views: null, which declares none", () => {
    expect(judge({ ...MODEL, views: null })).toEqual([]);
    expect(judge({ ...MODEL, views: { abiVersion: 1, entries: [{ viewType: "run_card" }] } })).toEqual([[FIELD, "package.json"]]);
  });
  it("refuses a renderer component, and passes a renderer without one", () => {
    const renderer = { id: "@example-org/helper-connector:card", kind: "cta" };
    expect(judge({ ...MODEL, fieldRenderers: [{ ...renderer, component: { entry: "./card.tsx" } }] })).toEqual([[FIELD, "package.json"]]);
    expect(judge({ ...MODEL, fieldRenderers: [renderer] })).toEqual([]);
    expect(judge({ ...MODEL, fieldRenderers: [renderer, { ...renderer, component: { entry: "./card.tsx" } }] })).toEqual([[FIELD, "package.json"]]);
  });
});

describe("the capability ids in the code", () => {
  const SDK = '"@cinatra-ai/sdk-extensions/internal"';
  const NAME = "CHAT_USER_CONTEXT_CAPABILITY_ID";
  const FAULT = 'ctx.capabilities.registerProvider("chat-user-context", {});';

  // Read: a call of registerProvider on an object, with the id written whole.
  it.each([
    ["the id written whole", FAULT],
    ["a call with ?.", 'ctx?.capabilities?.registerProvider?.("chat-user-context", {});'],
    ["a template without parts", "ctx.capabilities.registerProvider(`chat-user-context`, {});"],
    ["the ports under another name", 'const { capabilities: c } = ctx;\nc.registerProvider<Texts>("chat-user-context", {});'],
    ["a call inside a function", 'export function register(ctx) { if (ctx.ready) { ctx.capabilities.registerProvider("chat-user-context", {}); } }'],
    ["a call in a chain", 'ctx.capabilities.registerProvider("chat-user-context", {}).registerProvider("email-send", {});'],
  ])("reads %s", (_, text) => {
    expect(judge(MODEL, { "src/register.ts": text })).toEqual([[PROVIDER, "src/register.ts"]]);
  });

  // Read: the id behind a name.
  it.each([
    ["a const of the file", 'const ID = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});'],
    ["a const inside a function", 'export function register(ctx) { const id = "chat-user-context"; ctx.capabilities.registerProvider(id, {}); }'],
    ["a const declared outside the function that registers", 'const ID = "chat-user-context";\nexport function register(ctx) { ctx.capabilities.registerProvider(ID, {}); }'],
    ["a const with a type", 'const ID: string = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});'],
    ["a const as const", 'const ID = "chat-user-context" as const;\nctx.capabilities.registerProvider(ID, {});'],
    ["a const with satisfies, in parentheses", 'const ID = ("chat-user-context" satisfies string);\nctx.capabilities.registerProvider(ID, {});'],
    ["a const with a type in angle brackets", "const ID = <string>\"chat-user-context\";\nctx.capabilities.registerProvider(ID, {});"],
    ["a const as const in angle brackets", "const ID = <const>\"chat-user-context\";\nctx.capabilities.registerProvider(ID, {});"],
    ["a const with a ! after its value", "const ID = \"chat-user-context\"!;\nctx.capabilities.registerProvider(ID, {});"],
    ["a const that a var of a static block does not hide", "const ID = \"chat-user-context\";\nclass C { static { var ID = \"email-send\"; } }\nctx.capabilities.registerProvider(ID, {});"],
    ["a const that a var of a namespace does not hide", "const ID = \"chat-user-context\";\nnamespace N { var ID = \"email-send\"; }\nctx.capabilities.registerProvider(ID, {});"],
    ["a const read by a parameter default, beside a var of the body", "const ID = \"chat-user-context\";\nexport function f(x = ctx.capabilities.registerProvider(ID, {})) { var ID; return x; }"],
    ["a const read by a computed method name, beside a parameter of that method", "const ID = \"chat-user-context\";\nexport const o = { [ctx.capabilities.registerProvider(ID, {}) || \"run\"](ID) {} };"],
    ["a const given another const", 'const ID = "chat-user-context";\nconst OWN = ID;\nctx.capabilities.registerProvider(OWN, {});'],
    ["the SDK's constant", `import { ${NAME} } from ${SDK};\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["the SDK's constant from its root", `import { ${NAME} } from "@cinatra-ai/sdk-extensions";\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["the SDK's constant under another name", `import { ${NAME} as CHAT } from ${SDK};\nctx.capabilities.registerProvider(CHAT, {});`],
    ["a const given the SDK's constant", `import { ${NAME} } from ${SDK};\nconst ID = ${NAME};\nctx.capabilities.registerProvider(ID, {});`],
  ])("reads %s", (_, text) => {
    expect(judge(MODEL, { "src/register.ts": text })).toEqual([[PROVIDER, "src/register.ts"]]);
  });

  // Correct code, and the forms that are not read yet. Each stands beside the
  // fault too, so a rule that reads nothing fails here.
  it.each([
    ["another role of the same connector", ["email-send", "crm-provider", "llm-toolbox", "blog-system", "llm-provider-adapter"].map((id) => `ctx.capabilities.registerProvider("${id}", {});`).join("\n")],
    ["an id nobody knows", 'ctx.capabilities.registerProvider("chat-message-queue", {});'],
    ["the id as another argument", 'ctx.capabilities.registerProvider("email-send", "chat-user-context");'],
    ["the id behind an argument that is not read", 'ctx.capabilities.registerProvider(table.id, "chat-user-context");'],
    ["the id given to another function", 'log("chat-user-context");\nctx.ui.registerAction("chat-user-context", {});'],
    ["a call without an argument", "ctx.capabilities.registerProvider();"],
    ["a comment", '// ctx.capabilities.registerProvider("chat-user-context")'],
    ["a text that holds the call", `const help = 'ctx.capabilities.registerProvider("chat-user-context")';`],
    ["a type", 'export type Id = "chat-user-context";'],
    // Not read yet.
    ["a let, which may hold another id at the call", 'let ID = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});'],
    ["a var", 'var ID = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});'],
    ["a member of an object", 'const IDS = { chat: "chat-user-context" };\nctx.capabilities.registerProvider(IDS.chat, {});'],
    ["a name taken out of an object", `import * as sdk from ${SDK};\nconst { ${NAME}: ID } = sdk;\nctx.capabilities.registerProvider(ID, {});`],
    ["a name brought by another file of the package", `import { ${NAME} } from "./ids";\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["another name of the SDK", `import { LLM_PROVIDER_ADAPTER_CAPABILITY_ID } from ${SDK};\nctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY_ID, {});`],
    ["a const with another id", 'const ID = "email-send";\nctx.capabilities.registerProvider(ID, {});'],
    ["a const of another function", 'function a() { const ID = "chat-user-context"; log(ID); }\nfunction b(ID) { ctx.capabilities.registerProvider(ID, {}); }'],
    ["a parameter that hides the const", 'const ID = "chat-user-context";\nfunction b(ID) { ctx.capabilities.registerProvider(ID, {}); }'],
    ["a const that holds another id than the one of the same name outside", 'const ID = "chat-user-context";\nfunction b() { const ID = "email-send"; ctx.capabilities.registerProvider(ID, {}); }'],
    ["a parameter that hides the SDK's constant", `import { ${NAME} } from ${SDK};\nfunction b(${NAME}) { ctx.capabilities.registerProvider(${NAME}, {}); }`],
    ["a loop name that hides the SDK's constant", `import { ${NAME} } from ${SDK};\nfor (const ${NAME} of ids) ctx.capabilities.registerProvider(${NAME}, {});`],
    ["a function expression whose own name hides the const", "const ID = \"chat-user-context\";\nexport const f = function ID() { ctx.capabilities.registerProvider(ID, {}); };"],
    ["a class expression whose own name hides the const", "const ID = \"chat-user-context\";\nexport const C = class ID { go() { ctx.capabilities.registerProvider(ID, {}); } };"],
    ["a class of one case that hides the const in the whole switch", "const ID = \"chat-user-context\";\nswitch (ctx.kind) { case 1: class ID {} break; default: ctx.capabilities.registerProvider(ID, {}); }"],
    ["names that only name each other", "const a = b;\nconst b = a;\nctx.capabilities.registerProvider(a, {});"],
    ["a member of the SDK", `import * as sdk from ${SDK};\nctx.capabilities.registerProvider(sdk.${NAME}, {});`],
    ["an id put together", 'const KIND = "user";\nctx.capabilities.registerProvider(`chat-${KIND}-context`, {});\nctx.capabilities.registerProvider("chat-user" + "-context", {});'],
    ["the id in parentheses or with a type beside it", 'ctx.capabilities.registerProvider(("chat-user-context"), {});\nctx.capabilities.registerProvider("chat-user-context" as const, {});'],
    ["registerProvider in brackets or under another name", 'ctx.capabilities["registerProvider"]("chat-user-context", {});\nconst { registerProvider } = ctx.capabilities;\nregisterProvider("chat-user-context", {});'],
    ["the capability read, not registered", 'const texts = ctx.capabilities.resolveProviders("chat-user-context");'],
  ])("passes %s", (_, text) => {
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/a.ts": `${text}\n${FAULT}` })).toEqual([[PROVIDER, "src/a.ts"]]);
  });

  it("names the line of the first refused registration, not of another one", () => {
    const other = 'ctx.capabilities.registerProvider("email-send", {});';
    const lineOf = (...lines) => findings(MODEL, { "src/a.ts": lines.join("\n") }).map((f) => f.detail.match(/registers the capability chat-user-context \(line (\d+)\)/)?.[1]);
    expect(lineOf(other, "", FAULT, other)).toEqual(["3"]);
    expect(lineOf(other, FAULT, other, FAULT)).toEqual(["2"]);
    expect(lineOf("ctx.capabilities", '  .registerProvider("chat-user-context", {});')).toEqual(["2"]);
    expect(lineOf("ctx.capabilities", '  .registerProvider("email-send", {})', '  .registerProvider("chat-user-context", {})', '  .registerProvider("chat-user-context", {});')).toEqual(["3"]);
  });

  it("refuses the id the SDK has", () => {
    const contract = readFileSync(new URL("../../../packages/sdk-extensions/src/chat-user-context-contract.ts", import.meta.url), "utf8");
    const [id] = Object.keys(rules.ASSISTANT_REFUSED_PROVIDERS);
    expect(contract).toContain(`export const ${NAME} = "${id}";`);
  });
});

describe("the files", () => {
  const at = (path, fields = {}) => findings(MODEL, { [path]: OWN_TEXT }, ACCESS, fields).map((f) => [f.rule, f.file]);
  it.each(["src/chat/text.ts", "register.mjs", "lib/index.cjs", "src/page.tsx", "dist/a.js"])("reads %s, published or not", (path) => {
    expect(at(path)).toEqual([[PROVIDER, path]]);
    expect(at(path, { files: ["other"] })).toEqual([[PROVIDER, path]]);
  });
  it.each(["src/__tests__/text.ts", "src/text.test.ts", "src/tests/text.ts", "test/text.ts", "src/text.spec.mjs"])("leaves out the test %s, published or not", (path) => {
    expect(at(path)).toEqual([]);
    expect(at(path, { files: ["src", "test"] })).toEqual([]);
    expect(judge(MODEL, { [path]: OWN_TEXT, "src/a.ts": OWN_TEXT })).toEqual([[PROVIDER, "src/a.ts"]]);
  });
  it.each(["src/latest/text.ts", "src/test.ts", "src/tests.ts", "src/text.test/a.ts", "src/contest/text.ts"])("reads %s, which is no test by its name or folder", (path) => {
    expect(at(path)).toEqual([[PROVIDER, path]]);
  });
  it("reports each file that registers it", () => {
    expect(judge(MODEL, { "src/a.ts": OWN_TEXT, "src/b.ts": OWN_TEXT })).toEqual([[PROVIDER, "src/a.ts"], [PROVIDER, "src/b.ts"]]);
  });
  it("leaves out a declaration file, which holds no program", () => {
    const text = 'ctx.capabilities.registerProvider("chat-user-context", {});';
    expect(judge(MODEL, { "src/ids.d.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/ids.ts": text })).toEqual([[PROVIDER, "src/ids.ts"]]);
  });
  it("a code file that does not parse is an error, never a pass", () => {
    expect(() => findings(MODEL, { "src/broken.ts": "const = ;" })).toThrow(rules.ScannerError);
  });
  it("reads valid JavaScript with an import, a type in a comment, a chain of comparisons and an element", () => {
    const text = 'import data from "./data.json" with { type: "json" };\n/** @type {string} */\nexport const kind = data.kind;\nexport const both = (a, b, c) => a < b > (c);\nexport const Box = () => <div>{kind}</div>;\n';
    for (const path of ["src/a.jsx", "src/a.js"]) {
      expect(judge(MODEL, { [path]: text })).toEqual([]);
      expect(judge(MODEL, { [path]: text + OWN_TEXT })).toEqual([[PROVIDER, path]]);
    }
  });
  it.each(["src/ids.mjs", "src/ids.js", "src/ids.cjs", "src/ids.jsx"])("judges %s as it is written, also with syntax that Node refuses", (path) => {
    for (const text of ['export const id: string = "email-send";\n', "enum Kind { A }\n", "const kind;\n"]) {
      expect(judge(MODEL, { [path]: text }), text).toEqual([]);
      expect(judge(MODEL, { [path]: text + OWN_TEXT }), text).toEqual([[PROVIDER, path]]);
    }
  });
});

/** A whole made-up package, for the gate and for the check over a list of files. */
function wholePackage(register, ports) {
  return {
    "package.json": JSON.stringify({
      name: "@example-org/helper-connector", version: "0.1.0", license: "MIT", files: ["src", "cinatra"],
      cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2", serverEntry: "./src/register.ts", requestedHostPorts: ports, ...WIDGET },
    }),
    "README.md": `# Helper connector\n\nThis connector links a site to the chat, so that a person can ask the assistant about the page that is open, and keeps the sign-in of that site in one place.\n\n## Capabilities\n\n- Connect a site to the assistant with one key.\n- Read the content of the connected site for an answer.\n`,
    "cinatra/config.json": JSON.stringify(ACCESS),
    "src/register.ts": register,
  };
}

describe("the callers", () => {
  const run = {
    "the gate over a package folder": (files) => {
      const packageDir = mkdtempSync(join(tmpdir(), "assistant-chat-"));
      try {
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(packageDir, path)), { recursive: true });
          writeFileSync(join(packageDir, path), text);
        }
        return runConformanceGate({ packageDir, sdkRoot: fileURLToPath(new URL("../../../", import.meta.url)), strict: true }).blocking;
      } finally {
        rmSync(packageDir, { recursive: true, force: true });
      }
    },
    "the check over a list of files": (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings,
  };
  it.each(Object.keys(run))("%s refuses a queue and a text of its own, and passes the same package without them", (name) => {
    const fine = 'export function register(ctx) { ctx.capabilities.registerProvider("email-send", { impl: {} }); }';
    const names = (files) => run[name](files).map((f) => f.rule);
    expect(names(wholePackage(OWN_QUEUE, ["capabilities", "ui", "jobs"]))).toEqual([PORT]);
    expect(names(wholePackage(OWN_TEXT, ["capabilities"]))).toEqual([PROVIDER]);
    expect(names(wholePackage(fine, ["capabilities", "secrets", "telemetry"]))).toEqual([]);
    // A program below node_modules is not the package's own.
    expect(names({ ...wholePackage(OWN_TEXT, ["capabilities"]), "node_modules/helper/index.js": OWN_TEXT })).toEqual([PROVIDER]);
  });
});
