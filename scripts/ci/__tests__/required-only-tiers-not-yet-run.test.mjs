// A ROOT INTEGRATION TIER THAT A WORKFLOW RUNS AND THE REQUIRED-ONLY RUN DOES
// NOT IS RECORDED (cinatra#5528, Done-when line 2).
//
// Proves: every root integration tier config that a workflow runs is run by the
// required-only suite `root-integration` (one of the root scripts that reach the
// config is a member of that suite's list, read through
// scripts/ci/required-only-root-suite.mjs) or stands on
// scripts/ci/required-only-tiers-not-yet-run.list.json with its issue. That
// list only shrinks: an entry new against the base fails (the shared guard
// scripts/audit/lib/floor-base-guard.mjs, base from REQUIRED_ONLY_LIST_BASE,
// else the pull request's base branch), and an entry that the required-only run
// covers, or that no workflow runs, fails as stale.
//
// What a workflow runs is not read here. A tier counts as run by a workflow
// exactly when the pinned-tests checker's tier rule says so: its direction 4,
// auditRootIntegrationTiers of scripts/audit/ci-pinned-tests-exist.mjs, called
// with the inputs its own CLI gives it (its own reader of the workflow files,
// the root package.json scripts, the vitest/integration configs). The list is
// keyed by tier config, as the checker's answer is.
//
// The root test files that a step runs on its own (`pnpm exec vitest run
// <file>`) are compared with the suite root-integration-files by
// scripts/ci/__tests__/required-only-root-files-run.test.mjs.
//
// A config named with a leading `./` (`--config ./vitest/integration/<x>`, in
// a step or in a tier script) is credited by the checker (sameConfigPath).
// Limits, stated: three forms of the checker's tier rule do not credit a run,
// and none is used by a workflow today: `pnpm -w <tier>` (npm reads `-w` as
// `--workspace <name>`, so the checker refuses it for every package manager),
// a step whose working-directory is an expression (the folder cannot be known),
// and a tier script with forwarded arguments (`pnpm <tier> --no-coverage`,
// refused on purpose by the checker's own case "refuses a forwarded argument on
// the script call"). Each fails closed: the checker's direction 4 reports the
// tier as ungated and the pinned-tests gate fails, unless the tier stands on
// its exception ledger (scripts/audit/root-tier-runner-exceptions.json, which
// only shrinks); a tier on that ledger that a workflow starts to run in one of
// these forms is not seen here.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { auditRootIntegrationTiers } from "../../audit/ci-pinned-tests-exist.mjs";
import { compareFloorWithBase, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";
import { judgeTiers, notYetRunGrowth, parseNotYetRunList } from "../lib/integration-tier-runs.mjs";
import { BASE_VAR, parseGroupList, SUITES } from "../required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIST_REL = "scripts/ci/required-only-tiers-not-yet-run.list.json";
const HELPER_REL = "scripts/ci/lib/integration-tier-runs.mjs";

describe("the comparison (cinatra#5528)", () => {
  const A = "vitest/integration/1.config.ts";
  const B = "vitest/integration/2.config.ts";
  const enforced = [
    { config: A, scripts: ["test:a"] },
    { config: B, scripts: ["test:b", "test:all"] },
  ];

  it("passes when every enforced tier is covered by one of its scripts or listed", () => {
    expect(judgeTiers({ enforced, covered: new Set(["test:b"]), listed: { [A]: "cinatra#5528" } })).toEqual({ uncovered: [], stale: [] });
  });

  it("fails an enforced tier that is neither covered nor listed, naming its scripts", () => {
    expect(judgeTiers({ enforced, covered: new Set(["test:a"]), listed: {} }).uncovered).toEqual([`${B} (test:b, test:all)`]);
  });

  it("fails a listed tier that is covered, or that no workflow runs, as stale", () => {
    const listed = { [A]: "cinatra#5528", "vitest/integration/9.config.ts": "cinatra#5528" };
    expect(judgeTiers({ enforced, covered: new Set(["test:a", "test:b"]), listed }).stale).toEqual([
      `${A} (the required-only run covers it)`,
      "vitest/integration/9.config.ts (no workflow runs it)",
    ]);
  });

  it("reads the list and counts every new entry as growth", () => {
    const list = parseNotYetRunList(JSON.stringify({ tiers: { [A]: "cinatra#5528" } }));
    expect(notYetRunGrowth({}, list)).toEqual([A]);
    expect(notYetRunGrowth(list, {})).toEqual([]);
    expect(() => parseNotYetRunList(JSON.stringify({ tiers: { [A]: "soon" } }))).toThrow(/repo#N/);
    expect(() => parseNotYetRunList(JSON.stringify({ files: {} }))).toThrow(/`tiers` object/);
  });
});

describe("the real workflows against the required-only run (cinatra#5528)", () => {
  const { enforced } = auditRootIntegrationTiers(REPO_ROOT);
  const suite = SUITES["root-integration"];
  const covered = new Set(Object.keys(parseGroupList(readFileSync(join(REPO_ROOT, suite.list), "utf8"), suite.key)));
  const listed = parseNotYetRunList(readFileSync(join(REPO_ROOT, LIST_REL), "utf8"));

  it("the checker finds tiers that workflows run", () => {
    expect(enforced.length).toBeGreaterThan(0);
  });

  it("runs, or lists, every root integration tier a workflow runs; no listed entry is stale", () => {
    expect(judgeTiers({ enforced, covered, listed })).toEqual({ uncovered: [], stale: [] });
  });

  it("does not grow against the base", () => {
    const result = compareFloorWithBase({
      gate: "required-only-tiers-not-yet-run",
      envVar: BASE_VAR,
      floorPath: LIST_REL,
      headFloor: listed,
      parse: parseNotYetRunList,
      grown: notYetRunGrowth,
      repoRoot: REPO_ROOT,
      env: process.env,
    });
    // A base that holds neither the list nor its helper is the introducing change.
    const helperAtBase = result.status === "unreadable" && result.ref ? readFileAtBase(REPO_ROOT, result.ref, HELPER_REL) : { ok: true };
    const introducing =
      !helperAtBase.ok && /is not on the base/.test(helperAtBase.reason) && !readFileAtBase(REPO_ROOT, result.ref, LIST_REL).ok;
    expect(introducing || result.ok, result.lines.join("\n")).toBe(true);
  });
});
