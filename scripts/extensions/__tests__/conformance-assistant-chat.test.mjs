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
    ["a member of the SDK", `import * as sdk from ${SDK};\nctx.capabilities.registerProvider(sdk.${NAME}, {});`],
    ["an id put together", 'const KIND = "user";\nctx.capabilities.registerProvider(`chat-${KIND}-context`, {});\nctx.capabilities.registerProvider("chat-user" + "-context", {});'],
    ["registerProvider in brackets or under another name", 'ctx.capabilities["registerProvider"]("chat-user-context", {});\nconst { registerProvider } = ctx.capabilities;\nregisterProvider("chat-user-context", {});'],
    ["the capability read, not registered", 'const texts = ctx.capabilities.resolveProviders("chat-user-context");'],
    ["a name that can change", 'let ID = "chat-user-context";\nvar OLD = "chat-user-context";\nctx.capabilities.registerProvider(ID, {});\nctx.capabilities.registerProvider(OLD, {});'],
    ["a name taken out of a value", 'const { ID } = { ID: "chat-user-context" };\nctx.capabilities.registerProvider(ID, {});'],
    ["a const of another name", 'const ID = "chat-user-context";\nconst ALSO = ID;\nctx.capabilities.registerProvider(ALSO, {});'],
    ["the constant from another module", `import { ${NAME} } from "./ids";\nimport { ${NAME} as OTHER } from "@cinatra-ai/sdk-extensions-of-mine";\nctx.capabilities.registerProvider(${NAME}, {});\nctx.capabilities.registerProvider(OTHER, {});`],
    ["the constant by require", `const { ${NAME} } = require(${SDK});\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["another constant of the SDK", `import { MAIL_CAPABILITY_ID } from ${SDK};\nctx.capabilities.registerProvider(MAIL_CAPABILITY_ID, {});`],
    ["a name nothing declares", "ctx.capabilities.registerProvider(ID, {});"],
    ["a name imported from no written module", "import { ID } from from();\nctx.capabilities.registerProvider(ID, {});"],
    ["another module's constant with a type of the same name before it", `type ID = string;\nimport { ${NAME} as ID } from "./ids";\nctx.capabilities.registerProvider(ID, {});`],
  ])("passes %s", (_, text) => {
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/a.ts": `${text}\n${FAULT}` })).toEqual([[PROVIDER, "src/a.ts"]]);
  });

  // A name is what the parser's own scope reading of the file says it is.
  const DECL = 'const ID = "chat-user-context";\n';
  const CALL = "ctx.capabilities.registerProvider(ID, {});";
  it.each([
    ["a const of the file", `${DECL}${CALL}`],
    ["an exported const", `export ${DECL}export function register(ctx) { ${CALL} }`],
    ["a const of a function", `function register(ctx) { ${DECL}${CALL} }`],
    ["a const with a type beside it", `const ID = "chat-user-context" as unknown as string;\n${CALL}`],
    ["a const with the old type form", `const ID = <const>"chat-user-context";\n${CALL}`],
    ["a const of one case of a switch used in the next", `switch (kind) { case 1: ${DECL}case 2: ${CALL} }`],
    ["a const of a loop", `for (const ID = "chat-user-context"; once; once = false) { ${CALL} }`],
    ["the SDK's constant", `import { ${NAME} } from ${SDK};\nctx.capabilities.registerProvider(${NAME}, {});`],
    ["the SDK's constant under another name", `import { ${NAME} as ID } from "@cinatra-ai/sdk-extensions";\n${CALL}`],
    ["the name and the call in wrappers", `${DECL}(ctx.capabilities.registerProvider!)((ID satisfies string)!, {});`],
    ["the id in parentheses or with a type beside it", 'ctx.capabilities.registerProvider(("chat-user-context" as const), {});'],
    ["a name beside another declaration of the same spelling", `${DECL}function other(ID) { return ID; }\n${CALL}`],
    ["a computed method name, outside the method's parameters", `${DECL}const handlers = { [ctx.capabilities.registerProvider(ID, {})](ID) {} };`],
    // The control of "a function's own name over a var of its body": without the name, the default reads the outer const.
    ["a parameter's default, which does not see a var of the body", `${DECL}const f = function (v = ${CALL.slice(0, -1)}) { var ID; };`],
    ["the SDK's constant with a type of the same name before it", `type ID = string;\nimport { ${NAME} as ID } from "@cinatra-ai/sdk-extensions/internal";\n${CALL}`],
    ["the SDK's constant with an interface of the same name before it", `interface ID {}\nimport { ${NAME} as ID } from ${SDK};\n${CALL}`],
    ["the SDK's constant with a type of the same name after it", `import { ${NAME} as ID } from ${SDK};\ntype ID = string;\n${CALL}`],
  ])("reads %s", (_, text) => {
    expect(judge(MODEL, { "src/register.ts": text })).toEqual([[PROVIDER, "src/register.ts"]]);
  });

  // The same spelling with another declaration is another name.
  it.each([
    ["a parameter", `${DECL}function register(ctx, ID) { ${CALL} }`],
    ["a parameter's default", `${DECL}function register(ctx, other = () => ${CALL.slice(0, -1)}, ID) {}`],
    ["a const of an inner block", `${DECL}{ const ID = "email-send"; ${CALL} }`],
    ["a const of a block that has ended", `{ ${DECL}}\n${CALL}`],
    ["a catch clause", `${DECL}try {} catch (ID) { ${CALL} }`],
    ["a named function", `${DECL}const f = function ID(ctx) { ${CALL} };`],
    ["a named class", `${DECL}const C = class ID { static { ${CALL} } };`],
    ["a function's own name over a var of its body", `${DECL}const f = function ID(v = ${CALL.slice(0, -1)}) { var ID; };`],
  ])("passes %s of the same spelling", (_, text) => {
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([]);
  });

  // A const of another file of the package, as packages here share a text: `export const` there, imported by name.
  const SHARED = 'export const ID = "chat-user-context";\n';
  const FROM = 'import { ID } from "./ids";\n';
  it.each([
    ["imported by its name", `${FROM}${CALL}`, { "src/ids.ts": SHARED }],
    ["imported under another name", `import { CHAT_TEXT as ID } from "./ids";\n${CALL}`, { "src/ids.ts": 'export const CHAT_TEXT = "chat-user-context";\n' }],
    ["imported beside a default and other names", `import ids, { OTHER, ID } from "./ids";\n${CALL}`, { "src/ids.ts": `export const OTHER = "email-send";\n${SHARED}export default OTHER;\n` }],
    ["of a folder above", 'import { ID } from "../shared/ids";\n' + CALL, { "shared/ids.ts": SHARED }],
    ["of a folder's index file", `${FROM}${CALL}`, { "src/ids/index.ts": SHARED }],
    ["named with the file's ending", `import { ID } from "./ids.mjs";\n${CALL}`, { "src/ids.mjs": SHARED }],
    ["named with the ending of the built file", `import { ID } from "./ids.js";\n${CALL}`, { "src/ids.ts": SHARED }],
    ["with a type beside it", `${FROM}${CALL}`, { "src/ids.ts": 'export const ID: string = ("chat-user-context" as const);\n' }],
    ["as a second one of one declaration, in a tsx file", `${FROM}${CALL}`, { "src/ids.tsx": 'export const OTHER = "email-send", ID = "chat-user-context";\n' }],
    ["of a file that is left out as a test itself", 'import { ID } from "./tests/ids";\n' + CALL, { "src/tests/ids.ts": SHARED }],
    ["beside a type of the same name", `${FROM}${CALL}`, { "src/ids.ts": `export type ID = "email-send";\n${SHARED}` }],
  ])("reads a const of another file, %s", (_, text, files) => {
    expect(judge(MODEL, { "src/register.ts": text, ...files })).toEqual([[PROVIDER, "src/register.ts"]]);
  });

  it.each([
    ["a test, a declaration file and a text of the same stem", "./ids", "src/ids.ts", ["src/ids.test.ts", "src/ids.d.ts", "src/ids.md"]],
    ["a file of the same name elsewhere", "./ids", "src/ids.ts", ["ids.ts", "lib/ids.tsx", "src/ids/other.ts"]],
    ["a source of another ending", "./ids.mjs", "src/ids.mts", ["src/ids.ts", "src/ids.cts"]],
    ["the source it was built from", "./ids.mjs", "src/ids.mjs", ["src/ids.mts"]],
    ["two sources of the name", "./ids.js", "src/ids.js", ["src/ids.ts", "src/ids.tsx"]],
    ["the source it was built from, with a query", "./ids.mjs?v=2", "src/ids.mjs", ["src/ids.mts"]],
  ])("reads the one file an import names, beside %s", (_, spec, file, others) => {
    const beside = Object.fromEntries(others.map((name) => [name, 'export const ID = "email-send";\n']));
    expect(judge(MODEL, { "src/register.ts": `import { ID } from "${spec}";\n${CALL}`, [file]: SHARED, ...beside })).toEqual([[PROVIDER, "src/register.ts"]]);
  });

  // The path of an import is an address: a query or a fragment is no part of the file's name.
  it.each([
    ["a query", "./ids.mjs?v=2", "src/ids.mjs"],
    ["a query that holds the path of another file", "./ids.mjs?from=../../register.mjs", "src/ids.mjs"],
    ["a query that holds the path of a file above", "./ids.mjs?from=../../../lib/other.mjs", "src/ids.mjs"],
    ["a fragment", "./ids.mjs#ids", "src/ids.mjs"],
    ["a query and no ending", "./ids?v=2", "src/ids.ts"],
    ["a way through another folder", "./sub/../ids.mjs", "src/ids.mjs"],
    ["a way over the folder above", "../src/ids.mjs", "src/ids.mjs"],
  ])("reads the file an import names with %s", (_, spec, file) => {
    const files = { "src/register.mjs": `import { ID } from "${spec}";\n${CALL}`, "lib/other.mjs": "export const other = 1;\n" };
    expect(judge(MODEL, { ...files, [file]: SHARED })).toEqual([[PROVIDER, "src/register.mjs"]]);
    expect(judge(MODEL, { ...files, [file]: 'export const ID = "email-send";\n' })).toEqual([]);
  });

  // The folders of the importing file are names on a disk, not an address: any character can stand in them.
  it.each(["café", "C#", "what?", "100%", "a%20b", "chat ids", "[id]", "(chat)", "a+b", "a&b", "日本"])("reads an import of a file in the folder %s", (folder) => {
    const FINE_ID = 'export const ID = "email-send";\n';
    for (const [spec, file, other] of [["./ids.mjs", `src/${folder}/ids.mjs`, "src/ids.mjs"], ["./ids", `src/${folder}/ids.ts`, "src/ids.ts"], ["../ids.mjs", "src/ids.mjs", `src/${folder}/ids.mjs`], ["./sub/ids.mjs?v=2", `src/${folder}/sub/ids.mjs`, "src/sub/ids.mjs"]]) {
      const register = `src/${folder}/register.mjs`;
      const text = `import { ID } from "${spec}";\n${CALL}`;
      expect(judge(MODEL, { [register]: text, [file]: SHARED, [other]: FINE_ID }), spec).toEqual([[PROVIDER, register]]);
      expect(judge(MODEL, { [register]: text, [file]: FINE_ID, [other]: SHARED }), spec).toEqual([]);
    }
  });

  // A path out of the package, and the spellings that are not read. The refused id stands in the file such a path could mean.
  it.each([
    ["a way out of the package", "../../ids.mjs", "ids.mjs"],
    ["encoded dots out of the package", "../%2e%2e/ids.mjs", "ids.mjs"],
    ["a file of a neighbour", "../../package/src/ids.mjs", "src/ids.mjs"],
    ["a way far out of the package", "../../../../../package/src/ids.mjs", "src/ids.mjs"],
    ["an encoded letter", "./%69ds.mjs", "src/ids.mjs"],
    ["an encoded slash", "./sub%2Fids.mjs", "src/sub/ids.mjs"],
    ["a broken code", "./%zzids.mjs", "src/ids.mjs"],
    ["a space", "./chat ids.mjs", "src/chat ids.mjs"],
    ["a letter outside ASCII", "./café.mjs", "src/café.mjs"],
    ["encoded dots", "./sub/%2e%2e/ids.mjs", "src/ids.mjs"],
    ["a name that looks like a code", "./chat%20ids.mjs", "src/chat%20ids.mjs"],
    ["two slashes", "./sub//ids.mjs", "src/sub/ids.mjs"],
    ["a slash at the end", "./ids/", "src/ids/index.ts"],
    ["the folder itself", "./", "src/index.ts"],
  ])("does not read %s", (_, spec, file) => {
    const files = { "src/a.mjs": `import { ID } from "${spec}";\n${CALL}`, [file]: SHARED };
    expect(judge(MODEL, files)).toEqual([]);
    expect(judge(MODEL, { ...files, "src/b.ts": `import { ID } from "./refused";\n${CALL}`, "src/refused.ts": SHARED })).toEqual([[PROVIDER, "src/b.ts"]]);
  });

  // Limits: which file such an import loads is not worked out, so neither id counts as read and correct code never fails.
  const FINE = 'export const ID = "email-send";\n';
  const CONTROL = { "src/b.ts": `import { ID } from "./refused";\n${CALL}`, "src/refused.ts": SHARED };
  it.each([
    ["./ids", "src/ids.ts", "src/ids.tsx"],
    ["./ids", "src/ids.ts", "src/ids/index.ts"],
    ["./ids", "src/ids/index.ts", "src/ids/index.tsx"],
    ["./ids", "src/ids.mjs", "src/ids.json"],
    ["./ids", "src/ids.mjs", "src/ids.css"],
    ["./ids", "src/ids/index.ts", "src/ids/package.json"],
    ["./ids.js", "src/ids.ts", "src/ids.tsx"],
    ["./ids.jsx", "src/ids.ts", "src/ids.tsx"],
  ])("does not read %s where it can name %s and %s", (spec, one, other) => {
    for (const [first, second] of [[SHARED, FINE], [FINE, SHARED]]) {
      const files = { "src/a.ts": `import { ID } from "${spec}";\n${CALL}`, [one]: first, [other]: second };
      expect(judge(MODEL, files)).toEqual([]);
      expect(judge(MODEL, { ...files, ...CONTROL })).toEqual([[PROVIDER, "src/b.ts"]]);
    }
  });

  // The package's own name names the file that `exports` gives it, as Node resolves it.
  const byOwnName = (files, exported) => findings(MODEL, files, ACCESS, { exports: exported }).map((f) => [f.rule, f.file]);
  const OWN = "@example-org/helper-connector";

  it.each([
    ["exports as a text", "", "./src/ids.ts"],
    ["exports as one condition", "", { import: "./src/ids.ts" }],
    ["exports of the root", "", { ".": "./src/ids.ts" }],
    ["exports of a subpath", "/ids", { "./ids": "./src/ids.ts" }],
    ["a node condition before the default", "/ids", { "./ids": { node: "./src/ids.ts", default: "./src/other.ts" } }],
    ["a pattern key", "/ids", { "./*": "./src/*.ts" }],
  ])("reads an import by the package's own name, %s", (_, subpath, exported) => {
    const files = { "src/a.ts": `import { ID } from "${OWN}${subpath}";\n${CALL}`, "src/ids.ts": SHARED, "src/other.ts": FINE };
    expect(byOwnName(files, exported)).toEqual([[PROVIDER, "src/a.ts"]]);
    expect(byOwnName({ ...files, "src/ids.ts": FINE, "src/other.ts": SHARED }, exported)).toEqual([]);
  });

  it.each([
    ["without exports", OWN, undefined, {}],
    ["by a subpath that exports do not offer", `${OWN}/ids`, { "./other": "./src/ids.ts" }, {}],
    ["of another package", "@example-org/other/ids", { "./ids": "./src/ids.ts" }, {}],
    ["from a file below a package.json of its own", `${OWN}/ids`, { "./ids": "./src/ids.ts" }, { "src/package.json": "{}" }],
  ])("does not read a name %s", (_, spec, exported, more) => {
    const files = { "src/a.ts": `import { ID } from "${spec}";\n${CALL}`, "src/ids.ts": SHARED };
    expect(byOwnName({ ...files, ...more }, exported)).toEqual([]);
    const offered = { "src/a.ts": `import { ID } from "${OWN}/ids";\n${CALL}`, "src/ids.ts": SHARED };
    expect(byOwnName(offered, { "./ids": "./src/ids.ts" })).toEqual([[PROVIDER, "src/a.ts"]]);
  });

  // Correct code, and the forms that are not read yet; each stands beside the read form too.
  it.each([
    ["another id", `${FROM}${CALL}`, { "src/ids.ts": 'export const ID = "email-send";\nexport const OTHER = "chat-user-context";\n' }],
    ["the id used for something else", `${FROM}log(ID);\nctx.capabilities.registerProvider("email-send", { note: ID });`, { "src/ids.ts": SHARED }],
    ["a parameter of the same spelling", `${FROM}function add(ctx, ID) { ${CALL} }`, { "src/ids.ts": SHARED }],
    ["a file of the same name in another folder", `${FROM}${CALL}`, { "ids.ts": SHARED, "lib/ids.ts": SHARED }],
    ["a const the file does not export", `${FROM}${CALL}`, { "src/ids.ts": 'const ID = "chat-user-context";\n' }],
    ["a const of a function there", `${FROM}${CALL}`, { "src/ids.ts": `export function ids() { ${DECL} return ID; }\n` }],
    ["a file outside the package", 'import { ID } from "../../ids";\n' + CALL, { "ids.ts": SHARED }],
    // Not read yet.
    ["a name that can change", `${FROM}${CALL}`, { "src/ids.ts": 'export let ID = "chat-user-context";\n' }],
    ["a const exported apart from its declaration", `${FROM}${CALL}`, { "src/ids.ts": `${DECL}export { ID };\n` }],
    ["a name the other file passes on", `${FROM}${CALL}`, { "src/ids.ts": 'export { ID } from "./all";\n', "src/all.ts": SHARED }],
    ["a const of another name", `${FROM}${CALL}`, { "src/ids.ts": `${DECL.replace("ID", "OWN")}export const ID = OWN;\n` }],
    ["the other file as a whole", `import * as ids from "./ids";\nctx.capabilities.registerProvider(ids.ID, {});`, { "src/ids.ts": SHARED }],
    ["the default of the other file", `import ID from "./ids";\n${CALL}`, { "src/ids.ts": `${SHARED}export default ID;\n` }],
  ])("passes %s from another file", (_, text, files) => {
    expect(judge(MODEL, { "src/a.ts": text, ...files })).toEqual([]);
    expect(judge(MODEL, { "src/a.ts": text, ...files, "src/b.ts": `import { ID } from "./refused";\n${CALL}`, "src/refused.ts": SHARED })).toEqual([[PROVIDER, "src/b.ts"]]);
  });

  it("another file that does not parse is an error, never a pass", () => {
    expect(() => judge(MODEL, { "src/a.ts": `import { ID } from "./tests/ids";\n${CALL}`, "src/tests/ids.ts": "export const ID = ;" })).toThrow("src/tests/ids.ts");
  });

  it("names the file and the line of the registration, not of the const", () => {
    const [found, ...more] = findings(MODEL, { "src/a.ts": `${FROM}\n${CALL}`, "src/ids.ts": `\n\n\n\n${SHARED}` });
    expect(more).toEqual([]);
    expect([found?.file, found?.item]).toEqual(["src/a.ts", "chat-user-context"]);
    expect(String(found?.detail)).toContain("registers the capability chat-user-context (line 3)");
  });

  it.each(["src/a.mjs", "src/a.cjs", "src/a.js", "src/a.tsx", "src/a.mts", "src/A.TS", "src/a.MJS"])("reads a const in %s", (file) => {
    expect(judge(MODEL, { [file]: `${DECL}${CALL}` })).toEqual([[PROVIDER, file]]);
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
    const shared = 'import { CHAT_TEXT } from "./ids";\nexport function register(ctx) { ctx.capabilities.registerProvider(CHAT_TEXT, { impl: {} }); }';
    expect(names({ ...wholePackage(shared, ["capabilities"]), "src/ids.ts": 'export const CHAT_TEXT = "chat-user-context";\n' })).toEqual([PROVIDER]);
    expect(names({ ...wholePackage(shared, ["capabilities"]), "src/ids.ts": 'export const CHAT_TEXT = "email-send";\n' })).toEqual([]);
    expect(names(wholePackage(fine, ["capabilities", "secrets", "telemetry"]))).toEqual([]);
    // A program below node_modules is not the package's own.
    expect(names({ ...wholePackage(OWN_TEXT, ["capabilities"]), "node_modules/helper/index.js": OWN_TEXT })).toEqual([PROVIDER]);
  });
});
