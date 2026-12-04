// EACH FILE OF THE REQUIRED-ONLY SUITE root-integration-files RUNS WITH THE
// ENVIRONMENT ITS FULL-TREE STEP SETS (cinatra#5528, Done-when line 1).
//
// Proves: for each member of scripts/ci/required-only-root-integration-files.list.json,
// every variable the workflow, job and step `env` give the full-tree step that
// runs the file reaches the member's process in the required-only run with the
// same text (that step's environment, with the member's list `env` over it).
// A variable the required-only process gets and the full-tree step does not set
// stands in the list's `envBeyondFullTree` with its reason; that record only
// shrinks (an entry new against the base fails; an entry no member gets fails
// as stale).
//
// What is read and its limits: scripts/ci/lib/integration-file-envs.mjs (its
// header).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BASE_VAR, parseEnvs, parseGroupList, SUITES } from "../required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const lib = await import("../lib/integration-file-envs.mjs").catch(() => ({}));

const A = "src/a.integration.test.ts";
const RO_STEP = "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files";

/** The comparison over one made-up workflow. */
function compare(yamlText, envs) {
  expect(typeof lib.compareFileEnvs, "compareFileEnvs is exported").toBe("function");
  const root = mkdtempSync(join(tmpdir(), "ro-env-"));
  const workflowDir = join(root, ".github", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "w.yml"), yamlText);
  return lib.compareFileEnvs({ workflowDir, envs });
}

/** A workflow with a full-tree job `full` and a required-only job `ro`. */
const workflow = ({ wf = "", fullJob = "", fullStep = "", roJob = "", run = `pnpm exec vitest run ${A}` } = {}) =>
  `on: [pull_request]\n${wf}jobs:\n  full:\n    runs-on: ubuntu-latest\n${fullJob}    steps:\n      - name: the file\n${fullStep}        run: ${run}\n  ro:\n    runs-on: ubuntu-latest\n${roJob}    steps:\n      - run: ${RO_STEP}\n`;

