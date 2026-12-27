// Tests for the check that core puts nothing into an outside system itself
// (cinatra#7962, first stage). Every fixture case reads a made-up core tree:
// the writers and the contracts in the files the check looks for them, and
// made-up jobs, server actions and helpers. One test runs the check over the
// real tree (the test of record: this file runs in the root suite).
// red-first-expect: [core-outward-write]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const gate = await import("../core-outward-write-gate.mjs").catch(() => null);
beforeEach(() => expect(gate, "[core-outward-write] no check holds that core writes nothing outside itself").not.toBeNull());

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "ignore" });

/** The made-up core: each writer and each contract in the file the check reads it from. */
function coreFiles(extra = {}, list = {}) {
  const files = {};
  const put = (rel, text) => { files[rel] = (files[rel] ?? "") + text; };
  for (const [fn, rel] of Object.entries(gate.WRITERS)) put(rel, `export async function ${fn}(input: unknown): Promise<unknown> { return input; }\n`);
  for (const c of gate.CONTRACTS) put(c.file, `export interface ${c.type} { ${c.writes.map((w) => `${w}(input: unknown): Promise<unknown>;`).join(" ")} readList(): Promise<unknown>; }\n`);
  return { ...files, [gate.LIST_REL]: { roads: [], recorded: [], ...list }, ...extra };
}

