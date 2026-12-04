// The environment of each member of the required-only suite
// root-integration-files compared with the environment of the full-tree step
// that runs the same file (cinatra#5528, Done-when line 1). Read by
// scripts/ci/__tests__/required-only-root-files-env.test.mjs.
//
// WHICH STEP RUNS A MEMBER, FROM WHICH FOLDER: the pinned-tests checker's own
// readers (scripts/audit/ci-pinned-tests-exist.mjs), never a second reader of
// commands. extractRunBlocks gives each step's `run` block with its folder (a
// step `working-directory`, normalized as the checker does); normalizeRunBody
// and enforcingSegmentsInBlock split the block into the commands that can fail
// the step, each with its folder (`cd <dir>`); pinnedTestsInBlock gives the
// files each vitest command pins and the folder it runs from (`pnpm -C <dir>`,
// `pnpm --filter <pkg>`, read by segmentTargetDir), with quotes removed and
// `--exclude <file>` skipped. A command that pins the member and that
// invocationCannotProveExecution marks (`--exclude`, `--config`, `--project`
// and the checker's other narrowing options, which can carve a pinned file
// back out) is not a run of the member: its step is reported unplaced, by
// name, never credited. A pin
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
// REQUIRED-ONLY STEP is the one step that holds `node
// scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files`
// as one of the commands enforcingSegmentsInBlock gives (other commands and
// comment lines in the block do not hide it); a member's process there gets that step's
// environment with the member's list `env` over it (passEnv of
// scripts/ci/required-only-root-suite.mjs). Values are compared as the text the
// workflow holds. An expression (`${{ ... }}`) is never resolved; a value that
// holds `secrets.` is printed as "(a secrets reference)" only.
//
// Fail closed (`unplaced`): a member that no step runs, a member that two steps
// run with different environments, a pin of the member under a folder the
// checker marks unknown (an expression, a `cd` it cannot follow) or in a
// command with a narrowing option, no or two required-only steps (named), an
// `env` that is not a mapping, and an `env` name outside ENV_NAME_RE.
//
// ENV_NAME_RE, the one rule for a variable name here, in the collector and in
// the record's validator: letters, digits and underscore, not starting with a
// digit, in either case. GitHub's documentation states no character rule for
// an `env` key; it states this one for configuration variables ("Can only
// contain alphanumeric characters ([a-z], [A-Z], [0-9]) or underscores (_).
// Spaces are not allowed." and "Must not start with a number."), and for
// environment variables only that the default `GITHUB_*` and `RUNNER_*` names
// cannot be overwritten. Names are compared as written (case-sensitive, as the
// process sees them). A key outside the rule is reported, not compared.
//
// Stated limit: changing HELPER_REL on purpose to a path the base does not hold
// makes any record growth read as the introducing change. Next stage: the
// variables the suite runner injects itself (CINATRA_REQUIRED_ONLY_SUITE),
// command-local assignments (`X=1 pnpm exec vitest ...`) and a container's
// `env`.
//
// Stated limits: a variable a step writes to $GITHUB_ENV (SUPABASE_DB_URL in
// both jobs, REDIS_URL in the required-only job) is not read; nor are the
// variables the runner sets. Whether a step can turn a check red (trigger,
// `if:`, `continue-on-error`) is not decided here; that is the checker's and
// the single-file detection's question.

import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { LineCounter, parseDocument } from "yaml";

import {
  enforcingSegmentsInBlock,
  extractRunBlocks,
  invocationCannotProveExecution,
  normalizeRunBody,
  pinnedTestsInBlock,
  workspacePackageDirs,
} from "../../audit/ci-pinned-tests-exist.mjs";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";

export const RUN_FILES_STEP = "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files";
export const HELPER_REL = "scripts/ci/lib/integration-file-envs.mjs";
/** A variable name this check reads and records (see ENV_NAME_RE above). */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asText = (v) => (v === null || v === undefined ? "" : String(v));

/** A value as it may be printed: a secrets reference by its kind only. */
export const shown = (v) => (v === undefined ? "unset" : /secrets\./.test(v) ? "(a secrets reference)" : JSON.stringify(v));

