// Each gathering job has one written-out form. For each shard job we check
// the keys that decide success. If any of these change, even harmlessly,
// update the expectation in the same pull request.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";

function readWorkflow(file) {
  const url = new URL(`../../../.github/workflows/${file}.yml`, import.meta.url);
  return parse(readFileSync(url, "utf8"));
}

const build = readWorkflow("build-image");
const design = readWorkflow("design-visual-verify");

const gatheringJobs = {
  "presence-degraded-agents-suite": {
    name: "Presence-degraded agents unit suite (required-only universe)",
    needs: ["detect", "presence-degraded-agents-suite-1", "presence-degraded-agents-suite-2"],
    if: "${{ always() && needs.detect.outputs.skip_runtime != 'true' }}",
    "runs-on": "${{ fromJSON(vars.CI_RUNNER_GATE || '\"ubuntu-latest\"') }}",
    permissions: { contents: "read" },
    "timeout-minutes": 5,
    steps: [
      {
        name: "Gate - both agents unit suite shards must have succeeded",
        run:
          "fail=0\n" +
          "for pair in \"detect=${{ needs.detect.result }}\" \"shard-1=${{ needs['presence-degraded-agents-suite-1'].result }}\" \"shard-2=${{ needs['presence-degraded-agents-suite-2'].result }}\"; do\n" +
          "  case \"$pair\" in *\"=success\") ;; *) echo \"::error::prerequisite not green: $pair\"; fail=1;; esac\n" +
          "done\n" +
          "[ \"$fail\" = 0 ] && echo \"both agents unit suite shards green\"\n" +
          "exit \"$fail\"\n",
      },
    ],
  },
  "presence-degraded-root-integration-suites": {
    name: "Presence-degraded root integration suites (required-only universe)",
    needs: ["detect", "presence-degraded-root-integration-suites-1", "presence-degraded-root-integration-suites-2"],
    if: "${{ always() && needs.detect.outputs.skip_runtime != 'true' }}",
    "runs-on": "${{ fromJSON(vars.CI_RUNNER_GATE || '\"ubuntu-latest\"') }}",
    permissions: { contents: "read" },
    "timeout-minutes": 5,
    steps: [
      {
        name: "Gate - both root integration shards must have succeeded",
        run:
          "fail=0\n" +
          "for pair in \"detect=${{ needs.detect.result }}\" \"shard-1=${{ needs['presence-degraded-root-integration-suites-1'].result }}\" \"shard-2=${{ needs['presence-degraded-root-integration-suites-2'].result }}\"; do\n" +
          "  case \"$pair\" in *\"=success\") ;; *) echo \"::error::prerequisite not green: $pair\"; fail=1;; esac\n" +
          "done\n" +
          "[ \"$fail\" = 0 ] && echo \"both root integration shards green\"\n" +
          "exit \"$fail\"\n",
      },
    ],
  },
  "pixel-diff-gate": {
    name: "/design-fixtures pixel-diff + axe",
    needs: ["select", "pixel-diff"],
    if: "${{ ((always() && (needs.select.result != 'success' || needs.select.outputs.mode != 'none')) && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}",
    "runs-on": "${{ fromJSON(vars.CI_RUNNER_GATE || '\"ubuntu-latest\"') }}",
    permissions: {},
    "timeout-minutes": 5,
    steps: [
      {
        name: "Gate - selection and both design shards must have succeeded",
        run: "[[ \"${{ needs.select.result }}\" == success && \"${{ needs['pixel-diff'].result }}\" == success ]]\n",
      },
    ],
  },
  verdict: {
    name: "design suite verdict",
    needs: ["select", "pixel-diff"],
    if: "${{ (always()) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}",
    "runs-on": "${{ fromJSON(vars.CI_RUNNER_GATE || '\"ubuntu-latest\"') }}",
    permissions: {},
    "timeout-minutes": 5,
    steps: [
      {
        name: "Guard — the selection must have been taken",
        if: "${{ needs.select.result != 'success' }}",
        run:
          "echo \"::error::The design suite selection did not succeed (result=${{ needs.select.result }}). Refusing to report the suite as healthy.\"\n" +
          "exit 1\n",
      },
      {
        name: "Guard — a selected suite must have passed",
        if: "${{ needs.select.outputs.mode != 'none' && needs['pixel-diff'].result != 'success' }}",
        run:
          "echo \"::error::The design suite was selected (mode=${{ needs.select.outputs.mode }}) but did not pass (result=${{ needs['pixel-diff'].result }}).\"\n" +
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
    ],
  },
};

// Keep test steps intact. For other steps compare [name or action, sorted keys, if].
function shardJob(job, expectedSteps) {
  return {
    keys: Object.keys(job).sort(),
    needs: job.needs,
    if: job.if,
    strategy: job.strategy,
    steps: job.steps.map((step, index) => {
      if (!Array.isArray(expectedSteps[index])) return step;
      return [step.name ?? step.uses.split("@")[0], Object.keys(step).sort(), step.if];
    }),
  };
}

const requiredSetup = [
  ["actions/checkout", ["uses", "with"], undefined],
  ["Set up pnpm", ["name", "uses"], undefined],
  ["Set up Node.js", ["name", "uses", "with"], undefined],
  ["Clone companion extension repos", ["name", "uses"], undefined],
  ["Prune the presence universe to the declared bootable set", ["name", "run"], undefined],
  ["Remove the probe connector (idempotent once it leaves the required set)", ["name", "run"], undefined],
  ["Install dependencies (frozen, against the pruned universe)", ["name", "run"], undefined],
  ["Regenerate the maps against the pruned presence universe", ["name", "run"], undefined],
];

function agentsShard(shard) {
  return {
    keys: ["if", "name", "needs", "runs-on", "steps", "timeout-minutes"],
    needs: "detect",
    if: "${{ needs.detect.outputs.skip_runtime != 'true' }}",
    strategy: undefined,
    steps: [
      ...requiredSetup,
      {
        name: "Required-only agents test list (shrink-only, every file on disk)",
        run: "node scripts/ci/required-only-root-suite.mjs --check --suite agents",
      },
      {
        name: "Agents unit suite with only the required extensions",
        run: `node scripts/ci/required-only-root-suite.mjs --run --suite agents --shard ${shard}/2`,
      },
    ],
  };
}

function integrationShard(shard) {
  return {
    keys: ["env", "if", "name", "needs", "runs-on", "services", "steps", "timeout-minutes"],
    needs: "detect",
    if: "${{ needs.detect.outputs.skip_runtime != 'true' }}",
    strategy: undefined,
    steps: [
      ["Export the mapped service ports", ["name", "run"], undefined],
      ...requiredSetup,
      ["Provision Better Auth tables (public schema)", ["name", "run"], undefined],
      {
        name: "Required-only root integration test lists (shrink-only, every file on disk)",
        run: "node scripts/ci/required-only-root-suite.mjs --check --suite root-integration",
      },
      {
        name: "Root integration tiers with only the required extensions (listed files must still fail)",
        run: `node scripts/ci/required-only-root-suite.mjs --run --suite root-integration --shard ${shard}/2`,
      },
      ["Provision a store schema for the run-seam suite (cinatra#1705 AC9)", ["env", "name", "run"], undefined],
      {
        name: "Required-only root integration file list (shrink-only, every file on disk)",
        run: "node scripts/ci/required-only-root-suite.mjs --check --suite root-integration-files",
      },
      {
        name: "Root integration test files with only the required extensions (listed files must still fail)",
        run: `node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files --shard ${shard}/2`,
      },
    ],
  };
}

const pixelDiff = {
  keys: ["env", "if", "name", "needs", "permissions", "runs-on", "services", "steps", "strategy", "timeout-minutes"],
  needs: "select",
  if: "${{ ((needs.select.outputs.mode != 'none') && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)) && !(github.event.pull_request.head.repo.full_name == github.repository && (startsWith(github.head_ref, 'merge-queue/') || startsWith(github.head_ref, 'merge-batch/'))) }}",
  strategy: { "fail-fast": false, matrix: { shard: [1, 2] } },
  steps: [
    ["Derive this runner's design port", ["name", "run"], undefined],
    ["Export the mapped service ports", ["name", "run"], undefined],
    ["actions/checkout", ["uses"], undefined],
    ["fetch the published selection plan", ["name", "uses", "with"], undefined],
    ["pnpm/action-setup", ["uses"], undefined],
    ["actions/setup-node", ["uses", "with"], undefined],
    ["Clone companion extension repos", ["name", "uses"], undefined],
    ["install deps", ["name", "run"], undefined],
    ["derive playwright version", ["id", "name", "run"], undefined],
    ["cache playwright browsers", ["name", "uses", "with"], undefined],
    ["install playwright chromium", ["name", "run"], undefined],
    ["Provision Better Auth tables (public schema)", ["name", "run"], undefined],
    ["Add CI build swap (default-runner only)", ["if", "name", "run"], "${{ runner.environment == 'github-hosted' }}"],
    ["Restore the design build cache (self-hosted only)", ["env", "id", "if", "name", "run"], "${{ runner.environment == 'self-hosted' && contains(github.event.pull_request.labels.*.name, 'design-build-cache') }}"],
    ["Build (standalone production server)", ["env", "name", "run"], undefined],
    ["Keep the design build cache for the next job (self-hosted only)", ["if", "name", "run"], "${{ steps.build-cache.outputs.fs-cache == '1' }}"],
    ["Derive CINATRA_CONFORMANCE_SEED_TOKEN (throwaway, per-run)", ["name", "run"], undefined],
    ["Free the design port on the runner", ["name", "run"], undefined],
    ["Start standalone server", ["name", "run"], undefined],
    ["Wait for /design-fixtures readiness", ["name", "run"], undefined],
    {
      name: "run functional acceptance + pixel-diff + axe",
      env: {
        E2E_REUSE_SERVER: "1",
        PWTEST_SHARD_WEIGHTS: "${{ needs.select.outputs.mode == 'all' && '52:48' || '' }}",
      },
      run: "timeout --kill-after=60 3600 node scripts/ci/design-select.mjs --run --plan design-select.json --shard ${{ matrix.shard }}/2",
    },
    ["Dump standalone server log on failure", ["if", "name", "run"], "failure()"],
    ["upload Playwright report", ["if", "name", "uses", "with"], "always()"],
    ["upload screenshot diffs", ["if", "name", "uses", "with"], "failure()"],
    ["Stop the standalone server", ["if", "name", "run"], "always()"],
  ],
};

it.each([
  ["presence-degraded-agents-suite-1", build, agentsShard(1)],
  ["presence-degraded-agents-suite-2", build, agentsShard(2)],
  ["presence-degraded-root-integration-suites-1", build, integrationShard(1)],
  ["presence-degraded-root-integration-suites-2", build, integrationShard(2)],
  ["pixel-diff", design, pixelDiff],
])("%s runs its required tests", (id, workflow, expected) => {
  expect(shardJob(workflow.jobs[id], expected.steps)).toStrictEqual(expected);
});

// Evaluate the verdict's step conditions and interpolate the same needs
// values into the shell commands. Stop at the first failed guard.
function runGate(steps, results, mode) {
  const needs = Object.fromEntries(Object.entries(results).map(([id, result]) => [
    id, { result, outputs: id === "select" ? { mode } : {} },
  ]));
  const evaluate = (expression) => runInNewContext(expression, { needs }, { timeout: 100 });
  for (const step of steps) {
    if (step.if && !evaluate(/^\$\{\{ (.+) \}\}$/.exec(step.if)[1])) continue;
    const script = step.run.replace(/\$\{\{ (.+?) \}\}/g, (_, expr) => evaluate(expr));
    const { status, error } = spawnSync("bash", ["-e", "-c", script], { encoding: "utf8" });
    if (error) throw error;
    expect(status).not.toBeNull();
    if (status !== 0) return status;
  }
  return 0;
}

it.each([
  ["presence-degraded-agents-suite", build],
  ["presence-degraded-root-integration-suites", build],
  ["pixel-diff-gate", design],
  ["verdict", design],
])("%s gathers every shard and requires successful prerequisites", (id, workflow) => {
  const job = workflow.jobs[id];
  const expected = gatheringJobs[id];
  expect(job).toStrictEqual(expected);
  if (workflow === build) {
    expect(Object.keys(build).sort()).toStrictEqual(["concurrency", "env", "jobs", "name", "on", "permissions"]);
    const shards = Object.keys(build.jobs).filter((key) => new RegExp(`^${id}-\\d+$`).test(key));
    expect(shards).toStrictEqual([`${id}-1`, `${id}-2`]);
  } else {
    expect(Object.keys(design).sort()).toStrictEqual(["concurrency", "jobs", "name", "on"]);
    // We supply one matrix result, so this test cannot show how Actions combines
    // a successful shard with a failed or cancelled one. We rely on GitHub's
    // documented needs context for matrix jobs.
    // https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#needs-context
    const matrices = Object.keys(design.jobs).filter((key) => design.jobs[key].strategy?.matrix?.shard);
    expect(matrices).toStrictEqual(["pixel-diff"]);
  }

  const verdict = id === "verdict";
  const steps = verdict ? job.steps.slice(0, 2) : job.steps;
  const green = Object.fromEntries(job.needs.map((key) => [key, "success"]));
  for (const mode of workflow === design ? ["all", "subset"] : ["all"]) {
    expect(runGate(steps, green, mode)).toBe(0);
    for (const key of job.needs) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        const changed = { ...green, [key]: result };
        expect(runGate(steps, changed, mode), `${key}=${result} in ${mode}`).not.toBe(0);
      }
    }
  }
  if (verdict) {
    const empty = { ...green, "pixel-diff": "skipped" };
    expect(runGate(steps, empty, "none")).toBe(0);
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(runGate(steps, { ...empty, select: result }, "none")).not.toBe(0);
    }
  }
});
