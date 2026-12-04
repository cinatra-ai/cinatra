// The root integration tests a workflow runs (cinatra#5528). Used by
// scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs. The caller
// parses the workflow files with the `yaml` package and passes the documents in.
//
// WHAT THE TEST READS. Only `jobs.<job>.steps[].run` strings, taken from the
// parsed YAML (a step's `name`, `env`, `with` and `if` are never read). The
// step's (else the job's, else the workflow's) `working-directory` is the
// folder the step starts in. Each `run` string is then read by the reader of
// scripts/audit/ci-pinned-tests-exist.mjs, the pinned-tests checker, and by
// nothing of this file's own:
//   - joinContinuedLines + enforcingSegmentsInBlock: the commands of the step
//     that can turn its check red, each with the folder it runs in. Comments
//     (also a `#` after a command), heredoc bodies, quoted separators,
//     `cd`, `set +e`, `||`-lists and pipelines are that reader's.
//   - scriptRunsTierWholesale / scriptsReachingTier / rootTierIsEnforced: which
//     root tier configs a step runs, through a tier script, an aggregate
//     script that chains to one (only when a step invokes it), or a direct
//     `vitest run --config vitest/integration/<x>` (direction 4 of that file).
//   - runnerArgv, vitestConfigTokens, pinnedTestsInBlock, packageScriptInvocation,
//     segmentTargetDir: a direct vitest call, its config and its file operands;
//     a package script call and its forwarded arguments.
// What is this file's own: the tiers as data (a root package.json script that
// runs one tier config wholesale), the root integration file definition, the
// findings below, and the comparison with the required-only run and the list.
//
// A ROOT INTEGRATION FILE is a file operand of a direct vitest call from the
// repository root with no config or the root `vitest.config.ts`: a path under
// src/ that ends in `.integration.test.<ext>` or lies under a
// `__tests__/integration/` folder.
//
// FINDINGS (fail closed), each only for a command the reader classified:
//   - a direct vitest call from the root with a `${{` expression, more than one
//     config, a config of no known form, a file operand with an expansion, a
//     tier config that no package.json script runs, or a tier config with
//     operands (a narrowed tier run);
//   - a package script call from the root whose script name holds `${{`;
//   - a call of a script that reaches a tier, with forwarded arguments.
// Any other command (`pnpm exec tool --label "${{ … }}"`, `echo …`) is not a
// test run and is ignored.
//
// STATED LIMITS. A command the reader does not credit is not seen: `echo
// "pnpm test:x"` (a command word it does not know), a commented-out line, a run
// behind `||`, after `set +e`, inside `if … fi` or a function, or an `&&`-list
// that is not the block's last. A wrapper program (a shell or node script) that
// runs a tier inside is not read; none exists today. A composite action is not
// read. A call outside the repository root (a package suite) is not judged. A
// folder operand is read as unit tests. A step's `continue-on-error` and a
// workflow's triggers are not read: every step counts.

import {
  enforcingSegmentsInBlock,
  joinContinuedLines,
  packageScriptInvocation,
  pinnedTestsInBlock,
  ROOT_TIER_CONFIG_RE,
  ROOT_VITEST_CONFIG,
  rootTierIsEnforced,
  runnerArgv,
  scriptRunsTierWholesale,
  scriptsReachingTier,
  segmentTargetDir,
  unquoteWord,
  VITEST_VALUE_FLAGS,
  vitestConfigTokens,
  wholesaleVitestArgv,
} from "../../audit/ci-pinned-tests-exist.mjs";

const ROOT_INTEGRATION_FILE_RE = /^src\/(?:.*\/)?(?:[^/]+\.integration\.test\.[cm]?[jt]sx?|__tests__\/integration\/.+\.test\.[cm]?[jt]sx?)$/;

