// Tests for the check that core talks to the marketplace only through a recorded list of names
// (cinatra#7998). Each reading runs over a made-up client package in a temporary directory, one
// test runs over the real tree, and one suite compares the record with a base branch.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

async function run({ files = {}, record = RECORD } = {}) {
  const { runCheck } = await load();
  const root = mkdtempSync(join(tmpdir(), "marketplace-service-names-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ [CLIENT]: client(), [HTTP]: http(), [TYPES]: types(), [RECORDED]: JSON.stringify({ uses: [], through: [], ...record }), ...files })) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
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
    ["an exported function", "export default async function callMarketplaceTool(key: string, args: unknown) { return send(key, args); }"],
  ])("%s", async (_, declaration) => {
    const text = (more) => http(more).replace(/^async function .*$/m, () => declaration);
    expect(text("")).toContain(declaration);
    expect(text("")).not.toContain("async function callMarketplaceTool<T>");
    expect(await run({ files: { [HTTP]: text("") } })).toMatchObject({ ok: true, findings: [] });
    expect(await run({ files: { [HTTP]: text(CALL) } })).toMatchObject({ ok: false, findings: ["+ service price_set"] });
  });

  // The name stands in the file once more, and that place is no call.
  it.each([
    ["an export in a list", "export { callMarketplaceTool };"],
    ["an export under another name", "export { callMarketplaceTool as send };"],
    ["an export from another file", 'export { callMarketplaceTool } from "./send";'],
    ["an export of a whole file", 'export * as callMarketplaceTool from "./send";'],
    ["the default export", "export default callMarketplaceTool;"],
    ["an export assignment", "export = callMarketplaceTool;"],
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
  ])("%s", async (_, line) => {
    expect(await run({ files: { [HTTP]: `${http()}${line}\n` } })).toMatchObject({ ok: true, findings: [] });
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

  it.each([CLIENT, HTTP, TYPES, RECORDED])("a missing file is never a pass: %s", async (rel) => {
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

describe("where core reaches such a function through a file that uses it", () => {
  const ACTIONS = "src/app/configuration/submissions/actions.ts";
  const PAGE = "src/app/configuration/approvals/page.tsx";
  const HANDLERS = "const handlers = { send: () => client.approve({}), load: () => 1 };\n";
  const SEND = "async function send() { await client.approve({}); }\n";
  const ACTION = 'export async function approveAction(data) {\n  await client.approve({ id: data.get("id") });\n}\n';
  const page = (line, from = "approveAction") => `import { ${from} } from "../submissions/actions";\nexport default function Page() {\n  ${line}\n}\n`;
  const FORM = "return <form action={approveAction} />;";
  const uses = [{ file: ACTIONS, issue: "cinatra#1", functions: { approve: 1 } }];
  const through = (functions, file = PAGE) => [{ file, issue: "cinatra#1", functions }];
  const at = (text, { actions = ACTION, record = {} } = {}) => run({ files: { [ACTIONS]: `"use server";\n${actions}`, ...(text !== null && { [PAGE]: text }) }, record: { ...RECORD, uses, ...record } });

  it("the file with the recorded use passes on its own", async () => {
    expect(await at(null)).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["puts it on a form", page(FORM), "lines 1, 3"],
    ["calls it", page("return <Button onClick={() => approveAction(data)} />;"), "lines 1, 3"],
    ["imports it under another name", page("return <form action={decide} />;", "approveAction as decide"), "line 1"],
    ["imports the file as a whole", 'import * as actions from "../submissions/actions";\nexport const Page = () => <form action={actions.approveAction} />;\n', "line 2"],
    ["imports it at run time", 'export const decide = async (data) => (await import("../submissions/actions")).approveAction(data);\n', "line 1"],
    ["passes it on", 'export { approveAction } from "../submissions/actions";\n', "line 1"],
    ["passes it on under another name", 'export { approveAction as decide } from "../submissions/actions";\n', "line 1"],
    ["passes it on in a list of its own", 'import { approveAction } from "../submissions/actions";\nexport { approveAction };\n', "lines 1, 2"],
    ["exports it as its default", 'import { approveAction } from "../submissions/actions";\nexport default approveAction;\n', "lines 1, 2"],
    ["puts it into an object", 'import { approveAction } from "../submissions/actions";\nexport const actions = { approveAction, decide: approveAction };\n', "lines 1, 2, 2"],
    ["looks something up by it", 'import { approveAction } from "../submissions/actions";\nexport const run = (names) => names[approveAction];\n', "lines 1, 2"],
    ["draws it around something", 'import { approveAction } from "../submissions/actions";\nexport const Page = () => <approveAction.Form>\n  text\n</approveAction.Form>;\n', "lines 1, 2"],
    ["draws it", 'import { approveAction } from "../submissions/actions";\nexport const Page = () => <approveAction.Form />;\n', "lines 1, 2"],
    ["gives it to a component under its name", 'import { approveAction } from "../submissions/actions";\nexport const Page = () => <Card approveAction={approveAction} />;\n', "lines 1, 2"],
    ["reads it in quotes from the whole file", 'import * as actions from "../submissions/actions";\nexport const run = () => actions["approveAction"]();\n', "line 2"],
    ["takes it out of the whole file", 'import * as actions from "../submissions/actions";\nconst { approveAction } = actions;\n', "line 2"],
  ])("a new page fails when it %s", async (_, text, lines) => {
    const r = await at(text);
    expect(r).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, ${lines} (0 recorded)`] });
    expect(r.text).toContain("Prices, products and the approval of an extension belong on the marketplace");
  });

  it.each([
    ["a constant", "export const approveAction = async (data) => client.approve({ id: data });\n"],
    ["a wrapped function", "export const approveAction = asAdmin(async (data) => client.approve({ id: data }));\n"],
    ["an object", "export const approveAction = { run: () => client.approve({}) };\n"],
    ["a class", "export class approveAction { run() { return client.approve({}); } }\n"],
    ["a function that is exported in a list", "async function approveAction() { await client.approve({}); }\nexport { approveAction };\n"],
    ["a function that is exported under another name", "async function send() { await client.approve({}); }\nexport { send as approveAction };\n"],
    ["a function that calls a helper of its file", "async function send() { await client.approve({}); }\nexport async function approveAction() { await send(); }\n"],
    ["a function that calls it over two helpers", "export async function approveAction() { await second(); }\nconst second = async () => first();\nconst first = async () => client.approve({});\n"],
    ["a helper taken out of an object", `${HANDLERS}const { send } = handlers;\nexport function approveAction() { return send(); }\n`],
    ["a helper taken out of an object under another name", `${HANDLERS}const { send: go } = handlers;\nexport const approveAction = () => go();\n`],
    ["a helper taken out of an object inside the function", `${HANDLERS}export function approveAction() { const { send } = handlers; return send(); }\n`],
    ["a helper taken out of an object in an object", "const all = { admin: { send: () => client.approve({}) } };\nconst { admin: { send } } = all;\nexport const approveAction = () => send();\n"],
    ["a member of an object", `${HANDLERS}export function approveAction() { return handlers.send(); }\n`],
    ["a member by its name in quotes", `${HANDLERS}export function approveAction() { return handlers["send"](); }\n`],
    ["the whole object handed on", `${HANDLERS}export const approveAction = () => runAll(handlers);\n`],
    ["the rest of an object", `${HANDLERS}const { load, ...others } = handlers;\nexport const approveAction = () => others.send();\n`],
    ["an object with a type of its own", "const handlers: Handlers = { send: () => client.approve({}), load: () => 1 };\nexport const approveAction = () => handlers.send();\n"],
    ["an object that holds a helper by its name", "const send = () => client.approve({});\nconst handlers = { send } as const;\nexport const approveAction = () => handlers.send();\n"],
    ["a helper taken out of what a call returns", "const { send } = createHandlers(() => client.approve({}));\nexport const approveAction = () => send();\n"],
    ["a helper taken out of a list", "const [send] = [() => client.approve({})];\nexport const approveAction = () => send();\n"],
    ["the function taken out of the client", "const { approve: send } = client;\nexport const approveAction = () => send({});\n"],
    ["a helper that gets its value later", "let send;\nsend = () => client.approve({});\nexport const approveAction = () => send();\n"],
    ["a helper that is taken out of an object later", `${HANDLERS}let send;\n({ send } = handlers);\nexport const approveAction = () => send();\n`],
    ["a helper that is taken out later under another name", `${HANDLERS}let go;\n({ send: go = null } = handlers);\nexport const approveAction = () => go();\n`],
    ["a helper that is taken out of a list later", "let send;\n[send] = [() => client.approve({})];\nexport const approveAction = () => send();\n"],
    ["a helper that is taken out of an answer later", "let admin;\nasync function start() { ({ admin } = await createHandlers(() => client.approve({}))); }\nexport const approveAction = () => admin.send();\n"],
    ["a helper that is the default of a name taken out later", `${SEND}let go;\n({ go = send } = mail);\nexport const approveAction = () => go();\n`],
    ["a member that is added later", "const handlers = {};\nhandlers.send = () => client.approve({});\nexport const approveAction = () => handlers.send();\n"],
    ["a member that is replaced later", "const handlers = { send: null };\nhandlers.send = () => client.approve({});\nexport const approveAction = () => handlers.send();\n"],
    ["a member that calls another by this", "const handlers = { send() { return client.approve({}); }, load() { return this.send(); } };\nexport const approveAction = () => handlers.load();\n"],
    ["an object that is spread into another", `${HANDLERS}const all = { ...handlers, more: 1 };\nexport const approveAction = () => all.send();\n`],
    ["an export that is taken out of an object", "export const { approveAction } = { approveAction: () => client.approve({}) };\n"],
    ["a member that stands before a spread", `${SEND}const handlers = { load: send, ...others };\nexport const approveAction = () => handlers.load();\n`],
    ["a member that an object is spread into", `${HANDLERS}const all = { load: () => 1, ...handlers };\nexport const approveAction = () => all.load();\n`],
    ["a class that extends one with a use", "class Base { run() { return client.approve({}); } }\nexport class approveAction extends Base {}\n"],
    ["a helper whose name an inner function also uses", "const send = () => client.approve({});\nexport function approveAction() { const log = (send) => send; log(1); return send(); }\n"],
  ])("the use is reached through %s", async (_, actions) => {
    expect(await at(page(FORM), { actions })).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, lines 1, 3 (0 recorded)`] });
  });

  it.each([
    ["another function of that file", "export async function approveAction() { return 1; }\nexport async function other() { await client.approve({}); }\n"],
    ["a function whose member has the name of a helper", "async function send() { await client.approve({}); }\nexport const other = send;\nexport async function approveAction() { await mail.send({ send: 1 }); }\n"],
    ["a type of that file", "export interface approveAction { approve(): void }\n"],
    ["a function whose parameter has the name of a helper", `${SEND}export function approveAction(send) { send(); }\n`],
    ["a function whose parameter is taken out of an object under that name", `${SEND}export function approveAction({ send }) { send(); }\n`],
    ["a function with a constant of that name", `${SEND}export function approveAction() { const send = () => 1; return send(); }\n`],
    ["a function with a function of that name", `${SEND}export function approveAction() { return send(); function send() { return 1; } }\n`],
    ["a function that catches an error of that name", `${SEND}export function approveAction() { try { load(); } catch (send) { log(send); } }\n`],
    ["a function with a loop over that name", `${SEND}export function approveAction() { for (const send of list) log(send); }\n`],
    ["a function that names a helper in a type only", `${SEND}export function approveAction(answer: Awaited<ReturnType<typeof send>>) { return answer; }\n`],
    ["another member of the object", `${HANDLERS}export const approveAction = () => handlers.load();\n`],
    ["another member of the object taken out of it", `${HANDLERS}const { load } = handlers;\nexport const approveAction = () => load();\n`],
    ["another member taken out inside the function", `${HANDLERS}export function approveAction() { const { load } = handlers; return load(); }\n`],
    ["another function taken out of the client", "const { approve, submit } = client;\nexport const approveAction = () => submit({});\n"],
    ["another member that stands behind a spread", `${HANDLERS}const all = { ...handlers, more: () => 1 };\nexport const approveAction = () => all.more();\n`],
    ["another member of an object in which one uses this", `${SEND}const handlers = { send() { return this.go(); }, go: send, load: () => 1 };\nexport const approveAction = () => handlers.load();\n`],
    ["a class that implements a class with a use", "class Base { run() { return client.approve({}); } }\nexport class approveAction implements Base { run() { return 1; } }\n"],
    ["a function that only puts another value in the place of a helper", "let send = () => client.approve({});\nexport function approveAction() { send = null; }\n"],
    ["another member that is taken out later", `${HANDLERS}let load;\n({ load } = handlers);\nexport const approveAction = () => load();\n`],
    ["values that name each other", SEND + "const a = b.x;\nconst b = a;\nconst { c } = a;\nexport const approveAction = () => a.x + b.c + c;\n"],
    ["a type-only export", "class Approval { run() { return client.approve({}); } }\nexport type { Approval as approveAction };\n"],
    ["a type-only export in a list", "class Approval { run() { return client.approve({}); } }\nexport { type Approval as approveAction };\n"],
  ])("a page passes with %s", async (_, actions) => {
    expect(await at(page(FORM), { actions })).toMatchObject({ ok: true, findings: [] });
  });

  it.each([
    ["imports its type only", 'import type { approveAction } from "../submissions/actions";\nexport const run = (action: typeof approveAction) => action;\n'],
    ["imports its type in a list", 'import { type approveAction } from "../submissions/actions";\n'],
    ["passes its type on", 'export type { approveAction } from "../submissions/actions";\n'],
    ["asks its type at the place", 'export type Answer = ReturnType<typeof import("../submissions/actions").approveAction>;\n'],
    ["has a function of its own of that name", "function approveAction() { return 1; }\nexport const Page = () => <form action={approveAction} />;\n"],
    ["has a function of its own of that name and exports it in a list", "function approveAction() { return 1; }\nexport { approveAction };\n"],
    ["has a field of its own of that name", "const texts = { approveAction: 1 };\nexport const text = texts.approveAction;\n"],
    ["has a field in quotes of its own of that name", 'export const texts = { "approveAction": 1 };\n'],
    ["has a class field of its own of that name", "export class Texts { approveAction = 1; text() { return this.approveAction; } }\n"],
    ["has a getter of its own of that name", "export class Texts { get approveAction() { return 1; } }\n"],
    ["has a member of an enum of that name", "enum Step { approveAction }\nexport const first = Step.approveAction;\n"],
    ["names a function expression so", "export const Card = memo(function approveAction() { return null; });\n"],
    ["takes a prop of that name", "export function Card({ approveAction }) { return <form action={approveAction} />; }\n"],
    ["names a state so", "export function Card() { const [approveAction, set] = useState(); return <form action={approveAction} />; }\n"],
    ["gives a value taken out of an object that name", "export function Card() { const { action: approveAction } = own; return <form action={approveAction} />; }\n"],
    ["reads a field in quotes of its own object", 'const texts = { approveAction: 1 };\nexport const text = texts["approveAction"];\n'],
    ["reads a field of a prop", "export const Card = (props) => <form action={props.approveAction} />;\n"],
    ["reads a field of what a call returns", "export const run = () => useActions().approveAction();\n"],
    ["takes a field out of what a call returns", "export function Card() { const { approveAction } = useActions(); return <form action={approveAction} />; }\n"],
    ["takes the rest of an object under that name", "const { metadata, ...approveAction } = own;\nexport const text = approveAction.x;\n"],
    ["takes the rest of a prop under that name", "export const Card = ({ metadata, ...approveAction }) => <form {...approveAction} />;\n"],
    ["imports another thing under that name", 'import { submit as approveAction } from "../submissions/other";\nexport const Page = () => <form action={approveAction} />;\n'],
    ["imports a whole other file under that name", 'import * as approveAction from "../submissions/other";\nexport const run = () => approveAction.submit();\n'],
    ["implements an interface of that name", "interface approveAction { run(): void }\nexport class Run implements approveAction { run() {} }\n"],
    ["gives a component a prop of that name", "export const Page = () => <Card approveAction={own} />;\n"],
    ["fills in a field of that name", "export const run = (form) => { form.approveAction = 1; post({ approveAction: form.other }); };\n"],
    ["has a text of that name", 'export const labels = ["approveAction"];\nexport const isIt = (kind) => kind === "approveAction";\n'],
    ["has a label of that name", "approveAction: for (const x of list) { continue approveAction; }\n"],
    ["exports another thing under that name", "const run = () => 1;\nexport { run as approveAction };\n"],
    ["passes another thing on under that name", 'export { submit as approveAction } from "../submissions/other";\n'],
    ["has a constant of its own of that name", "const approveAction = () => 1;\nexport const Page = () => <form action={approveAction} />;\n"],
  ])("a page passes when it %s", async (_, text) => {
    expect(await at(text)).toMatchObject({ ok: true, findings: [] });
  });

  it("a page fails when it takes the name out of the file at run time", async () => {
    const text = 'export async function run(data) {\n  const { approveAction } = await import("../submissions/actions");\n  await approveAction(data);\n}\n';
    expect(await at(text)).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, lines 2, 3 (0 recorded)`] });
  });

  it.each([
    ["in what follows the import", 'export const run = (data) => import("../submissions/actions").then(({ approveAction }) => approveAction(data));\n', "lines 1, 1"],
    ["under another name", 'export async function run(data) {\n  const { approveAction: go } = await import("../submissions/actions");\n  await go(data);\n}\n', "line 2"],
    ["with others at once", 'export async function run(d) {\n  const [{ approveAction }, other] = await Promise.all([import("../submissions/actions"), import("./other")]);\n  return approveAction(d, other);\n}\n', "lines 2, 3"],
    ["as a whole with others at once", 'export async function run(d) {\n  const [other, actions] = await Promise.all([load(), import("../submissions/actions")]);\n  return actions.approveAction(d, other);\n}\n', "line 3"],
    ["as a whole in what follows the import", 'export const Card = dynamic(() => import("../submissions/actions").then((m) => m.approveAction));\n', "line 1"],
    ["with an answer for a failed import", 'export async function run(d) {\n  const actions = await import("../submissions/actions").catch(() => null);\n  return actions?.approveAction(d);\n}\n', "line 3"],
    ["through a function that imports it", 'const load = () => import("../submissions/actions");\nexport const run = async (d) => (await load()).approveAction(d);\n', "line 2"],
    ["through a function that keeps it", 'let kept;\nasync function load() {\n  kept ??= await import("../submissions/actions");\n  return kept;\n}\nexport async function run(d) {\n  const { approveAction } = await load();\n  return approveAction(d);\n}\n', "lines 7, 8"],
    ["by a require of its own", 'const require = createRequire(import.meta.url);\nexport const run = () => require("../submissions/actions").approveAction();\n', "line 2"],
    ["by require", 'const { approveAction } = require("../submissions/actions");\nmodule.exports = { run: approveAction };\n', "lines 1, 2"],
    ["later under another name", 'let go;\nexport async function start() { ({ approveAction: go } = await import("../submissions/actions")); }\n', "line 2"],
    ["later", 'let approveAction;\nexport async function start() { ({ approveAction } = await import("../submissions/actions")); }\n', "line 2"],
  ])("a page fails when it takes the name out of the file %s", async (_, text, lines) => {
    expect(await at(text)).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, ${lines} (0 recorded)`] });
  });

  it.each([
    ["a type written in place", 'export async function run(d) {\n  const a = (await import("../submissions/actions")) as { approveAction: (d: unknown) => void };\n  return a.approveAction(d);\n}\n', "line 3"],
    ["a type of the file", 'interface Mod { approveAction(d: unknown): void }\nlet mod: Mod | null = null;\nexport async function run(d) {\n  mod ??= await import("../submissions/actions");\n  mod.approveAction(d);\n}\n', "line 5"],
  ])("a page fails when it loads the file under %s", async (_, text, lines) => {
    expect(await at(text)).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, ${lines} (0 recorded)`] });
  });

  it("a file that imports from a file with the name of its folder is read", async () => {
    const [file, actions] = ["src/app/decide/index.ts", "src/app/decide.ts"];
    const files = { [file]: 'import { load } from "../decide";\nexport const run = () => load(client.approve);\n', [actions]: "export const load = (send) => send({});\n" };
    expect(await run({ files })).toMatchObject({ ok: false, findings: [`+ approve in ${file}, line 2 (0 recorded)`] });
  });

  it("a page passes with the name in a comment, in a longer name and in a longer text", async () => {
    expect(await at('// approveAction\nexport const approveActions = ["the approveAction of a run"];\n')).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded place passes, one more in the same file fails", async () => {
    const record = { through: through({ approveAction: 2 }) };
    expect(await at(page(FORM), { record })).toMatchObject({ ok: true, findings: [] });
    expect(await at(page(`const again = approveAction;\n  ${FORM}`), { record })).toMatchObject({ ok: false, findings: [`+ approveAction in ${PAGE}, lines 1, 3, 4 (2 recorded)`] });
  });

  it("a recorded place that is gone fails until its entry goes", async () => {
    expect(await at(null, { record: { through: through({ approveAction: 2 }) } })).toMatchObject({ ok: false, findings: [`- approveAction in ${PAGE} (2 recorded, 0 written)`] });
  });

  it.each([
    ["no list", undefined],
    ["no issue", [{ file: PAGE, functions: { approveAction: 2 } }]],
    ["the same file twice", [...through({ approveAction: 2 }), ...through({ approveAction: 2 })]],
  ])("a record with %s is not well formed", async (_, list) => {
    const r = await at(page(FORM), { record: { through: list } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("is not well formed");
    expect(r.text).toContain("through");
  });
});

it.each([
  ["a member", "await client.\\u0061pprove({});"],
  ["a text in quotes", 'await client["\\x61pprove"]({});'],
])("a use whose name is written with an escape fails: %s", async (_, line) => {
  const file = "src/lib/decide.ts";
  expect(await run({ files: { [file]: `const send = async (client) => {\n  ${line}\n};\n` } })).toMatchObject({ ok: false, findings: [`+ approve in ${file}, line 2 (0 recorded)`] });
});

describe("against the base branch what has to leave only shrinks", () => {
  // Both records get empty lists of uses unless they say otherwise, so that the lists are compared; `uses: undefined` leaves one out.
  async function against(baseRecord, headRecord, { gate = "// the check\n", base = {}, head = {} } = {}) {
    const { runCheck } = await load();
    const repo = makeFloorRepo({
      base: { [CLIENT]: client(), [HTTP]: http(), [TYPES]: types(), ...(gate && { [GATE]: gate }), ...(baseRecord && { [RECORDED]: { uses: [], through: [], ...baseRecord } }), ...base },
      head: { [RECORDED]: { uses: [], through: [], ...headRecord }, ...head },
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

  it("the recorded places that reach a use through its file only shrink, and only the change that brings them has none to compare with", async () => {
    const ACTIONS = "src/lib/decide.ts";
    const PAGE = "src/app/page.tsx";
    const code = (n) => ({ [ACTIONS]: "export const decideAction = async (client) => client.approve({});\n", [PAGE]: n ? `import { decideAction } from "../lib/decide";\nexport const all = [${"decideAction, ".repeat(n - 1)}];\n` : "" });
    const record = (n) => ({ ...RECORD, uses: [{ file: ACTIONS, issue: "cinatra#1", functions: { approve: 1 } }], through: n ? [{ file: PAGE, issue: "cinatra#1", functions: { decideAction: n } }] : [] });
    expect((await against(record(2), record(1), { base: code(2), head: code(1) })).ok).toBe(true);
    expect((await against({ ...record(0), through: undefined }, record(1), { base: code(0), head: code(1) })).ok).toBe(true);
    const more = await against(record(1), record(2), { base: code(1), head: code(2) });
    expect(more.ok).toBe(false);
    expect(more.text).toContain(`way through decideAction in ${PAGE} (1 before, 2 now)`);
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
