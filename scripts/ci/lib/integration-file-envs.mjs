// The environment of each member of the required-only suite
// root-integration-files compared with the environment of the full-tree step
// that runs the same file (cinatra#5528, Done-when line 1). Read by
// scripts/ci/__tests__/required-only-root-files-env.test.mjs.
//
// WHICH STEP RUNS A MEMBER, FROM WHICH FOLDER: the pinned-tests checker's own
// readers (scripts/audit/ci-pinned-tests-exist.mjs), never a second reader of
// commands. extractRunBlocks gives each step's `run` block with its folder (a
// step `working-directory`, normalized as the checker does); pinnedTestsInBlock
// gives the files each vitest command pins and the folder each runs from
// (`cd <dir>`, `pnpm -C <dir>`, `pnpm --filter <pkg>`, read by
// segmentTargetDir), with quotes removed and `--exclude <file>` skipped. A pin
// selects the member by the checker's resolution rule (resolveWorkflowPins):
// the pin joined to its folder is the member, or the member lies under that
// folder and ends with `/<pin>`. Only vitest pins count; a `node --test` pin is
// not a run of a vitest member. So the forms read are the checker's stated
// forms (its header), and a form outside them is answered as the checker
// answers it.
//
// THE ENVIRONMENT: the same workflow files parsed with the `yaml` package. A
// step's environment is the workflow, job and step `env` mappings merged in that
// order (a step key over a job key over a workflow key). The step is the one
// whose `run` key stands on the line extractRunBlocks reports. The
// REQUIRED-ONLY STEP is the one step whose `run` is exactly
// `node scripts/ci/required-only-root-suite.mjs --run --suite
// root-integration-files`; a member's process there gets that step's
// environment with the member's list `env` over it (passEnv of
// scripts/ci/required-only-root-suite.mjs). Values are compared as the text the
// workflow holds. An expression (`${{ ... }}`) is never resolved; a value that
// holds `secrets.` is printed as "(a secrets reference)" only.
//
// Fail closed (`unplaced`): a member that no step runs, a member that two steps
// run with different environments, a pin of the member under a
// `working-directory` the checker marks unknown (an expression), no or two
// required-only steps, and an `env` that is not a mapping.
//
// Stated limits: a variable a step writes to $GITHUB_ENV (SUPABASE_DB_URL in
// both jobs, REDIS_URL in the required-only job) is not read; nor are the
// variables the runner sets. Whether a step can turn a check red (trigger,
// `if:`, `continue-on-error`) is not decided here; that is the checker's and
// the single-file detection's question.

import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { LineCounter, parseDocument } from "yaml";

import { extractRunBlocks, pinnedTestsInBlock, workspacePackageDirs } from "../../audit/ci-pinned-tests-exist.mjs";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";

export const RUN_FILES_STEP = "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files";
export const HELPER_REL = "scripts/ci/lib/integration-file-envs.mjs";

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

/** The step environments of one workflow text, keyed by the line of each step's `run` key: `Map<line, { where, env, run }>`. */
function stepEnvsByRunLine(file, text, unplaced) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const out = new Map();
  const js = doc.toJS();
  if (!isMap(js) || !isMap(js.jobs)) return out;
  const wfEnv = envOf(js.env);
  if (wfEnv === null) unplaced.push(`${file}: the workflow \`env\` is not a mapping`);
  for (const [jobId, job] of Object.entries(js.jobs)) {
    if (!isMap(job) || !Array.isArray(job.steps)) continue;
    const jobEnv = envOf(job.env);
    if (jobEnv === null) unplaced.push(`${file} > ${jobId}: the job \`env\` is not a mapping`);
    job.steps.forEach((step, i) => {
      if (!isMap(step) || step.run === undefined) return;
      const where = `${file} > ${jobId} > ${step.name ?? `step ${i + 1}`}`;
      const stepEnv = envOf(step.env);
      if (stepEnv === null) unplaced.push(`${where}: the step \`env\` is not a mapping`);
      const pair = doc.getIn(["jobs", jobId, "steps", i], true)?.items?.find((p) => p.key?.value === "run");
      const line = pair?.key?.range ? lineCounter.linePos(pair.key.range[0]).line : null;
      if (line !== null) out.set(line, { where, run: step.run, env: { ...(wfEnv ?? {}), ...(jobEnv ?? {}), ...(stepEnv ?? {}) } });
    });
  }
  return out;
}

