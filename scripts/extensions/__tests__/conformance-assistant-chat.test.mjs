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
  it("one with an assistant block", () => expect(judge(jobs, {}, { formatVersion: 1, assistant: {} })).toEqual(refused));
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
  it("refuses a view the chat draws", () => {
    expect(judge({ ...MODEL, views: { abiVersion: 1, entries: [{ viewType: "run_card" }] } })).toEqual([[FIELD, "package.json"]]);
  });
  it("refuses a renderer component, and passes a renderer without one", () => {
    const renderer = { id: "@example-org/helper-connector:card", kind: "cta" };
    expect(judge({ ...MODEL, fieldRenderers: [{ ...renderer, component: { entry: "./card.tsx" } }] })).toEqual([[FIELD, "package.json"]]);
    expect(judge({ ...MODEL, fieldRenderers: [renderer] })).toEqual([]);
  });
});

describe("the capability ids in the code", () => {
  const SDK = '"@cinatra-ai/sdk-extensions/internal"';
  const NAME = "CHAT_USER_CONTEXT_CAPABILITY_ID";
  const FAULT = 'ctx.capabilities.registerProvider("chat-user-context", {});';

  // Read: the first argument of a call of registerProvider, in three forms.
  it.each([
    ["the id written whole", FAULT],
    ["a call with ?.", 'ctx?.capabilities?.registerProvider?.("chat-user-context", {});'],
    ["a template without parts", "ctx.capabilities.registerProvider(`chat-user-context`, {});"],
    ["the ports under another name", 'const { capabilities: c } = ctx;\nc.registerProvider<Texts>("chat-user-context", {});'],
    ["a const of the file", 'const ID = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});'],
    ["a const inside the function that registers", 'export function register(ctx) { const ID = "chat-user-context"; ctx.capabilities.registerProvider(ID, {}); }'],
    ["a const with a type beside it", 'const ID = "chat-user-context" as const;\nctx.capabilities.registerProvider((ID satisfies string), {});'],
    ["a const written below its use", 'const add = (ctx) => ctx.capabilities.registerProvider(ID, {});\nconst ID = "chat-user-context";'],
    ["a default value beside a var of the function's body", 'const ID = "chat-user-context";\nexport function add(ctx, x = ctx.capabilities.registerProvider(ID, {})) { var ID; return x; }'],
    ["the SDK's constant in a default value beside such a var", `import { ${NAME} as ID } from ${SDK};\nexport const add = (ctx, x = ctx.capabilities.registerProvider(ID, {})) => { if (x) { var ID = x; } return ID; };`],
    ["a const beside a var of a namespace", 'const ID = "chat-user-context";\nnamespace Names { var ID = "email-send"; }\nctx.capabilities.registerProvider(ID, {});'],
    ["a const outside the function expression that has its name", 'const ID = "chat-user-context";\nexport const own = function ID() {};\nexport const Own = class ID {};\nctx.capabilities.registerProvider(ID, {});'],
    ["a const beside a function expression of its name in the same call", 'const ID = "chat-user-context";\nctx.capabilities.registerProvider(ID, function ID() {});'],
    ["a const beside a namespace of types", 'const ID = "chat-user-context";\nnamespace ID { export type Kind = "a"; export interface Row { kind: Kind } export namespace More { export type B = 1; } }\nctx.capabilities.registerProvider(ID, {});'],
    ["the SDK's constant beside a dotted namespace of types", `import { ${NAME} as ID } from ${SDK};\nnamespace ID.More { export type B = 1; }\nctx.capabilities.registerProvider(ID, {});`],
    ["a const beside a declared module of its name", 'const request = "chat-user-context";\ndeclare module "request" { export const a: number; }\nctx.capabilities.registerProvider(request, {});'],
    ["a const beside a name inside a namespace", 'const ID = "chat-user-context";\nnamespace Own { import ID = Names.id; export const a = ID; }\nctx.capabilities.registerProvider(ID, {});'],
    ["a const beside a var of a static block", 'const ID = "chat-user-context";\nclass Add { static { var ID; } run(ctx) { ctx.capabilities.registerProvider(ID, {}); } }'],
    ["the SDK's constant", `import { ${NAME} } from ${SDK};\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["the SDK's constant under another name", `import { ${NAME} as ID } from ${SDK};\nctx.capabilities.registerProvider(ID, {});`],
    ["the SDK's constant from the package itself", `import { ${NAME} } from "@cinatra-ai/sdk-extensions";\nctx.capabilities.registerProvider(${NAME}, {});`],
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
    ["a type", `import { ${NAME} } from ${SDK};\nexport type Id = typeof ${NAME} | "chat-user-context";`],
    ["the SDK's constant beside another registration", `import { ${NAME} } from ${SDK};\nif (kind !== ${NAME}) ctx.capabilities.registerProvider("email-send", {});`],
    ["a parameter that has the name of the constant", `import { ${NAME} as ID } from ${SDK};\nexport const add = (ctx, ID) => ctx.capabilities.registerProvider(ID, {});`],
    ["a nearer const that has the name of the constant", `import { ${NAME} as ID } from ${SDK};\nexport function add(ctx) { const ID = "email-send"; ctx.capabilities.registerProvider(ID, {}); }`],
    ["a loop's name that has the name of the constant", `import { ${NAME} as ID } from ${SDK};\nfor (const ID of ["email-send"]) ctx.capabilities.registerProvider(ID, {});`],
    ["a nearer name that hides a const", 'const ID = "chat-user-context";\nfor (const ID of ["email-send"]) ctx.capabilities.registerProvider(ID, {});'],
    ["a constant of that name from another file", `import { ${NAME} } from "./ids";\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["another constant of the SDK under that name", `import { EMAIL_SEND_ID as ${NAME} } from ${SDK};\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["a constant of a package with a similar name", `import { ${NAME} } from "@cinatra-ai/sdk-extensions-more";\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["a var of the function's body that has the name of a const", 'const ID = "chat-user-context";\nexport function add(ctx) { if (ctx) { var ID = "email-send"; } ctx.capabilities.registerProvider(ID, {}); }'],
    ["a parameter with a default value that uses its name", 'const ID = "chat-user-context";\nexport function add(ctx, ID, x = ctx.capabilities.registerProvider(ID, {})) { return x; }'],
    ["the name of a function expression, inside it", 'const ID = "chat-user-context";\nexport const add = function ID(ctx, x = ctx.capabilities.registerProvider(ID, {})) { ctx.capabilities.registerProvider(ID, {}); return x; };'],
    ["the name of a class expression, inside it", 'const ID = "chat-user-context";\nexport const Add = class ID { run(ctx) { ctx.capabilities.registerProvider(ID, {}); } };'],
    ["a nearer function, class, enum or namespace that has the name of a const", ["function ID() {}", "class ID {}", "enum ID { A }", "namespace ID { export const a = 1; }"].map((own, i) => `export function add${i}(ctx) { ${own} ctx.capabilities.registerProvider(ID, {}); }`).join("\n") + '\nconst ID = "chat-user-context";'],
    ["a function in another case of the same switch", 'const ID = "chat-user-context";\nexport function add(ctx) { switch (ctx.kind) { case 1: function ID() {} break; default: ctx.capabilities.registerProvider(ID, {}); } }\nexport function more(ctx) { switch (ctx.kind) { default: function ID() {} break; case 1: ctx.capabilities.registerProvider(ID, {}); } }'],
    ["a nearer namespace with a value in a namespace of its own", 'const ID = "chat-user-context";\nnamespace Own { namespace ID.More { export const a = 1; } ctx.capabilities.registerProvider(ID, {}); }'],
    ["a name that a namespace takes from another", 'const ID = "chat-user-context";\nnamespace Own { import ID = Names.id; ctx.capabilities.registerProvider(ID, {}); }'],
    // Not read yet.
    ["a member of the SDK", `import * as sdk from ${SDK};\nctx.capabilities.registerProvider(sdk.${NAME}, {});\nctx.capabilities.registerProvider(sdk["${NAME}"], {});`],
    ["the constant taken out of an object", `const { ${NAME}: id } = await import(${SDK});\nctx.capabilities.registerProvider(id, {});`],
    ["the constant given to another const", `import { ${NAME} } from ${SDK};\nconst ID = ${NAME};\nctx.capabilities.registerProvider(ID, {});`],
    ["an id put together", 'const KIND = "user";\nctx.capabilities.registerProvider(`chat-${KIND}-context`, {});\nctx.capabilities.registerProvider("chat-user" + "-context", {});'],
    ["an id from a let", 'let id = "chat-user-context";\nctx.capabilities.registerProvider(id, {});'],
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

  it("reads the constant under the name and the id the SDK has", () => {
    const contract = readFileSync(new URL("../../../packages/sdk-extensions/src/chat-user-context-contract.ts", import.meta.url), "utf8");
    expect(contract).toContain('export const CHAT_USER_CONTEXT_CAPABILITY_ID = "chat-user-context";');
    expect(judge(MODEL, { "src/a.ts": `import { ${NAME} as ID } from ${SDK};\nctx.capabilities.registerProvider(ID, {});` })).toEqual([[PROVIDER, "src/a.ts"]]);
  });
});

describe("the files", () => {
  const at = (path, fields = {}) => findings(MODEL, { [path]: OWN_TEXT }, ACCESS, fields).map((f) => [f.rule, f.file]);
  it.each(["src/chat/text.ts", "register.mjs", "lib/index.cjs", "src/page.tsx", "dist/a.js"])("reads %s, published or not", (path) => {
    expect(at(path)).toEqual([[PROVIDER, path]]);
    expect(at(path, { files: ["other"] })).toEqual([[PROVIDER, path]]);
  });
  const TESTS = ["src/__tests__/text.ts", "src/text.test.ts", "src/tests/text.ts", "src/test/text.ts", "src/text.spec.mjs"];
  it.each(TESTS)("reads the published test %s, and leaves it out when the package does not publish it", (path) => {
    const fold = path.slice(0, path.lastIndexOf("/"));
    const listed = [undefined, [], ["src"], ["./SRC/"], ["src/**"], ["src/*"], ["s?c"], ["**/*.ts", "**/*.mjs"], ["*.md", "src"], ["src", "!src/other"], ["src", "!**/*.map"], ["src", "!"], ["!src", "src"], ["{src,lib}"], ["src", "!{src,lib}"], [`${path}`], ["."]];
    for (const files of listed) expect(at(path, { files }), JSON.stringify(files)).toEqual([[PROVIDER, path]]);
    const left = [["lib"], ["lib", "*.md", "LICENSE*", "dist/**/*.js"], ["*.ts", "*.mjs"], ["src/*.js"], ["sr"], ["src", `!${path}`], [path, `!${path}`], ["src", "!src/**"], ["src", "!**/*text.*"], ...(fold === "src" ? [] : [["src", `!${fold}`], ["src", `!${fold}/`], ["src", `!${fold}/**`], ["src", `!**/${fold.slice(4)}`], ["src", "!src/*t*s*"]])];
    for (const files of left) expect(at(path, { files }), JSON.stringify(files)).toEqual([]);
  });
  it.each([
    ["!*.test.ts", "src/a/text.test.ts", 0],
    ["!TESTS", "src/a/tests/text.ts", 0],
    ["!tests/", "src/tests/text.ts", 0],
    ["!text.ts", "src/tests/text.ts", 0],
    ["!/*.test.ts", "src/text.test.ts", 1],
    ["!/tests", "src/tests/text.ts", 1],
    ["!a/tests", "src/a/tests/text.ts", 1],
    ["!./src/tests", "src/tests/text.ts", 1],
    ["!./tests", "src/tests/text.ts", 1],
    ["!src/./tests", "src/tests/text.ts", 1],
  ])("src with the entry %s publishes %s: %i, as npm packs it", (entry, path, count) => {
    expect(at(path, { files: ["src"] })).toHaveLength(1);
    expect(at(path, { files: ["src", entry] })).toHaveLength(count);
  });
  it("passes a constant that another file of the package brings", () => {
    const NAME = "CHAT_USER_CONTEXT_CAPABILITY_ID";
    const files = (from) => ({
      "src/ids.ts": `export { ${NAME} } from "@cinatra-ai/sdk-extensions/internal";`,
      "src/register.ts": `import { ${NAME} } from ${JSON.stringify(from)};\nexport function register(ctx) { ctx.capabilities.registerProvider(${NAME}, {}); }`,
    });
    expect(judge(MODEL, files("./ids"))).toEqual([]);
    expect(judge(MODEL, files("@cinatra-ai/sdk-extensions/internal"))).toEqual([[PROVIDER, "src/register.ts"]]);
  });
  it("reports each file that registers it", () => {
    expect(judge(MODEL, { "src/a.ts": OWN_TEXT, "src/b.ts": OWN_TEXT })).toEqual([[PROVIDER, "src/a.ts"], [PROVIDER, "src/b.ts"]]);
  });
  it("leaves out a declaration file, which holds no program", () => {
    const text = 'ctx.capabilities.registerProvider("chat-user-context", {});';
    expect(judge(MODEL, { "src/ids.d.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/ids.ts": text })).toEqual([[PROVIDER, "src/ids.ts"]]);
  });
  it("reads a published helper that the server entry loads through a variable", () => {
    const files = { "src/register.mjs": 'const helper = "./tests/x.mjs";\nexport const register = async (ctx) => (await import(helper)).default(ctx);', "src/tests/x.mjs": OWN_TEXT };
    expect(findings({ ...MODEL, serverEntry: "./src/register.mjs" }, files, ACCESS, { files: ["src"] }).map((f) => [f.rule, f.file])).toEqual([[PROVIDER, "src/tests/x.mjs"]]);
  });
  it.each([["tests/*ab.ts", 1], ["tests/aab.ts*", 1], ["tests/a*b.t?", 1], ["tests/*b", 0], ["tests/a?.ts", 0]])("the entry %s lists tests/aab.ts: %i", (entry, count) => {
    expect(at("tests/aab.ts", { files: ["tests"] })).toHaveLength(1);
    expect(at("tests/aab.ts", { files: [entry] })).toHaveLength(count);
  });
  it("ends on a long entry of many stars", () => {
    const files = [`${"*a".repeat(2000)}`, `!${"**/".repeat(2000)}x`, "src"];
    expect(at(`src/${"a".repeat(200)}/${"b/".repeat(50)}tests/x.ts`, { files })).toHaveLength(1);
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

describe("the rule about saving objects reads a var the same way", () => {
  const lines = (own) => rules.objectWriteLines("src/a.ts", `const request = { title: "x" };\nexport function save(p, x = p.saveObject(request)) { ${own} return x; }`);
  it("a var of the function's body does not hide the constant a default value uses", () => {
    expect(lines("var request;")).toEqual(lines(""));
    const beside = (more) => rules.objectWriteLines("src/a.ts", `const request = { title: "x" };\n${more}\nown.saveObject(request);`);
    expect(beside('declare module "request" { interface A { b: 1 } }')).toEqual(beside(""));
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