describe("the member env against its full-tree step (cinatra#5528)", () => {
  it("passes a member whose env carries what the step, job and workflow set", () => {
    const yml = workflow({ wf: "env:\n  W: \"3\"\n", fullJob: "    env:\n      J: j\n", fullStep: "        env:\n          S: '1'\n" });
    const r = compare(yml, { [A]: { W: "3", J: "j", S: "1" } });
    expect([r.differences, [...r.extras.keys()], r.unplaced]).toEqual([[], [], []]);
  });

  it("fails a variable the full-tree step sets that the member lacks or gets with another text, by level", () => {
    const yml = workflow({ wf: "env:\n  W: \"3\"\n", fullStep: "        env:\n          S: '1'\n", roJob: "    env:\n      W: \"1\"\n" });
    expect(compare(yml, { [A]: {} }).differences).toEqual([
      `${A}: S is "1" in w.yml > full > the file and unset in the required-only run`,
      `${A}: W is "3" in w.yml > full > the file and "1" in the required-only run`,
    ]);
  });

  it("takes the step key over the job key over the workflow key", () => {
    const yml = workflow({ wf: "env:\n  K: w\n", fullJob: "    env:\n      K: j\n", fullStep: "        env:\n          K: s\n" });
    expect(compare(yml, { [A]: { K: "j" } }).differences).toEqual([`${A}: K is "s" in w.yml > full > the file and "j" in the required-only run`]);
  });

  it("names a variable only the required-only process gets, and never prints a secrets reference", () => {
    const yml = workflow({ fullStep: "        env:\n          T: ${{ secrets.EXAMPLE_TOKEN }}\n", roJob: "    env:\n      X: x\n" });
    const r = compare(yml, { [A]: {} });
    expect([...r.extras.entries()]).toEqual([["X", [A]]]);
    expect(r.differences).toEqual([`${A}: T is (a secrets reference) in w.yml > full > the file and unset in the required-only run`]);
  });

  it("fails closed on a member no step runs in the read forms, or run under a working-directory", () => {
    expect(compare(workflow({ run: `cd src && pnpm exec vitest run ${A}` }), { [A]: {} }).unplaced).toEqual([
      `${A}: no step runs it, by the pinned-tests checker's readers`,
    ]);
    expect(compare(workflow({ fullStep: "        working-directory: packages/p\n" }), { [A]: {} }).unplaced).toHaveLength(1);
    expect(compare(workflow({ run: `npx vitest run ./${A}` }), { [A]: {} }).unplaced).toEqual([]);
  });

  it("reads the command through the checker's readers: an excluded file is not run, a quoted path and `working-directory: ./` are", () => {
    const yml = (run, fullStep = "") => workflow({ run, fullStep: `${fullStep}        env:\n          S: '1'\n` });
    const excluded = compare(yml(`pnpm exec vitest run --exclude ${A}`), { [A]: { S: "1" } });
    expect(excluded.unplaced).toEqual([`${A}: no step runs it, by the pinned-tests checker's readers`]);
    for (const r of [compare(yml(`pnpm exec vitest run "${A}"`), { [A]: { S: "1" } }), compare(yml(`pnpm exec vitest run ${A}`, "        working-directory: ./\n"), { [A]: { S: "1" } })]) {
      expect([r.unplaced, r.differences]).toEqual([[], []]);
    }
  });

  it("credits no step that pins the member and also excludes it, and names that step", () => {
    const r = compare(workflow({ run: `pnpm exec vitest run ${A} --exclude ${A}` }), { [A]: {} });
    expect(r.unplaced).toHaveLength(1);
    expect(r.unplaced[0]).toMatch(/^src\/a\.integration\.test\.ts: not placed: w\.yml > full > the file: .*--exclude/);
  });

  it("finds the required-only step among its block's commands, after another command or a comment line", () => {
    const full = `on: [pull_request]\njobs:\n  full:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm exec vitest run ${A}\n`;
    for (const before of ["echo the files suite", "# the files suite"]) {
      const r = compare(`${full}  ro:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          ${before}\n          ${RO_STEP}\n`, { [A]: {} });
      expect(r.unplaced, before).toEqual([]);
    }
  });

  it("collects a lowercase and an underscore-leading extra, and the record holds them", () => {
    const r = compare(workflow({ roJob: "    env:\n      lower_x: a\n      _X: b\n" }), { [A]: {} });
    expect([...r.extras.keys()].sort()).toEqual(["_X", "lower_x"]);
    const R = "a reason of more than twenty characters";
    const text = JSON.stringify({ envBeyondFullTree: { lower_x: R, _X: R } });
    expect(() => lib.parseBeyondFullTree(text), "the record holds both names").not.toThrow();
    expect(lib.judgeExtras(r.extras, lib.parseBeyondFullTree(text))).toEqual({ unrecorded: [], stale: [] });
  });

  it("fails closed on an env that is not a mapping, and on no required-only step", () => {
    expect(compare(workflow({ fullJob: "    env: ${{ fromJSON(vars.X) }}\n" }), { [A]: {} }).unplaced).toEqual(["w.yml > full: the job `env` is not a mapping"]);
    expect(compare(`on: [pull_request]\njobs:\n  full:\n    runs-on: x\n    steps:\n      - run: pnpm exec vitest run ${A}\n`, { [A]: {} }).unplaced).toEqual([
      `0 steps run \`${RO_STEP}\`; exactly one is read`,
    ]);
  });

  it("judges the extras against the record: unrecorded and stale entries fail", () => {
    expect(typeof lib.judgeExtras, "judgeExtras is exported").toBe("function");
    const extras = new Map([["X", [A]]]);
    expect(lib.judgeExtras(extras, {})).toEqual({ unrecorded: [`X (${A})`], stale: [] });
    expect(lib.judgeExtras(new Map(), { X: "a reason of twenty characters" })).toEqual({ unrecorded: [], stale: ["X"] });
    expect(() => lib.parseBeyondFullTree(JSON.stringify({ envBeyondFullTree: { X: "" } }))).toThrow(/written reason/);
  });
});

