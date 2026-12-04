// The environment of each member of the required-only suite
// root-integration-files compared with the environment of the full-tree step
// that runs the same file (cinatra#5528, Done-when line 1). Read by
// scripts/ci/__tests__/required-only-root-files-env.test.mjs.
//
// What it reads: the workflow files `.github/workflows/*.yml` and `*.yaml`
// (top level of that folder), parsed with the `yaml` package. Of each, the
// `env` mappings at the workflow, the job and the step level, and the `run`
// string of each step. A step's environment is the three mappings merged in
// that order (a step key over a job key over a workflow key), as the runner
// gives them to the step's process.
//   - A FULL-TREE STEP of a member is a step with no `working-directory` (its
//     own, or a job- or workflow-level `defaults.run.working-directory`) and a
//     `run` line of the form `pnpm exec vitest run ...` or `npx vitest run ...`
//     that names the member (or `./<member>`) as a word.
//   - The REQUIRED-ONLY STEP is the one step whose `run` line is
//     `node scripts/ci/required-only-root-suite.mjs --run --suite
//     root-integration-files`. A member's process there gets that step's
//     environment with the member's list `env` over it (passEnv of
//     scripts/ci/required-only-root-suite.mjs).
// Values are compared as the text the workflow holds. An expression
// (`${{ ... }}`) is never resolved; a value that holds `secrets.` is printed as
// "(a secrets reference)" only, never as its text.
//
// Fail closed: a member that no step runs in that form, a member that two steps
// run with different environments, no or two required-only steps, and an `env`
// that is not a mapping (for example an expression) are reported in `unplaced`.
//
// Stated limits: a variable a step writes to $GITHUB_ENV (for example
// SUPABASE_DB_URL in both jobs, REDIS_URL in the required-only job) is not read;
// nor are the variables the runner itself sets. A `run` line with `&&`, a `cd`,
// a pipe or a line continuation before the vitest run is not read as running
// the member. Whether a step can turn a check red (trigger, `if:`,
// `continue-on-error`) is not decided here; that is the pinned-tests checker's
// question, and the single-file detection's.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

export const RUN_FILES_STEP = "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files";

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asText = (v) => (v === null || v === undefined ? "" : String(v));

/** A value as it may be printed: a secrets reference by its kind only. */
export const shown = (v) => (v === undefined ? "unset" : /secrets\./.test(v) ? "(a secrets reference)" : JSON.stringify(v));

/** An `env` mapping as `{ NAME: text }`, `{}` when absent; null when it is present and not a mapping. */
function envOf(node) {
  if (node === undefined || node === null) return {};
  if (!isMap(node)) return null;
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, asText(v)]));
}

/** Every step with a `run` string: `{ where, lines, env, workingDirectory }`, plus `unplaced` for an `env` that is not a mapping. */
export function workflowSteps(workflowDir) {
  const steps = [];
  const unplaced = [];
  const files = readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).sort();
  for (const file of files) {
    const doc = parseYaml(readFileSync(join(workflowDir, file), "utf8"));
    if (!isMap(doc) || !isMap(doc.jobs)) continue;
    const wfEnv = envOf(doc.env);
    if (wfEnv === null) unplaced.push(`${file}: the workflow \`env\` is not a mapping`);
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (!isMap(job) || !Array.isArray(job.steps)) continue;
      const jobEnv = envOf(job.env);
      if (jobEnv === null) unplaced.push(`${file} > ${jobId}: the job \`env\` is not a mapping`);
      for (const [i, step] of job.steps.entries()) {
        if (!isMap(step) || typeof step.run !== "string") continue;
        const where = `${file} > ${jobId} > ${step.name ?? `step ${i + 1}`}`;
        const stepEnv = envOf(step.env);
        if (stepEnv === null) unplaced.push(`${where}: the step \`env\` is not a mapping`);
        steps.push({
          where,
          lines: step.run.split("\n").map((l) => l.trim()).filter(Boolean),
          env: { ...(wfEnv ?? {}), ...(jobEnv ?? {}), ...(stepEnv ?? {}) },
          workingDirectory: step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? doc.defaults?.run?.["working-directory"],
        });
      }
    }
  }
  return { steps, unplaced };
}

/** Does this `run` line run vitest on the member, in the two read forms? */
function runsMember(line, member) {
  const words = line.split(/\s+/);
  const at = words[0] === "pnpm" && words[1] === "exec" ? 2 : words[0] === "npx" ? 1 : -1;
  if (at < 0 || words[at] !== "vitest" || words[at + 1] !== "run") return false;
  return words.slice(at + 2).some((w) => w === member || w === `./${member}`);
}

const sameEnv = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * The comparison: `{ differences, extras, unplaced }`.
 * `differences`: one line per member and variable that its full-tree step sets
 * and its required-only process does not get with the same text.
 * `extras`: `Map<variable, members>` of the variables the required-only process
 * gets and the full-tree step does not set.
 */
export function compareFileEnvs({ workflowDir, envs }) {
  const { steps, unplaced } = workflowSteps(workflowDir);
  const differences = [];
  const extras = new Map();
  const ro = steps.filter((s) => s.lines.includes(RUN_FILES_STEP));
  if (ro.length !== 1) return { differences, extras, unplaced: [...unplaced, `${ro.length} steps run \`${RUN_FILES_STEP}\`; exactly one is read`] };
  for (const [member, own] of Object.entries(envs).sort()) {
    const full = steps.filter((s) => !s.workingDirectory && s.lines.some((l) => runsMember(l, member)));
    if (full.length === 0) {
      unplaced.push(`${member}: no step runs it as \`pnpm exec vitest run\` or \`npx vitest run\` in the root`);
      continue;
    }
    if (full.some((s) => !sameEnv(s.env, full[0].env))) {
      unplaced.push(`${member}: the steps that run it set different environments (${full.map((s) => s.where).join("; ")})`);
      continue;
    }
    const want = full[0].env;
    const got = { ...ro[0].env, ...own };
    for (const k of Object.keys(want).sort()) {
      if (got[k] !== want[k]) differences.push(`${member}: ${k} is ${shown(want[k])} in ${full[0].where} and ${shown(got[k])} in the required-only run`);
    }
    for (const k of Object.keys(got).filter((k) => !Object.hasOwn(want, k))) extras.set(k, [...(extras.get(k) ?? []), member]);
  }
  return { differences, extras, unplaced };
}

/** The list's `envBeyondFullTree` as `{ NAME: reason }`; `{}` when absent; throws on one that is not. */
export function parseBeyondFullTree(text) {
  const rec = JSON.parse(text)?.envBeyondFullTree;
  if (rec === undefined) return {};
  if (!isMap(rec)) throw new Error("its `envBeyondFullTree` is not an object of NAME: reason");
  for (const [k, reason] of Object.entries(rec)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k) || typeof reason !== "string" || reason.trim().length < 20) throw new Error(`its \`envBeyondFullTree\` has ${k} without a written reason`);
  }
  return rec;
}

/** Extras against the recorded ones: `{ unrecorded, stale }`. */
export function judgeExtras(extras, recorded) {
  const unrecorded = [...extras.keys()].filter((k) => !Object.hasOwn(recorded, k)).sort().map((k) => `${k} (${extras.get(k).join(", ")})`);
  const stale = Object.keys(recorded).filter((k) => !extras.has(k)).sort();
  return { unrecorded, stale };
}
