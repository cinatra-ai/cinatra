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
const inRegister = (line) => judge(MODEL, { "src/register.ts": `export function register(ctx) {\n  ${line}\n}` }).map(([rule]) => rule);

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
    expect(judge({ ...MODEL, fieldRenderers: [renderer], views: {} })).toEqual([[FIELD, "package.json"]]);
  });
});

describe("the capability ids in the code", () => {
  // Read: each written form of the refused id.
  it.each([
    'ctx.capabilities.registerProvider("chat-user-context", {});',
    "ctx.capabilities.registerProvider(`chat-user-context`, {});",
    'ctx?.capabilities?.["registerProvider"]?.("chat-user-context", {});',
    'ctx.capabilities.registerProvider("chat-user" + "-context", {});',
    'const KIND = "user"; ctx.capabilities.registerProvider(`chat-${KIND}-context`, {});',
    'const KIND = "user" as const; ctx.capabilities.registerProvider("chat-" + (KIND) + "-context", {});',
    'const ID = "chat-user-context"; ctx.capabilities.registerProvider(ID, {});',
    'const reg = ctx.capabilities.registerProvider; reg("chat-user-context", {});',
    'for (const id of ["chat-user-context", "email-send"]) ctx.capabilities.registerProvider(id, {});',
    'const providers = { "chat-user-context": {} }; for (const id in providers) ctx.capabilities.registerProvider(id, providers[id]);',
    'ctx.capabilities.registerProvider("chat\\u002duser-context", {});',
    'const sections = ctx.capabilities.resolveProviders("chat-user-context");',
    'const ID = "user" satisfies string; ctx.capabilities.registerProvider("chat-" + ID + "-context", {});',
    'const ID = "user"; ctx.capabilities.registerProvider("chat-" + ID! + "-context", {});',
    'const ID = "user"; ctx.capabilities.registerProvider("chat-" + <string>ID + "-context", {});',
    'class Texts extends make("chat-user-context") {}',
    'const { CHAT_USER_CONTEXT_CAPABILITY_ID: id } = await import("@cinatra-ai/sdk-extensions/internal"); ctx.capabilities.registerProvider(id, {});',
    'ctx.capabilities.registerProvider(sdk.CHAT_USER_CONTEXT_CAPABILITY_ID, {});',
  ])("reads %s", (line) => {
    expect(inRegister(line)).toEqual([PROVIDER]);
  });

  // Correct code, each beside the fault, so a rule that reads nothing fails here too.
  it.each([
    ["another role of the same connector", ["email-send", "crm-provider", "llm-toolbox", "blog-system", "llm-provider-adapter"].map((id) => `ctx.capabilities.registerProvider("${id}", {});`).join(" ")],
    ["an id nobody knows", 'ctx.capabilities.registerProvider("chat-message-queue", {});'],
    ["a setup action, its id not judged", 'ctx.ui.registerAction({ id: "stopChat", handler: async () => {} });'],
    ["a comment", '// ctx.capabilities.registerProvider("chat-user-context")'],
    ["a longer text", 'log("no chat-user-context here");'],
    ["a type", 'type Id = "chat-user-context"; let id: "chat-user-context" | null = null;'],
    ["an interface", 'interface Texts { "chat-user-context": number; other(id: "chat-user-context"): void }'],
    ["an inner name that hides a const", 'const P = "chat-user"; function id(P) { return P + "-context"; }'],
    ["an id from another place", "ctx.capabilities.registerProvider(table.id, {});"],
  ])("passes %s", (_, line) => {
    const text = (more) => ({ "src/register.ts": `export function register(ctx) {\n  ${line}\n  ${more}\n}` });
    expect(judge(MODEL, text('ctx.capabilities.registerProvider("chat-user-context", {});'))).toEqual([[PROVIDER, "src/register.ts"]]);
    expect(judge(MODEL, text(""))).toEqual([]);
  });

  it("ends on constants that double each other or name themselves", () => {
    const doubled = (first) => [`const a0 = "${first}";`, ...Array.from({ length: 60 }, (_, i) => `const a${i + 1} = a${i} + a${i};`)].join("\n");
    const code = (first) => `${doubled(first)}\nconst self = self + "x";\nuse(self, "chat-user-context" + a60);`;
    expect(judge(MODEL, { "src/a.ts": code("") })).toEqual([[PROVIDER, "src/a.ts"]]);
    expect(judge(MODEL, { "src/a.ts": code("x"), "src/b.ts": OWN_TEXT })).toEqual([[PROVIDER, "src/a.ts"], [PROVIDER, "src/b.ts"]]);
  });

  it("reads the constant of the SDK that holds the id, under the name and the id the SDK has", () => {
    const contract = readFileSync(new URL("../../../packages/sdk-extensions/src/chat-user-context-contract.ts", import.meta.url), "utf8");
    expect(contract).toContain('export const CHAT_USER_CONTEXT_CAPABILITY_ID = "chat-user-context";');
    const text = 'import { CHAT_USER_CONTEXT_CAPABILITY_ID as ID } from "@cinatra-ai/sdk-extensions/internal";\nuse(ID);';
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([[PROVIDER, "src/a.ts"]]);
  });

  const SDK = '"@cinatra-ai/sdk-extensions/internal"';
  const NAME = "CHAT_USER_CONTEXT_CAPABILITY_ID";
  it.each([
    `import type { ${NAME} } from ${SDK};\nexport type Id = typeof ${NAME};`,
    `import { type ${NAME} } from ${SDK};\nexport type Id = typeof ${NAME};`,
    `import { ${NAME} } from ${SDK};\nexport type Id = typeof ${NAME};`,
    `import type { ${NAME} as ID } from ${SDK};\nexport interface Map { [ID]: string }`,
    `import type { ${NAME} as ID } from ${SDK};\nexport declare class Texts { [ID]: string }`,
    `import { ${NAME} as ID } from ${SDK};\nexport const kind = typeof ID;`,
    `import { ${NAME} } from ${SDK};\nexport const kind = typeof ${NAME};`,
    `export type { ${NAME} } from ${SDK};`,
    `export { type ${NAME} } from ${SDK};`,
    `import { ${NAME} as ID } from ${SDK};\nexport const of = (row) => row.ID;\nexport const same = (ID) => ID;`,
    `import * as sdk from ${SDK};\nexport const kind = typeof sdk.${NAME};`,
    `import { ${NAME} } from ${SDK};\nexport const kind = typeof (${NAME});`,
    `import { ${NAME} as ID } from ${SDK};\nexport const kind = typeof (ID as string)!;`,
    `import { ${NAME} as ID } from ${SDK};\nfor (const ID of rows) use(ID);`,
    `const ${NAME} = "email-send";\nuse(${NAME});\nexport { ${NAME} };`,
    `export const same = (${NAME}) => ${NAME};`,
    `import { OTHER as ${NAME} } from "./ids";\nuse(${NAME});`,
    `import ${NAME} from "./ids";\nuse(${NAME});`,
    `import * as ${NAME} from "./ids";\nuse(${NAME});`,
    `const ids = { ${NAME}: "email-send" };\nuse(ids.${NAME});\nconst { ${NAME}: id } = ids;\nuse(id);`,
    `class Ids { static ${NAME} = "email-send"; }\nuse(Ids.${NAME});`,
    `enum Ids { ${NAME} = "email-send" }\nuse(Ids.${NAME});`,
    `const OTHER = "email-send";\nexport { OTHER as ${NAME} };`,
    `const { other: ${NAME} } = ids;\nuse(${NAME});`,
    `import { ${NAME} } from "./ids";\nuse(${NAME});`,
    `import { ${NAME} as ID } from "../ids";\nuse(ID);`,
    `export { ${NAME} } from "./ids";`,
    `const [${NAME}] = ids;\nuse(${NAME});`,
  ])("passes the SDK's constant where it is no value: %s", (text) => {
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/a.ts": `${text}\nuse("chat-user-context");` })).toEqual([[PROVIDER, "src/a.ts"]]);
  });
  it.each([
    `import { ${NAME} } from ${SDK};\nuse(${NAME});`,
    `import { ${NAME} as ID } from ${SDK};\nuse({ ID });`,
    `import * as sdk from ${SDK};\nuse(sdk.${NAME});`,
    `export { ${NAME} } from ${SDK};`,
    `import { ${NAME} as ID } from ${SDK};\nexport { ID };`,
    `import { ${NAME} as ID } from ${SDK};\nexport { ID as Other };`,
    `import * as sdk from ${SDK};\nuse(sdk[sdk.${NAME}]);`,
    `import(${SDK}).then((sdk) => use(sdk.${NAME}));`,
    `import(${SDK}).then(({ ${NAME} }) => use(${NAME}));`,
    `import * as sdk from ${SDK};\nexport const ids = { ${NAME}: sdk.${NAME} };`,
    `import { ${NAME} } from ${SDK};\nexport const kind = typeof use(${NAME});`,
    `let id;\n({ ${NAME}: id } = await import(${SDK}));\nuse(id);`,
    `let ${NAME};\n({ ${NAME} } = await import(${SDK}));\nuse(${NAME});`,
    `let id;\nconst sdk = await import(${SDK});\nfor ({ ${NAME}: id } of rows) use(id, sdk);`,
    `import { ${NAME} } from ${SDK};\nconst ids = { a: ${NAME} };`,
    `const ${NAME} = "email-send";\nexport { ${NAME} as ID } from ${SDK};`,
  ])("reads the SDK's constant used as a value: %s", (text) => {
    expect(judge(MODEL, { "src/a.ts": text })).toEqual([[PROVIDER, "src/a.ts"]]);
  });

  it("reads the SDK's constant beside a name that is taken out by an assignment", () => {
    const text = `import * as sdk from ${SDK};\nlet id;\n({ ${NAME}: id } = rows[0]);\nuse(sdk.${NAME});`;
    const [f] = findings(MODEL, { "src/a.ts": text });
    expect(f?.detail).toContain("chat-user-context (line 3)");
    expect(judge(MODEL, { "src/ids.ts": `export { ${NAME} } from ${SDK};`, "src/a.ts": `import { ${NAME} } from "./ids";\nuse(${NAME});` })).toEqual([[PROVIDER, "src/ids.ts"]]);
  });

  it.each([
    `import { ${NAME} } from "./sdk";\nuse(${NAME});`,
    `import { ${NAME} as ID } from "./sdk";\nuse(ID);`,
    `export { ${NAME} } from "./sdk";`,
  ])("reads the SDK's constant from a file that passes a whole package on: %s", (text) => {
    const judged = (all) => judge(MODEL, { "src/a.ts": text, "src/sdk.ts": all });
    expect(judged(`export * from ${SDK};`)).toEqual([[PROVIDER, "src/a.ts"]]);
    expect(judge(MODEL, { "src/a.ts": text, "src/sdk.ts": 'export * from "./more";', "src/more.ts": `export * from ${SDK};` })).toEqual([[PROVIDER, "src/a.ts"]]);
    for (const own of [`export type * from ${SDK};`, 'export * from "./more";', `export * as sdk from ${SDK};`]) expect(judged(own)).toEqual([]);
  });

  it("names the first line", () => {
    const [f] = findings(MODEL, { "src/a.ts": 'const a = 1;\nuse("chat-user-context");\nuse("chat-user-context");\n' });
    expect(f?.detail).toContain("chat-user-context (line 2): it carries text into every conversation.");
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
    const left = [["lib"], ["lib", "*.md", "LICENSE*", "dist/**/*.js"], ["*.ts", "*.mjs"], ["src/*.js"], ["sr"], ["src", `!${path}`], ["src", "!src/**"], ["src", "!**/*text.*"], ...(fold === "src" ? [] : [["src", `!${fold}`], ["src", `!${fold}/`], ["src", `!${fold}/**`], ["src", `!**/${fold.slice(4)}`], ["src", "!src/*t*s*"]])];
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
    expect(at(path, { files: ["src", entry] })).toHaveLength(count);
  });
  it("leaves out a declaration file, which holds no program", () => {
    const text = 'export declare const ids: ["chat-user-context"];\nexport { CHAT_USER_CONTEXT_CAPABILITY_ID } from "@cinatra-ai/sdk-extensions/internal";';
    expect(judge(MODEL, { "src/ids.d.ts": text })).toEqual([]);
    expect(judge(MODEL, { "src/ids.ts": text })).toEqual([[PROVIDER, "src/ids.ts"]]);
  });
  it("reads a published helper that the server entry loads through a variable", () => {
    const files = { "src/register.mjs": 'const helper = "./tests/x.mjs";\nexport const register = async (ctx) => (await import(helper)).default(ctx);', "src/tests/x.mjs": OWN_TEXT };
    expect(findings({ ...MODEL, serverEntry: "./src/register.mjs" }, files, ACCESS, { files: ["src"] }).map((f) => [f.rule, f.file])).toEqual([[PROVIDER, "src/tests/x.mjs"]]);
  });
  it.each([["tests/*ab.ts", 1], ["tests/aab.ts*", 1], ["tests/a*b.t?", 1], ["tests/*b", 0], ["tests/a?.ts", 0]])("the entry %s lists tests/aab.ts: %i", (entry, count) => {
    expect(at("tests/aab.ts", { files: [entry] })).toHaveLength(count);
  });
  it("ends on a long entry of many stars", () => {
    const files = [`${"*a".repeat(2000)}`, `!${"**/".repeat(2000)}x`, "src"];
    expect(at(`src/${"a".repeat(200)}/${"b/".repeat(50)}tests/x.ts`, { files })).toHaveLength(1);
  });
  it("a code file that does not parse is an error, never a pass", () => {
    expect(() => findings(MODEL, { "src/broken.ts": "const = ;" })).toThrow(rules.ScannerError);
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
  });
});
