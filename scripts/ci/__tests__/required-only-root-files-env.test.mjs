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

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { compareFloorWithBase, newKeys, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";
import { BASE_VAR, parseEnvs, parseGroupList, SUITES } from "../required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HELPER_REL = "scripts/ci/lib/integration-file-envs.mjs";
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
      `${A}: no step runs it as \`pnpm exec vitest run\` or \`npx vitest run\` in the root`,
    ]);
    expect(compare(workflow({ fullStep: "        working-directory: packages/p\n" }), { [A]: {} }).unplaced).toHaveLength(1);
    expect(compare(workflow({ run: `npx vitest run ./${A}` }), { [A]: {} }).unplaced).toEqual([]);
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

describe("the real workflows against the list root-integration-files (cinatra#5528)", () => {
  const suite = SUITES["root-integration-files"];
  const text = readFileSync(join(REPO_ROOT, suite.list), "utf8");
  const envs = parseEnvs(text, Object.keys(parseGroupList(text, suite.key)));

  it("every member gets what its full-tree step sets; every extra is recorded; nothing is stale or unplaced", () => {
    expect(typeof lib.compareFileEnvs, "compareFileEnvs is exported").toBe("function");
    const r = lib.compareFileEnvs({ workflowDir: join(REPO_ROOT, ".github", "workflows"), envs });
    expect(r.unplaced).toEqual([]);
    expect(r.differences).toEqual([]);
    expect(lib.judgeExtras(r.extras, lib.parseBeyondFullTree(text))).toEqual({ unrecorded: [], stale: [] });
  });

  it("the record of extras does not grow against the base", () => {
    expect(typeof lib.parseBeyondFullTree, "parseBeyondFullTree is exported").toBe("function");
    const result = compareFloorWithBase({
      gate: "required-only-root-files-env",
      envVar: BASE_VAR,
      floorPath: suite.list,
      headFloor: Object.keys(lib.parseBeyondFullTree(text)),
      parse: (t) => Object.keys(lib.parseBeyondFullTree(t)),
      grown: newKeys,
      repoRoot: REPO_ROOT,
      env: process.env,
    });
    // The introducing change: a base without the comparison's helper.
    const introducing = result.ref && !readFileAtBase(REPO_ROOT, result.ref, HELPER_REL).ok;
    expect(Boolean(introducing) || result.ok, result.lines.join("\n")).toBe(true);
  });
});
