// EACH FILE OF THE REQUIRED-ONLY SUITE root-integration-files RUNS WITH THE
// ENVIRONMENT OF THE FULL-TREE STEP IT DECLARES (cinatra#5528, Done-when line 1).
//
// Proves: for each member of scripts/ci/required-only-root-integration-files.list.json,
// the step its `fullTree` declares exists exactly once and its `run` names the
// member; every variable the workflow, job and step `env` give that step
// reaches the member's process in the required-only run with the same text
// (the required-only step's environment, with the member's list `env` over
// it). A variable only the required-only process gets stands in the list's
// `envBeyondFullTree` with its reason; that record only shrinks.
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
const FULL = { workflow: "build-image.yml", job: "full", step: "the file" };
const first = "presence-degraded-root-integration-suites-1";
const second = "presence-degraded-root-integration-suites-2";

function part(job, jobEnv, stepEnv = "") {
  return `  ${job}:
    runs-on: ubuntu-latest
${jobEnv}    steps:
      - name: Root integration test files with only the required extensions (listed files must still fail)
${stepEnv}        run: node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files
`;
}

function workflow({ wf = "", fullJob = "", fullStep = "", roJob = "", part2 = part(second, roJob), run = `pnpm exec vitest run ${A}`, extraStep = "" } = {}) {
  return `on: [pull_request]
${wf}jobs:
  full:
    runs-on: ubuntu-latest
${fullJob}    steps:
      - name: the file
${fullStep}        run: ${run}
${extraStep}${part(first, roJob)}${part2}`;
}

/** The comparison over one made-up workflow. */
function compare(yamlText, own = {}, decl = FULL) {
  expect(typeof lib.compareFileEnvs, "compareFileEnvs is exported").toBe("function");
  const workflowDir = join(mkdtempSync(join(tmpdir(), "ro-env-")), ".github", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "build-image.yml"), yamlText);
  return lib.compareFileEnvs({ workflowDir, envs: { [A]: own }, fullTree: { [A]: decl } });
}
const clean = (r) => [r.unplaced, r.differences, [...r.extras.keys()]];

