// WHERE A COMMAND CAN STAND IN A WORKFLOW (cinatra#5528, Done-when line 3:
// "The workflow is read with a YAML parser, and only `run` positions count as
// commands").
//
// Proves, through the checker's real entries (resolveWorkflowPins and
// enforcingRunnerSegments of scripts/audit/ci-pinned-tests-exist.mjs) on
// made-up workflows: a step's `run` is read in every spelling of its key and
// every scalar style the parser accepts; command-shaped text in a `name`, an
// `env` value, a `with` input, a comment or another key's block scalar is not
// read; `jobs` and `steps` keys spelled with a comment, a space or quotes
// still lead to an enforcing runner; the tolerances and the refusals by name.
// On the real workflows: the checker's run positions and texts equal an
// independent walk of the parsed documents written with the `yaml` API alone,
// and a copy of a real workflow with one key rewritten as `run :` reads the
// same pins and enforcing runners.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

import * as checker from "../ci-pinned-tests-exist.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const T = "src/run-line.test.ts";
const TRACKED = ["packages/p/src/pkg-only.test.ts", "src/pkg-only.test.ts", T, "src/run-block.test.ts", "src/run-folded.test.ts", "src/in-name.test.ts", "src/in-env.test.ts", "src/env-run-key.test.ts", "src/in-comment.test.ts", "src/with-run-key.test.ts", "src/in-other-block.test.ts"];

/** A made-up workflows folder holding one file `w.yml`. */
function tree(yamlText) {
  const dir = join(mkdtempSync(join(tmpdir(), "run-positions-")), ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "w.yml"), yamlText);
  return dir;
}

/** The files the checker reads as pinned in one made-up workflow (direction 1). */
function pinned(yamlText) {
  const dir = tree(yamlText);
  const { resolved, missing } = checker.resolveWorkflowPins(dirname(dirname(dir)), dir, TRACKED, new Map());
  return [...resolved, ...missing.map((m) => m.resolved)].sort();
}

/** The enforcing runner segments the checker counts in one made-up workflow (direction 3). */
function enforced(yamlText) {
  return [...checker.enforcingRunnerSegments(tree(yamlText))].map((x) => x.seg);
}

