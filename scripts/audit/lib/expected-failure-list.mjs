// THE EXPECTED-FAILURE LIST, ONE FORM (cinatra#5057).
//
// An extension point that does not work for a made-up package stands in one
// expected-failure list in its test, each line with the issue that opens it, and
// the list only shrinks against the base branch. Two suites keep such a list:
//   - the in-process border proof
//     (src/lib/__tests__/made-up-extension-border-proof.test.ts);
//   - the booted application's upload walk
//     (tests/e2e/extensions-upload/booted-app-points.ts, guarded by
//     tests/e2e/__tests__/booted-app-extension-points.test.ts).
// Both lists have the same form, and this module reads it. Today only the
// booted application's guard reads the list through this module; the in-process
// proof still holds its own copy of the same reader, and joining the two is a
// next stage, because it changes the in-process test, which must happen in a
// pull request where this module already exists on the base. The form:
//
//   // BEGIN EXPECTED-FAILURES
//   const EXPECTED_FAILURES: Readonly<Record<string, string>> = {
//     "<point id>": "<issue>",
//   };
//   // END EXPECTED-FAILURES
//
// One entry per line. The reason each listed point must show stands in a second
// object beside the list (`EXPECTED_FAILURE_REASONS`), read by the suite itself.
//
// Node builtins only; no application code, so a Playwright spec, a vitest file
// and a gate script can all read a list.

import { newKeys } from "./floor-base-guard.mjs";

/** The line that opens the list's block. */
export const EXPECTED_FAILURES_BEGIN = "// BEGIN EXPECTED-FAILURES";

/** The line that closes the list's block. */
export const EXPECTED_FAILURES_END = "// END EXPECTED-FAILURES";

/** The point ids of the expected-failure block in a copy of a list's file. */
export function parseExpectedFailureIds(text) {
  const lines = String(text).split("\n");
  const begin = lines.findIndex((l) => l.trim() === EXPECTED_FAILURES_BEGIN);
  const end = lines.findIndex((l) => l.trim() === EXPECTED_FAILURES_END);
  if (begin < 0 || end < begin) throw new Error("the expected-failure block markers are missing");
  const ids = [];
  for (const line of lines.slice(begin + 1, end)) {
    const m = /^\s*"([^"]+)":\s*"[^"]*",?\s*$/.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

/**
 * The entries the head adds for points the base already has. An entry for a
 * point the base does not have is that new point's seed, not growth (the rule a
 * new class of a floor follows in scripts/audit/agent-extension-code-gate.mjs).
 *
 * @param {{ listed: string[], points: string[] }} base
 * @param {string[]} headListed
 * @returns {string[]}
 */
export function listGrowth(base, headListed) {
  const known = new Set(base.points);
  return newKeys(base.listed, headListed).filter((id) => known.has(id));
}
