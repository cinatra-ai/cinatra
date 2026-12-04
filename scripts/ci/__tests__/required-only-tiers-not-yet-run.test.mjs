// A ROOT INTEGRATION TEST THAT A WORKFLOW RUNS AND THE REQUIRED-ONLY RUN DOES
// NOT IS RECORDED (cinatra#5528, Done-when lines 2 and 3).
//
// Proves: every workflow file under .github/workflows/ is parsed with the
// `yaml` package, and only `jobs.<job>.steps[].run` strings are read as
// commands (scripts/ci/lib/integration-tier-runs.mjs says how). Every root
// integration tier (a root package.json script that runs `vitest run --config
// vitest/integration/<x>.config.ts`) and every root integration test file that a
// step runs is either run by the required-only suite `root-integration` (the
// tiers its list names, read through scripts/ci/required-only-root-suite.mjs)
// or stands on scripts/ci/required-only-tiers-not-yet-run.list.json with its
// issue. That list only shrinks: an entry new against the base fails (the
// shared guard scripts/audit/lib/floor-base-guard.mjs, base from
// REQUIRED_ONLY_LIST_BASE, else the pull request's base branch), and an entry
// that the required-only run covers, or that no workflow runs, fails as stale.
// A vitest call from the root that cannot be read fails closed.
//
// The required-only run covers no single root integration FILE today: the
// files a step names on its own run there only in a next stage (cinatra#5528,
// Done-when line 1), which adds them to the script's data and to
// COVERED_FILES below.
//
// Stated limits (not proven): a wrapper program (a shell or node script) that
// a step calls and that runs a tier inside is not read; none exists today, and
// the one chain that exists (`test:lifecycle-c-w4` runs
// `test:typed-promotion-real-writer`) is a package.json script, read as data.
// A composite action under .github/actions/ is not read. A vitest call outside
// the repository root (a package suite) is not judged. A folder named as a
// vitest file argument is read as unit tests. A `pnpm <tier>` after a `cd`
// into a package is still read as the root tier of that name.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { compareFloorWithBase, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";
import {
  judgeCoverage,
  notYetRunGrowth,
  parseNotYetRunList,
  rootIntegrationTiers,
  shellCommands,
  tierPattern,
  vitestCallsInRun,
  workflowIntegrationRuns,
  workflowRuns,
} from "../lib/integration-tier-runs.mjs";
import { BASE_VAR, parseGroupList, SUITES } from "../required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIST_REL = "scripts/ci/required-only-tiers-not-yet-run.list.json";
const HELPER_REL = "scripts/ci/lib/integration-tier-runs.mjs";
const COVERED_FILES = new Set();

// `yaml` is a root devDependency; it is loaded here and not by a static import,
// as gates-pnpm-filter-holds-border-helper-paths.test.mjs does, so that this
// file loads on a tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));
const parse = (text) => yamlModule.parse(text);

const tierInfo = (scripts) => rootIntegrationTiers(scripts);
const runsOf = (yamlText, scripts) => workflowIntegrationRuns([{ file: "w.yml", doc: parse(yamlText) }], tierInfo(scripts));

const SCRIPTS = {
  "test:root": "vitest run --config vitest.config.ts --no-coverage",
  "test:foo": "vitest run --config vitest/integration/1.config.ts --no-coverage",
  "test:foo-bar": "vitest run --config vitest/integration/2.config.ts",
  "test:chain": "vitest run --config vitest/integration/3.config.ts && pnpm test:foo",
  "test:e2e:x": "playwright test",
};

