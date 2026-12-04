// The root integration tiers a workflow runs and the required-only run does not
// (cinatra#5528). Used by scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs.
// Reads no workflow and no command: which tiers a workflow runs is the answer of
// the pinned-tests checker (scripts/audit/ci-pinned-tests-exist.mjs, direction
// 4, auditRootIntegrationTiers), passed in as `enforced`.
//
// The single root test files a workflow step runs on its own
// (rootFilesWorkflowsRun) are read with the same checker's functions: its
// enforcing-step walk (enforcingRunnerSegments), its runner and pin readings
// (runnerArgv, pinnedTestsInBlock, which carries the folder of a `-C` or
// `--filter` selector), its folder reading (segmentTargetDir), its pin
// resolution (vitestPinHits, as resolveWorkflowPins uses it), its reading of
// the root vitest include (parseRootVitestTestGlobs, rootVitestIncludes,
// ridesRootVitestRun) and its errexit reading (errexitSetting). It is claimed
// only for the command forms the checker's header lists.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  enforcingRunnerSegments,
  errexitSetting,
  extractRunBlocks,
  parseRootVitestTestGlobs,
  pinnedTestsInBlock,
  ridesRootVitestRun,
  rootVitestIncludes,
  runnerArgv,
  segmentTargetDir,
  splitShellCommands,
  trackedTestPaths,
  vitestPinHits,
  workflowRunsOnChanges,
  workspacePackageDirs,
} from "../../audit/ci-pinned-tests-exist.mjs";

/**
 * The verdict: `{ uncovered, stale }`. `enforced` is the checker's
 * `[{ config, scripts }]` (a tier config a workflow runs, with the root scripts
 * that reach it); `covered` the root scripts the required-only suite runs;
 * `listed` the list's `{ config: issue }`. A tier config is covered when one of
 * its scripts is covered. An enforced config that is neither covered nor listed
 * is uncovered; a listed config that is covered, or not enforced, is stale.
 */
export function judgeTiers({ enforced, covered, listed }) {
  const ran = new Map(enforced.map((e) => [e.config, e.scripts]));
  const isCovered = (config) => (ran.get(config) ?? []).some((s) => covered.has(s));
  const uncovered = [...ran.keys()].filter((c) => !isCovered(c) && !Object.hasOwn(listed, c)).sort().map((c) => `${c} (${ran.get(c).join(", ")})`);
  const stale = Object.keys(listed)
    .sort()
    .filter((c) => isCovered(c) || !ran.has(c))
    .map((c) => `${c} (${isCovered(c) ? "the required-only run covers it" : "no workflow runs it"})`);
  return { uncovered, stale };
}

const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;

/** The recorded list `{ note, tiers: { config: issue } }` as its `tiers`; throws on one that is not. */
export function parseNotYetRunList(text) {
  const tiers = JSON.parse(text)?.tiers;
  if (!tiers || typeof tiers !== "object" || Array.isArray(tiers)) throw new Error("the list has no `tiers` object");
  for (const [k, issue] of Object.entries(tiers)) if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of ${k} is not of the form repo#N`);
  return tiers;
}

/** Growth of the recorded list against its base copy: every tier the base does not name. */
export const notYetRunGrowth = (base, head) => Object.keys(head).filter((k) => !Object.hasOwn(base, k)).sort();

/**
 * The root test files that a workflow step runs one by one, and the vitest
 * runs this reading cannot place: `{ ran: Map<file, workflow files>, unplaced:
 * string[] }`.
 *
 * A file counts when an enforcing segment (the checker's definition) runs
 * `vitest run` in the repository root (segmentTargetDir gives `""`) and pins
 * it: the checker's resolution of the pin (vitestPinHits), narrowed to what the
 * root vitest include takes (rootVitestIncludes: vitest discovers nothing
 * else), less what rides `pnpm test:root` (ridesRootVitestRun), which the
 * required-only suite `root` runs.
 *
 * Fail closed: these runs are reported in `unplaced` with workflow and
 * command, never read as running nothing and never as a false "absent from the
 * list":
 *   - a vitest run with pinned files whose folder is neither the root nor
 *     inside a workspace package (segmentTargetDir gives null or another
 *     folder, as for a root spelled `.` or a vitest `--dir <folder>`);
 *   - a root run with `--exclude`, which can carve a pinned file back out;
 *   - a root pin that names tracked files of which the root include takes none;
 *   - a vitest run with pinned files after `set +e` in a blocking step: the
 *     checker's walk does not yield it (its failure may be swallowed), so the
 *     reading cannot tell whether it is a run that turns a check red.
 */
