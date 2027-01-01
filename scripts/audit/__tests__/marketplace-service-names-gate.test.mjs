// Tests for the check that core talks to the marketplace only through a recorded list of names
// (cinatra#7998). Each reading runs over a made-up client package in a temporary directory, one
// test runs over the real tree, and one suite compares the record with a base branch.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

// Before the check exists, each test fails because its module is missing:
const load = () => import("../marketplace-service-names-gate.mjs");
const GATE = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED = "scripts/audit/marketplace-service-names-gate.recorded.json";
const CLIENT = "packages/marketplace-mcp-client/src/client.ts";
const HTTP = "packages/marketplace-mcp-client/src/http-client.ts";
const TYPES = "packages/marketplace-mcp-client/src/types.ts";
const INDEX = "packages/marketplace-mcp-client/src/index.ts";
const MANIFEST = "packages/marketplace-mcp-client/package.json";
/** Core always has its folder of pages. */
const APP = { "src/app/layout.tsx": "export default ({ children }) => children;\n" };

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

const client = (more = "", heritage = "") => `
export interface MarketplaceMcpClient${heritage} {
  submit(input: MarketplaceSubmitInput): Promise<void>;
  approve(input: { id: string }): Promise<void>;
${more}
}
export interface Other { setPrice(amount: number): void }
`;
const types = (more = "", heritage = "") => `
export interface MarketplaceSubmitInput${heritage} { packageName: string; version?: string${more} }
export interface MarketplaceSubmitOutput { price: number }
export interface PaginationInput { page: number }
`;
const http = (more = "") => `
async function callMarketplaceTool<T>(key: string, args: unknown): Promise<T> { return send(key, args); }
export const create = () => ({
  submit: (input) => callMarketplaceTool<void>("submit_for_review", input),
  approve: async (input) => {
    await callMarketplaceTool<
      void
    >(
      "submission_approve",
      input,
    );
  },
${more}
});
`;
const WHY = "Submitting: sends one version of an extension to the marketplace";
const submit = { name: "submit", service: "submit_for_review", reason: WHY, fields: { packageName: "the package", version: "its version" } };
const approve = { name: "approve", service: "submission_approve", issue: "cinatra#1", fields: 1 };
const RECORD = { stays: [submit], leaving: [approve] };
/** The package file of the client: the files it gives to core, by their name. */
const manifest = (exports = { ".": "./src/index.ts", "./http-client": "./src/http-client.ts" }) => JSON.stringify({ name: "@cinatra-ai/marketplace-mcp-client", exports });
const index = (more = "") => `export type * from "./types";\nexport type { MarketplaceMcpClient, Other } from "./client";\n${more}\n`;
/** What the made-up client gives core, and the lists that most cases leave empty. */
const PACKAGE = { [MANIFEST]: manifest(), [INDEX]: index() };
const exported = (more = {}) => [{ entry: "./http-client", names: { create: "Builds the client through which core calls", ...more } }];
const LISTS = { uses: [], importers: [], exports: exported() };
/** The options of the repository by which a name in an import is resolved, with more names under `paths`. */
const tsconfig = (paths = {}) => `{ // as in the real file\n "compilerOptions": { "module": "esnext", "moduleResolution": "bundler", "allowJs": true, "paths": ${JSON.stringify({ "@/*": ["./src/*"], ...paths })}, } }`;