const job = (steps) => `on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
const one = (stepLines) => job(`${stepLines.join("\n")}\n`);
const reads = (stepLines) => expect(pinned(one(stepLines)), stepLines.join(" / ")).toEqual([T]);

describe("every spelling of a step's `run` key the parser accepts is read (cinatra#5528)", () => {
  it("`- run : cmd`, a space before the colon", () => {
    reads([`      - run : pnpm exec vitest run ${T}`]);
  });

  it("a double-quoted and a single-quoted key", () => {
    reads([`      - "run": pnpm exec vitest run ${T}`]);
    reads([`      - 'run': pnpm exec vitest run ${T}`]);
  });

  it("an explicit `? run` key", () => {
    reads(["      - ? run", `        : pnpm exec vitest run ${T}`]);
  });

  it("a comment after the key, the value on the next line", () => {
    reads(["      - run: # the file", `          pnpm exec vitest run ${T}`]);
  });

  it("the step's `working-directory` still applies beside a spaced or explicit key (the step's column from the parser)", () => {
    for (const key of ["      - run : pnpm exec vitest run src/pkg-only.test.ts", "      - ? run\n        : pnpm exec vitest run src/pkg-only.test.ts"]) {
      expect(pinned(one([key, "        working-directory: packages/p"])), key).toEqual(["packages/p/src/pkg-only.test.ts"]);
    }
  });
});

describe("every scalar style of a step's `run` value is read (cinatra#5528)", () => {
  it("a literal block with each indicator: |, |-, |+, |2", () => {
    reads(["      - run: |", `          pnpm exec vitest run ${T}`]);
    reads(["      - run: |-", `          pnpm exec vitest run ${T}`]);
    reads(["      - run: |+", `          pnpm exec vitest run ${T}`, ""]);
    reads(["      - run: |2", `          pnpm exec vitest run ${T}`]);
  });

  it("a folded block (>, >-), one command over several lines", () => {
    reads(["      - run: >", "          pnpm exec vitest run", `          ${T}`]);
    reads(["      - run: >-", "          pnpm exec vitest run", `          ${T}`]);
  });

  it("a plain scalar over several lines", () => {
    reads(["      - run: pnpm exec vitest run", `          ${T}`]);
  });

  it("a single-quoted and a double-quoted value", () => {
    reads([`      - run: 'pnpm exec vitest run ${T}'`]);
    reads([`      - run: "pnpm exec vitest run ${T}"`]);
  });
});

describe("command-shaped text outside a step's `run` is not a command (cinatra#5528)", () => {
  it("not in a `name`, an `env` value or a YAML comment", () => {
    const yamlText = one([
      "      # run: pnpm exec vitest run src/in-comment.test.ts",
      "      - name: pnpm exec vitest run src/in-name.test.ts",
      "        env:",
      "          CMD: pnpm exec vitest run src/in-env.test.ts",
      "        run: echo ok",
    ]);
    expect(pinned(yamlText)).toEqual([]);
    expect(enforced(yamlText)).toEqual(["echo ok"]);
  });

  it("not a `run` key inside `env` or `with`, nor text inside another key's block scalar", () => {
    const yamlText = one([
      "      - uses: actions/github-script@0000000000000000000000000000000000000000 # v0",
      "        env:",
      "          run: pnpm exec vitest run src/env-run-key.test.ts",
      "        with:",
      "          run: pnpm exec vitest run src/with-run-key.test.ts",
      "          script: |",
      "            run: pnpm exec vitest run src/in-other-block.test.ts",
    ]);
    expect(pinned(yamlText)).toEqual([]);
    expect(enforced(yamlText)).toEqual([]);
  });
});

describe("`jobs` and `steps` keys however spelled lead to an enforcing runner that is counted (cinatra#5528)", () => {
  const seg = `pnpm exec vitest run ${T}`;
  const wf = ({ jobsKey = "jobs:", jobKey = "j:", stepsKey = "steps:" } = {}) =>
    `on: [pull_request]\n${jobsKey}\n  ${jobKey}\n    runs-on: ubuntu-latest\n    ${stepsKey}\n      - run: ${seg}\n`;

  it("`steps: # comment`", () => {
    expect(enforced(wf({ stepsKey: "steps: # the steps" }))).toEqual([seg]);
  });
  it("`steps :`", () => {
    expect(enforced(wf({ stepsKey: "steps :" }))).toEqual([seg]);
  });
  it("`\"steps\":`", () => {
    expect(enforced(wf({ stepsKey: '"steps":' }))).toEqual([seg]);
  });
  it("`jobs: # comment`", () => {
    expect(enforced(wf({ jobsKey: "jobs: # the jobs" }))).toEqual([seg]);
  });
  it("a quoted job key", () => {
    expect(enforced(wf({ jobKey: '"unit":' }))).toEqual([seg]);
    expect(enforced(wf({ jobKey: "'unit':" }))).toEqual([seg]);
  });

  it("the step's and the job's other keys still apply to a `run :` step: `if: false`, `continue-on-error: true`, a Windows job", () => {
    const spaced = wf().replace(`      - run: ${seg}`, `      - run : ${seg}`);
    expect(enforced(spaced)).toEqual([seg]);
    expect(enforced(spaced.replace(`      - run : ${seg}`, `      - if: false\n        run : ${seg}`))).toEqual([]);
    expect(enforced(spaced.replace("    runs-on: ubuntu-latest", "    runs-on: ubuntu-latest\n    continue-on-error: true"))).toEqual([]);
    expect(enforced(spaced.replace("runs-on: ubuntu-latest", "runs-on: windows-latest"))).toEqual([]);
  });
});

describe("tolerances: not read, and no error (cinatra#5528)", () => {
  const ignores = (yamlText) => {
    expect(() => checker.extractRunBlocks(yamlText)).not.toThrow();
    expect(pinned(yamlText)).toEqual([]);
  };
  it("a workflow without `jobs`", () => {
    ignores("on: [pull_request]\n");
    ignores("on: [pull_request]\njobs: []\n");
  });
  it("a job without `steps` (a reusable workflow caller)", () => {
    ignores("on: [pull_request]\njobs:\n  call:\n    uses: ./.github/workflows/w.yml\n");
  });
  it("`steps` that is not a sequence", () => {
    ignores("on: [pull_request]\njobs:\n  odd:\n    runs-on: ubuntu-latest\n    steps: none\n");
  });
  it("a step that is not a mapping", () => {
    ignores(one([`      - pnpm exec vitest run ${T}`]));
  });
  it("an empty `run`", () => {
    ignores(one(["      - run:", "      - run: ''"]));
  });
  it("a `run` given by an alias", () => {
    ignores(`x-cmd: &cmd pnpm exec vitest run ${T}\n${one(["      - run: *cmd"])}`);
  });
  it("a `run` given through a merge key", () => {
    ignores(`x-step: &step { run: pnpm exec vitest run ${T} }\n${one(["      - <<: *step", "        name: merged"])}`);
  });
});

