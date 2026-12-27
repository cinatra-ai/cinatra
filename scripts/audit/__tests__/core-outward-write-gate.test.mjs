// Tests for the check that core puts nothing into an outside system itself
// (cinatra#7962, first stage). Every fixture case reads a made-up core tree with
// each watched name in the file the check looks for it. One test runs the check
// over the real tree (the test of record: this file runs in the root suite).
// red-first-expect: [core-outward-write]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const gate = await import("../core-outward-write-gate.mjs").catch(() => null);
beforeEach(() => expect(gate, "[core-outward-write] no check holds that core writes nothing outside itself").not.toBeNull());

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function coreFiles(extra = {}, list = {}) {
  const files = {};
  for (const [name, rel] of Object.entries({ ...gate.WRITERS, ...gate.CONTRACTS })) files[rel] = `${files[rel] ?? ""}export const ${name} = 1;\n`;
  return { ...files, [gate.LIST_REL]: JSON.stringify({ allowed: [], recorded: [], ...list }), ...extra };
}

function check(extra, list) {
  const at = mkdtempSync(join(tmpdir(), "core-outward-write-"));
  roots.push(at);
  for (const [rel, text] of Object.entries(coreFiles(extra, list))) {
    mkdirSync(dirname(join(at, rel)), { recursive: true });
    writeFileSync(join(at, rel), text);
  }
  for (const args of [["init", "-q"], ["add", "-A"]]) execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: at, stdio: "ignore" });
  return gate.runCheck({ repoRoot: at, env: envWithoutBase() });
}
const text = (r) => r.lines.join("\n");
const FILE = "src/lib/example.ts";
const imports = (source) => gate.watchedImports(FILE, source);
const HELPER = `import { sendPlatformEmail } from "@/lib/email-system";\nexport const tell = () => sendPlatformEmail({});\n`;
const KEY = `${FILE} sendPlatformEmail`;
const ALLOWED = { file: FILE, imports: ["sendPlatformEmail"], kind: "account mail", reason: "The mail of an account." };
const RECORDED = { file: FILE, imports: ["sendPlatformEmail"], issue: "cinatra#1" };

it("1 a file imports a writer by value, also under another name, or passes it on", () => {
  const r = check({ [FILE]: HELPER });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${KEY}`);
  for (const name of Object.keys(gate.WRITERS)) expect(imports(`import { ${name} as other } from "./x";`)).toEqual([name]);
  expect(imports(`export { sendPlatformEmail as mail } from "@/lib/email-system";`)).toEqual(["sendPlatformEmail"]);
}, 120_000);

it("2 a file takes the module of a writer as a whole", () => {
  for (const source of [
    `export const f = async () => { const { deliverOutbound } = await import("@cinatra-ai/webhooks/outbound"); await deliverOutbound({}); };`,
    `export const f = () => import("@cinatra-ai/webhooks").then(({ deliverOutbound: send }) => send({}));`,
    `import * as hooks from "@cinatra-ai/webhooks";\nexport const f = () => hooks["deliverOutbound"]({});`,
    `export * from "./outbound";`,
  ]) expect(imports(source), source).toEqual(["deliverOutbound"]);
  expect(imports(`import * as hooks from "@cinatra-ai/webhooks";\nexport const f = hooks.verifyInbound;`)).toEqual([]);
});

it("3 a file imports a contract, as a type or a value", () => {
  const r = check({ [FILE]: `import type { PmWorkStore } from "@cinatra-ai/sdk-extensions";\nexport type S = PmWorkStore;\n` });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${FILE} PmWorkStore`);
  for (const name of Object.keys(gate.CONTRACTS)) {
    expect(imports(`import { ${name} } from "./x";`)).toEqual([name]);
    expect(imports(`import type { ${name} } from "./x";`)).toEqual([name]);
  }
}, 120_000);

it("4 a type-only use of a writer, a function of the file's own under its name, and a test pass", () => {
  const r = check({
    "src/lib/a.ts": `import type { sendPlatformEmail } from "@/lib/email-system";\nexport type A = typeof sendPlatformEmail;\n`,
    "src/lib/b.ts": `export type { sendPlatformEmail as Mail } from "@/lib/email-system";\n`,
    "src/lib/c.ts": `export type C = typeof import("@/lib/email-system").sendPlatformEmail;\n`,
    "src/lib/d.ts": `function sendPlatformEmail() {}\nexport const d = () => sendPlatformEmail();\n`,
    "src/lib/__tests__/example.test.ts": HELPER,
  });
  expect(r.ok, text(r)).toBe(true);
}, 120_000);

it("5 a listed import passes; one that is gone, and an entry without its issue or reason, fail", () => {
  for (const list of [{ allowed: [ALLOWED] }, { recorded: [RECORDED] }]) {
    const listed = check({ [FILE]: HELPER }, list);
    expect(listed.ok, text(listed)).toBe(true);
    const gone = check({}, list);
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`- ${KEY}`);
  }
  for (const list of [{ allowed: [{ ...ALLOWED, reason: "" }] }, { allowed: [{ ...ALLOWED, kind: "other" }] }, { recorded: [{ ...RECORDED, issue: undefined }] }, { allowed: [ALLOWED], recorded: [RECORDED] }]) {
    const r = check({ [FILE]: HELPER }, list);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("is not well formed");
  }
}, 120_000);

it("6 against the base branch a new recorded import fails, a removed one passes", () => {
  const run = (baseList, headList, extra) => {
    const f = makeFloorRepo({ base: { ...coreFiles({}, baseList), [gate.GATE_REL]: "// the check\n" }, head: coreFiles(extra, headList) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  const grown = run({}, { recorded: [RECORDED] }, { [FILE]: HELPER });
  expect(grown.ok, text(grown)).toBe(false);
  expect(gate.recordedGrowth({ recorded: [] }, { recorded: [RECORDED] })).toEqual([KEY]);
  const removed = run({ recorded: [RECORDED] }, {}, {});
  expect(removed.ok, text(removed)).toBe(true);
}, 120_000);

it("7 a watched name that is no longer in its file fails", () => {
  const r = check({ "packages/webhooks/src/outbound.ts": "export const x = 1;\n" });
  expect(r.ok).toBe(false);
  expect(text(r)).toContain("no longer declares `deliverOutbound`");
}, 120_000);

it("8 the check passes over core (the test of record)", () => {
  const r = gate.runCheck({ repoRoot: gate.REPO_ROOT, env: process.env });
  expect(r.ok, text(r)).toBe(true);
  expect(gate.scan().filesRead).toBeGreaterThan(1000);
}, 300_000);
