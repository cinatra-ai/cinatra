// The root integration tiers a workflow runs and the required-only run does not
// (cinatra#5528). Used by scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs.
// Reads no workflow and no command: which tiers a workflow runs is the answer of
// the pinned-tests checker (scripts/audit/ci-pinned-tests-exist.mjs, direction
// 4, auditRootIntegrationTiers), passed in as `enforced`.
//
// The single root test files a workflow runs on its own (rootFilesWorkflowsRun)
// are read with the same checker's functions, composed and not copied: its
// enforcing-segment walk (enforcingRunnerSegments: triggers, `if: false`,
// continue-on-error, shell, errexit, folder), its package-selector reading
// (segmentTargetDir, which gives a segment's final folder from the carried
// folder and the `-C`/`--filter`/`-w` selectors), its pin reading
// (pinnedTestsInBlock), its pin resolution (vitestPinHits, as
// resolveWorkflowPins applies it) and its reading of the root vitest include
// (parseRootVitestTestGlobs, ridesRootVitestRun). The reader decides nothing
// itself except its scope: vitest pins (the runner the checker names), since
// the suite runs files with vitest.

import {
  enforcingRunnerSegments,
  parseRootVitestTestGlobs,
  pinnedTestsInBlock,
  ridesRootVitestRun,
  segmentTargetDir,
  trackedTestPaths,
  vitestPinHits,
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
 * The root test files that a workflow step runs one by one and that the root
 * unit suite does not discover: `Map<file, workflow files>`. A file counts when
 * an enforcing segment of a workflow (the checker's definition) whose final
 * folder (segmentTargetDir) is the repository root runs `vitest run` and pins
 * it, and the root vitest include does not take it (those
 * ride `pnpm test:root`, which the required-only suite `root` runs). A pin is
 * resolved as the checker resolves a pin at the root: the tracked test path it
 * equals, or every tracked test path it is a suffix of.
 */
export function rootFilesWorkflowsRun(repoRoot, workflowDir, opts = {}) {
  const segments = opts.segments ?? [...enforcingRunnerSegments(workflowDir)];
  const tracked = opts.tracked ?? trackedTestPaths(repoRoot);
  const pkgDirs = opts.pkgDirs ?? workspacePackageDirs(repoRoot);
  const globs = opts.globs ?? parseRootVitestTestGlobs(repoRoot);
  const out = new Map();
  for (const { file, seg, cwd } of segments) {
    const target = segmentTargetDir(seg, cwd, pkgDirs);
    if (target !== "") continue;
    for (const pin of pinnedTestsInBlock(seg, "literal", target, pkgDirs)) {
      if (pin.runner !== "vitest") continue;
      for (const hit of vitestPinHits(pin.token, pin.cwd, tracked)) {
        if (ridesRootVitestRun(hit, globs)) continue;
        out.set(hit, [...new Set([...(out.get(hit) ?? []), file])].sort());
      }
    }
  }
  return out;
}

/**
 * The files of `ran` (rootFilesWorkflowsRun's map) that no required-only suite
 * runs, each with the workflows that run it: `members` are the files the suite
 * root-integration-files runs (its list's `tests`).
 */
export function filesNotRun({ ran, members }) {
  const has = new Set(members);
  return [...ran.keys()].filter((f) => !has.has(f)).sort().map((f) => `${f} (${ran.get(f).join(", ")})`);
}