describe("the member env against the full-tree step it declares (cinatra#5528)", () => {
  it("refuses different part environments by variable name alone", () => {
    const part2 = part(second, "    env:\n      JOB_VAR: changed\n", "        env:\n          STEP_VAR: private\n");
    expect(compare(workflow({ roJob: "    env:\n      JOB_VAR: original\n", part2 })).unplaced).toEqual([
      `${first} and ${second} differ on JOB_VAR, STEP_VAR. The parts must set the same environment because each member runs in one of them.`,
    ]);
  });

  it("refuses a missing second part", () => {
    expect(compare(workflow({ part2: "" })).unplaced).toEqual([expect.stringContaining(`no job ${second} with steps`)]);
  });

  it("passes a member whose env carries what the step, job and workflow set", () => {
    const yml = workflow({ wf: 'env:\n  W: "3"\n', fullJob: "    env:\n      J: j\n", fullStep: "        env:\n          S: '1'\n" });
    expect(clean(compare(yml, { W: "3", J: "j", S: "1" }))).toEqual([[], [], []]);
  });

  it("fails a variable that differs at each level, naming it, with the step key over the job key over the workflow key", () => {
    const yml = workflow({ wf: 'env:\n  W: "3"\n  K: w\n', fullJob: "    env:\n      J: j\n      K: j\n", fullStep: "        env:\n          S: '1'\n          K: s\n" });
    expect(compare(yml, { W: "1", J: "x", K: "j" }).differences).toEqual([
      `${A}: J is "j" in build-image.yml > full > the file and "x" in the required-only run`,
      `${A}: K is "s" in build-image.yml > full > the file and "j" in the required-only run`,
      `${A}: S is "1" in build-image.yml > full > the file and unset in the required-only run`,
      `${A}: W is "3" in build-image.yml > full > the file and "1" in the required-only run`,
    ]);
  });

  it("prints a secrets reference only as such", () => {
    const r = compare(workflow({ fullStep: "        env:\n          T: ${{ secrets.EXAMPLE_TOKEN }}\n" }));
    expect(r.differences).toEqual([`${A}: T is (a secrets reference) in build-image.yml > full > the file and unset in the required-only run`]);
  });

  it("fails, by name, a declared step that does not exist, exists twice, or does not name the member", () => {
    expect(compare(workflow(), {}, { ...FULL, step: "no such step" }).unplaced).toEqual([`${A}: build-image.yml > full > no such step: 0 steps of that name; exactly one is read`]);
    const twice = workflow({ extraStep: `      - name: the file\n        run: pnpm exec vitest run ${A}\n` });
    expect(compare(twice).unplaced).toEqual([`${A}: build-image.yml > full > the file: 2 steps of that name; exactly one is read`]);
    expect(compare(workflow({ run: "pnpm exec vitest run src/b.integration.test.ts" })).unplaced).toEqual([`${A}: the \`run\` of build-image.yml > full > the file does not name it`]);
  });

  it("reports a workflow variable whose name the runtime's list cannot carry, and an extra the record cannot hold", () => {
    const r = compare(workflow({ fullStep: "        env:\n          lower_x: a\n", roJob: "    env:\n      _y: b\n" }));
    expect(r.differences).toEqual([
      `${A}: lower_x is set by build-image.yml > full > the file, and the runtime's list (ENV_NAME_RE) cannot carry that name`,
      `${A}: _y reaches the required-only run only, and the record (ENV_NAME_RE) cannot hold that name`,
    ]);
  });

  it("collects an extra; an unrecorded one fails, a recorded one passes, a stale one fails", () => {
    const r = compare(workflow({ roJob: "    env:\n      X: x\n" }));
    expect([...r.extras.entries()]).toEqual([["X", [A]]]);
    const R = "a reason of more than twenty characters";
    expect(lib.judgeExtras(r.extras, {})).toEqual({ unrecorded: [`X (${A})`], stale: [] });
    expect(lib.judgeExtras(r.extras, lib.parseBeyondFullTree(JSON.stringify({ envBeyondFullTree: { X: R } })))).toEqual({ unrecorded: [], stale: [] });
    expect(lib.judgeExtras(new Map(), { X: R })).toEqual({ unrecorded: [], stale: ["X"] });
  });
});

/** A made-up repository whose main commit holds the list (and the helper when `helper`), and a head list text. */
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
  });

  it("does not compare on a run with no pull request and no base named", () => {
    expect(guard(repo({ helper: true, baseRecord: {}, headRecord: { X: R } }), {}).ok).toBe(true);
  });

  it("fails a record that grew against a readable base holding the helper, and passes the introducing change and a shrink", () => {
    expect(guard(repo({ helper: true, baseRecord: { Y: R }, headRecord: { X: R, Y: R } }), { [BASE_VAR]: "main" }).ok).toBe(false);
    expect(guard(repo({ helper: false, headRecord: { X: R } }), { [BASE_VAR]: "main" }).ok).toBe(true);
    expect(guard(repo({ helper: true, baseRecord: { X: R, Y: R }, headRecord: { Y: R } }), { [BASE_VAR]: "main" }).ok).toBe(true);
  });
});

describe("the real workflows against the list root-integration-files (cinatra#5528)", () => {
  const suite = SUITES["root-integration-files"];
  const text = readFileSync(join(REPO_ROOT, suite.list), "utf8");
  const members = Object.keys(parseGroupList(text, suite.key));

  it("every member's declared step is there once and names it, gets what it sets; every extra is recorded", () => {
    expect(typeof lib.compareFileEnvs, "compareFileEnvs is exported").toBe("function");
    const r = lib.compareFileEnvs({ workflowDir: join(REPO_ROOT, ".github", "workflows"), envs: parseEnvs(text, members), fullTree: lib.parseFullTree(text, members) });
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
