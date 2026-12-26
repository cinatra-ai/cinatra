// The environment of each member of the required-only suite
// root-integration-files compared with the environment of the full-tree step
// it DECLARES (cinatra#5528, Done-when line 1). Read by
// scripts/ci/__tests__/required-only-root-files-env.test.mjs.
//
// No command is read to find a step. Each member names its full-tree step in
// the list's `fullTree` (workflow file, job id, step name); the required-only
// step is read in every numbered job from part 1 (RO_STEP) through the
// suite's configured part count. Only the merged environments must match
// across parts. Their `run` commands differ by shard. The checks are:
//   - the step lookup: in the workflow parsed with the `yaml` package, the
//     job's `steps` hold exactly one step of that `name`;
//   - one substring test: a declared full-tree step's `run` text contains the
//     member's path;
//   - the three `env` mappings of the step (workflow, job, step), merged with
//     a step key over a job key over a workflow key, as the runner gives them.
// Once the parts agree, use part 1's environment (RO_STEP) with
// the member's list `env` over it (passEnv of required-only-root-suite.mjs).
// Values are compared as the text the workflow holds: an expression
// (`${{ ... }}`) is never resolved, and a value that holds `secrets.` is
// printed as "(a secrets reference)" only.
//
// Names: ONE rule, the runtime's own (ENV_NAME_RE of
// required-only-root-suite.mjs, the rule parseEnvs applies to a member's
// `env`), used for what is collected and for the record `envBeyondFullTree`. A
// variable whose name that rule does not take cannot be given to a member or
// recorded today: it is reported as a difference that says so.
//
// Stated limits: a variable a step writes to $GITHUB_ENV (SUPABASE_DB_URL in
// both jobs, REDIS_URL in the required-only job) and the variables the runner
// sets are not read. That the declared step is the one a workflow really runs
// for the member, beyond the substring test, is not checked: a declaration
// naming another step that mentions the path passes. Changing HELPER_REL on
// purpose to a path the base does not hold makes a record growth read as the
// introducing change.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { compareFloorWithBase, newKeys, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";
import { ENV_NAME_RE, SUITES } from "../required-only-root-suite.mjs";

export const HELPER_REL = "scripts/ci/lib/integration-file-envs.mjs";
/** The required-only step that runs the members (our own step, build-image.yml). */
export const RO_STEP = {
  workflow: "build-image.yml",
  job: "presence-degraded-root-integration-suites-1",
  step: "Root integration test files with only the required extensions (listed files must still fail)",
};

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asText = (v) => (v === null || v === undefined ? "" : String(v));
const label = (d) => `${d.workflow} > ${d.job} > ${d.step}`;

/** A value as it may be printed: a secrets reference by its kind only. */
export const shown = (v) => (v === undefined ? "unset" : /secrets\./.test(v) ? "(a secrets reference)" : JSON.stringify(v));

/** One `env` mapping as `{ NAME: text }`; throws when it is present and not a mapping. */
function envOf(node, where) {
  if (node === undefined || node === null) return {};
  if (!isMap(node)) throw new Error(`${where}: its \`env\` is not a mapping`);
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, asText(v)]));
}

/** The declared step's merged environment and `run` text: `{ env, run }`; throws, by name, when it is not there exactly once. */
export function declaredStep(workflowDir, decl) {
  const doc = parseYaml(readFileSync(join(workflowDir, decl.workflow), "utf8"));
  const job = doc?.jobs?.[decl.job];
  if (!isMap(job) || !Array.isArray(job.steps)) throw new Error(`${label(decl)}: no job ${decl.job} with steps in ${decl.workflow}`);
  const found = job.steps.filter((s) => isMap(s) && s.name === decl.step);
  if (found.length !== 1) throw new Error(`${label(decl)}: ${found.length} steps of that name; exactly one is read`);
  const env = { ...envOf(doc.env, decl.workflow), ...envOf(job.env, `${decl.workflow} > ${decl.job}`), ...envOf(found[0].env, label(decl)) };
  return { env, run: typeof found[0].run === "string" ? found[0].run : "" };
}

/** The list's `fullTree` as `{ member: { workflow, job, step } }`; throws when a member has none or an entry is not one. */
export function parseFullTree(text, members) {
  const ft = JSON.parse(text)?.fullTree;
  if (!isMap(ft)) throw new Error("the list has no `fullTree` object");
  for (const m of members) if (!Object.hasOwn(ft, m)) throw new Error(`${m} declares no full-tree step`);
  for (const [m, d] of Object.entries(ft)) {
    if (!members.includes(m)) throw new Error(`its \`fullTree\` names ${m}, which is not a member`);
    if (!isMap(d) || Object.keys(d).sort().join() !== "job,step,workflow" || Object.values(d).some((v) => typeof v !== "string" || !v)) {
      throw new Error(`the \`fullTree\` of ${m} is not { workflow, job, step }`);
    }
  }
  return ft;
}

