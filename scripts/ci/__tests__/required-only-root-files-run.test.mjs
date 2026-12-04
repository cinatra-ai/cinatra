// A ROOT TEST FILE THAT A WORKFLOW RUNS ON ITS OWN AND THE REQUIRED-ONLY RUN
// DOES NOT FAILS (cinatra#5528, Done-when line 2, single files).
//
// Proves: every root test file that an enforcing workflow step runs one by one
// (`vitest run <file>` in the repository root) and that the root unit include
// does not take is a member of the required-only suite `root-integration-files`
// (its list scripts/ci/required-only-root-integration-files.list.json, read
// through scripts/ci/required-only-root-suite.mjs). A file joins that suite by a
// list change; a file that cannot pass there stands under its member with its
// issue, and the list only shrinks (that script's own check).
//
// What the check reads: the workflow files under .github/workflows, through the
// pinned-tests checker (scripts/audit/ci-pinned-tests-exist.mjs) and only in
// the command forms its header lists as read today. Of those, the vitest forms
// count: `pnpm exec vitest run <files>` and `npx vitest run <files>` in the
// root are read for their pinned `*.test.{ts,tsx,mjs,mts,js}` files; the same
// forms after `cd <package>`, under `working-directory: <package>`, and `pnpm
// -C <package>` / `pnpm --filter <package> exec vitest run` run inside a
// package and are left out. The reading is rootFilesWorkflowsRun of
// scripts/ci/lib/integration-tier-runs.mjs.
//
// Fail closed: a vitest run with pinned files whose folder the checker places
// neither in the root nor inside a workspace package (a root spelled `.`, a
// vitest `--dir <folder>`, an unknown or doubled selector) is a form outside
// the list; it fails this test by workflow and command. So do a root run with
// `--exclude` (it can carve a pinned file back out), a pin that names tracked
// files of which the root include takes none, and a vitest run with pinned
// files after `set +e` (the checker's walk does not count it; none of these
// forms is used by a workflow today). Which files a root pin runs is the
// checker's resolution (vitestPinHits) narrowed to the root include
// (rootVitestIncludes), so a bare name does not reach a same-named package test.
//
// Stated limits: a pin the checker's pin reading does not take is not read (a
// folder or glob operand, a quoted path with `[ ]` or `( )`, a path with a
// space); a value of a vitest option other than `--config`, `--exclude`,
// `--reporter` and `--project` that looks like a test file is read as a pin
// (it can only demand a listing, never hide a run); `node --test` pins and a
// file pinned by a root package script are not read; a step under a workflow-
// or job-level `defaults.run.working-directory` reads as run in the root; a
// literal absolute folder is read as a package folder (the package map holds
// the root as ""), so an absolute alias of the checkout could hide a root run;
// a run behind `||`, inside a subshell `( … )` or another shell control
// construct is not read (no workflow uses one around a test run today).
// Each command of an `&&` chain is placed by the folder at its own position
// (the checker's walker); a `cd` after the first command of a chain makes the
// folder unknown for the commands after it, which are then unplaced.
// Next stage (cinatra#5528): the root integration tier
// vitest/integration/3028.config.ts in the required-only run (a workflow
// change), and the list's `env` compared with the full-tree step.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as lib from "../lib/integration-tier-runs.mjs";
import { parseGroupList, SUITES } from "../required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const GLOBS = { include: ["src/**/*.test.ts"], exclude: ["**/*.integration.test.ts"] };
const TRACKED = [
  "src/a.integration.test.ts",
  "src/deep/b.integration.test.ts",
  "src/unit.test.ts",
  "packages/p/src/c.integration.test.ts",
];
const PKG_DIRS = new Map([["@x/p", "packages/p"]]);

/** The reader's answer for one made-up workflow. */
function read(steps, trigger = "on: [pull_request, push]\n", tracked = TRACKED) {
  expect(typeof lib.rootFilesWorkflowsRun, "rootFilesWorkflowsRun is exported").toBe("function");
  const root = mkdtempSync(join(tmpdir(), "ro-files-"));
  const workflowDir = join(root, ".github", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "w.yml"), `${trigger}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`);
  return lib.rootFilesWorkflowsRun(root, workflowDir, { tracked, pkgDirs: PKG_DIRS, globs: GLOBS });
}
const step = (run, extra = "") => `      - run: ${run}\n${extra}`;
const files = (r) => [...r.ran.keys()];

