import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";

function jobs(file) {
  const url = new URL(`../../../.github/workflows/${file}.yml`, import.meta.url);
  return parse(readFileSync(url, "utf8").replace(/^ *#.*$/gm, "")).jobs;
}

const build = jobs("build-image");
const design = jobs("design-visual-verify");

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
  ["test", build, "Typecheck and unit tests"],
  ["presence-degraded-root-suite", build, "Presence-degraded root unit suite (required-only universe)"],
  ["presence-degraded-agents-suite", build, "Presence-degraded agents unit suite (required-only universe)"],
  ["presence-degraded-root-integration-suites", build, "Presence-degraded root integration suites (required-only universe)"],
  ["pixel-diff-gate", design, "/design-fixtures pixel-diff + axe"],
  ["verdict", design, "design suite verdict"],
])("%s gathers every shard and requires successful prerequisites", (id, workflow, name) => {
  const job = workflow[id];
  expect(job.name).toBe(name);
  expect(job.if).toContain("always()");
  if (workflow === build) {
    const shards = Object.keys(build).filter((key) => new RegExp(`^${id}-\\d+$`).test(key));
    expect(shards).toEqual([`${id}-1`, `${id}-2`]);
    expect(job.needs).toEqual(["detect", ...shards]);
  } else {
    // We supply one matrix result, so this test cannot show how Actions combines
    // a successful shard with a failed or cancelled one. We rely on GitHub's
    // documented needs context for matrix jobs.
    // https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#needs-context
    const matrices = Object.keys(design).filter((key) => design[key].strategy?.matrix?.shard);
    expect(matrices).toEqual(["pixel-diff"]);
    expect(design["pixel-diff"].strategy.matrix.shard).toEqual([1, 2]);
    expect(job.needs).toEqual(["select", ...matrices]);
  }

  const verdict = id === "verdict";
  const steps = verdict ? job.steps.slice(0, 2) : job.steps;
  expect(steps).toHaveLength(verdict ? 2 : 1);
  if (verdict) expect(steps.every((step) => step.if)).toBe(true);
  else expect(steps[0].if).toBeUndefined();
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

it.each([
  "actions-pinned-gate", "gitignore-gate", "secret-scan-gate",
  "source-leak-gate", "toast-banner-gate", "merge-readiness",
])("keeps the merge queue check name %s", (id) => {
  expect(jobs(id)[id].name ?? id).toBe(id);
});