describe("refusals, by name (cinatra#5528)", () => {
  it("a `run` whose value is a sequence or a mapping, naming its line", () => {
    expect(() => checker.extractRunBlocks(one(["      - run: [a, b]"]))).toThrow(/line 6: a step `run` whose value is not a scalar/);
    expect(() => checker.extractRunBlocks(one(["      - run:", "          a: b"]))).toThrow(/line 6: a step `run` whose value is not a scalar/);
  });
  it("invalid YAML", () => {
    expect(() => checker.extractRunBlocks("jobs: [unclosed\n")).toThrow(/not valid YAML/);
  });
  it("a second `run`, `steps` or `jobs` key in one mapping, naming its line", () => {
    expect(() => checker.extractRunBlocks(one(["      - run: echo a", "        run: echo b"]))).toThrow(/line 7: a second `run` key/);
    expect(() => checker.extractRunBlocks(`${one(["      - run: echo a"])}    steps:\n      - run: echo b\n`)).toThrow(/line 7: a second `steps` key/);
    expect(() => checker.extractRunBlocks(`${one(["      - run: echo a"])}jobs:\n  k:\n    steps: []\n`)).toThrow(/line 7: a second `jobs` key/);
  });
  it("another duplicate key (an `env` entry written twice) is not an error, and the step is read (guard)", () => {
    const yamlText = one(["      - env:", "          A: 1", "          A: 2", `        run: pnpm exec vitest run ${T}`]);
    expect(pinned(yamlText)).toEqual([T]);
  });
});

describe("a flow-style step's `run` is read like a block-style step's (cinatra#5528)", () => {
  const seg = `pnpm exec vitest run ${T}`;
  const pkgSeg = "pnpm exec vitest run src/pkg-only.test.ts";
  /** What the checker reads of one step: its pins, its enforcing runners, and the block fields. */
  const reading = (yamlText) => ({
    pins: pinned(yamlText),
    runners: enforced(yamlText),
    blocks: checker.extractRunBlocks(yamlText).map(({ body, baseCwd, baseCwdUnknown, nonBlocking, shell, isStep, linuxRunner }) => ({ body, baseCwd, baseCwdUnknown, nonBlocking, shell, isStep, linuxRunner })),
  });
  /** The same step written block style ([key, value] pairs, `run` first) and flow style. */
  const twins = (pairs) => [
    one(pairs.map(([k, v], n) => `${n === 0 ? "      - " : "        "}${k}: ${v}`)),
    one([`      - { ${pairs.map(([k, v]) => `${k}: ${v}`).join(", ")} }`]),
  ];
  const sameAsBlock = (pairs, expected) => {
    const [block, flow] = twins(pairs);
    expect(reading(flow), flow).toEqual(reading(block));
    expect(reading(flow), flow).toMatchObject(expected);
  };

  it("`- { run: … }`", () => {
    sameAsBlock([["run", seg]], { pins: [T], runners: [seg] });
  });
  it("with `if: false` (not read) and `if: always()` (read)", () => {
    sameAsBlock([["run", seg], ["if", "false"]], { pins: [], runners: [] });
    sameAsBlock([["run", seg], ["if", "always()"]], { pins: [T], runners: [seg] });
  });
  it("with `working-directory`", () => {
    sameAsBlock([["run", pkgSeg], ["working-directory", "packages/p"]], { pins: ["packages/p/src/pkg-only.test.ts"] });
  });
  it("with `continue-on-error: true` (not an enforcing runner) and `false` (enforcing)", () => {
    sameAsBlock([["run", seg], ["continue-on-error", "true"]], { pins: [T], runners: [] });
    sameAsBlock([["run", seg], ["continue-on-error", "false"]], { pins: [T], runners: [seg] });
  });
  it("with `shell: pwsh` (not an enforcing runner)", () => {
    sameAsBlock([["run", seg], ["shell", "pwsh"]], { pins: [T], runners: [] });
  });
  it("two flow steps on one line are both read", () => {
    expect(pinned(job(`      - { run: pnpm exec vitest run ${T} }\n      - { run: pnpm exec vitest run src/run-block.test.ts }\n`))).toEqual(["src/run-block.test.ts", T]);
    expect(pinned(job(`      - name: two\n        run: echo ok\n`).replace("    steps:\n      - name: two\n        run: echo ok\n", `    steps: [{ run: pnpm exec vitest run ${T} }, { run: pnpm exec vitest run src/run-block.test.ts }]\n`))).toEqual(["src/run-block.test.ts", T]);
  });
  it("a flow-style job: its `if`, `continue-on-error` and `runs-on` are read from its node, as a block job's are from its lines", () => {
    const blockJob = (extra) => `on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: ${seg}\n`;
    const flowJob = (extra) => `on: [pull_request]\njobs:\n  j: { runs-on: ubuntu-latest, ${extra}steps: [{ run: ${seg} }] }\n`;
    for (const [b, f, runners] of [
      ["", "", [seg]],
      ["    if: false\n", "if: false, ", []],
      ["    continue-on-error: true\n", "continue-on-error: true, ", []],
    ]) {
      expect(reading(flowJob(f)), f).toEqual(reading(blockJob(b)));
      expect(enforced(flowJob(f)), f).toEqual(runners);
    }
    const windows = (t) => t.replace("ubuntu-latest", "windows-latest");
    expect(reading(windows(flowJob("")))).toEqual(reading(windows(blockJob(""))));
    expect(enforced(windows(flowJob("")))).toEqual([]);
    const list = (t) => t.replace("runs-on: ubuntu-latest", "runs-on: [self-hosted, linux]");
    expect(reading(list(flowJob("")))).toEqual(reading(list(blockJob(""))));
    expect(enforced(list(flowJob("")))).toEqual([seg]);
  });
});