function makeRoot(files) {
  const at = mkdtempSync(join(tmpdir(), "core-outward-write-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(files)) writeFile(join(at, rel), value);
  git(at, "init", "-q");
  git(at, "add", "-A");
  return at;
}

const check = (extra, list) => gate.runCheck({ repoRoot: makeRoot(coreFiles(extra, list)), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");
const found = (r) => r.lines.filter((l) => l.startsWith("  + ")).map((l) => l.slice(4).replace(/ \(line [\d, ]+\)$/, ""));

const FILE = "src/lib/example.ts";
const HELPER = `import { invokeConnectorInstanceTool } from "@/lib/connector-instance-invoker";
export async function putPost(post: unknown) { return invokeConnectorInstanceTool(post); }`;
const PUT_POST = { file: FILE, unit: "putPost", write: "invokeConnectorInstanceTool" };
const KEY = `${FILE} putPost invokeConnectorInstanceTool`;

describe("a write that core starts fails", () => {
  it.each([
    ["1 a helper calls a writer", HELPER, "putPost invokeConnectorInstanceTool"],
    ["2 a background job calls a writer", `import { deliverOutbound } from "@cinatra-ai/webhooks";
export const JOBS = { [NAMES.EXAMPLE]: { async handle(job: unknown) { await deliverOutbound(job); } } };`, "JOBS.[NAMES.EXAMPLE].handle deliverOutbound"],
    ["3 a server action calls a writer under an import's other name", `"use server";
import { sendPlatformEmail as mail } from "@/lib/email-system";
export async function tellTeam() { await mail({}); }`, "tellTeam sendPlatformEmail"],
    ["4 a writer from a dynamic import", `export async function later() {
  const { syncRunTriggerPmTask } = await import("@/lib/pm-integration-providers");
  await syncRunTriggerPmTask({});
}`, "later syncRunTriggerPmTask"],
    ["5 a writer from a dynamic import, in then, under another name", `export function later() {
  return import("@/lib/pm-integration-providers").then(({ deleteRunTriggerPmTask: remove }) => remove({}));
}`, "later deleteRunTriggerPmTask"],
    ["6 a writer handed on as a value", `import { invokeConnectorInstanceTool } from "@/lib/connector-instance-invoker";
export function deps() { return { invokeConnectorInstanceTool }; }`, "deps invokeConnectorInstanceTool"],
    ["7 a writer as a member of its module", `import * as mail from "@/lib/email-system";
export async function tellTeam() { await mail.sendEmailThroughSystem({}); }`, "tellTeam sendEmailThroughSystem"],
    ["8 a contract's writing member on the client a function hands out", `import { lookupPmWorkStore } from "@/lib/providers";
export async function plan() { const found = lookupPmWorkStore("x"); return found!.store.createWorkItem({}); }`, "plan .createWorkItem"],
    ["9 a contract's writing member, the contract named by its type", `import type { CrmConnector } from "@cinatra-ai/sdk-extensions";
export const save = async (crm: CrmConnector) => crm.updateContact({});`, "save .updateContact"],
    ["10 a contract's writing member, the contract named by its capability id", `export async function tell(ctx: any) { const [p] = ctx.resolve("email-send"); await p.impl["send"]({}); }`, "tell .send"],
    ["11 a contract's writing member taken out of its client", `import { requireSocialMediaSystem } from "@/lib/providers";
export async function post() { const { publishPost } = requireSocialMediaSystem(); await publishPost({}); }`, "post .publishPost"],
  ])("%s", (_row, source, expected) => {
    const r = check({ [FILE]: source });
    expect(r.ok, text(r)).toBe(false);
    expect(found(r)).toEqual([`${FILE} ${expected}`]);
  }, 120_000);

  it("28 a writer exported under another name", () => {
    const r = check({ [FILE]: `export { sendPlatformEmail as mail } from "@/lib/email-system";` });
    expect(r.ok, text(r)).toBe(false);
    expect(found(r)).toEqual([`${FILE} (module) sendPlatformEmail`]);
  }, 120_000);

  it("12 every writer and every writing member of a contract is read", () => {
    expect(Object.keys(gate.WRITERS).sort()).toEqual(["callConnectorInstanceMcpTool", "deleteRunTriggerPmTask", "deliverOutbound", "invokeConnectorInstanceTool", "pushSkillStoreToGitHub", "sendEmailThroughSystem", "sendPlatformEmail", "syncRunTriggerPmTask"]);
    expect(gate.CONTRACTS.map((c) => `${c.type} ${c.writes.length}`)).toEqual(["EmailConnector 1", "EmailSystemProvider 1", "HostWordPressContentService 5", "HostLinkedInConnectionService 1", "SocialMediaSystemProvider 1", "CrmConnector 7", "PmConnector 2", "PmWorkStore 4", "RepositoryClient 4"]);
    for (const fn of Object.keys(gate.WRITERS)) {
      expect(gate.readFile(FILE, `import { ${fn} } from "x";\nexport function f() { return ${fn}({}); }`).map((u) => u.write), `[core-outward-write] ${fn}`).toEqual([fn]);
    }
    for (const c of gate.CONTRACTS) for (const w of c.writes) for (const naming of [c.type, ...c.names, JSON.stringify(c.id)]) {
      expect(gate.readFile(FILE, `export function f(client: any) { use(${naming}); return client.${w}({}); }`).map((u) => u.write), `[core-outward-write] ${naming} ${w}`).toEqual([`.${w}`]);
    }
  });
});

describe("work that is fine passes", () => {
  it.each([
    ["13 a reading member of a contract", { [FILE]: `import { lookupPmWorkStore } from "@/lib/providers";\nexport const read = () => lookupPmWorkStore("x")!.store.readList();` }],
    ["14 a member of the same name in a file that names another contract only", { [FILE]: `import type { PmWorkStore } from "@cinatra-ai/sdk-extensions";\nexport const answer = (_: PmWorkStore, reply: any) => reply.send("ok");` }],
    ["15 a writer as a type only", { [FILE]: `import type { invokeConnectorInstanceTool } from "@/lib/connector-instance-invoker";\nexport type Invoke = typeof invokeConnectorInstanceTool;` }],
    ["16 a writer exported on", { [FILE]: `export { sendPlatformEmail } from "@/lib/email-system";` }],
    ["17 a function of the file's own under a writer's name", { [FILE]: `function deliverOutbound(x: unknown) { return x; }\nexport const f = () => deliverOutbound(1);` }],
    ["18 a test", { "src/lib/__tests__/example.test.ts": HELPER }],
  ])("%s", (_row, files) => {
    const r = check(files);
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("19 a writer that uses another writer: its callers are judged", () => {
    const rel = "src/lib/email-system.ts";
    const own = "export async function sendEmailThroughSystem(i: unknown) { return i; }\nexport async function sendPlatformEmail(i: unknown) { return sendEmailThroughSystem(i); }\n";
    expect(gate.readFile(rel, own)).toEqual([]);
    expect(gate.readFile(rel, `${own}export async function tellTeam() { return sendPlatformEmail({}); }`).map((u) => u.unit)).toEqual(["tellTeam"]);
  });
});

describe("the lists", () => {
  const road = { ...PUT_POST, kind: "agent call", reason: "Carries the call of a step." };
  const recorded = { ...PUT_POST, issue: "cinatra#1" };

  it("20 a listed road and a recorded place pass", () => {
    for (const list of [{ roads: [road] }, { recorded: [recorded] }]) {
      const r = check({ [FILE]: HELPER }, list);
      expect(r.ok, text(r)).toBe(true);
    }
  }, 120_000);

  it("21 a further use in a listed function fails", () => {
    const twice = HELPER.replace("return", "await invokeConnectorInstanceTool(1); return");
    for (const list of [{ roads: [road] }, { recorded: [recorded] }]) {
      const r = check({ [FILE]: twice }, list);
      expect(r.ok).toBe(false);
      expect(found(r)).toEqual([`${KEY}: 2 uses, listed 1`]);
    }
  }, 120_000);

  it("22 an entry whose use is gone fails", () => {
    for (const list of [{ roads: [road] }, { recorded: [recorded] }]) {
      const r = check({}, list);
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`- ${KEY}: 0 uses, listed 1`);
    }
  }, 120_000);

  it("23 an entry without its issue, kind or reason fails, and one listed twice", () => {
    const problems = gate.listProblems({ roads: [{ ...PUT_POST, kind: "other" }], recorded: [PUT_POST] }).join("\n");
    expect(problems).toContain("roads[0] names no kind of road");
    expect(problems).toContain("roads[0] gives no reason");
    expect(problems).toContain("recorded[0] names no issue");
    expect(problems).toContain("a second time");
    expect(check({ [FILE]: HELPER }, { recorded: [PUT_POST] }).ok).toBe(false);
  }, 120_000);

  it("24 against the base branch a new recorded place fails, a removed one passes", () => {
    const run = (baseList, headList, extra) => {
      const f = makeFloorRepo({ base: { ...coreFiles({}, baseList), [gate.GATE_REL]: "// the check\n" }, head: coreFiles(extra, headList) });
      roots.push(f.root);
      return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run({}, { recorded: [recorded] }, { [FILE]: HELPER });
    expect(grown.ok, text(grown)).toBe(false);
    expect(text(grown)).toContain(`${KEY} (0 -> 1)`);
    const same = run({ recorded: [recorded] }, { recorded: [recorded] }, { [FILE]: HELPER });
    expect(same.ok, text(same)).toBe(true);
    const removed = run({ recorded: [recorded] }, {}, {});
    expect(removed.ok, text(removed)).toBe(true);
    expect(gate.recordedGrowth({ recorded: [recorded] }, { recorded: [{ ...recorded, count: 2 }] })).toEqual([`${KEY} (1 -> 2)`]);
  }, 120_000);
});

describe("the check fails closed", () => {
  it("25 a writer that is no longer in its file fails", () => {
    const r = check({ "packages/webhooks/src/outbound.ts": "export const x = 1;\n" });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("no longer declares `deliverOutbound`");
  }, 120_000);

  it("26 a contract that no longer has a writing member fails", () => {
    const rel = "packages/sdk-extensions/src/pm-work-store-contract.ts";
    const r = check({ [rel]: coreFiles()[rel].replace("closeWorkItem", "endWorkItem") });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("`PmWorkStore` no longer has `closeWorkItem`");
  }, 120_000);
});

describe("the real tree", () => {
  it("27 the check passes over core (the test of record)", () => {
    const r = gate.runCheck({ repoRoot: gate.REPO_ROOT, env: process.env });
    expect(r.ok, text(r)).toBe(true);
    expect(gate.scan().filesRead).toBeGreaterThan(1000);
  }, 300_000);
});