describe("the helper on small workflows (cinatra#5528)", () => {
  it("derives the tiers from package.json scripts, with their configs and chains", () => {
    const { tiers, aggregates } = tierInfo({ ...SCRIPTS, "test:all": "pnpm test:foo && pnpm test:foo-bar" });
    expect([...tiers.keys()].sort()).toEqual(["test:chain", "test:foo", "test:foo-bar"]);
    expect(tiers.get("test:chain")).toEqual({ configs: ["vitest/integration/3.config.ts"], chains: ["test:foo"] });
    expect(aggregates).toEqual(["test:all"]);
  });

  it("finds a tier in a step's run string", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm test:foo\n      - run: |\n          set -e\n          pnpm run test:foo-bar\n", SCRIPTS);
    expect([...runs.tiers.keys()].sort()).toEqual(["test:foo", "test:foo-bar"]);
    expect(runs.findings).toEqual([]);
  });

  it("does not read the same text in a step's name, env, with or if", () => {
    const yaml = [
      "jobs:",
      "  j:",
      "    steps:",
      "      - name: pnpm test:foo",
      "        if: contains('pnpm test:foo', 'x')",
      "        env:",
      "          CMD: pnpm test:foo",
      "        with:",
      "          script: pnpm exec vitest run --config vitest/integration/1.config.ts",
      "        run: echo hello",
    ].join("\n");
    const runs = runsOf(yaml, SCRIPTS);
    expect(runs.tiers.size).toBe(0);
    expect(runs.findings).toEqual([]);
    expect(workflowRuns(parse(yaml)).map((r) => r.run)).toEqual(["echo hello"]);
  });

  it("does not let test:foo match test:foo-bar, test:foo:x or test:foo.y", () => {
    const re = tierPattern(["test:foo"]);
    expect([..."pnpm test:foo-bar".matchAll(re)]).toEqual([]);
    expect([..."pnpm test:foo:x && pnpm test:foo.y".matchAll(re)]).toEqual([]);
    expect([..."pnpm test:foo && pnpm run test:foo".matchAll(re)].map((m) => m[1])).toEqual(["test:foo", "test:foo"]);
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm test:foo-bar\n", SCRIPTS);
    expect([...runs.tiers.keys()]).toEqual(["test:foo-bar"]);
  });

  it("runs a tier's chained tier with it", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm test:chain\n", SCRIPTS);
    expect([...runs.tiers.keys()].sort()).toEqual(["test:chain", "test:foo"]);
  });

  it("maps a direct vitest call with an integration config to its tier", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm exec vitest run --config vitest/integration/2.config.ts --no-coverage\n", SCRIPTS);
    expect([...runs.tiers.keys()]).toEqual(["test:foo-bar"]);
    expect(runs.findings).toEqual([]);
  });

  it("finds a direct vitest call with an integration config that no script has", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm exec vitest run --config=vitest/integration/9.config.ts\n", SCRIPTS);
    expect(runs.findings).toEqual(["w.yml j step 0: vitest runs vitest/integration/9.config.ts, a tier with no package.json script"]);
  });

  it("finds a root integration file named on its own, and reads unit calls as unit", () => {
    const run = [
      "pnpm exec vitest run src/lib/__tests__/integration/a.test.ts",
      "pnpm exec vitest run src/lib/b.integration.test.ts --no-coverage",
      "pnpm exec vitest run --config vitest.config.ts src/lib/c.test.ts --exclude '**/d.integration.test.ts'",
      "npx vitest run scripts/__tests__/e.test.mjs",
    ].join("\n");
    expect(vitestCallsInRun(run)).toEqual({ files: ["src/lib/__tests__/integration/a.test.ts", "src/lib/b.integration.test.ts"], configs: [], unclassified: [] });
  });

  it("does not judge a vitest call outside the repository root", () => {
    const yaml = [
      "jobs:",
      "  j:",
      "    steps:",
      "      - working-directory: packages/agents",
      "        run: pnpm exec vitest run --config vitest.integration.config.ts",
      "      - run: cd packages/x && pnpm exec vitest run --config vitest.integration.config.ts src/a.integration.test.ts",
      "      - run: pnpm -C packages/y exec vitest run tests/b.integration.test.ts",
      "      - run: pnpm --filter @x/z run test --outputFile.json=\"${{ github.workspace }}/r.json\"",
    ].join("\n");
    const runs = runsOf(yaml, SCRIPTS);
    expect(runs.findings).toEqual([]);
    expect(runs.files.size).toBe(0);
  });

  it("fails closed on a vitest call it cannot read", () => {
    const yaml = [
      "jobs:",
      "  j:",
      "    strategy:",
      "      matrix:",
      "        tier: [test:foo]",
      "    steps:",
      "      - run: pnpm ${{ matrix.tier }}",
      "      - run: pnpm exec vitest run --config ${{ matrix.config }}",
      "      - run: pnpm exec vitest run \"$FILE\"",
      "      - run: pnpm exec vitest run --config vitest.other.config.ts",
      "      - run: pnpm exec vitest run --config a.ts --config b.ts",
    ].join("\n");
    const runs = runsOf(yaml, SCRIPTS);
    expect(runs.findings.map((f) => f.split(":")[0])).toEqual(["w.yml j step 0", "w.yml j step 1", "w.yml j step 2", "w.yml j step 3", "w.yml j step 4"]);
  });

  it("splits commands at shell operators and joins continued lines, outside quotes", () => {
    expect(shellCommands("a && b || c; d | e\nf \\\n  g # h\necho 'x && y'").map((c) => c.replace(/\s+/g, " "))).toEqual(["a", "b", "c", "d", "e", "f g", "echo 'x && y'"]);
  });

  it("fails a workflow-run tier or file that is neither covered nor listed", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm test:foo && pnpm exec vitest run src/a.integration.test.ts\n", SCRIPTS);
    const listed = { tiers: {}, files: {} };
    expect(judgeCoverage({ runs, coveredTiers: new Set(), coveredFiles: new Set(), listed })).toEqual({ uncovered: ["tier test:foo", "file src/a.integration.test.ts"], stale: [] });
    expect(judgeCoverage({ runs, coveredTiers: new Set(["test:foo"]), coveredFiles: new Set(), listed: { tiers: {}, files: { "src/a.integration.test.ts": "cinatra#5528" } } })).toEqual({ uncovered: [], stale: [] });
  });

  it("fails a listed tier that is covered, or that no workflow runs, as stale", () => {
    const runs = runsOf("jobs:\n  j:\n    steps:\n      - run: pnpm test:foo\n", SCRIPTS);
    const listed = { tiers: { "test:foo": "cinatra#5528", "test:foo-bar": "cinatra#5528" }, files: {} };
    expect(judgeCoverage({ runs, coveredTiers: new Set(["test:foo"]), coveredFiles: new Set(), listed }).stale).toEqual([
      "tier test:foo (the required-only run covers it)",
      "tier test:foo-bar (no workflow runs it)",
    ]);
  });

  it("reads the list and counts every new entry as growth", () => {
    const list = parseNotYetRunList(JSON.stringify({ tiers: { "test:a": "cinatra#5528" }, files: { "src/x.integration.test.ts": "cinatra#5528" } }));
    expect(notYetRunGrowth({ tiers: {}, files: {} }, list)).toEqual(["src/x.integration.test.ts", "test:a"]);
    expect(notYetRunGrowth(list, { tiers: {}, files: {} })).toEqual([]);
    expect(() => parseNotYetRunList(JSON.stringify({ tiers: { "test:a": "soon" }, files: {} }))).toThrow(/repo#N/);
  });
});

