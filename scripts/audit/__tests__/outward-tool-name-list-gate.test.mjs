// Tests for the check that core holds no list of tool names that decides whether a call
// writes to an outside system (cinatra#6473). Every reading runs over a made-up tree in a
// temporary directory with made-up tool names; one test runs the check over the real
// tree, and one suite runs the base guard in a git fixture. The check is loaded inside
// each test, so this file loads on a tree from before the check.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

// Before the check exists, each test fails because its module is missing:
// red-first-expect: Cannot find module '/scripts/audit/outward-tool-name-list-gate.mjs'
const load = () => import("../outward-tool-name-list-gate.mjs");
const RECORDED = "scripts/audit/outward-tool-name-list-gate.recorded.json";
const GATE = "scripts/audit/outward-tool-name-list-gate.mjs";
const EMPTY = { lists: [] };
const ISSUE = "cinatra#6471";

const roots = [];
const fixtures = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  while (fixtures.length) fixtures.pop().cleanup();
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "outward-tool-name-list-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

async function check(code, recorded = EMPTY) {
  const g = await load();
  return g.runCheck({ repoRoot: tree({ [RECORDED]: recorded, ...code }), env: envWithoutBase() });
}
const text = (r) => r.lines.join("\n");

const BOUNDARY = "src/lib/authz/made-up-boundary.ts";
const SERVER = "packages/mcp-server/src/made-up-server.ts";
const AGENTS = "packages/agents/src/made-up-step.ts";