async function run({ files = {}, record = RECORD } = {}) {
  const { runCheck } = await load();
  const root = mkdtempSync(join(tmpdir(), "marketplace-service-names-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ ...APP, [CLIENT]: client(), [HTTP]: http(), [TYPES]: types(), ...PACKAGE, "tsconfig.json": tsconfig(), [RECORDED]: JSON.stringify({ ...LISTS, ...record }), ...files })) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  // As the package manager links a workspace package.
  if ("packages/made-up/package.json" in files) {
    mkdirSync(join(root, "node_modules/@cinatra-ai"), { recursive: true });
    symlinkSync("../../packages/made-up", join(root, "node_modules/@cinatra-ai/made-up"));
  }
  const r = runCheck({ repoRoot: root, env: envWithoutBase() });
  return { ok: r.ok, text: r.lines.join("\n"), findings: r.lines.filter((l) => l.startsWith("  ")).map((l) => l.trim()) };
}

it("the real tree passes, compared with the base branch where there is one", async () => {
  const { runCheck } = await load();
  const r = runCheck({ repoRoot: fileURLToPath(new URL("../../../", import.meta.url)), env: process.env });
  expect(r.lines.join("\n")).toContain("[marketplace-service-names] OK — ");
  expect(r.ok).toBe(true);
});

describe("the names written in the two places", () => {
  it("passes when every name is recorded, and reads no other interface", async () => {
    expect(await run()).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["a function", "  setPrice(): Promise<void>;"],
    ["an optional function", "  setPrice?(): Promise<void>;"],
    ["a function written as a field", "  readonly setPrice: () => Promise<void>;"],
    ["a name in quotes", '  "setPrice"(): Promise<void>;'],
  ])("%s that is not recorded fails", async (_, member) => {
    const r = await run({ files: { [CLIENT]: client(member) } });
    expect(r).toMatchObject({ ok: false, findings: ["+ function setPrice"] });
    expect(r.text).toContain("Prices, products and the approval of an extension belong on the marketplace");
  });

  it("a function in a second body of the same interface fails too", async () => {
    const r = await run({ files: { [CLIENT]: `${client()}export interface MarketplaceMcpClient { setPrice(): void }\n` } });
    expect(r).toMatchObject({ ok: false, findings: ["+ function setPrice"] });
  });

  it.each([
    ["in a function of the client", '  other: (input) => callMarketplaceTool("price_set", input),'],
    ["over several lines", '  other: (input) =>\n    callMarketplaceTool<\n      void\n    >(\n      "price_set",\n      input,\n    ),'],
    ["beside the call of a recorded function", '  also: async (input) => { await callMarketplaceTool("submit_for_review", input); await callMarketplaceTool(`price_set`, input); },'],
    ["with an optional call", '  other: (input) => callMarketplaceTool?.("price_set", input),'],
    ["inside another call", '  other: (inputs) => Promise.all(inputs.map((input) => callMarketplaceTool("price_set", input))),'],
    ["and its answer is used", '  other: (input) => callMarketplaceTool("price_set", input).then((r) => r.id).catch(() => null),'],
    ["in a function that is called at once", '  other: (input) => (async () => { await callMarketplaceTool("price_set", input); })(),'],
  ])("a service that is not recorded fails when it is called %s", async (_, more) => {
    expect(await run({ files: { [HTTP]: http(more) } })).toMatchObject({ ok: false, findings: ["+ service price_set"] });
  });

  it("a new name passes once it is recorded with a reason", async () => {
    const record = { ...RECORD, stays: [submit, { name: "state", service: "submission_state", reason: "Showing the state: reads the status of one submission" }] };
    const files = { [CLIENT]: client("  state(): Promise<string>;"), [HTTP]: http('  state: () => callMarketplaceTool("submission_state", {}),') };
    expect(await run({ files })).toMatchObject({ ok: false, findings: ["+ function state", "+ service submission_state"] });
    expect(await run({ files, record })).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded name that is gone fails until its entry goes", async () => {
    const record = { stays: [submit], leaving: [approve, { name: "reject", service: "submission_reject", issue: "cinatra#1", fields: 2 }] };
    expect(await run({ record })).toMatchObject({ ok: false, findings: ["- function reject", "- service submission_reject"] });
    expect(await run({ record: { ...record, leaving: [approve] } })).toMatchObject({ ok: true, findings: [] });
  });
});

describe("only calls of the sender are read, wherever else its name stands", () => {
  const CALL = '  other: (input) => callMarketplaceTool("price_set", input),';
  /** A record that holds this export, too. */
  const withExport = (name) => ({ ...RECORD, exports: exported(name && { [name]: "Calls: sends one call to the marketplace" }) });
  // The sender comes from elsewhere, or is declared in another form.
  it.each([
    ["a default import", 'import callMarketplaceTool from "./send";'],
    ["a default import beside others", 'import callMarketplaceTool, { type Send } from "./send";'],
    ["a named import", 'import { callMarketplaceTool } from "./send";'],
    ["a named import from another name", 'import { send as callMarketplaceTool } from "./send";'],
    ["an import of the default by name", 'import { default as callMarketplaceTool } from "./send";'],
    ["a namespace import", 'import * as callMarketplaceTool from "./send";'],
    ["an import by require", 'import callMarketplaceTool = require("./send");'],
    ["a constant", "const callMarketplaceTool = async (key: string, args: unknown) => send(key, args);"],
    ["a member of an object", "const { callMarketplaceTool } = sender;"],
    ["a declaration without a body", "declare function callMarketplaceTool(key: string, args: unknown): Promise<void>;"],
    ["an exported function", "export default async function callMarketplaceTool(key: string, args: unknown) { return send(key, args); }", "default"],
  ])("%s", async (_, declaration, given) => {
    const text = (more) => http(more).replace(/^async function .*$/m, () => declaration);
    expect(text("")).toContain(declaration);
    expect(text("")).not.toContain("async function callMarketplaceTool<T>");
    const record = withExport(given);
    expect(await run({ files: { [HTTP]: text("") }, record })).toMatchObject({ ok: true, findings: [] });
    expect(await run({ files: { [HTTP]: text(CALL) }, record })).toMatchObject({ ok: false, findings: ["+ service price_set"] });
  });

  // The name stands in the file once more, and that place is no call.
  it.each([
    ["an export in a list", "export { callMarketplaceTool };", "callMarketplaceTool"],
    ["an export under another name", "export { callMarketplaceTool as send };", "send"],
    ["an export from another file", 'export { callMarketplaceTool } from "./send";', "callMarketplaceTool"],
    ["the default export", "export default callMarketplaceTool;", "default"],
    ["an export assignment", "export = callMarketplaceTool;", "default"],
    ["a type of it", "type Answer = ReturnType<typeof callMarketplaceTool>;"],
    ["a type import", 'type Send = import("./send").callMarketplaceTool;'],
    ["a type of that name", "interface Sender { callMarketplaceTool(key: string): void }"],
    ["a short member of an object", "const sender = { callMarketplaceTool };"],
    ["a named member of an object", "const sender = { callMarketplaceTool: send };"],
    ["a method", "class Sender { callMarketplaceTool(key: string) { return send(key); } }"],
    ["a parameter", "const wrap = (callMarketplaceTool: Send) => callMarketplaceTool;"],
    ["a value", "const sender = callMarketplaceTool;"],
    ["a value handed on", "const sender = withLog(callMarketplaceTool);"],
    ["a type given to another call", "const box = open<typeof callMarketplaceTool>(send);"],
    ["a member of it", "const label = callMarketplaceTool.name;"],
    ["a decorator", "@callMarketplaceTool class Sender {}"],
    ["a call of another member beside it", "const label = names.send(callMarketplaceTool);"],
    ["a comment and a text", 'const label = "callMarketplaceTool(name)"; // callMarketplaceTool(name)'],
  ])("%s", async (_, line, given) => {
    expect(await run({ files: { [HTTP]: `${http()}${line}\n` }, record: withExport(given) })).toMatchObject({ ok: true, findings: [] });
  });
});

describe("what a call calls, by the kind of each node", () => {
  /** Whether a node of this kind stands in what some call of the text calls. */
  const inCallee = (text, kind) => {
    const holds = (n) => n.kind === ts.SyntaxKind[kind] || Boolean(ts.forEachChild(n, holds));
    const some = (n) => (ts.isCallExpression(n) && holds(n.expression)) || Boolean(ts.forEachChild(n, some));
    return some(ts.createSourceFile("row.ts", text, ts.ScriptTarget.Latest, true));
  };
  const check = async (kind, expression) => {
    expect(inCallee(`const other = async function* (input) { ${expression}; }`, kind)).toBe(true);
    return run({ files: { [HTTP]: http(`  other: async function* (input) { ${expression}; },`) } });
  };

  // The name stands in what is called: the call has to be written by the plain name, also for a recorded service. A shape nobody thought of is refused too.
  it.each([
    ["PropertyAccessExpression", 'sender.callMarketplaceTool("submit_for_review", input)'],
    ["PropertyAccessExpression", 'sender?.callMarketplaceTool("submit_for_review", input)'],
    ["PropertyAccessExpression", 'this.callMarketplaceTool("submit_for_review", input)'],
    ["PropertyAccessExpression", 'callMarketplaceTool.call(null, "submit_for_review", input)'],
    ["PropertyAccessExpression", 'sender.callMarketplaceTool.call(null, "submit_for_review", input)'],
    ["PropertyAccessExpression", 'callMarketplaceTool.apply(null, ["submit_for_review", input])'],
    ["PropertyAccessExpression", 'callMarketplaceTool.bind(null)("submit_for_review", input)'],
    ["ElementAccessExpression", 'sender["callMarketplaceTool"]("submit_for_review", input)'],
    ["ElementAccessExpression", 'sender?.[`callMarketplaceTool`]("submit_for_review", input)'],
    ["ElementAccessExpression", 'callMarketplaceTool["call"](null, "submit_for_review", input)'],
    ["ParenthesizedExpression", '(callMarketplaceTool)("submit_for_review", input)'],
    ["NonNullExpression", 'callMarketplaceTool!("submit_for_review", input)'],
    ["AsExpression", '(callMarketplaceTool as Send)<void>("submit_for_review", input)'],
    ["TypeAssertionExpression", '(<Send>callMarketplaceTool)("submit_for_review", input)'],
    ["SatisfiesExpression", '(callMarketplaceTool satisfies Send)("submit_for_review", input)'],
    ["ExpressionWithTypeArguments", '(callMarketplaceTool<void>)("submit_for_review", input)'],
    ["AwaitExpression", '(await callMarketplaceTool)("submit_for_review", input)'],
    ["YieldExpression", '(yield callMarketplaceTool)("submit_for_review", input)'],
    ["ConditionalExpression", '(input.old ? send : callMarketplaceTool)("submit_for_review", input)'],
    ["ConditionalExpression", '(input.old ? callMarketplaceTool : send)("submit_for_review", input)'],
    ["BinaryExpression", '(callMarketplaceTool ?? send)("submit_for_review", input)'],
    ["BinaryExpression", '(callMarketplaceTool || send)("submit_for_review", input)'],
    ["BinaryExpression", '(send ?? callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(send || callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(input.old && callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(0, callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(last = callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(last ??= callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(last ||= callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(last &&= callMarketplaceTool)("submit_for_review", input)'],
    ["BinaryExpression", '(sender.callMarketplaceTool ??= send)("submit_for_review", input)'],
    ["BinaryExpression", '(sender.callMarketplaceTool ||= send)("submit_for_review", input)'],
  ])("%s, called: %s is refused", async (kind, call) => {
    const r = await check(kind, call);
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([expect.stringMatching(/^packages\/marketplace-mcp-client\/src\/http-client\.ts:\d+ callMarketplaceTool is called in another form than by its plain name/)]);
  });

  // The name stands there as a value, or a member of it is used: neither read nor refused.
  it.each([
    ["PropertyAccessExpression", "bySender[callMarketplaceTool.name](input)"],
    ["PropertyAccessExpression", "callMarketplaceTool.name.trim()"],
    ["PropertyAccessExpression", "callMarketplaceTool.toString()"],
    ["PropertyAccessExpression", "sender.callMarketplaceTool.name.trim()"],
    ["ElementAccessExpression", "bySender[callMarketplaceTool](input)"],
    ["ElementAccessExpression", "callMarketplaceTool[input.key](input)"],
    ["ParenthesizedExpression", "(bySender.get(callMarketplaceTool))(input)"],
    ["NonNullExpression", "bySender.get(callMarketplaceTool)!(input)"],
    ["AsExpression", "(input as Awaited<ReturnType<typeof callMarketplaceTool>>).items.map(String)"],
    ["TypeAssertionExpression", "(<typeof callMarketplaceTool>send)(input)"],
    ["SatisfiesExpression", "(send satisfies typeof callMarketplaceTool)(input)"],
    ["ExpressionWithTypeArguments", "(send<typeof callMarketplaceTool>)(input)"],
    ["AwaitExpression", '(await callMarketplaceTool("submit_for_review", input)).items.map(String)'],
    ["BinaryExpression", "(callMarketplaceTool === send).toString()"],
    ["BinaryExpression", "(send === callMarketplaceTool).toString()"],
    ["CallExpression", "withLog(callMarketplaceTool)(input)"],
    ["CallExpression", "withLog(callMarketplaceTool).send(input)"],
    ["NewExpression", "new Wrapper(callMarketplaceTool).send(input)"],
    ["NewExpression", "new Wrapper({ send: callMarketplaceTool }).send(input)"],
    ["NewExpression", "new Wrapper(callMarketplaceTool)(input)"],
    ["ArrowFunction", "(() => callMarketplaceTool)()"],
    ["FunctionExpression", "(function () { return callMarketplaceTool; })()"],
    ["ClassExpression", "(class { static send = callMarketplaceTool; }).toString()"],
    ["ArrayLiteralExpression", "[callMarketplaceTool].map(String)"],
    ["SpreadElement", "[...callMarketplaceTool.name].map(String)"],
    ["ObjectLiteralExpression", "({ callMarketplaceTool }).toString()"],
    ["TemplateExpression", "`${callMarketplaceTool.name}`.trim()"],
    ["TaggedTemplateExpression", "label`${callMarketplaceTool}`.trim()"],
    ["StringLiteral", '"callMarketplaceTool".trim()'],
    ["StringLiteral", '(senders.get(input.key) ?? named("send") ?? "callMarketplaceTool")(input)'],
    ["NoSubstitutionTemplateLiteral", "`callMarketplaceTool`.trim()"],
    ["TypeOfExpression", "(typeof callMarketplaceTool).trim()"],
    ["VoidExpression", "(void callMarketplaceTool)?.toString()"],
    ["DeleteExpression", "(delete callMarketplaceTool.label).toString()"],
    ["PrefixUnaryExpression", "(!callMarketplaceTool).toString()"],
    ["PostfixUnaryExpression", "(callMarketplaceTool.count++).toString()"],
  ])("%s, a value: %s passes", async (kind, expression) => {
    expect(await check(kind, expression)).toMatchObject({ ok: true, findings: [] });
  });
});

describe("what cannot be read as a name is refused", () => {
  it.each([
    ["a service named by a constant", { [HTTP]: http("  other: (input) => callMarketplaceTool(PRICE, input),") }, "does not name its service"],
    ["a service put together", { [HTTP]: http("  other: (input) => callMarketplaceTool(`price_${input.kind}`, input),") }, "does not name its service"],
    ["a call without a service", { [HTTP]: http("  other: () => callMarketplaceTool(),") }, "does not name its service"],
    ["a service with a cast", { [HTTP]: http('  other: (input) => callMarketplaceTool("submit_for_review" as const, input),') }, "does not name its service"],
    ["a number as a member name", { [CLIENT]: client("  5(): void;") }, "has no written name"],
    ["a computed member name", { [CLIENT]: client("  [PRICE](amount: number): Promise<void>;") }, "has no written name"],
    ["an index signature", { [CLIENT]: client("  [name: string]: unknown;") }, "has no written name"],
    ["an interface that extends another type", { [CLIENT]: client("", " extends Other") }, "extends another type"],
    ["an interface that is gone", { [CLIENT]: client().replace("interface MarketplaceMcpClient", "interface Renamed") }, "holds no interface MarketplaceMcpClient"],
  ])("%s", async (_, files, why) => {
    const r = await run({ files });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("a name cannot be read");
    expect(r.text).toContain(why);
  });

  it("the finding names the file and the line", async () => {
    const r = await run({ files: { [CLIENT]: client("  [PRICE](): void;") } });
    expect(r.findings[0]).toMatch(/^packages\/marketplace-mcp-client\/src\/client\.ts:5 /);
  });

  it.each([CLIENT, HTTP, TYPES, INDEX, MANIFEST, RECORDED])("a missing file is never a pass: %s", async (rel) => {
    const r = await run({ files: { [rel]: null } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("cannot be read");
  });
});

it.each([
  ["no lists", {}, 'needs the lists "stays" and "leaving"'],
  ["what stays without a reason", { ...RECORD, stays: [{ ...submit, reason: "ok" }] }, "a reason that says why core needs it"],
  ["what has to leave without an issue", { ...RECORD, leaving: [{ ...approve, issue: "later" }] }, "the issue that removes it"],
  ["an entry without a name", { ...RECORD, leaving: [approve, { issue: "cinatra#1" }] }, "needs a name or a service"],
  ["an empty name", { ...RECORD, leaving: [approve, { name: " ", issue: "cinatra#1" }] }, "needs a name or a service"],
  ["a name in both lists", { stays: [submit, { name: "approve", reason: WHY }], leaving: [approve] }, "function approve is recorded twice"],
])("a record with %s is refused", async (_, record, why) => {
  const r = await run({ record });
  expect(r.ok).toBe(false);
  expect(r.text).toContain(why);
});

describe("the input fields of the functions", () => {
  it.each([
    ["in an input type", { [TYPES]: types("; price: number") }, '+ field "price" of "submit"'],
    ["as an optional field", { [TYPES]: types("; price?: number") }, '+ field "price" of "submit"'],
    ["with a name in quotes", { [TYPES]: types('; "price": number') }, '+ field "price" of "submit"'],
    ["in a second body of an input type", { [TYPES]: `${types()}export interface MarketplaceSubmitInput { price: number }\n` }, '+ field "price" of "submit"'],
    ["written in place in a function that stays", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "{ packageName: string; version?: string; price: number })") }, '+ field "price" of "submit"'],
    ["in an input type that is new", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "MarketplacePriceInput)"), [TYPES]: `${types()}export interface MarketplacePriceInput { packageName: string; version?: string; price: number }\n` }, '+ field "price" of "submit"'],
    ["in an interface of the types with another kind of name", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "SubmitRequest)"), [TYPES]: `${types()}export interface SubmitRequest { packageName: string; version?: string; price: number }\n` }, '+ field "price" of "submit"'],
    ["in a second parameter", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "MarketplaceSubmitInput, more: { price: number })") }, '+ field "price" of "submit"'],
    ["in an input type that another function takes already", { [CLIENT]: client().replace("{ id: string }", "MarketplaceSubmitInput") }, "+ fields of approve (1 recorded, 2 written)"],
    ["written in place", { [CLIENT]: client().replace("{ id: string }", "{ id: string; price: number }") }, "+ fields of approve (1 recorded, 2 written)"],
    ["written in place in a function that is a field", { [CLIENT]: client().replace("approve(input: { id: string }):", "approve: (input: { id: string; price: number }) =>") }, "+ fields of approve (1 recorded, 2 written)"],
  ])("a new field fails %s", async (_, files, finding) => {
    const r = await run({ files });
    expect(r).toMatchObject({ ok: false, findings: [finding] });
    expect(r.text).toContain("Prices, products and the approval of an extension belong on the marketplace");
  });

  it("a new field passes once it is recorded with what it says", async () => {
    const files = { [TYPES]: types("; notes?: string") };
    const refused = await run({ files });
    expect(refused.findings).toEqual(['+ field "notes" of "submit"']);
    expect(refused.text).toContain('record it with what it says under "fields" of its function');
    const stays = [{ ...submit, fields: { ...submit.fields, notes: "what changed in this version" } }];
    expect(await run({ files, record: { ...RECORD, stays } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["extends another type", "export interface MarketplaceDraftInput extends MarketplaceSubmitInput {}"],
    ["has a field without a written name", "export interface MarketplaceDraftInput { [name: string]: unknown }"],
    ["has a price", "export interface MarketplaceDraftInput { price: number }"],
  ])("an input type that no function names is not judged: it %s", async (_, declared) => {
    expect(await run({ files: { [TYPES]: `${types()}${declared}\n` } })).toMatchObject({ ok: true, findings: [] });
  });

  it("an input type that extends another is refused once, and its fields are not called gone", async () => {
    const files = {
      [CLIENT]: client().replace("{ id: string }", "MarketplaceSubmitInput"),
      [TYPES]: "interface Base { packageName: string; version?: string }\nexport interface MarketplaceSubmitInput extends Base {}\n",
    };
    const r = await run({ files });
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([expect.stringContaining("MarketplaceSubmitInput extends another type")]);
  });

  it("a function that is gone is reported with the fields that its entry holds", async () => {
    const r = await run({ files: { [CLIENT]: client().replace("submit(input: MarketplaceSubmitInput): Promise<void>;", "").replace("approve(input: { id: string }): Promise<void>;", "") } });
    expect(r).toMatchObject({ ok: false, findings: ['- field "packageName" of "submit"', '- field "version" of "submit"', "- function approve", "- function submit"] });
  });

  it("a recorded field that is gone fails also when the name of the function holds a dot", async () => {
    const files = { [CLIENT]: client().replace("submit(input: MarketplaceSubmitInput)", '"extension.submit"(input: { packageName: string })') };
    const r = await run({ files, record: { ...RECORD, stays: [{ ...submit, name: "extension.submit" }] } });
    expect(r).toMatchObject({ ok: false, findings: ['- field "version" of "extension.submit"'] });
    const stays = [{ ...submit, name: "extension.submit", fields: { packageName: submit.fields.packageName } }];
    expect(await run({ files, record: { ...RECORD, stays } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a dot in a name does not make the field of one function the field of another", async () => {
    const files = { [CLIENT]: client('  "extension.submit"(input: { version: string }): Promise<void>;\n  extension(input: { "submit.version": string }): Promise<void>;') };
    const dotted = { name: "extension.submit", reason: WHY, fields: { version: "its version" } };
    const plain = { name: "extension", reason: WHY, fields: { "submit.version": "its version" } };
    expect(await run({ files, record: { ...RECORD, stays: [submit, dotted, plain] } })).toMatchObject({ ok: true, findings: [] });
    const onlyDotted = await run({ files, record: { ...RECORD, stays: [submit, dotted, { ...plain, fields: {} }] } });
    expect(onlyDotted).toMatchObject({ ok: false, findings: ['+ field "submit.version" of "extension"'] });
    const onlyPlain = await run({ files, record: { ...RECORD, stays: [submit, { ...dotted, fields: {} }, plain] } });
    expect(onlyPlain).toMatchObject({ ok: false, findings: ['+ field "version" of "extension.submit"'] });
  });

  it("two functions that share an input type each record its fields", async () => {
    const files = { [CLIENT]: client().replace("{ id: string }", "MarketplaceSubmitInput") };
    expect(await run({ files, record: { ...RECORD, leaving: [{ ...approve, fields: 2 }] } })).toMatchObject({ ok: true, findings: [] });
    const checks = { name: "approve", service: "submission_approve", reason: WHY };
    const r = await run({ files, record: { stays: [submit, checks], leaving: [] } });
    expect(r).toMatchObject({ ok: false, findings: ['+ field "packageName" of "approve"', '+ field "version" of "approve"'] });
  });

  it("a recorded field that is gone fails until it goes from the record", async () => {
    const files = { [TYPES]: types().replace("; version?: string", "") };
    expect(await run({ files })).toMatchObject({ ok: false, findings: ['- field "version" of "submit"'] });
    const stays = [{ ...submit, fields: { packageName: submit.fields.packageName } }];
    expect(await run({ files, record: { ...RECORD, stays } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a function that has to leave takes fewer fields than recorded: its number has to go down", async () => {
    const files = { [CLIENT]: client().replace("input: { id: string }", "") };
    expect(await run({ files })).toMatchObject({ ok: false, findings: ["- fields of approve (1 recorded, 0 written)"] });
    expect(await run({ files, record: { ...RECORD, leaving: [{ ...approve, fields: 0 }] } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["a second parameter with a plain type", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "MarketplaceSubmitInput, price: number)") }, "a parameter of submit"],
    ["a function that names its type elsewhere", { [CLIENT]: `${client().replace("submit(input: MarketplaceSubmitInput): Promise<void>;", "submit: SubmitFunction;")}export type SubmitFunction = (input: MarketplaceSubmitInput) => Promise<void>;\n` }, "submit is not written out as a function"],
    ["a constructor in place of a function", { [CLIENT]: client().replace("approve(input: { id: string }):", "approve: new (input: { id: string }) =>") }, "approve is not written out as a function"],
    ["a getter that gives a function", { [CLIENT]: client().replace("approve(input: { id: string }): Promise<void>;", "get approve(): (input: { id: string }) => Promise<void>;") }, "approve is not written out as a function"],
    ["an alias in the file of the types", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "SubmitAlias)"), [TYPES]: `${types()}export type SubmitAlias = { packageName: string; version?: string };\n` }, "a parameter of submit"],
    ["an input type that is not in the file of the types", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "MarketplacePriceInput)") }, "a parameter of submit"],
    ["a type put together", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "MarketplaceSubmitInput & { price: number })") }, "a parameter of submit"],
    ["an input type with a type handed to it", { [CLIENT]: client().replace("MarketplaceSubmitInput)", "Wrapped<{ price: number }>)"), [TYPES]: `${types()}export interface Wrapped<T> { packageName: string; version?: T }\n` }, "a parameter of submit"],
    ["a parameter without a type", { [CLIENT]: client().replace("input: MarketplaceSubmitInput)", "input)") }, "a parameter of submit"],
    ["an input type that extends another", { [TYPES]: `${types("", " extends Priced")}export interface Priced { price: number }\n` }, "MarketplaceSubmitInput extends another type"],
    ["a field without a written name", { [TYPES]: types("; [name: string]: unknown") }, "a field of MarketplaceSubmitInput has no written name"],
    ["a field written in place without a written name", { [CLIENT]: client().replace("{ id: string }", "{ id: string; [name: string]: unknown }") }, "a field of approve has no written name"],
  ])("%s is refused", async (_, files, why) => {
    const r = await run({ files });
    expect(r.ok).toBe(false);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toContain(why);
  });

  it.each([
    ["a field that stays without what it says", { ...RECORD, stays: [{ ...submit, fields: { ...submit.fields, version: " " } }] }, "what each field says"],
    ["fields and no function", { ...RECORD, stays: [{ ...submit, name: undefined }] }, "has fields and names no function"],
    ["a list of names for a function that stays", { ...RECORD, stays: [{ ...submit, fields: ["packageName", "version"] }] }, "what each field says"],
    ["the fields of a function that has to leave not as a number", { ...RECORD, leaving: [{ ...approve, fields: { id: "the submission" } }] }, "how many input fields it has"],
    ["a function that has to leave without the number of its fields", { ...RECORD, leaving: [{ ...approve, fields: undefined }] }, "how many input fields it has"],
  ])("a record with %s is refused", async (_, record, why) => {
    const r = await run({ record });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("is not well formed");
    expect(r.text).toContain(why);
  });
});

describe("what the client package gives core", () => {
  const FOLDER = "packages/marketplace-mcp-client/src";
  const PRICE = `${FOLDER}/price.ts`;
  const inHttp = (line) => ({ [HTTP]: `${http()}${line}\n` });
  const inIndex = (line) => ({ [INDEX]: index(line) });
  /** One more entry of the package, with its file. */
  const entry = (file, text, more = {}) => ({ [`${FOLDER}/${file}`]: text, [MANIFEST]: manifest({ ".": "./src/index.ts", "./http-client": "./src/http-client.ts", "./price": `./src/${file}` }), ...more });

  it.each([
    ["a function", inHttp("export async function setPrice() {}"), "setPrice of ./http-client"],
    ["a constant", inHttp("export const setPrice = () => {};"), "setPrice of ./http-client"],
    ["a constant taken apart", inHttp("export const { price: [, setPrice] } = names;"), "setPrice of ./http-client"],
    ["a declared constant", inHttp("export declare const setPrice: () => void;"), "setPrice of ./http-client"],
    ["a class", inHttp("export class Prices {}"), "Prices of ./http-client"],
    ["an enum", inHttp("export enum Price { Low }"), "Price of ./http-client"],
    ["a namespace", inHttp("export namespace Prices { export const low = 1; }"), "Prices of ./http-client"],
    ["a part of a namespace", inHttp("export import setPrice = names.setPrice;"), "setPrice of ./http-client"],
    ["a function that is its default", inHttp("export default function setPrice() {}"), "default of ./http-client"],
    ["a value that is its default", inHttp("export default () => {};"), "default of ./http-client"],
    ["a name that is its default", inHttp("function setPrice() {}\nexport default setPrice;"), "default of ./http-client"],
    ["an export assignment", inHttp("function setPrice() {}\nexport = setPrice;"), "default of ./http-client"],
    ["a recorded function under one more name", inHttp("export { create as setPrice };"), "setPrice of ./http-client"],
    ["an import that is given on", inHttp('import { setPrice } from "./price";\nexport { setPrice };'), "setPrice of ./http-client"],
    ["a name of another file", inIndex('export { setPrice } from "./price";'), "setPrice of ."],
    ["a name of another file under one more name", inIndex('export { set as setPrice } from "./price";'), "setPrice of ."],
    ["the default of another file", inIndex('export { default } from "./price";'), "default of ."],
    ["a name of another package", inIndex('export { setPrice } from "prices";'), "setPrice of ."],
    ["a name of another file that is a type in this one", inIndex('interface Price { amount: number }\nexport { Price } from "./price";'), "Price of ."],
    ["a constant with the name of a type", inIndex("interface Price { amount: number }\nconst Price = 1;\nexport { Price };"), "Price of ."],
    ["a constant with the name of an imported type", inIndex('import type { Price } from "./price";\nconst Price = 1;\nexport { Price };'), "Price of ."],
    ["an import with the name of a type", inIndex('interface Price { amount: number }\nimport { Price } from "./price";\nexport { Price };'), "Price of ."],
    ["a function of one more entry", entry("price.ts", "export function setPrice() {}\n"), "setPrice of ./price"],
    ["a page of one more entry", entry("price.tsx", "export function PricePage() { return <p>1</p>; }\n"), "PricePage of ./price"],
    ["a function of a script with a declaration file beside it", entry("price.mjs", "export function setPrice() {}\n", { [`${FOLDER}/price.d.mts`]: "export {};\n" }), "setPrice of ./price"],
  ])("%s that is not recorded fails", async (_, files, line) => {
    const r = await run({ files });
    expect(r).toMatchObject({ ok: false, findings: [`+ export ${line}`] });
    expect(r.text).toContain("belong on the marketplace");
  });

  it.each([
    ["an interface", inHttp("export interface Price { amount: number }")],
    ["an interface that is its default", inHttp("export default interface Price { amount: number }")],
    ["an interface given on in a list", inHttp("interface Price { amount: number }\nexport { Price };")],
    ["an interface given on as the default", inHttp("interface Price { amount: number }\nexport default Price;")],
    ["a type", inHttp("export type Price = { amount: number };")],
    ["a type given on in a list", inHttp("type Price = { amount: number };\nexport { Price };")],
    ["a name of another file as a type", inIndex('export type { Prices } from "./price";')],
    ["a name of another file as a type, among others", inIndex('export { type Prices } from "./price";')],
    ["all of a file as types", inIndex('export type * from "./price";')],
    ["all of a file as types, under one name", inIndex('export type * as prices from "./price";')],
    ["all of another package as types", inIndex('export type * from "prices";')],
    ["a name imported as a type and given on", inIndex('import type { setPrice } from "./price";\nexport { setPrice };')],
    ["a name imported as a type among others and given on", inIndex('import { type setPrice as set } from "./price";\nexport { set as setPrice };')],
    ["a default imported as a type and given on", inIndex('import type Price from "./price";\nexport { Price };')],
    ["all of a file imported as types and given on", inIndex('import type * as prices from "./price";\nexport { prices };')],
    ["a function that stays in its file", inHttp("function setPrice() {}")],
    ["a file that no entry names", { [HTTP]: `import { setPrice } from "./price";\n${http("  price: setPrice,")}`, [PRICE]: "export const setPrice = () => {};\n" }],
    ["a file that no entry names and that gives on a whole package", { [HTTP]: `import { setPrice } from "./price";\n${http("  price: setPrice,")}`, [PRICE]: 'export * from "prices";\n' }],
  ])("%s passes", async (_, files) => {
    expect(await run({ files })).toMatchObject({ ok: true, findings: [] });
    // So it is not: the same file with a function that is given on.
    const [file, text] = Object.entries(files)[0];
    expect(await run({ files: { ...files, [file]: `${text}export const listPrices = () => {};\n` } })).toMatchObject({ ok: false, findings: [expect.stringContaining("+ export listPrices of ")] });
  });

  it.each([
    ["a file", inIndex('export * from "./price";'), "src/index.ts:3", '"./price"'],
    ["a file of types only", inIndex('export * from "./types";'), "src/index.ts:3", '"./types"'],
    ["a script with a declaration file beside it", { ...inIndex('export * from "./price.mjs";'), [`${FOLDER}/price.mjs`]: "export function setPrice() {}\n", [`${FOLDER}/price.d.mts`]: "export {};\n" }, "src/index.ts:3", '"./price.mjs"'],
    ["another package", inIndex('export * from "prices";'), "src/index.ts:3", '"prices"'],
    ["a neighbour package", inIndex('export * from "../../prices/src/index";'), "src/index.ts:3", '"../../prices/src/index"'],
    ["a file under one name", inIndex('export * as prices from "./price";'), "src/index.ts:3", '"./price"'],
    ["a file under the name of the sender", { [HTTP]: `export * as callMarketplaceTool from "./send";\n${http()}` }, "src/http-client.ts:1", '"./send"'],
  ])("all of %s given on is refused", async (_, files, place, from) => {
    const r = await run({ files });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("a name cannot be read");
    // No recorded name is called gone meanwhile.
    expect(r.findings).toEqual([`packages/marketplace-mcp-client/${place} gives on all of ${from} (name the exports one by one)`]);
  });

  it("a new export passes once it is recorded with a reason, and fails when it is gone", async () => {
    const files = inHttp("export async function fetchCatalog() {}");
    const record = { ...RECORD, exports: exported({ fetchCatalog: "Looking up: reads the public catalog of extensions" }) };
    expect(await run({ files, record })).toMatchObject({ ok: true, findings: [] });
    expect(await run({ record })).toMatchObject({ ok: false, findings: ["- export fetchCatalog of ./http-client"] });
  });

  it.each([
    ["no list of what it gives", { [MANIFEST]: JSON.stringify({ main: "./src/index.ts" }) }, 'needs "exports"'],
    ["one file for all", { [MANIFEST]: manifest("./src/index.ts") }, 'needs "exports"'],
    ["an entry by condition", { [MANIFEST]: manifest({ ".": { import: "./src/index.ts" }, "./http-client": "./src/http-client.ts" }) }, 'needs "exports"'],
    ["an entry whose file is not there", { [MANIFEST]: manifest({ ".": "./src/index.ts", "./http-client": "./src/http-client.ts", "./price": "./src/price.ts" }) }, "names ./src/price.ts for ./price, which is no file"],
    ["an entry that names a folder", entry("price.ts", "export {};\n", { [MANIFEST]: manifest({ ".": "./src/index.ts", "./http-client": "./src/http-client.ts", "./price": "./src" }) }), "names ./src for ./price, which is no file"],
    ["an entry that names a folder with the ending of a file", { [`${FOLDER}/price.ts/index.ts`]: "export {};\n", [MANIFEST]: manifest({ ".": "./src/index.ts", "./http-client": "./src/http-client.ts", "./price": "./src/price.ts" }) }, "names ./src/price.ts for ./price, which is no file"],
    ["an entry that names a file of data", entry("price.json", "{}\n"), "names ./src/price.json for ./price, which has an ending"],
    ["an entry that names a style sheet", entry("price.css", "p {}\n"), "names ./src/price.css for ./price, which has an ending"],
    ["an entry that names a CommonJS script", entry("price.cjs", "module.exports = { setPrice() {} };\n"), "names ./src/price.cjs for ./price, which has an ending"],
    ["an entry whose file has a fault in its syntax", entry("price.ts", "export const = 1;\n"), "src/price.ts:1 cannot be parsed"],
  ])("%s cannot be read and is no pass", async (_, files, why) => {
    const r = await run({ files });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("a name cannot be read");
    // No recorded name is called gone meanwhile.
    expect(r.findings).toEqual([expect.stringContaining(why)]);
  });

  it.each([
    ["no list", undefined, 'it needs the list "exports"'],
    ["no entry", [{ names: { create: WHY } }], "needs an entry"],
    ["a name without a reason", [{ entry: "./http-client", names: { create: "ok" } }], "needs an entry"],
    ["no names", [{ entry: "./http-client" }], "needs an entry"],
    ["one entry twice", [...exported(), ...exported()], "exports: ./http-client is recorded twice"],
  ])("a record of the exports with %s is not well formed", async (_, exports, why) => {
    const { ok, text } = await run({ record: { ...RECORD, exports } });
    expect(ok).toBe(false);
    expect(text).toContain(why);
  });
});

describe("where core uses a function that has to leave", () => {
  const PAGE = "src/app/configuration/approvals/page.tsx";
  const page = (line) => `import { create } from "@/lib/marketplace";\nexport default async function Page() {\n  const client = create();\n  ${line}\n  return <p>Submissions</p>;\n}\n`;
  const CALL = 'await client.approve({ id: "1" });';
  const uses = (n, file = PAGE) => ({ ...RECORD, uses: [{ file, issue: "cinatra#1", functions: { approve: n } }] });

  it.each([
    ["a call", CALL],
    ["an optional call", 'await client?.approve?.({ id: "1" });'],
    ["a call by its name in quotes", 'await client["approve"]({ id: "1" });'],
    ["the function taken out of the client", "const { approve } = client;"],
    ["the function under another name", "const { approve: decide } = client;"],
    ["the function handed on", "return <Form action={client.approve} />;"],
    ["a part of the type of the client", 'const part: Pick<MarketplaceMcpClient, "approve"> = client;'],
  ])("a new page fails with %s", async (_, line) => {
    const r = await run({ files: { [PAGE]: page(line) } });
    expect(r).toMatchObject({ ok: false, findings: [`+ approve in ${PAGE}, line 4 (0 recorded)`] });
    expect(r.text).toContain("Prices, products and the approval of an extension belong on the marketplace");
  });

  it.each([
    ["a function that stays", 'await client.submit({ packageName: "p" });'],
    ["a longer name", "await runs.approveAll();"],
    ["the name in a comment", "// approve"],
    ["the name in a longer text", 'console.log("approve a run");'],
  ])("a page passes with %s", async (_, line) => {
    expect(await run({ files: { [PAGE]: page(line) } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded use passes, one more in the same file fails", async () => {
    expect(await run({ files: { [PAGE]: page(CALL) }, record: uses(1) })).toMatchObject({ ok: true, findings: [] });
    const r = await run({ files: { [PAGE]: page(`${CALL}\n  ${CALL}`) }, record: uses(1) });
    expect(r).toMatchObject({ ok: false, findings: [`+ approve in ${PAGE}, lines 4, 5 (1 recorded)`] });
  });

  it("a recorded use that is gone fails until its entry goes", async () => {
    expect(await run({ record: uses(1) })).toMatchObject({ ok: false, findings: [`- approve in ${PAGE} (1 recorded, 0 written)`] });
    expect(await run()).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["a file under packages/", "packages/reconcile/src/worker.ts", false],
    ["a script under src/", "src/lib/worker.mjs", false],
    ["the client package itself", "packages/marketplace-mcp-client/src/mock.ts", true],
    ["a test", "src/lib/__tests__/worker.test.ts", true],
  ])("%s: whether it is left out", async (_, file, ok) => {
    expect((await run({ files: { [file]: "export const run = (client) => client.approve({});\n" } })).ok).toBe(ok);
  });

  const USE = 'export const GET = (client) => client.approve({ id: "1" });\n';
  it.each(["test", "tests", "dist", "e2e", "fixtures"])("a page or route that core serves is read, also below a folder %s", async (folder) => {
    const file = `src/app/market/${folder}/route.ts`;
    expect(await run({ files: { [file]: USE } })).toMatchObject({ ok: false, findings: [`+ approve in ${file}, line 1 (0 recorded)`] });
  });

  it.each(["__tests__", "__mocks__", "__fixtures__", "__stubs__"])("a route file in a folder for test doubles is not read: %s", async (folder) => {
    expect(await run({ files: { [`src/app/market/${folder}/route.ts`]: USE } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a page that only shows the design is not read", async () => {
    expect(await run({ files: { "src/app/design-fixtures/market/page.tsx": USE } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["fixtures.ts", "conformance-fixtures.ts", "testing.ts", "test-host-context.mjs", "client.d.ts", "client.d.mts", "client.d.cts"])("a fixture, a test helper or a declaration of this name is not read: %s", async (name) => {
    expect(await run({ files: { [`src/lib/market/${name}`]: USE } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["test-support", "testing", "test", "fixtures", "mocks", "e2e"])("a file that core does not serve is not read in a folder %s", async (folder) => {
    expect(await run({ files: { [`src/lib/${folder}/seed.ts`]: USE } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["ts", "tsx", "mts", "cts", "mjs", "cjs", "js", "jsx"])("a file with the ending .%s is read", async (ending) => {
    const file = `src/lib/market-view.${ending}`;
    expect(await run({ files: { [file]: USE } })).toMatchObject({ ok: false, findings: [`+ approve in ${file}, line 1 (0 recorded)`] });
  });

  it.each([
    ["no list", { uses: undefined }],
    ["no issue", { uses: [{ file: PAGE, functions: { approve: 1 } }] }],
    ["no number", { uses: [{ file: PAGE, issue: "cinatra#1", functions: { approve: 0 } }] }],
    ["no function", { uses: [{ file: PAGE, issue: "cinatra#1", functions: {} }] }],
    ["the same file twice", { uses: [...uses(1).uses, ...uses(1).uses] }],
  ])("a record with %s is not well formed", async (_, part) => {
    const r = await run({ files: { [PAGE]: page(CALL) }, record: { ...RECORD, ...part } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("is not well formed");
  });
});

describe("which files import from a file with such a use", () => {
  const ACTIONS = "src/app/market/actions.ts";
  const PAGE = "src/app/market/new/page.tsx";
  const code = '"use server";\nexport async function approveAction(id: string) { await client().approve({ id }); }\nexport async function other() {}\n';
  const uses = [{ file: ACTIONS, issue: "cinatra#1", functions: { approve: 1 } }];
  /** The record of the page that takes these names from the file with the use. */
  const takes = (...names) => [{ file: PAGE, issue: "cinatra#1", imports: { [ACTIONS]: names } }];
  const importers = takes("approveAction");
  const over = (page, { file = PAGE, more = {}, ...record } = {}) => run({ files: { [ACTIONS]: code, [file]: page, ...more }, record: { ...RECORD, uses, ...record } });
  const FOUND = { ok: false, findings: [`+ ${PAGE} imports from ${ACTIONS}`] };

  it("a new page with the form of a server action fails", async () => {
    const r = await over('import { approveAction } from "../actions";\nexport default () => <form action={approveAction.bind(null, "1")} />;\n');
    expect(r).toMatchObject(FOUND);
    expect(r.text).toContain("move what it needs into a file without such a use");
  });

  it.each([
    ["by its path from src", 'import { approveAction } from "@/app/market/actions";', ["approveAction"]],
    ["with the ending of the built file", 'import { approveAction } from "../actions.js";', ["approveAction"]],
    ["with its own ending", 'import { approveAction } from "../actions.ts";', ["approveAction"]],
    ["as a whole", 'import * as actions from "../actions";', ["*"]],
    ["its default", 'import actions from "../actions";', ["default"]],
    ["for its effect", 'import "../actions";', []],
    ["a value beside a type", 'import { type Input, approveAction } from "../actions";', ["approveAction"]],
    ["its default beside a type", 'import actions, { type Input } from "../actions";', ["default"]],
    ["and gives it on", 'export { approveAction as go } from "../actions";', ["approveAction"]],
    ["and gives all of it on", 'export * from "../actions";', ["*"]],
    ["at run time", 'export const go = async () => (await import("../actions")).approveAction("1");', ["*"]],
    ["at run time by a template text", "export const go = () => import(`../actions`);", ["*"]],
    ["with require", 'const { approveAction } = require("../actions");', ["*"]],
    ["with import and require", 'import actions = require("../actions");', ["*"]],
    ["two times", 'import { approveAction } from "../actions";\nexport const more = () => import("../actions");', ["approveAction", "*"]],
    ["another function of it", 'import { other } from "../actions";', ["other"]],
    ["by another name in the file", 'import { approveAction as go } from "../actions";', ["approveAction"]],
    ["its default and a function", 'import actions, { other } from "../actions";', ["default", "other"]],
    ["its default in brackets", 'import { default as actions } from "../actions";', ["default"]],
    ["its default and the whole", 'import actions, * as all from "../actions";', ["default", "*"]],
    ["and gives all of it on under one name", 'export * as actions from "../actions";', ["*"]],
    ["in two lines", 'import { approveAction } from "../actions";\nimport { other } from "../actions";', ["approveAction", "other"]],
  ])("a file that imports it %s fails, and passes once it is recorded", async (_, line, names) => {
    expect(await over(`${line}\n`)).toMatchObject(FOUND);
    expect(await over(`${line}\n`, { importers: takes(...names) })).toMatchObject({ ok: true, findings: [] });
    // What it takes is recorded, not only that it imports.
    const nothing = await over(`${line}\n`, { importers: takes() });
    expect(nothing).toMatchObject({ ok: !names.length, findings: names.map((n) => `+ ${PAGE} imports from ${ACTIONS}: "${n}"`).sort() });
  });

  it.each([
    ["its types only", 'import type { Input } from "../actions";'],
    ["names that are all types", 'import { type Input, type Output } from "../actions";'],
    ["and gives on its types only", 'export type { Input } from "../actions";'],
    ["and gives on names that are all types", 'export { type Input } from "../actions";'],
    ["its types only with import and require", 'import type actions = require("../actions");'],
    ["as a text for another function", 'other("../actions");'],
    ["as a type in place", 'export const of = (x: import("../actions").Input) => x;'],
    ["in a comment only", '// import { approveAction } from "../actions";'],
    ["another file of the same name", 'import { approveAction } from "./actions";', "src/app/market/new/actions.ts"],
    ["a file with a longer name", 'import { approveAction } from "../actions-view";', "src/app/market/actions-view.ts"],
  ])("a file that imports %s passes", async (_, line, other) => {
    expect(await over(`${line}\n`, { more: other && { [other]: "export const approveAction = 1;\n" } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a use in the index file of a folder is found by the folder", async () => {
    const file = "src/app/market/actions/index.ts";
    const r = await run({ files: { [file]: code, [PAGE]: 'import { approveAction } from "../actions";\n' }, record: { ...RECORD, uses: [{ ...uses[0], file }] } });
    expect(r).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from ${file}`] });
    const inside = "src/app/market/actions/view/page.tsx";
    expect(await run({ files: { [file]: code, [inside]: 'import { approveAction } from "..";\n' }, record: { ...RECORD, uses: [{ ...uses[0], file }] } })).toMatchObject({ findings: [`+ ${inside} imports from ${file}`] });
    // So it is with a slash at the end, and for a package without a main file.
    for (const spec of ["../actions/", "@/app/market/actions/"]) expect(await run({ files: { [file]: code, [PAGE]: `import { approveAction } from "${spec}";\n` }, record: { ...RECORD, uses: [{ ...uses[0], file }] } }), spec).toMatchObject({ findings: [`+ ${PAGE} imports from ${file}`] });
    const root = "packages/made-up/index.js";
    const bare = { [root]: code, "packages/made-up/package.json": '{ "name": "@cinatra-ai/made-up" }', [PAGE]: 'import { approveAction } from "@cinatra-ai/made-up";\n' };
    expect(await run({ files: bare, record: { ...RECORD, uses: [{ ...uses[0], file: root }] } })).toMatchObject({ findings: [`+ ${PAGE} imports from ${root}`] });
    // A file of that name comes before the folder.
    const both = { [file]: code, [ACTIONS]: "export const approveAction = 1;\n", [PAGE]: 'import { approveAction } from "../actions";\n' };
    expect(await run({ files: both, record: { ...RECORD, uses: [{ ...uses[0], file }] } })).toMatchObject({ ok: true, findings: [] });
    // With a slash at the end it is the folder.
    both[PAGE] = 'import { approveAction } from "../actions/";\n';
    expect(await run({ files: both, record: { ...RECORD, uses: [{ ...uses[0], file }] } })).toMatchObject({ findings: [`+ ${PAGE} imports from ${file}`] });
  });

  const WORKER = "packages/made-up/src/worker.ts";
  /** A page that imports from the made-up workspace package by `spec`. */
  const overPackage = (spec, manifest, more = {}) =>
    run({
      files: { "packages/made-up/package.json": JSON.stringify({ name: "@cinatra-ai/made-up", ...manifest }), "packages/made-up/src/index.ts": "export {};\n", [WORKER]: code, [PAGE]: `import { approveAction } from "${spec}";\n`, ...more },
      record: { ...RECORD, uses: [{ ...uses[0], file: WORKER }] },
    });
  const INDEX = "./src/index.ts";
  const paths = (name, file) => ({ "tsconfig.json": tsconfig({ [name]: [`./packages/made-up/src/${file}.ts`] }) });

  it.each([
    ["a text in its exports", "@cinatra-ai/made-up/worker", { exports: { ".": INDEX, "./worker": "./src/worker.ts" } }],
    ["exports that are one text", "@cinatra-ai/made-up", { exports: "./src/worker.ts" }],
    ["exports for the package itself by condition", "@cinatra-ai/made-up", { exports: { types: "./src/index.ts", import: "./src/worker.ts" } }],
    ["its default target beside types", "@cinatra-ai/made-up/worker", { exports: { "./worker": { types: "./src/worker.d.ts", default: "./src/worker.ts" } } }, { "packages/made-up/src/worker.d.ts": "export {};\n" }],
    ["its import target", "@cinatra-ai/made-up/worker", { exports: { "./worker": { import: "./src/worker.ts", default: INDEX } } }],
    ["its main file", "@cinatra-ai/made-up", { main: "./src/worker.ts" }],
    ["its main file without a leading dot", "@cinatra-ai/made-up", { main: "src/worker.ts" }],
    ["its main file without an ending", "@cinatra-ai/made-up", { main: "./src/worker" }],
    ["its main file with the ending of the built file", "@cinatra-ai/made-up", { main: "./src/worker.js" }],
    ["a target in its exports with the ending of the built file", "@cinatra-ai/made-up/worker", { exports: { "./worker": "./src/worker.js" } }],
    ["a path in it, when it has no exports", "@cinatra-ai/made-up/src/worker", { main: INDEX }],
    ["a name in the paths of tsconfig.json", "@cinatra-ai/made-up/work", { exports: { ".": INDEX } }, paths("@cinatra-ai/made-up/work", "worker")],
    ["its exports, when the paths name another file for it", "@cinatra-ai/made-up/work", { exports: { "./work": "./src/worker.ts" } }, paths("@cinatra-ai/made-up/work", "index")],
    ["a path in it, when the paths name another file for it", "@cinatra-ai/made-up/src/worker", { main: INDEX }, paths("@cinatra-ai/made-up/src/worker", "index")],
    ["the paths, when its exports name another file for it", "@cinatra-ai/made-up/work", { exports: { "./work": INDEX } }, paths("@cinatra-ai/made-up/work", "worker")],
    ["the paths, when its main file is another one", "@cinatra-ai/made-up", { main: INDEX }, paths("@cinatra-ai/made-up", "worker")],
  ])("a use in a workspace package is found by %s", async (_, spec, manifest, more) => {
    expect(await overPackage(spec, manifest, more)).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from ${WORKER}`] });
  });

  it.each([
    ["another file of the package", "@cinatra-ai/made-up", { exports: { ".": INDEX, "./worker": "./src/worker.ts" } }],
    ["the main file, which has no use", "@cinatra-ai/made-up", { main: INDEX }],
    ["a target for types only", "@cinatra-ai/made-up/worker", { exports: { "./worker": { types: "./src/worker.ts", default: INDEX } } }],
    ["another name in the paths", "@cinatra-ai/made-up", { exports: { ".": INDEX } }, paths("@cinatra-ai/made-up/work", "worker")],
  ])("%s passes", async (_, spec, manifest, more) => {
    expect(await overPackage(spec, manifest, more)).toMatchObject({ ok: true, findings: [] });
  });

  it("a package without a use passes, while the use stands in another place", async () => {
    const page = 'import { approveAction } from "@cinatra-ai/made-up";\n';
    const withPackage = (index) => ({ more: { "packages/made-up/package.json": JSON.stringify({ name: "@cinatra-ai/made-up", exports: "./src/index.ts" }), "packages/made-up/src/index.ts": index } });
    expect(await over(page, withPackage("export const approveAction = 1;\n"))).toMatchObject({ ok: true, findings: [] });
    // The same page is read: it fails once the package holds the use.
    const inside = await over(page, { ...withPackage(code), uses: [...uses, { ...uses[0], file: "packages/made-up/src/index.ts" }] });
    expect(inside).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from packages/made-up/src/index.ts`] });
  });

  it.each(["server-only-stub.mjs", "test-server-only-hook.mjs"])("a helper of the unit tests is not judged: %s", async (name) => {
    expect(await over('import { approveAction } from "@/app/market/actions";\nexport const use = (c) => c.approve({ id: "1" });\n', { file: `packages/made-up/src/adapters/${name}` })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["test-connection.ts", "stub-text.ts", "test-hooks.ts", "webhook.ts"])("a product file with a name near to those is judged: %s", async (name) => {
    const file = `src/lib/${name}`;
    expect(await over('import "@/app/market/actions";\n', { file })).toMatchObject({ ok: false, findings: [`+ ${file} imports from ${ACTIONS}`] });
  });

  it.each([["cannot be parsed", "{ no"], ["is not there", null]])("a tsconfig.json that %s is never a pass", async (_, text) => {
    const r = await over("", { more: { "tsconfig.json": text } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("a file cannot be read");
  });

  it.each(["fixtures.ts", "conformance-fixtures.ts", "testing.ts", "test-host-context.mjs", "actions.d.mts"])("a fixture, a test helper and a declaration are not judged: %s", async (name) => {
    expect(await over('import { approveAction } from "../actions";\nexport const use = (c) => c.approve({ id: "1" });\n', { file: `src/app/market/view/${name}` })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["test-support", "testing", "test", "fixtures", "mocks", "e2e"])("a file in a folder %s is not judged", async (folder) => {
    const file = `src/lib/${folder}/seed.ts`;
    expect(await over('import { approveAction } from "@/app/market/actions";\nexport const use = (c) => c.approve({ id: "1" });\n', { file })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["test", "tests", "dist", "e2e"])("a page that core serves is judged, also below a folder %s", async (folder) => {
    const file = `src/app/market/${folder}/route.ts`;
    expect(await over('import { approveAction } from "../actions";\nexport const GET = () => approveAction("1");\n', { file })).toMatchObject({ ok: false, findings: [`+ ${file} imports from ${ACTIONS}`] });
  });

  it("a path without an ending names the .ts file before the .tsx file", async () => {
    const line = 'import { approveAction } from "../actions";\n';
    expect(await over(line, { more: { "src/app/market/actions.tsx": "export const approveAction = 1;\n" } })).toMatchObject(FOUND);
    const file = "src/app/market/actions.tsx";
    expect(await run({ files: { [file]: code, [ACTIONS]: "export const approveAction = 1;\n", [PAGE]: line }, record: { ...RECORD, uses: [{ ...uses[0], file }] } })).toMatchObject({ ok: true, findings: [] });
  });

  it.each(["mts", "cts", "mjs", "cjs", "js", "jsx", "ts"])("a file with the ending .%s is judged", async (ending) => {
    const file = `src/lib/market-view.${ending}`;
    expect(await over('import "@/app/market/actions";\n', { file })).toMatchObject({ ok: false, findings: [`+ ${file} imports from ${ACTIONS}`] });
  });

  it("a page that only shows the design is not judged", async () => {
    expect(await over('import { approveAction } from "@/app/market/actions";\n', { file: "src/app/design-fixtures/market/page.tsx" })).toMatchObject({ ok: true, findings: [] });
  });

  it("a test, and the file itself, are not judged", async () => {
    expect(await over('import { approveAction } from "../actions";\n', { file: "src/app/market/__tests__/page.test.ts" })).toMatchObject({ ok: true, findings: [] });
    expect(await over("", { more: { [ACTIONS]: `${code}export const again = () => import("./actions");\n` } })).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded file that takes one more name of the same file fails", async () => {
    const r = await over('import { approveAction, other } from "../actions";\n', { importers });
    expect(r).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from ${ACTIONS}: "other"`] });
    expect(r.text).toContain("move what it needs into a file without such a use");
    // A type beside it is no such name.
    expect(await over('import { approveAction, type Input } from "../actions";\n', { importers })).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded name that the file takes no longer fails until it goes from the record", async () => {
    const r = await over('import { approveAction } from "../actions";\n', { importers: takes("approveAction", "other") });
    expect(r).toMatchObject({ ok: false, findings: [`- ${PAGE} imports from ${ACTIONS}: "other"`] });
    expect(await over('import { approveAction } from "../actions";\n', { importers })).toMatchObject({ ok: true, findings: [] });
  });

  it("a package that gives one file for import and another one for require counts for the one that is asked for", async () => {
    const pair = { exports: { "./worker": { import: INDEX, require: "./src/worker.ts" } } };
    const turned = { exports: { "./worker": { import: "./src/worker.ts", require: INDEX } } };
    const spec = "@cinatra-ai/made-up/worker";
    for (const line of [`const { approveAction } = require("${spec}");`, `import worker = require("${spec}");`]) {
      expect(await overPackage(spec, pair, { [PAGE]: `${line}\n` }), line).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from ${WORKER}`] });
      expect(await overPackage(spec, turned, { [PAGE]: `${line}\n` }), line).toMatchObject({ ok: true, findings: [] });
    }
    for (const line of [`import { approveAction } from "${spec}";`, `export * from "${spec}";`, `export const go = () => import("${spec}");`]) {
      expect(await overPackage(spec, turned, { [PAGE]: `${line}\n` }), line).toMatchObject({ ok: false, findings: [`+ ${PAGE} imports from ${WORKER}`] });
      expect(await overPackage(spec, pair, { [PAGE]: `${line}\n` }), line).toMatchObject({ ok: true, findings: [] });
    }
  });

  it("a recorded import that is gone fails until its entry goes, also when only the use is gone", async () => {
    const gone = { ok: false, findings: [`- ${PAGE} imports from ${ACTIONS}`] };
    expect(await over("export {};\n", { importers })).toMatchObject(gone);
    const files = { [ACTIONS]: "export async function other() {}\n", [PAGE]: 'import { other } from "../actions";\n' };
    expect(await run({ files, record: { ...RECORD, importers } })).toMatchObject(gone);
    expect(await run({ files })).toMatchObject({ ok: true, findings: [] });
  });

  it("a record without the list is not well formed", async () => {
    // red-first-pin: a record without the list is not well formed
    expect((await over("", { importers: undefined })).text).toContain("is not well formed");
  });

  const NEEDS = "the names it takes from there";
  it.each([
    ["no issue", [{ file: PAGE, imports: { [ACTIONS]: ["go"] } }], NEEDS],
    ["no file", [{ issue: "cinatra#1", imports: { [ACTIONS]: ["go"] } }], NEEDS],
    ["no imports", [{ file: PAGE, issue: "cinatra#1", imports: {} }], NEEDS],
    ["imports without their names", [{ file: PAGE, issue: "cinatra#1", imports: [ACTIONS] }], NEEDS],
    ["names that are no list", [{ file: PAGE, issue: "cinatra#1", imports: { [ACTIONS]: "go" } }], NEEDS],
    ["a name that is no text", takes(1), NEEDS],
    ["the same name twice", takes("go", "go"), NEEDS],
    ["the same file twice", [...importers, ...importers], `importers: ${PAGE} is recorded twice`],
  ])("importers with %s are not well formed", async (_, list, why) => {
    const { text } = await over("", { importers: list });
    expect(text).toContain("is not well formed");
    expect(text).toContain(why);
  });
});

describe("against the base branch what has to leave only shrinks", () => {
  // Both records get an empty list of uses unless they say otherwise, so that the lists are compared; `uses: undefined` leaves it out.
  async function against(baseRecord, headRecord, { gate = "// the check\n", base = {}, head = {} } = {}) {
    const { runCheck } = await load();
    const repo = makeFloorRepo({
      base: { ...APP, [CLIENT]: client(), [HTTP]: http(), [TYPES]: types(), ...PACKAGE, "tsconfig.json": tsconfig(), ...(gate && { [GATE]: gate }), ...(baseRecord && { [RECORDED]: { ...LISTS, ...baseRecord } }), ...base },
      head: { [RECORDED]: { ...LISTS, ...headRecord }, ...head },
    });
    cleanups.push(repo.cleanup);
    const r = runCheck({ repoRoot: repo.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    return { ok: r.ok, text: r.lines.join("\n") };
  }
  const withPrice = { [CLIENT]: client("  setPrice(): Promise<void>;"), [HTTP]: http('  setPrice: () => callMarketplaceTool("price_set", {}),') };

  it("an unchanged record passes, and so does a shorter one", async () => {
    expect((await against(RECORD, RECORD)).ok).toBe(true);
    const longer = { stays: [submit], leaving: [approve, { name: "reject", issue: "cinatra#1" }] };
    expect((await against(longer, RECORD)).ok).toBe(true);
  });

  it("a new name does not enter what has to leave", async () => {
    const r = await against(RECORD, { ...RECORD, leaving: [approve, { name: "setPrice", service: "price_set", issue: "cinatra#1", fields: 0 }] }, { head: withPrice });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("leaving function setPrice (new)");
    expect(r.text).toContain("leaving service price_set (new)");
  });

  it.each([
    ["with its function", { name: "approve", service: "submission_approve", reason: WHY, fields: { id: "the submission" } }, "stays function approve (moved from what has to leave)"],
    ["under another function", { name: "decide", service: "submission_approve", reason: WHY, fields: { id: "the submission" } }, "stays service submission_approve (moved from what has to leave)"],
  ])("a service that has to leave does not move to what stays %s", async (_, entry, why) => {
    const files = { [CLIENT]: client().replace("approve(", `${entry.name}(`) };
    const r = await against(RECORD, { stays: [submit, entry], leaving: [] }, { head: files });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(why);
  });

  it.each([
    ["the fields in both lists", RECORD],
    ["no fields of what stays", { ...RECORD, stays: [{ ...submit, fields: undefined }] }],
  ])("a new field does not enter what has to leave, with %s on the base", async (_, base) => {
    const head = { [CLIENT]: client().replace("{ id: string }", "{ id: string; price: number }") };
    const r = await against(base, { ...RECORD, leaving: [{ ...approve, fields: 2 }] }, { head });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("leaving fields of approve (1 before, 2 now)");
  });

  it.each([
    ["with one field more is refused", "{ id: string; price: number }", 2, false],
    ["with the same number passes", "{ id: string }", 1, true],
  ])("a function that has to leave moves its fields into an input type: %s", async (_, body, fields, ok) => {
    const head = { [CLIENT]: client().replace("input: { id: string }", "input: MarketplaceApproveInput"), [TYPES]: `${types()}export interface MarketplaceApproveInput ${body}\n` };
    const r = await against(RECORD, { ...RECORD, leaving: [{ ...approve, fields }] }, { head });
    expect(r.ok).toBe(ok);
    if (!ok) expect(r.text).toContain("leaving fields of approve (1 before, 2 now)");
  });

  it.each([
    ["no number", undefined],
    ["the number 0", 0],
  ])("the only function that has to leave has %s on the base and takes a field now", async (_, fields) => {
    const base = { [CLIENT]: client().replace("input: { id: string }", "") };
    const r = await against({ ...RECORD, leaving: [{ ...approve, fields }] }, RECORD, { base, head: { [CLIENT]: client() } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("leaving fields of approve (0 before, 1 now)");
  });

  it("two functions that have to leave move to one shared input type: the one that takes more is refused", async () => {
    const pair = (a, b) => ({ [CLIENT]: client(`  reject(input: ${b}): Promise<void>;`).replace("{ id: string }", a) });
    const reject = { name: "reject", issue: "cinatra#1", fields: 2 };
    const shared = { ...pair("MarketplaceDecisionInput", "MarketplaceDecisionInput"), [TYPES]: `${types()}export interface MarketplaceDecisionInput { id: string; reason?: string }\n` };
    const base = { ...RECORD, leaving: [approve, reject] };
    const own = pair("{ id: string }", "{ id: string; reason?: string }");
    expect((await against(base, base, { base: own, head: own })).ok).toBe(true);
    const same = await against(base, base, { base: own, head: shared });
    expect(same.ok).toBe(false);
    expect(same.text).toContain("+ fields of approve (1 recorded, 2 written)");
    expect(same.text).not.toContain("of reject");
    const raised = await against(base, { ...RECORD, leaving: [{ ...approve, fields: 2 }, reject] }, { base: own, head: shared });
    expect(raised.ok).toBe(false);
    expect(raised.text).toContain("leaving fields of approve (1 before, 2 now)");
    expect(raised.text).not.toContain("of reject");
    const hidden = await against(base, { ...RECORD, leaving: [{ ...approve, fields: undefined }, reject] }, { base: own, head: shared });
    expect(hidden.ok).toBe(false);
    expect(hidden.text).toContain("how many input fields it has");
  });

  it("the recorded uses only shrink, and only the change that brings them has none to compare with", async () => {
    const FILE = "src/lib/decide.ts";
    const code = (n) => ({ [FILE]: `export const decide = async (client) => {\n${"  await client.approve({});\n".repeat(n)}};\n` });
    const uses = (n, file = FILE) => ({ ...RECORD, uses: [{ file, issue: "cinatra#1", functions: { approve: n } }] });
    const same = await against(uses(2), uses(2), { base: code(2) });
    expect(same.ok).toBe(true);
    expect(same.text).toContain("does not grow against the base");
    expect((await against(uses(2), uses(1), { base: code(2), head: code(1) })).ok).toBe(true);
    expect((await against({ ...RECORD, uses: undefined }, uses(1), { head: code(1) })).ok).toBe(true);
    const first = await against(RECORD, uses(1), { head: code(1) });
    expect(first.ok).toBe(false);
    expect(first.text).toContain(`use of approve in ${FILE} (0 before, 1 now)`);
    const more = await against(uses(1), uses(2), { base: code(1), head: code(2) });
    expect(more.ok).toBe(false);
    expect(more.text).toContain(`use of approve in ${FILE} (1 before, 2 now)`);
  });

  it("the recorded importers only shrink, and only the change that brings them has none to compare with", async () => {
    const FILE = "src/lib/market.ts";
    const files = (...names) => Object.fromEntries([[FILE, "export const go = (c, id) => c.approve({ id });\n"], ...names.map((n) => [`src/lib/${n}.ts`, 'import { go } from "./market";\n'])]);
    const record = (...names) => ({ ...RECORD, uses: [{ file: FILE, issue: "cinatra#1", functions: { approve: 1 } }], importers: names.map((n) => ({ file: `src/lib/${n}.ts`, issue: "cinatra#1", imports: { [FILE]: ["go"] } })) });
    expect((await against(record("a"), record("a"), { base: files("a") })).ok).toBe(true);
    expect((await against({ ...record(), importers: undefined }, record("a"), { base: files("a") })).ok).toBe(true);
    // Two importers become one: the import goes, and its entry with it.
    const both = { base: files("a", "b"), head: { "src/lib/b.ts": "export {};\n" } };
    const less = await against(record("a", "b"), record("a"), both);
    expect(less.ok).toBe(true);
    expect(less.text).toContain("does not grow against the base");
    expect(less.text).toContain("imports from the files with a use 1.");
    const left = await against(record("a", "b"), record("a", "b"), both);
    expect(left.ok).toBe(false);
    expect(left.text).toContain(`- src/lib/b.ts imports from ${FILE}`);
    const more = await against(record("a"), record("a", "b"), { base: files("a"), head: files("b") });
    expect(more.ok).toBe(false);
    expect(more.text).toContain(`src/lib/b.ts imports from ${FILE} (new)`);
    // One more import of a file that is recorded already is new, too.
    const OTHER = "src/lib/other-market.ts";
    const twoUses = (...imports) => ({ ...record("a"), uses: [FILE, OTHER].map((file) => ({ file, issue: "cinatra#1", functions: { approve: 1 } })), importers: [{ file: "src/lib/a.ts", issue: "cinatra#1", imports: Object.fromEntries(imports.map((from) => [from, ["go"]])) }] });
    const second = await against(twoUses(FILE), twoUses(FILE, OTHER), { base: { ...files("a"), [OTHER]: files()[FILE] }, head: { "src/lib/a.ts": 'import { go } from "./market";\nimport { go as other } from "./other-market";\n' } });
    expect(second.ok).toBe(false);
    expect(second.text).toContain(`src/lib/a.ts imports from ${OTHER} (new)`);
  });

  it("the names that a recorded file takes only shrink, and only the change that brings them has none to compare with", async () => {
    const FILE = "src/lib/market.ts";
    const record = (imports) => ({ ...RECORD, uses: [{ file: FILE, issue: "cinatra#1", functions: { approve: 1 } }], importers: [{ file: "src/lib/a.ts", issue: "cinatra#1", imports }] });
    const files = (names) => ({ [FILE]: "export const go = (c, id) => c.approve({ id });\nexport const stop = 1;\n", "src/lib/a.ts": `import { ${names} } from "./market";\n` });
    const one = record({ [FILE]: ["go"] });
    const two = record({ [FILE]: ["go", "stop"] });
    expect((await against(two, one, { base: files("go, stop"), head: files("go") })).ok).toBe(true);
    for (const [base, names, now] of [[one, "go, stop", two], [one, "stop", record({ [FILE]: ["stop"] })]]) {
      const more = await against(base, now, { base: files("go"), head: files(names) });
      expect(more.ok, names).toBe(false);
      expect(more.text).toContain(`src/lib/a.ts imports from ${FILE}: "stop" (new)`);
    }
    // A base that records the files without the names is compared by the files.
    expect((await against(record([FILE]), two, { base: files("go, stop") })).ok).toBe(true);
    const other = await against({ ...one, importers: [{ ...one.importers[0], file: "src/lib/b.ts", imports: [FILE] }] }, one, { base: files("go") });
    expect(other.ok).toBe(false);
    expect(other.text).toContain(`src/lib/a.ts imports from ${FILE} (new)`);
  });

  it("a base record that holds no fields yet is compared by its other names", async () => {
    const before = { stays: [{ name: "submit", service: "submit_for_review", reason: WHY }], leaving: [{ name: "approve", service: "submission_approve", issue: "cinatra#1" }] };
    expect((await against(before, RECORD)).ok).toBe(true);
    const r = await against(before, { ...RECORD, leaving: [approve, { name: "setPrice", service: "price_set", issue: "cinatra#1", fields: 0 }] }, { head: withPrice });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("leaving function setPrice (new)");
  });

  it("an entry of the base may lack what the check asks for today", async () => {
    expect((await against({ stays: [{ name: "submit" }], leaving: [approve] }, RECORD)).ok).toBe(true);
  });

  it("a record on the base that cannot be read as one is no pass", async () => {
    const r = await against({ stays: [submit] }, RECORD);
    expect(r.ok).toBe(false);
    expect(r.text).toContain('needs the lists "stays" and "leaving"');
  });

  it("only the change that brings the check has no record to compare with", async () => {
    const first = await against(null, RECORD, { gate: null });
    expect(first.ok).toBe(true);
    expect(first.text).toContain("does not hold this check yet");
    expect((await against(null, RECORD)).ok).toBe(false);
  });
});
