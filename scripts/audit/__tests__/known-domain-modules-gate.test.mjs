// known-domain-modules-gate tests (cinatra#5060).
//
// The list of known domain modules only shrinks: a listed path above its
// ceiling fails, a listed path that is gone fails, a malformed entry fails.
// The list is also compared with the base branch (the floor base guard): no
// ceiling rises, no path is added, and an entry leaves only when its path is
// gone. The last block is the test of record over the real tree; this file runs in
// the root suite (scripts/audit/__tests__/**), so the list is held there.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  LIST_REL,
  REPO_ROOT,
  checkKnownDomainModules,
  countLines,
  GATE_REL,
  linesOfPath,
  listFormProblems,
  main,
  runGate,
} from "../known-domain-modules-gate.mjs";
import { PULL_REQUEST_RUN, makeFloorRepo } from "./floor-base-fixture.mjs";

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function makeTree(files) {
  const root = mkdtempSync(join(tmpdir(), "known-domain-modules-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const listOf = (...modules) => ({ note: "fixture", modules });

describe("line count", () => {
  it("counts newlines, plus a last line without one", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n\n")).toBe(3);
  });

  it("a folder counts every file below it, node_modules excluded", () => {
    const root = makeTree({
      "src/lib/widget/a.ts": "1\n2\n",
      "src/lib/widget/deep/b.ts": "1\n2\n3\n",
      "src/lib/widget/node_modules/x/index.js": "1\n2\n3\n4\n",
    });
    expect(linesOfPath(join(root, "src/lib/widget"))).toBe(5);
  });
});

describe("the check", () => {
  const root = makeTree({
    "src/lib/widget-store.ts": "export const a = 1;\nexport const b = 2;\n",
    "src/lib/widget/a.ts": "1\n2\n",
  });

  it("a listed file and folder at or below their ceilings pass", () => {
    const { problems, checked } = checkKnownDomainModules(
      root,
      listOf(
        { path: "src/lib/widget-store.ts", ceiling: 2, issue: "cinatra#1" },
        { path: "src/lib/widget", ceiling: 9, issue: "cinatra#2" },
      ),
    );
    expect(problems).toEqual([]);
    expect(checked).toEqual([
      { path: "src/lib/widget-store.ts", lines: 2, ceiling: 2 },
      { path: "src/lib/widget", lines: 2, ceiling: 9 },
    ]);
  });

  it("a listed file over its ceiling fails, naming the path and the issue", () => {
    const { problems } = checkKnownDomainModules(
      root,
      listOf({ path: "src/lib/widget-store.ts", ceiling: 1, issue: "cinatra#7" }),
    );
    expect(problems).toEqual([
      "src/lib/widget-store.ts has 2 lines, above its ceiling of 1: a known domain module only shrinks until cinatra#7 removes it",
    ]);
  });

  it("a listed folder over its ceiling fails", () => {
    const { problems } = checkKnownDomainModules(root, listOf({ path: "src/lib/widget", ceiling: 1, issue: "cinatra#7" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^src\/lib\/widget has 2 lines, above its ceiling of 1/);
  });

  it("a listed path that no longer exists fails (the list only shrinks)", () => {
    const { problems } = checkKnownDomainModules(root, listOf({ path: "src/lib/gone.ts", ceiling: 3, issue: "cinatra#8" }));
    expect(problems).toEqual(["src/lib/gone.ts no longer exists: remove its entry (cinatra#8); the list only shrinks"]);
  });

  it("a malformed list or entry fails before any path is read", () => {
    expect(listFormProblems({})).toHaveLength(1);
    const problems = listFormProblems(
      listOf(
        { path: "/abs/path.ts", ceiling: 1, issue: "cinatra#1" },
        { path: "src/../x.ts", ceiling: 1, issue: "cinatra#1" },
        { path: "src/a.ts", ceiling: -1, issue: "cinatra#1" },
        { path: "src/b.ts", ceiling: 1.5, issue: "cinatra#1" },
        { path: "src/c.ts", ceiling: 1, issue: "#12" },
        { path: "src/d.ts", ceiling: 1, issue: "cinatra#2" },
        { path: "src/d.ts", ceiling: 1, issue: "cinatra#2" },
      ),
    );
    expect(problems).toEqual([
      'modules[0]: path "/abs/path.ts" is not a plain repo-relative path',
      'modules[1]: path "src/../x.ts" is not a plain repo-relative path',
      "modules[2]: ceiling -1 is not a non-negative integer",
      "modules[3]: ceiling 1.5 is not a non-negative integer",
      'modules[4]: issue "#12" is not cinatra#<number>',
      "modules[6]: path src/d.ts is listed twice",
    ]);
  });

  it("the command fails on a grown module and passes on the list as written", () => {
    const tree = makeTree({
      "src/lib/widget-store.ts": "1\n2\n",
      [LIST_REL]: JSON.stringify(listOf({ path: "src/lib/widget-store.ts", ceiling: 2, issue: "cinatra#1" })),
    });
    expect(main(tree, {})).toBe(0);
    writeFileSync(join(tree, "src/lib/widget-store.ts"), "1\n2\n3\n");
    expect(main(tree, {})).toBe(1);
  });
});

describe("the list compared with the base branch", () => {
  const BASE_ENV = { ...PULL_REQUEST_RUN, VENDOR_TOKEN_BASE: "origin/main" };
  const SRC = "1\n2\n3\n";
  const entry = (path, ceiling, issue = "cinatra#1") => ({ path, ceiling, issue });
  const asList = (...modules) => JSON.stringify(listOf(...modules), null, 2) + "\n";
  const baseList = asList(entry("src/lib/a.ts", 3), entry("src/lib/b.ts", 3));
  const trees = { "src/lib/a.ts": SRC, "src/lib/b.ts": SRC };
  const cleanups = [];
  afterAll(() => cleanups.forEach((c) => c()));
  const run = ({ base, head, env = BASE_ENV, change }) => {
    const r = makeFloorRepo({ base, head });
    cleanups.push(r.cleanup);
    if (change) change(r.root);
    return runGate({ root: r.root, env });
  };
  const text = (r) => r.lines.join("\n");

  it("a list that did not change passes and says it was compared", () => {
    const r = run({ base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" }, head: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/does not grow against the base "origin\/main"/);
  });

  it("a raised ceiling fails (a line added to a listed module with its ceiling raised by one)", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: { "src/lib/a.ts": SRC + "4\n", [LIST_REL]: asList(entry("src/lib/a.ts", 4), entry("src/lib/b.ts", 3)) },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toMatch(/GREW[\s\S]*src\/lib\/a\.ts: ceiling 3 -> 4/);
  });

  it("an added path fails", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: {
        "src/lib/c.ts": "1\n",
        [LIST_REL]: asList(entry("src/lib/a.ts", 3), entry("src/lib/b.ts", 3), entry("src/lib/c.ts", 1)),
      },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toMatch(/GREW[\s\S]*src\/lib\/c\.ts: a path added to the list/);
  });

  it("a removed entry whose path still exists fails", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: { [LIST_REL]: asList(entry("src/lib/a.ts", 3)) },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toMatch(/GREW[\s\S]*src\/lib\/b\.ts: the entry is removed but the path still exists/);
  });

  it("a removed entry whose path is gone passes", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: { [LIST_REL]: asList(entry("src/lib/a.ts", 3)) },
      change: (root) => rmSync(join(root, "src/lib/b.ts")),
    });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a lowered ceiling passes", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: { "src/lib/a.ts": "1\n2\n", [LIST_REL]: asList(entry("src/lib/a.ts", 2), entry("src/lib/b.ts", 3)) },
    });
    expect(r.ok, text(r)).toBe(true);
  });

  it("the introducing change passes: the base holds neither the list nor the check", () => {
    const r = run({ base: { "README.md": "x\n" }, head: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" } });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/introducing change/);
  });

  it("an unreadable base fails closed: the base holds the check but no list, does not resolve, or holds a malformed list", () => {
    const head = { [LIST_REL]: baseList };
    const noList = run({ base: { ...trees, [GATE_REL]: "// check" }, head });
    expect(noList.ok).toBe(false);
    expect(text(noList)).toMatch(/cannot be compared with the base/);
    const noRef = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: {},
      env: { VENDOR_TOKEN_BASE: "origin/no-such-branch" },
    });
    expect(noRef.ok).toBe(false);
    expect(text(noRef)).toMatch(/did not resolve/);
    const malformed = run({ base: { ...trees, [LIST_REL]: "{ not json", [GATE_REL]: "// check" }, head: { [LIST_REL]: baseList } });
    expect(malformed.ok).toBe(false);
    expect(text(malformed)).toMatch(/not a readable floor/);
  });

  it("a pull request's run with the variable unset takes the base branch of the pull request", () => {
    const r = run({
      base: { ...trees, [LIST_REL]: baseList, [GATE_REL]: "// check" },
      head: { "src/lib/a.ts": SRC + "4\n", [LIST_REL]: asList(entry("src/lib/a.ts", 4), entry("src/lib/b.ts", 3)) },
      env: PULL_REQUEST_RUN,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toMatch(/GREW/);
  });

  it("a run with no pull request and no base named compares nothing and checks the tree", () => {
    const r = run({ base: { "README.md": "x\n" }, head: { ...trees, [LIST_REL]: baseList }, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/not compared with a base/);
  });
});

describe("test of record: the known domain modules of the real tree", () => {
  const doc = JSON.parse(readFileSync(join(REPO_ROOT, LIST_REL), "utf8"));

  it("no listed module grew and none is gone", () => {
    expect(checkKnownDomainModules(REPO_ROOT, doc).problems).toEqual([]);
  });

  it("the list did not grow against the base branch (on a pull request's run)", () => {
    const r = runGate({ root: REPO_ROOT, env: process.env });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  }, 120_000);

  it("the list holds the known domain modules, each with the issue that removes it", () => {
    expect(doc.modules.length).toBeGreaterThan(0);
    expect(doc.modules.map((m) => m.path)).toContain("src/lib/blog");
  });
});
