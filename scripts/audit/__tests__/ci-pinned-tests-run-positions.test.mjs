// WHERE A COMMAND CAN STAND IN A WORKFLOW (cinatra#5528, Done-when line 3:
// "The workflow is read with a YAML parser, and only `run` positions count as
// commands").
//
// Proves, through the checker's real entry (resolveWorkflowPins of
// scripts/audit/ci-pinned-tests-exist.mjs) on made-up workflows: a test command
// written in a `name`, an `env` value, a YAML comment, a `with` input or inside
// another key's block scalar is not read; the same command as a step's `run`
// (block scalar, folded scalar, one line) is; `jobs` and `steps` keys however
// spelled carry their steps to the enforcing reading. On the real workflows:
// the positions the checker reports are exactly the step `run` values of the
// parsed documents (walked here with the `yaml` API alone), and no documented
// refusal occurs.

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

import * as checker from "../ci-pinned-tests-exist.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TRACKED = ["packages/p/src/pkg-only.test.ts", "src/pkg-only.test.ts", "src/run-block.test.ts", "src/run-folded.test.ts", "src/run-line.test.ts", "src/in-name.test.ts", "src/in-env.test.ts", "src/env-run-key.test.ts", "src/in-comment.test.ts", "src/with-run-key.test.ts", "src/in-other-block.test.ts"];

/** The files the checker reads as pinned in one made-up workflow. */
function pinned(yamlText) {
  const root = mkdtempSync(join(tmpdir(), "run-positions-"));
  const dir = join(root, ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "w.yml"), yamlText);
  const { resolved, missing } = checker.resolveWorkflowPins(root, dir, TRACKED, new Map());
  return [...resolved, ...missing.map((m) => m.resolved)].sort();
}

