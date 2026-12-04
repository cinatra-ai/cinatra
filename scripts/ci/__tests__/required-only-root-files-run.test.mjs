// A ROOT TEST FILE THAT A WORKFLOW RUNS ON ITS OWN AND THE REQUIRED-ONLY RUN
// DOES NOT FAILS (cinatra#5528, Done-when line 2, single files).
//
// Proves: every root test file that a workflow step runs one by one (`vitest
// run <file>` at the repository root) and that the root unit include does not
// take is a member of the required-only suite `root-integration-files` (its
// list scripts/ci/required-only-root-integration-files.list.json, read through
// scripts/ci/required-only-root-suite.mjs). A file joins that suite by a list
// change; a file that cannot pass there stands under its member with its issue,
// so there is no second list.
//
// What a workflow runs is not read here: rootFilesWorkflowsRun of
// scripts/ci/lib/integration-tier-runs.mjs composes the pinned-tests checker's
// own functions (scripts/audit/ci-pinned-tests-exist.mjs): its enforcing-step
// walk, its package-selector and pin readings, its root rule for a pin and its
// reading of the root vitest include.
//
// The root is read in every spelling the checker normalises (`""`, `.`, `./`,
// a trailing `/`, `pnpm -C .`, `cd .`: normalizeRelDir); a quoted path may
// carry `[ ]` and `( )` (Next.js route folders); a vitest command in an
// inspection-only mode (`--listTags`, `--clearCache`, `--mergeReports`, in the
// checker's TERMINAL_FLAGS) names no file as run.
//
// The step's final folder is the checker's (segmentTargetDir: a `-C`,
// `--filter` or `--workspace-root`/`-w` selector beats the carried folder), and
// a pin is resolved by the checker's vitestPinHits. The list's member grammar
// is the checker's pin grammar (scripts/audit/lib/test-path-grammar.mjs).
//
// Limits, stated: a pin that the checker's pin reading does not take (a folder
// or glob operand, an UNQUOTED `[id]` path (the shell globs it; Bash passes it
// literally when it matches nothing, and it may run then), a path with a `+`
// or a space, a file with another extension than .test.{ts,tsx,mjs,mts,js}) is
// not read; a file pinned beside a `--config` is judged against the root include
// all the same; a step the checker does not count as enforcing (a manual-only
// workflow, continue-on-error, shell control constructs) is not read. An
// expression as working-directory is NOT fail-closed for a single file: the
// folder is unknown, so the step is not read, and the checker's existence scan
// (direction 1) ignores the unknown folder too. A workflow- or job-level
// `defaults.run.working-directory` is not modelled: a step under it reads as
// run at the root, so a package-local file can be misread as a root file. That
// the list's `env` equals the variables the full-tree step sets is not compared,
// and a root package script whose body pins a single test file is not read
// (both next stage, cinatra#5528).

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { pinnedTestsInBlock } from "../../audit/ci-pinned-tests-exist.mjs";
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

/** The files the reader finds in one fixture workflow. */
function ran(steps, trigger = "on: [pull_request, push]\n") {
  expect(typeof lib.rootFilesWorkflowsRun, "rootFilesWorkflowsRun is exported").toBe("function");
  const root = mkdtempSync(join(tmpdir(), "ro-files-"));
  const workflowDir = join(root, ".github", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "w.yml"), `${trigger}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`);
  return lib.rootFilesWorkflowsRun(root, workflowDir, { tracked: TRACKED, pkgDirs: PKG_DIRS, globs: GLOBS });
}
const step = (run, extra = "") => `      - run: ${run}\n${extra}`;