describe("the real workflows against the required-only run (cinatra#5528)", () => {
  const wfDir = join(REPO_ROOT, ".github", "workflows");
  const docs = readdirSync(wfDir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((file) => ({ file, doc: parse(readFileSync(join(wfDir, file), "utf8")) }));
  const info = tierInfo(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts);
  const runs = workflowIntegrationRuns(docs, info);
  const suite = SUITES["root-integration"];
  const coveredTiers = new Set(Object.keys(parseGroupList(readFileSync(join(REPO_ROOT, suite.list), "utf8"), suite.key)));
  const listed = parseNotYetRunList(readFileSync(join(REPO_ROOT, LIST_REL), "utf8"));

  it("reads every workflow and finds the root integration tiers in package.json", () => {
    expect(docs.length).toBeGreaterThan(0);
    expect(info.tiers.size).toBeGreaterThan(0);
    expect(runs.tiers.size).toBeGreaterThan(0);
  });

  it("finds no vitest call it cannot read", () => {
    expect(runs.findings).toEqual([]);
  });

  it("runs, or lists, every root integration tier and file a workflow runs; no listed entry is stale", () => {
    expect(judgeCoverage({ runs, coveredTiers, coveredFiles: COVERED_FILES, listed })).toEqual({ uncovered: [], stale: [] });
  });

  it("names only files that exist and tiers that are tiers", () => {
    for (const t of Object.keys(listed.tiers)) expect(info.tiers.has(t), t).toBe(true);
    for (const f of Object.keys(listed.files)) expect(() => readFileSync(join(REPO_ROOT, f)), f).not.toThrow();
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