export function rootFilesWorkflowsRun(repoRoot, workflowDir, opts = {}) {
  const segments = opts.segments ?? [...enforcingRunnerSegments(workflowDir)];
  const tracked = opts.tracked ?? trackedTestPaths(repoRoot);
  const pkgDirs = opts.pkgDirs ?? workspacePackageDirs(repoRoot);
  const globs = opts.globs ?? parseRootVitestTestGlobs(repoRoot);
  const packages = [...pkgDirs.values()];
  const ran = new Map();
  const unplaced = new Set(runsAfterErrexitOff(workflowDir, pkgDirs));
  for (const { file, seg, cwd } of segments) {
    const invocation = runnerArgv(seg);
    if (invocation?.runner !== "vitest") continue;
    const pins = pinnedTestsInBlock(seg, "literal", cwd ?? "", pkgDirs);
    if (pins.length === 0) continue;
    const target = segmentTargetDir(seg, cwd, pkgDirs);
    if (target !== "") {
      const inPackage = typeof target === "string" && packages.some((d) => target === d || target.startsWith(d + "/"));
      if (!inPackage) unplaced.add(`${file}: ${seg.trim()}`);
      continue;
    }
    if (invocation.argv.some((w) => w.replace(/^["']|["']$/g, "").split("=")[0] === "--exclude")) {
      unplaced.add(`${file}: ${seg.trim()} (--exclude can carve a pinned file back out)`);
      continue;
    }
    for (const pin of pins) {
      const hits = vitestPinHits(pin.token, "", tracked);
      const discovered = hits.filter((f) => rootVitestIncludes(f, globs));
      if (hits.length > 0 && discovered.length === 0) {
        unplaced.add(`${file}: ${seg.trim()} (${pin.token} names no file the root include takes)`);
        continue;
      }
      for (const hit of discovered) {
        if (ridesRootVitestRun(hit, globs)) continue;
        ran.set(hit, [...new Set([...(ran.get(hit) ?? []), file])].sort());
      }
    }
  }
  return { ran, unplaced: [...unplaced].sort() };
}

/**
 * The vitest runs with pinned files that follow `set +e` (errexitSetting) in a
 * blocking step of a workflow that runs on changes, as `unplaced` entries.
 */
function runsAfterErrexitOff(workflowDir, pkgDirs) {
  const out = [];
  for (const file of readdirSync(workflowDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
    const yamlText = readFileSync(join(workflowDir, file), "utf8");
    if (!workflowRunsOnChanges(yamlText)) continue;
    for (const { body, fold, isStep, nonBlocking } of extractRunBlocks(yamlText)) {
      if (!isStep || nonBlocking) continue;
      let normalized = body.replace(/\\[ \t]*\n/g, " ");
      if (fold === "folded") normalized = normalized.replace(/\n+/g, " ");
      let off = false;
      for (const { text } of splitShellCommands(normalized)) {
        const st = errexitSetting(text.trim());
        if (st !== null) off = !st;
        else if (off && runnerArgv(text)?.runner === "vitest" && pinnedTestsInBlock(text, "literal", "", pkgDirs).length > 0) {
          out.push(`${file}: ${text.trim()} (after set +e)`);
        }
      }
    }
  }
  return out;
}

/**
 * The files of `ran` that no required-only suite runs, each with the
 * workflows that run it: `members` are the files the suite
 * root-integration-files runs (its list's `tests`).
 */
export function filesNotRun({ ran, members }) {
  const has = new Set(members);
  return [...ran.keys()].filter((f) => !has.has(f)).sort().map((f) => `${f} (${ran.get(f).join(", ")})`);
}