describe("a list of tool names that decides a write", () => {
  it("RED: a made-up source file whose list of tool names decides a write, beside the marking, fails", async () => {
    const r = await check({
      [BOUNDARY]:
        `const MADE_UP_SEND_TOOL_NAMES: ReadonlySet<string> = new Set([\n  "madeup_post_send",\n  "madeup_letter_publish",\n]);\n` +
        `export function needsHold(name: string, declaresOutward = false): boolean {\n` +
        `  if (!MADE_UP_SEND_TOOL_NAMES.has(name) && declaresOutward !== true) return false;\n  return true;\n}\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${BOUNDARY} :: MADE_UP_SEND_TOOL_NAMES (consulted at ${BOUNDARY}:6 (needsHold, shape a))`);
  });

  it("RED: a list that gives readOnlyHint its value fails (shape b)", async () => {
    const r = await check({
      [SERVER]:
        `const WRITERS = ["madeup_row_insert", "madeup_row_delete"] as const;\n` +
        `export const annotate = (name: string) => ({ title: name, readOnlyHint: !WRITERS.includes(name as never) });\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${SERVER} :: WRITERS`);
    expect(text(r)).toContain("shape b");
  });

  it("RED: a list passed as the marking argument of the hold function fails (shape b)", async () => {
    const r = await check({
      [BOUNDARY]:
        `import { needsRecordedDecision } from "./mcp-boundary";\n` +
        `const OUT = new Set(["madeup_card_send"]);\n` +
        `export const held = (name: string, ctx: unknown) => needsRecordedDecision(name, ctx as never, OUT.has(name));\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${BOUNDARY} :: OUT`);
  });

  it("RED: a list in the condition of a branch that answers with the hold reason fails (shape c)", async () => {
    const r = await check({
      [BOUNDARY]:
        `import { RECORDED_DECISION_REQUIRED_REASON } from "./mcp-boundary";\n` +
        `const SENDERS = new Set(["madeup_note_send"]);\n` +
        `export function decide(name: string) {\n  if (SENDERS.has(name)) {\n    return { allowed: false, reason: RECORDED_DECISION_REQUIRED_REASON };\n  }\n  return { allowed: true };\n}\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${BOUNDARY} :: SENDERS`);
    expect(text(r)).toContain("shape c");
  });

  it("RED: a list written in place, an object table and a list imported from another file are read", async () => {
    const r = await check({
      "src/lib/authz/made-up-names.ts": `export const MADE_UP_OUT = new Set(["madeup_blast_send"]);\n`,
      [AGENTS]:
        `import { MADE_UP_OUT } from "@/lib/authz/made-up-names";\n` +
        `const TABLE = { madeup_page_publish: true };\n` +
        `export const a = (n: string, outward: unknown) => ["madeup_ping_send"].includes(n) || outward !== undefined;\n` +
        `export const b = (n: string, t: { readOnlyHint?: boolean }) => n in TABLE || t.readOnlyHint !== true;\n` +
        `export const c = (n: string, declaresOutward: boolean) => MADE_UP_OUT.has(n) || declaresOutward;\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${AGENTS} :: <in place in a>`);
    expect(text(r)).toContain(`${AGENTS} :: TABLE`);
    expect(text(r)).toContain("src/lib/authz/made-up-names.ts :: MADE_UP_OUT");
  });

  it("RED: one hop through a const and through a same-file function is read", async () => {
    const r = await check({
      [SERVER]:
        `const NAMES = new Set(["madeup_mail_send"]);\n` +
        `const isListed = (n: string) => NAMES.has(n);\n` +
        `export function viaConst(n: string, cfg: { outward?: unknown }) {\n  const listed = NAMES.has(n);\n  return listed || cfg.outward !== undefined;\n}\n` +
        `export function viaFunction(n: string, declaredOutward: unknown) {\n  return isListed(n) || declaredOutward !== null;\n}\n`,
    });
    expect(r.ok).toBe(false);
    const line = r.lines.find((l) => l.includes(`${SERVER} :: NAMES`));
    expect(line).toContain("viaConst");
    expect(line).toContain("viaFunction");
  });
});

describe("after the first review", () => {
  it("RED: a list exported by `export { X }` or `export { X as Y }` and imported relatively is read", async () => {
    const r = await check({
      "packages/agents/src/made-up-writers.ts":
        `const WRITERS = new Set(["madeup_card_write"]);\nconst OTHERS = ["madeup_sheet_write"];\nexport { WRITERS, OTHERS as MORE_WRITERS };\n`,
      [AGENTS]:
        `import { WRITERS, MORE_WRITERS } from "./made-up-writers";\n` +
        `export const a = (name: string, t: { readOnlyHint?: boolean }) => WRITERS.has(name) || t.readOnlyHint !== true;\n` +
        `export const b = (name: string, t: { readOnlyHint?: boolean }) => MORE_WRITERS.includes(name) || t.readOnlyHint !== true;\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("packages/agents/src/made-up-writers.ts :: WRITERS");
    expect(text(r)).toContain("packages/agents/src/made-up-writers.ts :: OTHERS");
  });

  it("RED: two lookups of a recorded list on one line count as two consults", async () => {
    const r = await check(
      {
        [BOUNDARY]:
          `const SEND = new Set(["madeup_x_send"]);\n` +
          `export const w = (n: string, alias: string, readOnlyHint: boolean) => SEND.has(n) || SEND.has(alias) || !readOnlyHint;\n`,
      },
      { lists: [{ file: BOUNDARY, name: "SEND", consults: 1, issue: ISSUE }] },
    );
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("(widened: consults 1 -> 2;");
  });

  it("RED: a branch that returns a marking in shorthand holds the call (shape c)", async () => {
    const r = await check({
      [SERVER]:
        `const WRITERS = new Set(["madeup_row_write"]);\n` +
        `export function annotate(name: string) {\n  const readOnlyHint = false;\n  if (WRITERS.has(name)) return { readOnlyHint };\n  return {};\n}\n`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${SERVER} :: WRITERS`);
    expect(text(r)).toContain("shape c");
  });

  it("an array of tuples is not a name list (tuple entries count only inside a Map)", async () => {
    const r = await check({
      [SERVER]:
        `const PAIRS: Array<[string, boolean]> = [["madeup_a", true], ["madeup_b", false]];\n` +
        `export const w = (pair: [string, boolean], readOnlyHint: boolean) => PAIRS.includes(pair) || readOnlyHint;\n`,
    });
    expect(r.ok, text(r)).toBe(true);
    const m = await check({
      [SERVER]:
        `const TABLE = new Map([["madeup_a_send", true]]);\n` +
        `export const w = (n: string, readOnlyHint: boolean) => TABLE.has(n) || !readOnlyHint;\n`,
    });
    expect(m.ok).toBe(false);
    expect(text(m)).toContain(`${SERVER} :: TABLE`);
  });
});

describe("what passes", () => {
  it("a made-up source file that decides by the marking passes", async () => {
    const r = await check({
      [BOUNDARY]:
        `export function isWrite(annotations: { readOnlyHint?: boolean } | undefined): boolean {\n` +
        `  return annotations?.readOnlyHint !== true;\n}\n`,
    });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a list of tool names that decides something else (which tools a listing hides) passes", async () => {
    const r = await check({
      [SERVER]:
        `const HIDDEN_TOOL_NAMES = new Set(["madeup_internal_probe"]);\n` +
        `export const visible = (names: string[]) => names.filter((n) => !HIDDEN_TOOL_NAMES.has(n));\n`,
    });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a list of tools refused on a run frame whatever a person decides, consulted beside the hold function, is a different rule and passes", async () => {
    const r = await check({
      [BOUNDARY]:
        `import { needsRecordedDecision } from "./mcp-boundary";\n` +
        `const NEVER_ADMITTED_ON_RUN_FRAME: ReadonlySet<string> = new Set(["madeup_gate_answer"]);\n` +
        `export function enforce(req: { owner?: string; primitiveName: string; ctx: unknown; declaresOutward?: boolean }) {\n` +
        `  if (req.owner === undefined || NEVER_ADMITTED_ON_RUN_FRAME.has(req.primitiveName) ||\n` +
        `      !needsRecordedDecision(req.primitiveName, req.ctx as never, req.declaresOutward === true)) {\n` +
        `    return refuse(req);\n  }\n  return admit(req);\n}\n` +
        `declare function refuse(r: unknown): unknown;\ndeclare function admit(r: unknown): unknown;\n`,
    });
    expect(r.ok, text(r)).toBe(true);
  });

  it("files outside the three folders, and tests inside them, are not read in this stage", async () => {
    const body =
      `const SEND = new Set(["madeup_x_send"]);\nexport const w = (n: string, declaresOutward: boolean) => SEND.has(n) || declaresOutward;\n`;
    const r = await check({
      "src/app/api/made-up/route.ts": body,
      "src/lib/authz/__tests__/made-up.test.ts": body,
      "packages/agents/src/made-up.d.ts": `export declare const x: string;\n`,
    });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("the recorded list", () => {
  const listed = `const SEND = new Set(["madeup_x_send"]);\nexport const w = (n: string, declaresOutward: boolean) => SEND.has(n) || declaresOutward;\n`;
  const entry = (consults = 1) => ({ file: BOUNDARY, name: "SEND", consults, issue: ISSUE });

  it("a recorded list passes; a further consult fails as widened", async () => {
    expect((await check({ [BOUNDARY]: listed }, { lists: [entry()] })).ok).toBe(true);
    const r = await check(
      { [BOUNDARY]: listed + `export const v = (n: string, outward: unknown) => SEND.has(n) && outward !== "none";\n` },
      { lists: [entry()] },
    );
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("(widened: consults 1 -> 2;");
  });

  it("a recorded list that is gone, or consulted less, fails until its entry is removed or lowered", async () => {
    const gone = await check({ [BOUNDARY]: `export const w = (a: { readOnlyHint?: boolean }) => a.readOnlyHint !== true;\n` }, { lists: [entry()] });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`- ${BOUNDARY} :: SEND (no longer consulted)`);
    const less = await check({ [BOUNDARY]: listed }, { lists: [entry(2)] });
    expect(less.ok).toBe(false);
    expect(text(less)).toContain("(consults 2 -> 1)");
  });

  it("an entry without an issue, or out of order, is not well formed", async () => {
    const r = await check({}, { lists: [{ file: BOUNDARY, name: "SEND", consults: 1 }] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("names no issue");
    const o = await check({}, { lists: [{ ...entry(), name: "Z" }, { ...entry(), name: "A" }] });
    expect(text(o)).toContain("not sorted");
  });
});

describe("against the base branch", () => {
  const code = `const SEND = new Set(["madeup_x_send"]);\nexport const w = (n: string, declaresOutward: boolean) => SEND.has(n) || declaresOutward;\n`;
  const rec = { lists: [{ file: BOUNDARY, name: "SEND", consults: 1, issue: ISSUE }] };

  it("RED: a new entry that the base list does not hold fails", async () => {
    const g = await load();
    const f = makeFloorRepo({ base: { [GATE]: "// the check\n", [RECORDED]: EMPTY }, head: { [RECORDED]: rec, [BOUNDARY]: code } });
    fixtures.push(f);
    const r = g.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${BOUNDARY} :: SEND (new)`);
  });

  it("the change that introduces the check may record what stands", async () => {
    const g = await load();
    const f = makeFloorRepo({ base: { "README.md": "base\n", [BOUNDARY]: code }, head: { [RECORDED]: rec } });
    fixtures.push(f);
    const r = g.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    expect(r.ok, text(r)).toBe(true);
  });

  it("recordedGrowth: a new entry or more consults is growth; fewer is not", async () => {
    const { recordedGrowth } = await load();
    expect(recordedGrowth(EMPTY, rec)).toEqual([`${BOUNDARY} :: SEND (new)`]);
    expect(recordedGrowth(rec, { lists: [{ ...rec.lists[0], consults: 2 }] })).toEqual([`${BOUNDARY} :: SEND (widened: consults 1 -> 2)`]);
    expect(recordedGrowth({ lists: [{ ...rec.lists[0], consults: 2 }] }, rec)).toEqual([]);
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed, and finds exactly the recorded lists",
    async () => {
      const g = await load();
      const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
      expect(r.ok, text(r)).toBe(true);
      expect(r.counts.filesRead).toBeGreaterThan(0);
      const recorded = JSON.parse(readFileSync(join(g.REPO_ROOT, RECORDED), "utf8"));
      expect(r.found.lists.map(g.listKey)).toEqual(recorded.lists.map(g.listKey));
    },
    120_000,
  );
});
