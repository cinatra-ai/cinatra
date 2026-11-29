// known-domain-modules-gate tests (cinatra#5060).
//
// The list of known domain modules only shrinks: a listed path above its
// ceiling fails, a listed path that is gone fails, a malformed entry fails.
// The last block is the test of record over the real tree; this file runs in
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
  linesOfPath,
  listFormProblems,
  main,
} from "../known-domain-modules-gate.mjs";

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
    expect(main(tree)).toBe(0);
    writeFileSync(join(tree, "src/lib/widget-store.ts"), "1\n2\n3\n");
    expect(main(tree)).toBe(1);
  });
});

describe("test of record: the known domain modules of the real tree", () => {
  const doc = JSON.parse(readFileSync(join(REPO_ROOT, LIST_REL), "utf8"));

  it("no listed module grew and none is gone", () => {
    expect(checkKnownDomainModules(REPO_ROOT, doc).problems).toEqual([]);
  });

  it("the list holds the known domain modules, each with the issue that removes it", () => {
    expect(doc.modules.length).toBeGreaterThan(0);
    expect(doc.modules.map((m) => m.path)).toContain("src/lib/blog");
  });
});
