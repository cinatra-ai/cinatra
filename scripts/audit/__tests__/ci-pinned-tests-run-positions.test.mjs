// WHERE A COMMAND CAN STAND IN A WORKFLOW (cinatra#5528, Done-when line 3:
// "The workflow is read with a YAML parser, and only `run` positions count as
// commands").
//
// Proves, through the checker's real entry (resolveWorkflowPins of
// scripts/audit/ci-pinned-tests-exist.mjs) on made-up workflows: a test command
// written in a `name`, an `env` value, a YAML comment, a `with` input or inside
// another key's block scalar is not read; the same command as a step's `run`
// (block scalar, folded scalar, one line) is. On the real workflows, against
// the `run:` key lines the earlier line walk read: the parser adds no
// position, and each position only the walk read is one its own step reading
// (runKeyIsStep) does not take as a step (today one: a job `outputs: run:`
// expression in works-after-proof.yml).

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as checker from "../ci-pinned-tests-exist.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TRACKED = ["src/run-block.test.ts", "src/run-folded.test.ts", "src/run-line.test.ts", "src/in-name.test.ts", "src/in-env.test.ts", "src/env-run-key.test.ts", "src/in-comment.test.ts", "src/with-run-key.test.ts", "src/in-other-block.test.ts"];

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
    expect(() => checker.extractRunBlocks(job("      - { run: pnpm exec vitest run src/run-line.test.ts }\n"))).toThrow(/line 6: a step `run` in a form this reader does not take/);
    expect(() => checker.extractRunBlocks("jobs: [unclosed\n")).toThrow(/not valid YAML/);
  });
});

describe("the real workflows: the parser drops no step `run` (cinatra#5528)", () => {
  it("the parser adds no position to the earlier line walk's, and drops only positions that are not steps", () => {
    expect(typeof checker.parsedRunPositions, "parsedRunPositions is exported").toBe("function");
    const dir = join(REPO_ROOT, ".github", "workflows");
    let total = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
      const text = readFileSync(join(dir, file), "utf8");
      const lines = text.split("\n");
      // The earlier walk: a `run:` key line, and when it opens a block scalar,
      // the deeper-indented lines after it skipped.
      const walked = [];
      const notStep = new Set();
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)(- )?["']?run["']?:\s?(.*)$/);
        if (!m) continue;
        walked.push(i + 1);
        if (!checker.runKeyIsStep(lines, i, m[1].length + (m[2] ? 2 : 0))) notStep.add(i + 1);
        if (m[3].trim() && !/^[|>][+-]?\d*\s*$/.test(m[3].trim())) continue;
        const keyIndent = m[1].length + (m[2] ? 2 : 0);
        while (i + 1 < lines.length && (lines[i + 1].trim() === "" || lines[i + 1].length - lines[i + 1].trimStart().length > keyIndent)) i++;
      }
      const parsed = [...checker.parsedRunPositions(text).keys()];
      expect(parsed.filter((l) => !walked.includes(l)), `${file}: positions the walk did not read`).toEqual([]);
      expect(walked.filter((l) => !parsed.includes(l) && !notStep.has(l)), `${file}: step positions the parser dropped`).toEqual([]);
      total += parsed.length;
    }
    expect(total).toBeGreaterThan(0);
  });
});