/**
 * The comparison: `{ differences, extras, unplaced }`.
 * `unplaced`: a missing or ambiguous step, a member absent from its command, or parts with different environments.
 * `differences`: a variable the full-tree step sets that the member's process does not get with the
 * same text, or that the runtime's name rule cannot carry; an extra the record cannot hold.
 * `extras`: `Map<variable, members>` the required-only process gets and the full-tree step does not set.
 */
export function compareFileEnvs({ workflowDir, envs, fullTree }) {
  const differences = [];
  const extras = new Map();
  const unplaced = [];
  const jobs = Array.from({ length: SUITES["root-integration-files"].parts }, (_, i) => RO_STEP.job.replace(/1$/, String(i + 1)));
  const rule = "The parts must set the same environment because each member runs in one of them.";
  let ro;
  for (const job of jobs) {
    try {
      const { env } = declaredStep(workflowDir, { ...RO_STEP, job });
      if (job === RO_STEP.job) {
        ro = env;
      } else if (ro) {
        const keys = Object.keys({ ...ro, ...env }).filter((k) => ro[k] !== env[k]).sort();
        if (keys.length) unplaced.push(`${RO_STEP.job} and ${job} differ on ${keys.join(", ")}. ${rule}`);
      }
    } catch (e) {
      unplaced.push(`${jobs.join(" and ")}: ${e.message}. ${rule}`);
    }
  }
  if (unplaced.length) return { differences, extras, unplaced };
  for (const [member, own] of Object.entries(envs).sort()) {
    let full;
    try {
      full = declaredStep(workflowDir, fullTree[member]);
    } catch (e) {
      unplaced.push(`${member}: ${e.message}`);
      continue;
    }
    if (!full.run.includes(member)) {
      unplaced.push(`${member}: the \`run\` of ${label(fullTree[member])} does not name it`);
      continue;
    }
    const got = { ...ro, ...own };
    for (const k of Object.keys(full.env).sort()) {
      if (!ENV_NAME_RE.test(k)) differences.push(`${member}: ${k} is set by ${label(fullTree[member])}, and the runtime's list (ENV_NAME_RE) cannot carry that name`);
      else if (got[k] !== full.env[k]) differences.push(`${member}: ${k} is ${shown(full.env[k])} in ${label(fullTree[member])} and ${shown(got[k])} in the required-only run`);
    }
    for (const k of Object.keys(got).filter((k) => !Object.hasOwn(full.env, k))) {
      if (!ENV_NAME_RE.test(k)) differences.push(`${member}: ${k} reaches the required-only run only, and the record (ENV_NAME_RE) cannot hold that name`);
      else extras.set(k, [...(extras.get(k) ?? []), member]);
    }
  }
  return { differences, extras, unplaced };
}

/** The list's `envBeyondFullTree` as `{ NAME: reason }`; `{}` when absent; throws on one that is not. */
export function parseBeyondFullTree(text) {
  const rec = JSON.parse(text)?.envBeyondFullTree;
  if (rec === undefined) return {};
  if (!isMap(rec)) throw new Error("its `envBeyondFullTree` is not an object of NAME: reason");
  for (const [k, reason] of Object.entries(rec)) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`its \`envBeyondFullTree\` names ${JSON.stringify(k)}, a name the runtime's rule (ENV_NAME_RE) does not take`);
    if (typeof reason !== "string" || reason.trim().length < 20) throw new Error(`its \`envBeyondFullTree\` has ${k} without a written reason`);
  }
  return rec;
}

/** Extras against the recorded ones: `{ unrecorded, stale }`. */
export function judgeExtras(extras, recorded) {
  const unrecorded = [...extras.keys()].filter((k) => !Object.hasOwn(recorded, k)).sort().map((k) => `${k} (${extras.get(k).join(", ")})`);
  const stale = Object.keys(recorded).filter((k) => !extras.has(k)).sort();
  return { unrecorded, stale };
}

/**
 * The record `envBeyondFullTree` against the base (the shared floor base guard,
 * as the other lists of this suite): `{ ok, lines }`. A base that cannot be read
 * FAILS whenever a base is named or the run is a pull request's; only a run
 * with neither (no pull request, no base named) is not compared. A base that is
 * read and does not hold this helper is the introducing change: its record may
 * be new.
 */
export function recordGuard({ repoRoot, listRel, headText, envVar, env = process.env }) {
  const result = compareFloorWithBase({
    gate: "required-only-root-files-env",
    envVar,
    floorPath: listRel,
    headFloor: Object.keys(parseBeyondFullTree(headText)),
    parse: (t) => Object.keys(parseBeyondFullTree(t)),
    grown: newKeys,
    repoRoot,
    env,
  });
  if (result.status !== "grew") return { ok: result.ok, lines: result.lines };
  const helper = readFileAtBase(repoRoot, result.ref, HELPER_REL);
  if (!helper.ok && /is not on the base/.test(helper.reason)) {
    return { ok: true, lines: [`[required-only-root-files-env] floor base guard: the base "${result.ref}" does not hold ${HELPER_REL}: the introducing change, its record may be new.`] };
  }
  return { ok: false, lines: result.lines };
}