const job = (steps) => `on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;

describe("only a step's `run` is read as commands (cinatra#5528)", () => {
  it("reads the command in a block scalar, a folded scalar and a one-line `run` (guard: also read before the parser)", () => {
    const steps = [
      "      - run: |",
      "          pnpm exec vitest run src/run-block.test.ts",
      "      - run: >-",
      "          pnpm exec vitest run",
      "          src/run-folded.test.ts",
      "      - run: pnpm exec vitest run src/run-line.test.ts",
      "",
    ].join("\n");
    expect(pinned(job(steps))).toEqual(["src/run-block.test.ts", "src/run-folded.test.ts", "src/run-line.test.ts"]);
  });

  it("does not read a command in a `name`, an `env` value or a YAML comment (guard: the line walk did not either)", () => {
    const steps = [
      "      # run: pnpm exec vitest run src/in-comment.test.ts",
      "      - name: pnpm exec vitest run src/in-name.test.ts",
      "        env:",
      "          CMD: pnpm exec vitest run src/in-env.test.ts",
      "        run: echo ok",
      "",
    ].join("\n");
    expect(pinned(job(steps))).toEqual([]);
  });

  it("does not read a `run` key inside `env` or `with`, nor text inside another key's block scalar", () => {
    const steps = [
      "      - uses: actions/github-script@0000000000000000000000000000000000000000 # v0",
      "        env:",
      "          run: pnpm exec vitest run src/env-run-key.test.ts",
      "        with:",
      "          run: pnpm exec vitest run src/with-run-key.test.ts",
      "          script: |",
      "            run: pnpm exec vitest run src/in-other-block.test.ts",
      "",
    ].join("\n");
    expect(pinned(job(steps))).toEqual([]);
  });

  it("refuses, by line, a step `run` in a flow mapping, and a workflow the parser rejects", () => {
    expect(typeof checker.parsedRunPositions, "parsedRunPositions is exported").toBe("function");
    expect(() => checker.extractRunBlocks(job("      - { run: pnpm exec vitest run src/run-line.test.ts }\n"))).toThrow(/line 6: a step written as a flow mapping/);
    expect(() => checker.extractRunBlocks("jobs: [unclosed\n")).toThrow(/not valid YAML/);
  });
});

describe("every spelling of a step's `run` the parser accepts (cinatra#5528)", () => {
  const T = "src/run-line.test.ts";
  const one = (stepLines) => job(`${stepLines.join("\n")}\n`);
  const reads = (stepLines) => expect(pinned(one(stepLines)), stepLines.join(" / ")).toEqual([T]);
  const ignores = (yamlText) => {
    expect(() => checker.extractRunBlocks(yamlText)).not.toThrow();
    expect(pinned(yamlText)).toEqual([]);
  };

  it("reads `- run : cmd`, a key with a space before its colon", () => {
    reads([`      - run : pnpm exec vitest run ${T}`]);
  });

  it("reads a quoted key, an explicit `? run` key, a key with a comment or a tag on its value", () => {
    reads([`      - "run": pnpm exec vitest run ${T}`]);
    reads([`      - 'run': pnpm exec vitest run ${T}`]);
    reads(["      - ? run", `        : pnpm exec vitest run ${T}`]);
    reads(["      - run: # the file", `          pnpm exec vitest run ${T}`]);
    reads([`      - run: !!str pnpm exec vitest run ${T}`]);
  });

  it("reads the step's `working-directory` beside a spaced or explicit key, from the step's own column", () => {
    for (const key of ["      - run : pnpm exec vitest run src/pkg-only.test.ts", "      - ? run\n        : pnpm exec vitest run src/pkg-only.test.ts"]) {
      expect(pinned(one([key, "        working-directory: packages/p"])), key).toEqual(["packages/p/src/pkg-only.test.ts"]);
    }
  });

  it("reads every scalar style: |-, |+, |2, >, plain on several lines, single and double quoted", () => {
    reads(["      - run: |-", `          pnpm exec vitest run ${T}`]);
    reads(["      - run: |+", `          pnpm exec vitest run ${T}`, ""]);
    reads(["      - run: |2", `          pnpm exec vitest run ${T}`]);
    reads(["      - run: >", "          pnpm exec vitest run", `          ${T}`]);
    reads(["      - run: pnpm exec vitest run", `          ${T}`]);
    reads([`      - run: 'pnpm exec vitest run ${T}'`]);
    reads([`      - run: "pnpm exec vitest run ${T}"`]);
  });

  it("does not read, and does not throw on, a `run` by alias or merge key, an empty `run`, a step that is not a mapping", () => {
    ignores(`x-cmd: &cmd pnpm exec vitest run ${T}\nx-step: &step { run: pnpm exec vitest run ${T} }\n${one(["      - run: *cmd", "      - <<: *step", "        name: merged", "      - run:", "      - just a string"])}`);
  });

  it("does not throw on a workflow without `jobs`, a job without `steps` (a reusable workflow caller) or `steps` that is not a sequence", () => {
    ignores("on: [pull_request]\n");
    ignores("on: [pull_request]\njobs: []\n");
    ignores("on: [pull_request]\njobs:\n  call:\n    uses: ./.github/workflows/w.yml\n  odd:\n    steps: none\n");
  });

  it("refuses, by line, a flow-mapping step and a `run` that is not a scalar; a duplicate key is invalid YAML", () => {
    expect(() => checker.extractRunBlocks(one([`      - { run: pnpm exec vitest run ${T} }`]))).toThrow(/line 6: a step written as a flow mapping/);
    expect(() => checker.extractRunBlocks(one(["      - run: [a, b]"]))).toThrow(/line 6: a step `run` whose value is not a scalar/);
    expect(() => checker.extractRunBlocks(one(["      - run: echo a", "        run: echo b"]))).toThrow(/not valid YAML/);
  });
});

describe("`jobs` and `steps` keys however spelled carry their steps to the enforcing reading (cinatra#5528)", () => {
  const seg = "pnpm exec vitest run src/run-line.test.ts";
  /** The enforcing segments (the checker's direction 3 reading) of one made-up workflow. */
  const enforced = (yamlText) => {
    const dir = join(mkdtempSync(join(tmpdir(), "run-positions-")), ".github", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "w.yml"), yamlText);
    return [...checker.enforcingRunnerSegments(dir)].map((x) => x.seg);
  };
  const wf = ({ jobsKey = "jobs:", jobKey = "j:", stepsKey = "steps:" } = {}) =>
    `on: [pull_request]\n${jobsKey}\n  ${jobKey}\n    runs-on: ubuntu-latest\n    ${stepsKey}\n      - run: ${seg}\n`;

  it("counts an enforcing runner under `steps: # comment`", () => {
    expect(enforced(wf({ stepsKey: "steps: # the steps" }))).toEqual([seg]);
  });

  it("counts it under `steps :`, `\"steps\":`, `jobs: # comment` and a job key that needs quoting", () => {
    expect(enforced(wf({ stepsKey: "steps :" }))).toEqual([seg]);
    expect(enforced(wf({ stepsKey: '"steps":' }))).toEqual([seg]);
    expect(enforced(wf({ jobsKey: "jobs: # the jobs" }))).toEqual([seg]);
    expect(enforced(wf({ jobKey: '"job.one":' }))).toEqual([seg]);
  });

  it("reads the step's and the job's keys from the parsed nodes: a quoted `if: 'false'`, a `continue-on-error` job, a Windows job", () => {
    expect(enforced(wf().replace(`      - run: ${seg}`, `      - if: 'false'\n        run: ${seg}`))).toEqual([]);
    expect(enforced(wf().replace("    runs-on: ubuntu-latest", "    runs-on: ubuntu-latest\n    continue-on-error: true"))).toEqual([]);
    expect(enforced(wf().replace("runs-on: ubuntu-latest", "runs-on: windows-latest"))).toEqual([]);
  });
});

