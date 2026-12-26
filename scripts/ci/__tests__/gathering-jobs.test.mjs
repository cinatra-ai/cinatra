// Each gathering job has one accepted condition and one accepted set of steps.
// Any change to either, even a harmless one, requires updating the expectation
// in the same pull request. This test does not execute the scripts.
// The one call of the design selector is held to one exact text as well.
// As GitHub documents, a matrix job reports one combined result.
// https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#needs-context
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse as parseYaml, parseDocument } from "yaml";

function workflow(file) {
  const url = new URL(`../../../.github/workflows/${file}`, import.meta.url);
  const jobs = parseDocument(readFileSync(url, "utf8")).get("jobs");
  return (name) => {
    const entry = jobs.items.find(({ value }) => value.get("name") === name);
    expect(entry, name).toBeDefined();
    return [entry.key.value, entry.value.toJSON()];
  };
}

const build = workflow("build-image.yml");
const design = workflow("design-visual-verify.yml");
const pixels = ["/design-fixtures pixel-diff + axe, shard ${{ matrix.shard }} of 2"];
const matrix = { shard: [1, 2] };

it.each([
  ["Presence-degraded agents unit suite (required-only universe)", build, [
    "Presence-degraded agents unit suite, shard 1 of 2 (required-only universe)",
    "Presence-degraded agents unit suite, shard 2 of 2 (required-only universe)",
  ], undefined, "${{ always() && needs.detect.outputs.skip_runtime != 'true' }}", [
    {
      name: "Gate - both agents unit suite shards must have succeeded",
      run: "fail=0\n" +
        "for pair in \"detect=${{ needs.detect.result }}\" \"shard-1=${{ needs['presence-degraded-agents-suite-1'].result }}\" \"shard-2=${{ needs['presence-degraded-agents-suite-2'].result }}\"; do\n" +
        "  case \"$pair\" in *\"=success\") ;; *) echo \"::error::prerequisite not green: $pair\"; fail=1;; esac\n" +
        "done\n" +
        "[ \"$fail\" = 0 ] && echo \"both agents unit suite shards green\"\n" +
        "exit \"$fail\"\n",
    },
  ]],
  ["/design-fixtures pixel-diff + axe", design, pixels, matrix, "${{ ((always() && (needs.select.result != 'success' || needs.select.outputs.mode != 'none')) && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}", [
    {
      name: "Gate - selection and both design shards must have succeeded",
      run: "[[ \"${{ needs.select.result }}\" == success && \"${{ needs['pixel-diff'].result }}\" == success ]]\n",
    },
  ]],
  ["design suite verdict", design, pixels, matrix, "${{ (always()) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}", [
    {
      name: "Guard — the selection must have been taken",
      if: "${{ needs.select.result != 'success' }}",
      run: "echo \"::error::The design suite selection did not succeed (result=${{ needs.select.result }}). Refusing to report the suite as healthy.\"\n" +
        "exit 1\n",
    },
    {
      name: "Guard — a selected suite must have passed",
      if: "${{ needs.select.outputs.mode != 'none' && needs['pixel-diff'].result != 'success' }}",
      run: "echo \"::error::The design suite was selected (mode=${{ needs.select.outputs.mode }}) but did not pass (result=${{ needs['pixel-diff'].result }}).\"\n" +
        "exit 1\n",
    },
    {
      name: "Report",
      env: {
        PLAN_MODE: "${{ needs.select.outputs.mode }}",
        PLAN_SUMMARY: "${{ needs.select.outputs.summary }}",
        SUITE_RESULT: "${{ needs['pixel-diff'].result }}",
        EVENT_NAME: "${{ github.event_name }}",
      },
      run: "echo \"design suite verdict on ${EVENT_NAME}: mode=${PLAN_MODE}, suite=${SUITE_RESULT} — ${PLAN_SUMMARY}\" >> \"$GITHUB_STEP_SUMMARY\"\n",
    },
  ]],
])("%s requires every shard to succeed", (name, find, names, expected, condition, steps) => {
  const [, gathering] = find(name);
  const shards = names.map(find);
  for (const [id, shard] of shards) {
    expect(shard.strategy?.matrix).toStrictEqual(expected);
    expect(gathering.needs).toContain(id);
  }
  for (const job of [gathering, ...shards.map(([, shard]) => shard)]) {
    expect(job["continue-on-error"] ?? false).toBe(false);
    for (const step of job.steps) expect(step["continue-on-error"] ?? false).toBe(false);
  }
  expect(gathering.if).toBe(condition);
  expect(gathering.needs).toContain(find === design ? "select" : "detect");
  // `continue-on-error: false` is the default and may stand written out.
  expect(gathering.steps.map(({ "continue-on-error": _, ...step }) => step)).toStrictEqual(steps);
});

const designText = readFileSync(new URL("../../../.github/workflows/design-visual-verify.yml", import.meta.url), "utf8");
const pixelCondition = "${{ ((needs.select.outputs.mode != 'none') && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}";

// Nothing splits or reads the command: a change of it, a harmless one included,
// changes this text on purpose.
const designCall = "timeout --kill-after=60 3600 node scripts/ci/design-select.mjs --run --plan design-select.json --shard ${{ matrix.shard }}/2";

function checkDesign(text) {
  const found = [];
  for (const [id, job] of Object.entries(parseYaml(text).jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.run?.includes("design-select.mjs") || !step.run.includes("--run")) continue;
      found.push([id, step.run.trim()]);
      expect(step, id).not.toHaveProperty("if");
      expect(step["continue-on-error"] ?? false, id).toBe(false);
      expect(job["continue-on-error"] ?? false, id).toBe(false);
      expect(job.if, id).toBe(pixelCondition);
      expect(job.strategy?.matrix, id).toStrictEqual(matrix);
    }
  }
  expect(found).toStrictEqual([["pixel-diff", designCall]]);
}

it("each design shard passes its matrix index to the design selector", () => {
  checkDesign(designText);
});

it("design accepts a default written out", () => {
  const name = "      - name: run functional acceptance + pixel-diff + axe";
  expect(designText).toContain(name);
  checkDesign(designText.replace(name, "$&\n        continue-on-error: false"));
});

it.each([
  ["a disabled step", "      - name: run functional acceptance + pixel-diff + axe", "$&\n        if: false"],
  ["a tolerated command", "--shard ${{ matrix.shard }}/2", "$& || true"],
  ["an extra selector run", "\njobs:\n", `
jobs:
  extra:
    runs-on: ubuntu-latest
    steps:
      - run: node "scripts/ci/design-select.mjs" --run --plan design-select.json --shard 1/2
`],
  ["a disabled job", `    if: ${pixelCondition}`, "    if: false"],
])("design rejects %s", (_, target, replacement) => {
  checkDesign(designText);
  expect(designText).toContain(target);
  expect(() => checkDesign(designText.replace(target, replacement))).toThrow();
});