describe("a runner is Linux only when one of its labels says so, for every form of `runs-on` (cinatra#5528, cinatra#5641)", () => {
  const seg = `pnpm exec vitest run ${T}`;
  const blocksOf = (yamlText) => checker.extractRunBlocks(yamlText).map(({ body, nonBlocking, shell, linuxRunner }) => ({ body, nonBlocking, shell, linuxRunner }));
  /** One job running `seg`, its `runs-on` written as a block scalar or inline list, a block list, and a flow-style job. */
  const forms = (labels) => {
    const inline = labels.length === 1 ? labels[0] : `[${labels.join(", ")}]`;
    return {
      block: `on: [pull_request]\njobs:\n  j:\n    runs-on: ${inline}\n    steps:\n      - run: ${seg}\n`,
      blockList: `on: [pull_request]\njobs:\n  j:\n    runs-on:\n${labels.map((l) => `      - ${l}\n`).join("")}    steps:\n      - run: ${seg}\n`,
      flowJob: `on: [pull_request]\njobs:\n  j: { runs-on: ${inline}, steps: [{ run: ${seg} }] }\n`,
    };
  };
  const readsAs = (labels, linux) => {
    const f = forms(labels);
    for (const [name, yamlText] of Object.entries(f)) {
      expect(enforced(yamlText), `${name}: ${labels.join(",")}`).toEqual(linux ? [seg] : []);
      expect(blocksOf(yamlText), `${name}: ${labels.join(",")}`).toEqual(blocksOf(f.block));
    }
  };

  it("`[self-hosted, windows-linux-tools]` is not Linux: no package run there is credited under Bash rules (block, block list, flow job)", () => {
    readsAs(["self-hosted", "windows-linux-tools"], false);
  });
  it("`[self-hosted, windows, windows-linux-tools]` is not Linux (block, block list, flow job)", () => {
    readsAs(["self-hosted", "windows", "windows-linux-tools"], false);
  });
  it("`ubuntu-latest`, `ubuntu-24.04` and `[self-hosted, linux, x64]` are Linux (guard: read so before as well)", () => {
    readsAs(["ubuntu-latest"], true);
    readsAs(["ubuntu-24.04"], true);
    readsAs(["self-hosted", "linux", "x64"], true);
  });
});

