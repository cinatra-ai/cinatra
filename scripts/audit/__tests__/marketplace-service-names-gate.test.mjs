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
    ["with a non-null assertion", '  other: (input) => callMarketplaceTool!("price_set", input),'],
    ["with a cast", '  other: (input) => (callMarketplaceTool as Send)<void>("price_set", input),'],
    ["with an optional call", '  other: (input) => callMarketplaceTool?.("price_set", input),'],
    ["in brackets", '  other: (input) => (callMarketplaceTool)("price_set", input),'],
    ["with a checked type", '  other: (input) => (callMarketplaceTool satisfies Send)("price_set", input),'],
    ["inside another call", '  other: (inputs) => Promise.all(inputs.map((input) => callMarketplaceTool("price_set", input))),'],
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

describe("what cannot be read as a name is refused", () => {
  it.each([
    ["a service named by a constant", { [HTTP]: http("  other: (input) => callMarketplaceTool(PRICE, input),") }, "does not name its service"],
    ["a service put together", { [HTTP]: http("  other: (input) => callMarketplaceTool(`price_${input.kind}`, input),") }, "does not name its service"],
    ["a call without a service", { [HTTP]: http("  other: () => callMarketplaceTool(),") }, "does not name its service"],
    ["a call without a service and with an assertion", { [HTTP]: http("  other: () => callMarketplaceTool!(),") }, "does not name its service"],
    ["the sender under another name", { [HTTP]: `${http()}const send2 = callMarketplaceTool;\n` }, "in another way than by calling it"],
    ["the sender handed to a function", { [HTTP]: http('  other: (input) => retry(callMarketplaceTool, "price_set", input),') }, "in another way than by calling it"],
    ["the sender called through call", { [HTTP]: http('  other: (input) => callMarketplaceTool.call(null, "price_set", input),') }, "in another way than by calling it"],
    ["the sender imported under another name", { [HTTP]: `import { callMarketplaceTool as send2 } from "./send";\n${http()}` }, "in another way than by calling it"],
    ["the sender exported in a list", { [HTTP]: `${http()}export { callMarketplaceTool };\n` }, "in another way than by calling it"],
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

  it("a type of the sender, or its declaration as a constant, is no use of it", async () => {
    const text = http().replace("async function callMarketplaceTool<T>(key: string, args: unknown): Promise<T> { return send(key, args); }",
      "const callMarketplaceTool = async <T,>(key: string, args: unknown): Promise<T> => send(key, args);");
    expect(text).toContain("const callMarketplaceTool");
    expect(await run({ files: { [HTTP]: `${text}type Answer = ReturnType<typeof callMarketplaceTool>;\n` } })).toMatchObject({ ok: true, findings: [] });
  });

  it("the sender may stand in a file of its own; its calls are read where they are", async () => {
    const text = `import { callMarketplaceTool } from "./send";\n${http('  other: (input) => callMarketplaceTool("price_set", input),').replace(/^async function .*$/m, "")}`;
    expect(text).not.toContain("function callMarketplaceTool");
    expect(await run({ files: { [HTTP]: text } })).toMatchObject({ ok: false, findings: ["+ service price_set"] });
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