/** True for a repository-relative path of the form a root integration test file takes. */
export const isRootIntegrationFile = (path) => ROOT_INTEGRATION_FILE_RE.test(path.replace(/^\.\//, ""));

/** The tiers: `Map<script, config[]>`, every root script that runs a tier config wholesale (the checker's scriptRunsTierWholesale). */
export function rootIntegrationTiers(scripts, configs) {
  const tiers = new Map();
  for (const name of Object.keys(scripts ?? {})) {
    const own = configs.filter((c) => scriptRunsTierWholesale(undefined, name, c, scripts));
    if (own.length) tiers.set(name, own);
  }
  return tiers;
}

const dirOf = (d) => String(d ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");

/** The `run` strings of a parsed workflow: `[{ job, step, run, cwd }]` from jobs.*.steps[].run only. */
export function workflowRuns(doc) {
  const out = [];
  const wfDir = doc?.defaults?.run?.["working-directory"];
  for (const [job, body] of Object.entries(doc?.jobs ?? {})) {
    const jobDir = body?.defaults?.run?.["working-directory"];
    for (const [step, s] of (Array.isArray(body?.steps) ? body.steps : []).entries()) {
      if (typeof s?.run !== "string") continue;
      out.push({ job, step, run: s.run, cwd: dirOf(s["working-directory"] ?? jobDir ?? wfDir) });
    }
  }
  return out;
}

/** Every command of the parsed workflows that can turn a check red, read by the checker: `[{ where, seg, cwd }]`. */
export function workflowSegments(docs) {
  const out = [];
  for (const { file, doc } of docs) {
    for (const r of workflowRuns(doc)) {
      const where = `${file} ${r.job} step ${r.step}`;
      for (const { seg, cwd } of enforcingSegmentsInBlock(joinContinuedLines(r.run), r.cwd, file)) out.push({ where, seg, cwd });
    }
  }
  return out;
}

/** The positional operands of a vitest argv (not a flag, not a separate flag value). */
function operands(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const t = unquoteWord(argv[i]);
    if (t.startsWith("-")) {
      if (!t.includes("=") && VITEST_VALUE_FLAGS.has(t.replace(/^-+/, ""))) i += 1;
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

/**
 * Everything the workflow commands run: `{ tiers, files, findings }`.
 * `tiers`: Map<tier, Set<config>>; `files`: Map<file, Set<where>>.
 */
export function workflowIntegrationRuns({ segments, scripts, configs }) {
  const tierOf = rootIntegrationTiers(scripts, configs);
  const tierConfigs = new Set([...tierOf.values()].flat());
  const reaching = new Map(configs.map((c) => [c, scriptsReachingTier(undefined, c, scripts)]));
  const reachesATier = (name) => [...reaching.values()].some((set) => set.has(name));
  const findings = [];
  const files = new Map();
  for (const { where, seg, cwd } of segments) {
    const inv = runnerArgv(seg);
    const call = inv ? null : packageScriptInvocation(seg);
    if (inv?.runner !== "vitest" && !(call && (call.script.includes("${{") || reachesATier(call.script)))) continue;
    if (cwd === null) {
      findings.push(`${where}: a test command in an unknown folder: ${seg}`);
      continue;
    }
    if (call) {
      if (segmentTargetDir(seg, cwd, new Map()) !== "") continue; // another package's script
      if (call.script.includes("${{")) findings.push(`${where}: a package script named by an expression: ${seg}`);
      else if (call.forwarded.length) findings.push(`${where}: a tier script with forwarded arguments, not read: ${seg}`);
      continue;
    }
    if (cwd !== "" || segmentTargetDir(seg, cwd, new Map()) !== "") continue; // a package suite: not judged here
    const argv = inv.argv;
    const given = vitestConfigTokens(argv.join(" ")).map((c) => c.replace(/^\.\//, ""));
    const ops = operands(argv);
    if (argv.some((t) => t.includes("${{"))) findings.push(`${where}: a vitest call with an expression: ${seg}`);
    else if (given.length > 1) findings.push(`${where}: a vitest call with ${given.length} configs: ${seg}`);
    else if (given.length === 1 && ROOT_TIER_CONFIG_RE.test(given[0])) {
      if (!tierConfigs.has(given[0])) findings.push(`${where}: vitest runs ${given[0]}, a tier with no package.json script`);
      else if (!wholesaleVitestArgv(argv, given[0])) findings.push(`${where}: a narrowed run of the tier config ${given[0]}, not read: ${seg}`);
    } else if (given.length === 0 || given[0] === ROOT_VITEST_CONFIG) {
      if (ops.some((o) => /[$`]/.test(o))) findings.push(`${where}: a vitest call with an expansion in a file operand: ${seg}`);
      for (const { token } of pinnedTestsInBlock(seg)) {
        const f = token.replace(/^\.\//, "");
        if (isRootIntegrationFile(f)) files.set(f, (files.get(f) ?? new Set()).add(where));
      }
    } else findings.push(`${where}: a vitest call from the root with a config of no known form (${given[0]}): ${seg}`);
  }
  const tiers = new Map();
  for (const config of configs) {
    if (!rootTierIsEnforced(config, { scripts, segments, reaching: reaching.get(config) })) continue;
    for (const [tier, own] of tierOf) if (own.includes(config)) tiers.set(tier, (tiers.get(tier) ?? new Set()).add(config));
  }
  return { tiers, files, findings };
}

/**
 * The verdict: `{ uncovered, stale }`. A tier or file a workflow runs that the
 * required-only run does not cover and the list does not name is uncovered; a
 * listed one that is covered, or that no workflow runs, is stale.
 */
export function judgeCoverage({ runs, coveredTiers, coveredFiles, listed }) {
  const uncovered = [];
  const stale = [];
  for (const [kind, ran, covered, list] of [
    ["tier", runs.tiers, coveredTiers, listed.tiers ?? {}],
    ["file", runs.files, coveredFiles, listed.files ?? {}],
  ]) {
    for (const key of [...ran.keys()].sort()) if (!covered.has(key) && !Object.hasOwn(list, key)) uncovered.push(`${kind} ${key}`);
    for (const key of Object.keys(list).sort()) {
      if (covered.has(key)) stale.push(`${kind} ${key} (the required-only run covers it)`);
      else if (!ran.has(key)) stale.push(`${kind} ${key} (no workflow runs it)`);
    }
  }
  return { uncovered, stale };
}

const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;

/** The recorded list `{ note, tiers: { tier: issue }, files: { file: issue } }`; throws on one that is not. */
export function parseNotYetRunList(text) {
  const doc = JSON.parse(text);
  const out = {};
  for (const key of ["tiers", "files"]) {
    const v = doc?.[key];
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`the list has no \`${key}\` object`);
    for (const [k, issue] of Object.entries(v)) if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of ${k} is not of the form repo#N`);
    out[key] = v;
  }
  return out;
}

/** Growth of the recorded list against its base copy: every tier or file the base does not name. */
export function notYetRunGrowth(base, head) {
  const out = [];
  for (const key of ["tiers", "files"]) for (const k of Object.keys(head[key] ?? {})) if (!Object.hasOwn(base[key] ?? {}, k)) out.push(k);
  return out.sort();
}