/** Does a pin (token, folder) select this root file, by the checker's resolution rule? */
const selects = (token, cwd, member) => {
  const norm = token.replace(/^\.\//, "");
  if (!cwd) return member === norm || member.endsWith(`/${norm}`);
  return posix.join(cwd, norm) === member || (member.startsWith(`${cwd}/`) && member.endsWith(`/${norm}`));
};

/**
 * Every step with its environment and the vitest pins the checker reads in it:
 * `{ steps: [{ where, run, env, pins: [{ token, cwd }], cwdUnknown }], unplaced }`.
 */
export function workflowSteps(workflowDir, pkgDirs = new Map()) {
  const steps = [];
  const unplaced = [];
  for (const file of readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).sort()) {
    const text = readFileSync(join(workflowDir, file), "utf8");
    const envs = stepEnvsByRunLine(file, text, unplaced);
    for (const { body, fold, baseCwd, baseCwdUnknown, isStep, startLine } of extractRunBlocks(text)) {
      const step = envs.get(startLine);
      if (!isStep || !step) continue;
      const pins = pinnedTestsInBlock(body, fold, baseCwd, pkgDirs)
        .filter((p) => p.runner === "vitest")
        .map(({ token, cwd }) => ({ token, cwd }));
      steps.push({ ...step, pins, cwdUnknown: baseCwdUnknown === true });
    }
  }
  return { steps, unplaced };
}

/** The steps that run a member, by the checker's readers: `{ runs, unknown }` (unknown: a pin under an unknown folder). */
export function stepsRunning(steps, member) {
  const runs = steps.filter((s) => !s.cwdUnknown && s.pins.some((p) => selects(p.token, p.cwd, member)));
  const unknown = steps.filter((s) => s.cwdUnknown && s.pins.some((p) => selects(p.token, "", member)));
  return { runs, unknown };
}

const sameEnv = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * The comparison: `{ differences, extras, unplaced }`.
 * `differences`: one line per member and variable that its full-tree step sets
 * and its required-only process does not get with the same text.
 * `extras`: `Map<variable, members>` of the variables the required-only process
 * gets and the full-tree step does not set.
 */
export function compareFileEnvs({ workflowDir, envs, pkgDirs = new Map() }) {
  const { steps, unplaced } = workflowSteps(workflowDir, pkgDirs);
  const differences = [];
  const extras = new Map();
  const ro = steps.filter((s) => typeof s.run === "string" && s.run.trim() === RUN_FILES_STEP);
  if (ro.length !== 1) return { differences, extras, unplaced: [...unplaced, `${ro.length} steps run \`${RUN_FILES_STEP}\`; exactly one is read`] };
  for (const [member, own] of Object.entries(envs).sort()) {
    const { runs: full, unknown } = stepsRunning(steps, member);
    if (unknown.length) {
      unplaced.push(`${member}: pinned under a working-directory the checker cannot place (${unknown.map((s) => s.where).join("; ")})`);
      continue;
    }
    if (full.length === 0) {
      unplaced.push(`${member}: no step runs it, by the pinned-tests checker's readers`);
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

/** The real tree's comparison: the workspace package folders as the checker reads them. */
export const compareRepoFileEnvs = ({ repoRoot, envs }) =>
  compareFileEnvs({ workflowDir: join(repoRoot, ".github", "workflows"), envs, pkgDirs: workspacePackageDirs(repoRoot) });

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
