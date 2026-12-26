// Gathering jobs require every shard and pass only when all needs succeed.
// GitHub documents the combined result of a job matrix in the needs context:
// https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#needs-context
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parseDocument } from "yaml";

function workflow(file) {
  const url = new URL(`../../../.github/workflows/${file}`, import.meta.url);
  const jobs = parseDocument(readFileSync(url, "utf8")).get("jobs");
  return (name) => {
    const entry = jobs.items.find(({ value }) => value.get("name") === name);
    expect(entry, name).toBeDefined();
    return [entry.key.value, entry.value.toJSON()];
  };
}

function passes(job, changed, result) {
  const needs = Object.fromEntries(job.needs.map((id) => [
    id, { result: id === changed ? result : "success" },
  ]));
  if (needs.select) needs.select.outputs = { mode: "all" };
  const evaluate = (expr) => runInNewContext(expr, { needs });
  for (const step of job.steps) {
    if ("if" in step) {
      const condition = String(step.if).trim().replace(/^\$\{\{(.*)\}\}$/s, "$1");
      if (!evaluate(condition)) continue;
    }
    const run = step.run.replace(/\$\{\{(.*?)\}\}/gs, (_, expr) => evaluate(expr));
    const { status } = spawnSync("bash", ["-e", "-c", run], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: "/dev/null" },
    });
    if (status !== 0) return false;
  }
  return true;
}

const build = workflow("build-image.yml");
const design = workflow("design-visual-verify.yml");
const pixels = ["/design-fixtures pixel-diff + axe, shard ${{ matrix.shard }} of 2"];
const matrix = { shard: [1, 2] };

it.each([
  ["Presence-degraded agents unit suite (required-only universe)", build, [
    "Presence-degraded agents unit suite, shard 1 of 2 (required-only universe)",
    "Presence-degraded agents unit suite, shard 2 of 2 (required-only universe)",
  ], undefined],
  ["Presence-degraded root integration suites (required-only universe)", build, [
    "Presence-degraded root integration suites, shard 1 of 2 (required-only universe)",
    "Presence-degraded root integration suites, shard 2 of 2 (required-only universe)",
  ], undefined],
  ["/design-fixtures pixel-diff + axe", design, pixels, matrix],
  ["design suite verdict", design, pixels, matrix],
])("%s requires every shard to succeed", (name, find, names, expected) => {
  const [, gathering] = find(name);
  const shards = names.map(find);
  for (const [id, shard] of shards) {
    expect(shard.strategy?.matrix).toStrictEqual(expected);
    expect(gathering.needs).toContain(id);
  }
  for (const job of [gathering, ...shards.map(([, shard]) => shard)]) {
    expect(job).not.toHaveProperty("continue-on-error");
    for (const step of job.steps) expect(step).not.toHaveProperty("continue-on-error");
  }
  expect(gathering.if).toContain("always()");
  expect(passes(gathering)).toBe(true);
  for (const id of gathering.needs) {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(passes(gathering, id, result), `${id}=${result}`).toBe(false);
    }
  }
});
