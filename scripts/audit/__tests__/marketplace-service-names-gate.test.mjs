// Tests for the check that core talks to the marketplace only through a recorded list of names
// (cinatra#7998). Each reading runs over a made-up client package in a temporary directory, one
// test runs over the real tree, and one suite compares the record with a base branch.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

// Before the check exists, each test fails because its module is missing:
// red-first-expect: Cannot find module '/scripts/audit/marketplace-service-names-gate.mjs'
const load = () => import("../marketplace-service-names-gate.mjs");
const GATE = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED = "scripts/audit/marketplace-service-names-gate.recorded.json";
const CLIENT = "packages/marketplace-mcp-client/src/client.ts";
const HTTP = "packages/marketplace-mcp-client/src/http-client.ts";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

const client = (more = "", heritage = "") => `
export interface SubmitInput { name: string }
export interface MarketplaceMcpClient${heritage} {
  submit(input: SubmitInput): Promise<void>;
  approve(input: { id: string }): Promise<void>;
${more}
}
export interface Other { setPrice(amount: number): void }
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
const submit = { name: "submit", service: "submit_for_review", reason: WHY };
const approve = { name: "approve", service: "submission_approve", issue: "cinatra#1" };
const RECORD = { stays: [submit], leaving: [approve] };

async function run({ files = {}, record = RECORD } = {}) {
  const { runCheck } = await load();
  const root = mkdtempSync(join(tmpdir(), "marketplace-service-names-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ [CLIENT]: client(), [HTTP]: http(), [RECORDED]: JSON.stringify(record), ...files })) {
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
    ["a function", "  setPrice(input: { amount: number }): Promise<void>;"],
    ["an optional function", "  setPrice?(input: { amount: number }): Promise<void>;"],
    ["a function written as a field", "  readonly setPrice: (amount: number) => Promise<void>;"],
    ["a name in quotes", '  "setPrice"(amount: number): Promise<void>;'],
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
    expect(await run({ files, record })).toMatchObject({ ok: true, findings: [] });
  });

  it("a recorded name that is gone fails until its entry goes", async () => {
    const record = { stays: [submit], leaving: [approve, { name: "reject", service: "submission_reject", issue: "cinatra#1" }] };
    expect(await run({ record })).toMatchObject({ ok: false, findings: ["- function reject", "- service submission_reject"] });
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
    ["a value in a function that is called at once", "const sender = (() => callMarketplaceTool)();"],
    ["a value handed on, and the answer is called", 'const sent = withLog(callMarketplaceTool)("submit_for_review", {});'],
    ["a type in what is called", "const ids = (wire as Awaited<ReturnType<typeof callMarketplaceTool>>).items.map(String);"],
    ["a type given to another call", "const box = open<typeof callMarketplaceTool>(send);"],
    ["a member of it", "const label = callMarketplaceTool.name;"],
    ["a decorator", "@callMarketplaceTool class Sender {}"],
    ["a call of another member beside it", "const label = names.send(callMarketplaceTool);"],
    ["a comment and a text", 'const label = "callMarketplaceTool(name)"; // callMarketplaceTool(name)'],
  ])("%s", async (_, line) => {
    expect(await run({ files: { [HTTP]: `${http()}${line}\n` } })).toMatchObject({ ok: true, findings: [] });
  });
});

it.each([
  ["with a non-null assertion", 'callMarketplaceTool!("submit_for_review", input)'],
  ["in brackets", '(callMarketplaceTool)("submit_for_review", input)'],
  ["with a cast", '(callMarketplaceTool as Send)<void>("submit_for_review", input)'],
  ["with a cast in front", '(<Send>callMarketplaceTool)("submit_for_review", input)'],
  ["with a checked type", '(callMarketplaceTool satisfies Send)("submit_for_review", input)'],
  ["with its type given apart", '(callMarketplaceTool<void>)("submit_for_review", input)'],
  ["as a member", 'sender.callMarketplaceTool("submit_for_review", input)'],
  ["as an optional member", 'sender?.callMarketplaceTool("submit_for_review", input)'],
  ["as a member named in brackets", 'sender["callMarketplaceTool"]("submit_for_review", input)'],
  ["as a member named by a template", 'sender[`callMarketplaceTool`]("submit_for_review", input)'],
  ["as a member of this", 'this.callMarketplaceTool("submit_for_review", input)'],
  ["through call", 'callMarketplaceTool.call(null, "submit_for_review", input)'],
  ["through apply", 'callMarketplaceTool.apply(null, ["submit_for_review", input])'],
  ["through a bound copy", 'callMarketplaceTool.bind(null)("submit_for_review", input)'],
  ["after a comma", '(0, callMarketplaceTool)("submit_for_review", input)'],
  ["when it is there", '(callMarketplaceTool ?? send)("submit_for_review", input)'],
  ["as one of two", '(input.old ? send : callMarketplaceTool)("submit_for_review", input)'],
])("a call of the sender %s is refused, also for a recorded service", async (_, call) => {
  const r = await run({ files: { [HTTP]: http(`  other: (input) => ${call},`) } });
  expect(r.ok).toBe(false);
  expect(r.findings).toEqual([expect.stringMatching(/^packages\/marketplace-mcp-client\/src\/http-client\.ts:\d+ callMarketplaceTool is called in another form than by its plain name/)]);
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
    expect(r.findings[0]).toMatch(/^packages\/marketplace-mcp-client\/src\/client\.ts:6 /);
  });

  it.each([CLIENT, HTTP, RECORDED])("a missing file is never a pass: %s", async (rel) => {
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

describe("against the base branch what has to leave only shrinks", () => {
  async function against(baseRecord, headRecord, { gate = "// the check\n", head = {} } = {}) {
    const { runCheck } = await load();
    const repo = makeFloorRepo({
      base: { [CLIENT]: client(), [HTTP]: http(), ...(gate && { [GATE]: gate }), ...(baseRecord && { [RECORDED]: baseRecord }) },
      head: { [RECORDED]: headRecord, ...head },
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
    const r = await against(RECORD, { ...RECORD, leaving: [approve, { name: "setPrice", service: "price_set", issue: "cinatra#1" }] }, { head: withPrice });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("leaving function setPrice (new)");
    expect(r.text).toContain("leaving service price_set (new)");
  });

  it.each([
    ["with its function", { name: "approve", service: "submission_approve", reason: WHY }, "stays function approve (moved from what has to leave)"],
    ["under another function", { name: "decide", service: "submission_approve", reason: WHY }, "stays service submission_approve (moved from what has to leave)"],
  ])("a service that has to leave does not move to what stays %s", async (_, entry, why) => {
    const files = { [CLIENT]: client().replace("approve(", `${entry.name}(`) };
    const r = await against(RECORD, { stays: [submit, entry], leaving: [] }, { head: files });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(why);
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