/** The step `run` lines of one workflow text, walked with the `yaml` API alone (no source pattern). */
function stepRunLines(text) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const jobs = isMap(doc.contents) ? doc.contents.get("jobs", true) : null;
  const out = [];
  for (const job of isMap(jobs) ? jobs.items : []) {
    const steps = isMap(job.value) ? job.value.get("steps", true) : null;
    for (const step of isSeq(steps) ? steps.items : []) {
      const pair = isMap(step) ? step.items.find((p) => isScalar(p.key) && p.key.value === "run") : null;
      if (pair && isScalar(pair.value) && !isAlias(pair.value) && pair.value.value != null) out.push(lineCounter.linePos(pair.key.range[0]).line);
    }
  }
  return out.sort((a, b) => a - b);
}

/** For every workflow in `dir`: the checker's positions are exactly the parsed step `run` lines, and no refusal is thrown. */
function positionsHold(dir) {
  let total = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
    const text = readFileSync(join(dir, file), "utf8");
    expect(() => checker.extractRunBlocks(text), file).not.toThrow();
    expect([...checker.parsedRunPositions(text).keys()].sort((a, b) => a - b), file).toEqual(stepRunLines(text));
    total += stepRunLines(text).length;
  }
  return total;
}

describe("the real workflows (cinatra#5528)", () => {
  it("the checker's positions are exactly the step `run` values of the parsed documents, and no refusal occurs", () => {
    expect(typeof checker.parsedRunPositions, "parsedRunPositions is exported").toBe("function");
    expect(positionsHold(join(REPO_ROOT, ".github", "workflows"))).toBeGreaterThan(0);
  });

  it("stays green when a real step's key is rewritten as `run : …` (a copy in a made-up tree)", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "run-positions-real-")), "workflows");
    mkdirSync(dir);
    copyFileSync(join(REPO_ROOT, ".github", "workflows", "build-image.yml"), join(dir, "build-image.yml"));
    const text = readFileSync(join(dir, "build-image.yml"), "utf8");
    const key = "\n        run: ";
    const at = text.indexOf(key);
    expect(at, "build-image.yml holds a step `run: `").toBeGreaterThan(0);
    writeFileSync(join(dir, "build-image.yml"), `${text.slice(0, at)}\n        run : ${text.slice(at + key.length)}`);
    expect(positionsHold(dir)).toBe(stepRunLines(text).length);
  });
});