describe("the single root test files a workflow runs (cinatra#5528)", () => {
  it("finds a root file a step pins outside the root include, with its workflow", () => {
    expect([...ran(step("pnpm exec vitest run src/a.integration.test.ts")).entries()]).toEqual([["src/a.integration.test.ts", ["w.yml"]]]);
  });

  it("resolves a pin as the checker does at the root: an exact path, or a path it is a suffix of", () => {
    expect([...ran(step("pnpm exec vitest run b.integration.test.ts")).keys()]).toEqual(["src/deep/b.integration.test.ts"]);
    expect([...ran(step("pnpm exec vitest run ./src/a.integration.test.ts")).keys()]).toEqual(["src/a.integration.test.ts"]);
  });

  it("leaves out a file the root include takes, a run inside a package, and a step that cannot turn a check red", () => {
    const steps = [
      step("pnpm exec vitest run src/unit.test.ts"),
      step("cd packages/p && pnpm exec vitest run src/c.integration.test.ts"),
      step("pnpm -C packages/p exec vitest run src/c.integration.test.ts"),
      step("pnpm exec vitest run src/c.integration.test.ts", "        working-directory: packages/p\n"),
      step("pnpm exec vitest run src/a.integration.test.ts", "        continue-on-error: true\n"),
      step("node --test src/deep/b.integration.test.ts"),
    ].join("");
    expect([...ran(steps).keys()]).toEqual([]);
    expect([...ran(step("pnpm exec vitest run src/a.integration.test.ts"), "on: workflow_dispatch\n").keys()]).toEqual([]);
    expect([...ran(steps + step("pnpm exec vitest run src/a.integration.test.ts")).keys()]).toEqual(["src/a.integration.test.ts"]);
  });

  it("reads every spelling of the repository root as the root (review of #5585)", () => {
    const A = "src/a.integration.test.ts";
    for (const s of [
      step(`pnpm exec vitest run ${A}`, "        working-directory: .\n"),
      step(`pnpm exec vitest run ${A}`, "        working-directory: ./\n"),
      step(`pnpm -C . exec vitest run ${A}`),
      step(`pnpm -C ./ exec vitest run ${A}`),
      step(`cd . && pnpm exec vitest run ${A}`),
    ]) {
      expect([...ran(s).keys()], s).toEqual([A]);
    }
    expect([...ran(step(`pnpm exec vitest run ${A}`, "        working-directory: ./packages/p/\n")).keys()]).toEqual([]);
  });

  it("reads a quoted route path with [ ] or ( ), and not an unquoted [id], which the shell globs (review of #5585)", () => {
    const route = "src/app/x/[id]/__tests__/r.integration.test.ts";
    const group = "src/app/(g)/__tests__/q.integration.test.ts";
    expect(typeof lib.rootFilesWorkflowsRun).toBe("function");
    const root = mkdtempSync(join(tmpdir(), "ro-files-"));
    const workflowDir = join(root, ".github", "workflows");
    mkdirSync(workflowDir, { recursive: true });
    const run = (r) => `      - run: ${r}\n`;
    writeFileSync(
      join(workflowDir, "w.yml"),
      `on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${run(`pnpm exec vitest run '${route}'`)}${run(`pnpm exec vitest run '${group}'`)}${run("pnpm exec vitest run src/app/y/[id]/__tests__/s.integration.test.ts")}`,
    );
    const tracked = [route, group, "src/app/y/[id]/__tests__/s.integration.test.ts"];
    const found = lib.rootFilesWorkflowsRun(root, workflowDir, { tracked, pkgDirs: PKG_DIRS, globs: GLOBS });
    expect([...found.keys()].sort()).toEqual([group, route].sort());
  });

  it("a route path can be a member of the suite root-integration-files (review of #5585)", () => {
    const route = "src/app/x/[id]/__tests__/r.integration.test.ts";
    const group = "src/app/(g)/__tests__/q.integration.test.ts";
    expect(() => parseGroupList(JSON.stringify({ tests: { [route]: {}, [group]: {} } }), "tests")).not.toThrow();
    expect(() => parseGroupList(JSON.stringify({ tests: { "src/../x.test.ts": {} } }), "tests")).toThrow();
  });

  it("takes the step's final folder from the checker: a root selector in a package step runs a root file (second review of #5585)", () => {
    const A = "src/a.integration.test.ts";
    const inPackage = "        working-directory: packages/p\n";
    expect([...ran(step(`pnpm --workspace-root exec vitest run ${A}`, inPackage)).keys()]).toEqual([A]);
    expect([...ran(step(`pnpm -w exec vitest run ${A}`, inPackage)).keys()]).toEqual([A]);
  });

  it("does not report a package-local file run with -C <package> as a root file", () => {
    expect(typeof lib.rootFilesWorkflowsRun).toBe("function");
    expect([...ran(step("pnpm -C packages/p exec vitest run src/c.integration.test.ts")).keys()]).toEqual([]);
  });

  it("reads an @slot path as a pin and accepts it as a list member (second review of #5585)", () => {
    const slot = "src/app/@modal/__tests__/x.integration.test.ts";
    expect(pinnedTestsInBlock(`pnpm exec vitest run ${slot}`).map((p) => p.token)).toEqual([slot]);
    expect(() => parseGroupList(JSON.stringify({ tests: { [slot]: {} } }), "tests")).not.toThrow();
  });

  it("every path spelling the checker reads as a pin can be listed; the list refuses what is not a relative file path (second review of #5585)", () => {
    const listable = (p) => {
      try {
        parseGroupList(JSON.stringify({ tests: { [p]: {} } }), "tests");
        return true;
      } catch {
        return false;
      }
    };
    for (const p of [
      "src/app/x/[id]/__tests__/r.integration.test.ts",
      "src/app/(group)/__tests__/q.integration.test.ts",
      "src/app/@modal/__tests__/m.integration.test.ts",
      "src/app/[...slug]/s.test.tsx",
      ".storybook/__tests__/d.test.ts",
      "scripts/x/__tests__/e.test.mjs",
      "src/a_b-c.d/f.test.mts",
    ]) {
      expect(pinnedTestsInBlock(`pnpm exec vitest run '${p}'`).map((x) => x.token), `the checker reads ${p}`).toEqual([p]);
      expect(listable(p), `the list takes ${p}`).toBe(true);
    }
    for (const p of ["/src/x.test.ts", "src/../x.test.ts", "-x.test.ts", "./src/x.test.ts", "src//x.test.ts", "src/x\u0001.test.ts", "src/a b.test.ts"]) {
      expect(listable(p), `the list refuses ${JSON.stringify(p)}`).toBe(false);
    }
  });

  it("a vitest command in an inspection-only mode runs no file (review of #5585)", () => {
    const A = "src/a.integration.test.ts";
    for (const s of [
      step(`pnpm exec vitest run --listTags ${A}`),
      step(`pnpm exec vitest run --clearCache ${A}`),
      step(`pnpm exec vitest run --mergeReports=.vitest-reports ${A}`),
    ]) {
      expect([...ran(s).keys()], s).toEqual([]);
    }
  });

  it("names a file a workflow runs and no required-only suite runs, and passes a member", () => {
    expect(typeof lib.filesNotRun, "filesNotRun is exported").toBe("function");
    const files = new Map([
      ["src/a.integration.test.ts", ["w.yml"]],
      ["src/deep/b.integration.test.ts", ["v.yml", "w.yml"]],
    ]);
    expect(lib.filesNotRun({ ran: files, members: ["src/a.integration.test.ts"] })).toEqual(["src/deep/b.integration.test.ts (v.yml, w.yml)"]);
    expect(lib.filesNotRun({ ran: files, members: [...files.keys()] })).toEqual([]);
  });
});

describe("the real workflows against the required-only suite root-integration-files (cinatra#5528)", () => {
  it("every root test file a workflow runs on its own, outside the root include, is a member of the suite", () => {
    expect(typeof lib.rootFilesWorkflowsRun, "rootFilesWorkflowsRun is exported").toBe("function");
    const files = lib.rootFilesWorkflowsRun(REPO_ROOT, join(REPO_ROOT, ".github", "workflows"));
    const suite = SUITES["root-integration-files"];
    const members = Object.keys(parseGroupList(readFileSync(join(REPO_ROOT, suite.list), "utf8"), suite.key));
    expect(files.size, "the reader finds files that workflows run").toBeGreaterThan(0);
    expect(lib.filesNotRun({ ran: files, members })).toEqual([]);
  });
});