/** A made-up repository whose main commit holds the list (and the helper when `helper`), then a head list. */
function repo({ helper, baseRecord, headRecord }) {
  const root = mkdtempSync(join(tmpdir(), "ro-env-base-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.org");
  git("config", "user.name", "t");
  mkdirSync(join(root, "scripts/ci/lib"), { recursive: true });
  const list = (rec) => JSON.stringify({ tests: {}, env: {}, ...(rec ? { envBeyondFullTree: rec } : {}) });
  writeFileSync(join(root, "list.json"), list(baseRecord));
  if (helper) writeFileSync(join(root, "scripts/ci/lib/integration-file-envs.mjs"), "// helper\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { root, headText: list(headRecord) };
}

describe("the record of extras against the base (cinatra#5528)", () => {
  const R = "a reason of more than twenty characters";
  const guard = (r, env) => {
    expect(typeof lib.recordGuard, "recordGuard is exported").toBe("function");
    return lib.recordGuard({ repoRoot: r.root, listRel: "list.json", headText: r.headText, envVar: BASE_VAR, env });
  };

  it("fails closed when a named base or a pull request's base cannot be read", () => {
    const r = repo({ helper: true, baseRecord: {}, headRecord: { X: R } });
    expect(guard(r, { [BASE_VAR]: "no-such-ref" }).ok).toBe(false);
    expect(guard(r, { GITHUB_EVENT_NAME: "pull_request" }).ok).toBe(false);
    expect(guard(r, { [BASE_VAR]: "no-such-ref" }).lines.join("\n")).toMatch(/Failing closed/);
  });

  it("does not compare on a run with no pull request and no base named", () => {
    expect(guard(repo({ helper: true, baseRecord: {}, headRecord: { X: R } }), {}).ok).toBe(true);
  });

  it("fails a record that grew against a base holding the helper, and passes the introducing change and a shrink", () => {
    expect(guard(repo({ helper: true, baseRecord: { Y: R }, headRecord: { X: R, Y: R } }), { [BASE_VAR]: "main" }).ok).toBe(false);
    expect(guard(repo({ helper: false, headRecord: { X: R } }), { [BASE_VAR]: "main" }).ok).toBe(true);
    expect(guard(repo({ helper: true, baseRecord: { X: R, Y: R }, headRecord: { Y: R } }), { [BASE_VAR]: "main" }).ok).toBe(true);
  });
});

describe("the real workflows against the list root-integration-files (cinatra#5528)", () => {
  const suite = SUITES["root-integration-files"];
  const text = readFileSync(join(REPO_ROOT, suite.list), "utf8");
  const envs = parseEnvs(text, Object.keys(parseGroupList(text, suite.key)));

  it("every member gets what its full-tree step sets; every extra is recorded; nothing is stale or unplaced", () => {
    expect(typeof lib.compareRepoFileEnvs, "compareRepoFileEnvs is exported").toBe("function");
    const r = lib.compareRepoFileEnvs({ repoRoot: REPO_ROOT, envs });
    expect(r.unplaced).toEqual([]);
    expect(r.differences).toEqual([]);
    expect(lib.judgeExtras(r.extras, lib.parseBeyondFullTree(text))).toEqual({ unrecorded: [], stale: [] });
  });

  it("the record of extras does not grow against the base", () => {
    expect(typeof lib.recordGuard, "recordGuard is exported").toBe("function");
    const result = lib.recordGuard({ repoRoot: REPO_ROOT, listRel: suite.list, headText: text, envVar: BASE_VAR, env: process.env });
    expect(result.ok, result.lines.join("\n")).toBe(true);
  });
});