/** An `env` mapping as `{ NAME: text }`, `{}` when absent; null when it is present and not a mapping; a name outside ENV_NAME_RE is reported. */
function envOf(node, where, unplaced) {
  if (node === undefined || node === null) return {};
  if (!isMap(node)) return null;
  for (const k of Object.keys(node).filter((k) => !ENV_NAME_RE.test(k))) unplaced.push(`${where}: the \`env\` name ${JSON.stringify(k)} is not letters, digits and underscore`);
  return Object.fromEntries(Object.entries(node).filter(([k]) => ENV_NAME_RE.test(k)).map(([k, v]) => [k, asText(v)]));
}

/** The step environments of one workflow text, keyed by the line of each step's `run` key: `Map<line, { where, env, run }>`. */
function stepEnvsByRunLine(file, text, unplaced) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const out = new Map();
  const js = doc.toJS();
  if (!isMap(js) || !isMap(js.jobs)) return out;
  const wfEnv = envOf(js.env, file, unplaced);
  if (wfEnv === null) unplaced.push(`${file}: the workflow \`env\` is not a mapping`);
  for (const [jobId, job] of Object.entries(js.jobs)) {
    if (!isMap(job) || !Array.isArray(job.steps)) continue;
    const jobEnv = envOf(job.env, `${file} > ${jobId}`, unplaced);
    if (jobEnv === null) unplaced.push(`${file} > ${jobId}: the job \`env\` is not a mapping`);
    job.steps.forEach((step, i) => {
      if (!isMap(step) || step.run === undefined) return;
      const where = `${file} > ${jobId} > ${step.name ?? `step ${i + 1}`}`;
      const stepEnv = envOf(step.env, where, unplaced);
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
 * Every step with its environment and its commands as the checker reads them:
 * `{ steps: [{ where, env, commands: [{ seg, pins: [{ token, cwd }], cwdUnknown, narrowed }] }], unplaced }`.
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
      const commands = [...enforcingSegmentsInBlock(normalizeRunBody(body, fold), baseCwdUnknown ? null : baseCwd, file)].map(({ seg, cwd }) => ({
        seg,
        pins: pinnedTestsInBlock(seg, "literal", cwd ?? "", pkgDirs)
          .filter((p) => p.runner === "vitest")
          .map(({ token, cwd: at }) => ({ token, cwd: at })),
        cwdUnknown: cwd === null,
        narrowed: invocationCannotProveExecution(seg),
      }));
      steps.push({ where: step.where, env: step.env, commands });
    }
  }
  return { steps, unplaced };
}

/**
 * The steps that run a member, by the checker's readers: `{ runs, unknown }`.
 * `unknown`: `{ where, why }` of a step with a command that pins the member
 * under a folder the checker cannot place, or with a narrowing option.
 */
export function stepsRunning(steps, member) {
  const runs = [];
  const unknown = [];
  for (const s of steps) {
    const hits = s.commands.filter((c) => c.pins.some((p) => selects(p.token, c.cwdUnknown ? "" : p.cwd, member)));
    const doubt = hits.find((c) => c.cwdUnknown || c.narrowed);
    if (doubt) unknown.push({ where: s.where, why: doubt.cwdUnknown ? "its folder cannot be placed" : `${doubt.seg.trim()} (--exclude or another narrowing option can carve a pinned file back out)` });
    else if (hits.length) runs.push(s);
  }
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
  const ro = steps.filter((s) => s.commands.some((c) => c.seg.trim() === RUN_FILES_STEP));
  if (ro.length !== 1) return { differences, extras, unplaced: [...unplaced, `${ro.length} steps run \`${RUN_FILES_STEP}\`${ro.length ? ` (${ro.map((s) => s.where).join("; ")})` : ""}; exactly one is read`] };
  for (const [member, own] of Object.entries(envs).sort()) {
    const { runs: full, unknown } = stepsRunning(steps, member);
    if (unknown.length) {
      unplaced.push(`${member}: not placed: ${unknown.map((u) => `${u.where}: ${u.why}`).join("; ")}`);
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
    if (!ENV_NAME_RE.test(k)) throw new Error(`its \`envBeyondFullTree\` names ${JSON.stringify(k)}, not letters, digits and underscore`);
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
