// The root integration tiers a workflow runs and the required-only run does not
// (cinatra#5528). Used by scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs.
// Reads no workflow and no command: which tiers a workflow runs is the answer of
// the pinned-tests checker (scripts/audit/ci-pinned-tests-exist.mjs, direction
// 4, auditRootIntegrationTiers), passed in as `enforced`.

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