describe("the single root test files a workflow runs, in the forms the checker reads (cinatra#5528)", () => {
  it("finds a root file that `pnpm exec vitest run` or `npx vitest run` pins outside the root include, with its workflow", () => {
    expect([...read(step("pnpm exec vitest run src/a.integration.test.ts --no-coverage")).ran.entries()]).toEqual([["src/a.integration.test.ts", ["w.yml"]]]);
    expect(files(read(step("npx vitest run src/a.integration.test.ts --no-coverage")))).toEqual(["src/a.integration.test.ts"]);
  });

  it("resolves a pin by the checker's root rule: an exact path, a path it is a suffix of, one leading ./", () => {
    expect(files(read(step("pnpm exec vitest run b.integration.test.ts")))).toEqual(["src/deep/b.integration.test.ts"]);
    expect(files(read(step("pnpm exec vitest run ./src/a.integration.test.ts")))).toEqual(["src/a.integration.test.ts"]);
  });

  it("leaves out a file the root include takes, a run inside a package, and a step that cannot turn a check red", () => {
    const steps = [
      step("pnpm exec vitest run src/unit.test.ts"),
      step("cd packages/p && pnpm exec vitest run src/c.integration.test.ts"),
      step("pnpm -C packages/p exec vitest run src/c.integration.test.ts --no-coverage"),
      step("pnpm --filter @x/p exec vitest run src/c.integration.test.ts"),
      step("pnpm exec vitest run src/c.integration.test.ts", "        working-directory: packages/p\n"),
      step("pnpm exec vitest run src/a.integration.test.ts", "        continue-on-error: true\n"),
      step("node --test src/deep/b.integration.test.ts"),
    ].join("");
    const r = read(steps);
    expect([files(r), r.unplaced]).toEqual([[], []]);
    expect(files(read(step("pnpm exec vitest run src/a.integration.test.ts"), "on: workflow_dispatch\n"))).toEqual([]);
  });

  it("fails closed on a vitest run whose folder the checker cannot place in the root or a package, naming it", () => {
    for (const s of [
      step("pnpm exec vitest run src/a.integration.test.ts", "        working-directory: .\n"),
      step("pnpm -C . exec vitest run src/a.integration.test.ts"),
      step("pnpm exec vitest run --dir src src/a.integration.test.ts"),
      step("pnpm --filter ./unknown exec vitest run src/a.integration.test.ts"),
    ]) {
      const r = read(s);
      expect(r.unplaced.length, s).toBe(1);
      expect(r.unplaced[0], s).toMatch(/^w\.yml: .*vitest run/);
    }
  });

  it("places a run by the folder at its own position in a command chain (review of #5602)", () => {
    const A = "src/a.integration.test.ts";
    const r = read(step(`pnpm exec vitest run ${A} && cd packages/p && pnpm test`));
    expect([files(r), r.unplaced]).toEqual([[A], []]);
    const multi = read(`      - run: |\n          pnpm exec vitest run ${A}\n          cd packages/p\n          pnpm test\n`);
    expect([files(multi), multi.unplaced]).toEqual([[A], []]);
  });

  it("a cd before the runner still places it in the package, and a folder that cannot be known stays unplaced", () => {
    expect(typeof lib.rootFilesWorkflowsRun).toBe("function");
    const pkg = read(step("cd packages/p && pnpm exec vitest run src/c.integration.test.ts && cd ../.. && pnpm test"));
    expect([files(pkg), pkg.unplaced]).toEqual([[], []]);
    for (const s of [
      step("cd $DIR && pnpm exec vitest run src/a.integration.test.ts"),
      step("cd packages/p && pnpm test && cd ../.. && pnpm exec vitest run src/a.integration.test.ts"),
    ]) {
      const r = read(s);
      expect([files(r), r.unplaced.length], s).toEqual([[], 1]);
    }
  });

  it("a bare file name selects only what the root include takes; a same-named package test is not read as run (second review of #5602)", () => {
    const tracked = ["src/lib/authz/__tests__/actor-context.test.ts", "packages/llm/src/__tests__/actor-context.test.ts"];
    const r = read(step("pnpm exec vitest run actor-context.test.ts"), undefined, tracked);
    expect([files(r), r.unplaced]).toEqual([[], []]);
    // A bare name that names only files the root include does not take is not placed, by name.
    const only = read(step("pnpm exec vitest run c.integration.test.ts"));
    expect([files(only), only.unplaced.length]).toEqual([[], 1]);
    expect(only.unplaced[0]).toMatch(/names no file the root include takes/);
  });

  it("a root run with --exclude is not placed, by name, instead of counting both pinned files (second review of #5602)", () => {
    const r = read(step("pnpm exec vitest run src/a.integration.test.ts src/deep/b.integration.test.ts --exclude '**/b.integration.test.ts'"));
    expect([files(r), r.unplaced.length]).toEqual([[], 1]);
    expect(r.unplaced[0]).toMatch(/--exclude can carve a pinned file back out/);
  });

  it("a vitest run with pinned files after `set +e` is not placed, by name, never silently skipped (second review of #5602)", () => {
    const r = read("      - run: |\n          set +e\n          pnpm exec vitest run src/a.integration.test.ts\n");
    expect([files(r), r.unplaced.length]).toEqual([[], 1]);
    expect(r.unplaced[0]).toMatch(/after set \+e/);
  });

  it("names a file a workflow runs and no required-only suite runs, and passes a member", () => {
    expect(typeof lib.filesNotRun, "filesNotRun is exported").toBe("function");
    const ran = new Map([
      ["src/a.integration.test.ts", ["w.yml"]],
      ["src/deep/b.integration.test.ts", ["v.yml", "w.yml"]],
    ]);
    expect(lib.filesNotRun({ ran, members: ["src/a.integration.test.ts"] })).toEqual(["src/deep/b.integration.test.ts (v.yml, w.yml)"]);
    expect(lib.filesNotRun({ ran, members: [...ran.keys()] })).toEqual([]);
  });
});

describe("the real workflows against the required-only suite root-integration-files (cinatra#5528)", () => {
  it("every root test file a workflow runs on its own is a member of the suite, and every vitest run is placed", () => {
    expect(typeof lib.rootFilesWorkflowsRun, "rootFilesWorkflowsRun is exported").toBe("function");
    const r = lib.rootFilesWorkflowsRun(REPO_ROOT, join(REPO_ROOT, ".github", "workflows"));
    const suite = SUITES["root-integration-files"];
    const members = Object.keys(parseGroupList(readFileSync(join(REPO_ROOT, suite.list), "utf8"), suite.key));
    expect(r.ran.size, "the reader finds files that workflows run").toBeGreaterThan(0);
    expect(r.unplaced, "vitest runs in a form outside the checker's list").toEqual([]);
    expect(lib.filesNotRun({ ran: r.ran, members })).toEqual([]);
  });
});