describe("the worker-cap gate's reading is unchanged by this pull request (cinatra#5528)", () => {
  // vitest-worker-cap.mjs reads the same blocks but keeps its own step test
  // (runKeyIsStep), so its inventory stays what it was on main. A step whose
  // items stand at indent 4 under `steps:` was not in that inventory before
  // and is not now; reading it is that gate's own next stage, not this
  // change's. This case pins that the gate is unchanged and does not stop.
  it("a step its own reader did not read before is still not inventoried, and the gate does not stop (guard)", async () => {
    const { deriveInventory } = await import("../vitest-worker-cap.mjs");
    const yamlText = "on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n    - name: browser\n      run: pnpm exec playwright test -c tests/e2e/config/design.config.ts\n";
    expect(checker.extractRunBlocks(yamlText).map((b) => [b.startLine, b.isStep])).toEqual([[7, true]]);
    const { entries, errors } = deriveInventory(REPO_ROOT, tree(yamlText));
    expect({ entries, errors }).toEqual({ entries: [], errors: [] });
  });
});

/** [line, text] pairs in one order (two flow steps can share a line). */
const byLineThenText = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** The step `run` lines and texts of one workflow, walked with the `yaml` API alone (no source pattern, no checker code). */
function walkedRuns(text) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const out = [];
  const jobs = isMap(doc.contents) ? doc.contents.get("jobs", true) : null;
  for (const jobPair of isMap(jobs) ? jobs.items : []) {
    const steps = isMap(jobPair.value) ? jobPair.value.get("steps", true) : null;
    for (const step of isSeq(steps) ? steps.items : []) {
      if (!isMap(step)) continue;
      for (const pair of step.items) {
        if (!isScalar(pair.key) || pair.key.value !== "run" || !isScalar(pair.value) || isAlias(pair.value)) continue;
        if (pair.value.value === null || pair.value.value === undefined) continue;
        out.push([lineCounter.linePos(pair.key.range[0]).line, String(pair.value.value)]);
      }
    }
  }
  return out.sort(byLineThenText);
}

/** The checker's run positions of one workflow text, as [line, text]. */
function checkerRuns(text) {
  return [...checker.parsedRunPositions(text).values()].map(({ line, text: body }) => [line, body]).sort(byLineThenText);
}

describe("the real workflows (cinatra#5528)", () => {
  const WORKFLOWS = join(REPO_ROOT, ".github", "workflows");

  it("the checker's run positions and texts equal an independent walk of each parsed workflow, and no refusal occurs", () => {
    expect(typeof checker.parsedRunPositions, "parsedRunPositions is exported").toBe("function");
    let total = 0;
    for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
      const text = readFileSync(join(WORKFLOWS, file), "utf8");
      expect(() => checker.extractRunBlocks(text), file).not.toThrow();
      const walked = walkedRuns(text);
      expect(checkerRuns(text), file).toEqual(walked);
      total += walked.length;
    }
    expect(total).toBeGreaterThan(0);
  });

  it("a copy of build-image.yml with its pinned-test step's key rewritten as `run :` reads the same pins and enforcing runners", () => {
    const original = readFileSync(join(WORKFLOWS, "build-image.yml"), "utf8");
    const step = "        run: pnpm exec vitest run scripts/audit/__tests__/ci-pinned-tests-exist.test.mjs --no-coverage\n";
    expect(original.split(step).length, "build-image.yml holds that step once").toBe(2);
    const rewritten = original.replace(step, step.replace("run: ", "run : "));
    const tracked = checker.trackedTestPaths(REPO_ROOT);
    const pkgDirs = checker.workspacePackageDirs(REPO_ROOT);
    const read = (text) => {
      const dir = join(mkdtempSync(join(tmpdir(), "run-positions-real-")), "workflows");
      mkdirSync(dir);
      writeFileSync(join(dir, "build-image.yml"), text);
      const { resolved } = checker.resolveWorkflowPins(REPO_ROOT, dir, tracked, pkgDirs);
      return { pins: [...resolved].sort(), runners: [...checker.enforcingRunnerSegments(dir)].map((x) => x.seg).sort() };
    };
    const before = read(original);
    const after = read(rewritten);
    expect(before.pins).toContain("scripts/audit/__tests__/ci-pinned-tests-exist.test.mjs");
    expect(after).toEqual(before);
    expect(checkerRuns(rewritten)).toEqual(walkedRuns(rewritten));
  });
});
