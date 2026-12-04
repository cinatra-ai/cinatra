// A ROOT INTEGRATION TEST THAT A WORKFLOW RUNS AND THE REQUIRED-ONLY RUN DOES
// NOT IS RECORDED (cinatra#5528, Done-when lines 2 and 3).
//
// Proves: every workflow file under .github/workflows/ is parsed with the
// `yaml` package, and only `jobs.<job>.steps[].run` strings are taken; each is
// read by the pinned-tests checker's reader (scripts/audit/ci-pinned-tests-exist.mjs;
// scripts/ci/lib/integration-tier-runs.mjs names the functions). Every root
// integration tier (a root package.json script that runs one
// `vitest/integration/<x>.config.ts` wholesale) and every root integration
// test file that a step runs is either run by the required-only suite
// `root-integration` (the tiers its list names, read through
// scripts/ci/required-only-root-suite.mjs) or stands on
// scripts/ci/required-only-tiers-not-yet-run.list.json with its issue. That
// list only shrinks: an entry new against the base fails (the shared guard
// scripts/audit/lib/floor-base-guard.mjs, base from REQUIRED_ONLY_LIST_BASE,
// else the pull request's base branch), and an entry that the required-only run
// covers, or that no workflow runs, fails as stale. A test command from the root
// that cannot be read fails closed.
//
// The required-only run covers no single root integration FILE today: the
// files a step names on its own run there only in a next stage (cinatra#5528,
// Done-when line 1), which adds them to the script's data and to
// COVERED_FILES below.
//
// Stated limits (not proven): what the checker's reader does not credit is not
// seen (an `echo` of a command, a comment, a run behind `||` or after `set +e`,
// inside `if … fi`, or in an `&&`-list that is not the block's last). A wrapper
// program (a shell or node script) that runs a tier inside is not read; none
// exists today. A composite action under .github/actions/ is not read. A vitest
// call outside the repository root (a package suite) is not judged. A folder
// named as a vitest operand is read as unit tests.
//
// Next stage (cinatra#5528): a tier name that is quoted, escaped or held in a
// variable is not read (a variable or expression fails closed; a quoted name is
// not seen); a root script that forwards a file operand to a tier
// (`pnpm test:x src/a.test.ts`) fails closed and is not read as a narrowed run.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { rootTierConfigs } from "../../audit/ci-pinned-tests-exist.mjs";
import { compareFloorWithBase, readFileAtBase } from "../../audit/lib/floor-base-guard.mjs";
import {
  judgeCoverage,
  notYetRunGrowth,
  parseNotYetRunList,
  rootIntegrationTiers,
  workflowIntegrationRuns,
  workflowRuns,
  workflowSegments,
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

const CONFIGS = ["vitest/integration/1.config.ts", "vitest/integration/2.config.ts", "vitest/integration/3.config.ts", "vitest/integration/4.config.ts"];
const SCRIPTS = {
  "test:root": "vitest run --config vitest.config.ts --no-coverage",
  "test:foo": "vitest run --config vitest/integration/1.config.ts --no-coverage",
  "test:foo-bar": "vitest run --config vitest/integration/2.config.ts",
  "test:chain": "vitest run --config vitest/integration/3.config.ts && pnpm test:foo",
  "test:integration:all": "pnpm test:foo && pnpm test:foo-bar",
  "test:e2e:x": "playwright test",
};
/** A workflow of one job whose steps are the given `run` strings. */
const wf = (...runs) => ({ jobs: { j: { steps: runs.map((run) => ({ run })) } } });
const runsOf = (doc, scripts = SCRIPTS) => workflowIntegrationRuns({ segments: workflowSegments([{ file: "w.yml", doc: typeof doc === "string" ? parse(doc) : doc }]), scripts, configs: CONFIGS });
const tierNames = (runs) => [...runs.tiers.keys()].sort();

describe("the helper on small workflows (cinatra#5528)", () => {
  it("derives the tiers from package.json scripts: a script that runs one tier config wholesale", () => {
    const tiers = rootIntegrationTiers(SCRIPTS, CONFIGS);
    expect([...tiers.keys()].sort()).toEqual(["test:chain", "test:foo", "test:foo-bar"]);
    expect(tiers.get("test:chain")).toEqual(["vitest/integration/3.config.ts"]);
  });

  it("finds a tier in a step's run string, with `pnpm` and `pnpm run`", () => {
    const runs = runsOf(wf("pnpm test:foo", "set -e\npnpm run test:foo-bar\n"));
    expect(tierNames(runs)).toEqual(["test:foo", "test:foo-bar"]);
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
    const runs = runsOf(yaml);
    expect(runs.tiers.size).toBe(0);
    expect(runs.findings).toEqual([]);
    expect(workflowRuns(parse(yaml)).map((r) => r.run)).toEqual(["echo hello"]);
  });

  it("does not count a commented-out command or an echo of one", () => {
    const runs = runsOf(wf("# pnpm test:foo\necho ok # && pnpm test:foo", 'echo "pnpm test:foo-bar"'));
    expect(runs.tiers.size).toBe(0);
    // So a listed tier whose only mention is a comment is stale.
    expect(judgeCoverage({ runs, coveredTiers: new Set(), coveredFiles: new Set(), listed: { tiers: { "test:foo": "cinatra#5528" }, files: {} } }).stale).toEqual([
      "tier test:foo (no workflow runs it)",
    ]);
  });

  it("does not let test:foo match test:foo-bar", () => {
    expect(tierNames(runsOf(wf("pnpm test:foo-bar")))).toEqual(["test:foo-bar"]);
  });

  it("runs a tier's chained tier with it", () => {
    expect(tierNames(runsOf(wf("pnpm test:chain")))).toEqual(["test:chain", "test:foo"]);
  });

  it("reads an aggregate script only when a step invokes it", () => {
    expect(tierNames(runsOf(wf("pnpm test:integration:all")))).toEqual(["test:foo", "test:foo-bar"]);
    const unused = runsOf(wf("pnpm test:foo"));
    expect(tierNames(unused)).toEqual(["test:foo"]);
    expect(unused.findings).toEqual([]);
  });

  it("maps a direct vitest call with an integration config to its tier", () => {
    const runs = runsOf(wf("pnpm exec vitest run --config vitest/integration/2.config.ts --no-coverage"));
    expect(tierNames(runs)).toEqual(["test:foo-bar"]);
    expect(runs.findings).toEqual([]);
  });

  it("finds a direct vitest call with an integration config that no script has", () => {
    const runs = runsOf(wf("pnpm exec vitest run --config=vitest/integration/4.config.ts"));
    expect(runs.findings).toEqual(["w.yml j step 0: vitest runs vitest/integration/4.config.ts, a tier with no package.json script"]);
  });

  it("finds a root integration file named on its own, and reads unit calls as unit", () => {
    const runs = runsOf(
      wf(
        "pnpm exec vitest run src/lib/__tests__/integration/a.test.ts",
        "pnpm exec vitest run src/lib/b.integration.test.ts --no-coverage",
        "pnpm exec vitest run --config vitest.config.ts src/lib/c.test.ts --exclude '**/d.integration.test.ts'",
        "npx vitest run scripts/__tests__/e.test.mjs",
      ),
    );
    expect([...runs.files.keys()]).toEqual(["src/lib/__tests__/integration/a.test.ts", "src/lib/b.integration.test.ts"]);
    expect(runs.findings).toEqual([]);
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
    const runs = runsOf(yaml);
    expect(runs.findings).toEqual([]);
    expect(runs.files.size).toBe(0);
  });

  it("ignores a pnpm command with an expression that runs no test", () => {
    const runs = runsOf(wf('pnpm exec tool --label "${{ matrix.label }}"', "pnpm install ${{ inputs.flags }}"));
    expect(runs.findings).toEqual([]);
  });

  it("fails closed on a test command it cannot read", () => {
    const runs = runsOf(
      wf(
        "pnpm ${{ matrix.tier }}",
        "pnpm exec vitest run --config ${{ matrix.config }}",
        'pnpm exec vitest run "$FILE"',
        "pnpm exec vitest run --config vitest.other.config.ts",
        "pnpm exec vitest run --config a.ts --config b.ts",
        "pnpm test:foo src/a.test.ts",
        "pnpm exec vitest run --config vitest/integration/1.config.ts src/a.test.ts",
      ),
    );
    expect(runs.findings.map((f) => f.split(":")[0])).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `w.yml j step ${i}`));
    expect(runs.tiers.size).toBe(0);
  });

  it("fails a workflow-run tier or file that is neither covered nor listed", () => {
    const runs = runsOf(wf("pnpm test:foo", "pnpm exec vitest run src/a.integration.test.ts"));
    const listed = { tiers: {}, files: {} };
    expect(judgeCoverage({ runs, coveredTiers: new Set(), coveredFiles: new Set(), listed })).toEqual({ uncovered: ["tier test:foo", "file src/a.integration.test.ts"], stale: [] });
    expect(judgeCoverage({ runs, coveredTiers: new Set(["test:foo"]), coveredFiles: new Set(), listed: { tiers: {}, files: { "src/a.integration.test.ts": "cinatra#5528" } } })).toEqual({ uncovered: [], stale: [] });
  });

  it("fails a listed tier that is covered, or that no workflow runs, as stale", () => {
    const runs = runsOf(wf("pnpm test:foo"));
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
  const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
  const configs = rootTierConfigs(REPO_ROOT);
  const tiers = rootIntegrationTiers(scripts, configs);
  const runs = workflowIntegrationRuns({ segments: workflowSegments(docs), scripts, configs });
  const suite = SUITES["root-integration"];
  const coveredTiers = new Set(Object.keys(parseGroupList(readFileSync(join(REPO_ROOT, suite.list), "utf8"), suite.key)));
  const listed = parseNotYetRunList(readFileSync(join(REPO_ROOT, LIST_REL), "utf8"));

  it("reads every workflow and finds the root integration tiers in package.json", () => {
    expect(docs.length).toBeGreaterThan(0);
    expect(tiers.size).toBeGreaterThan(0);
    expect(runs.tiers.size).toBeGreaterThan(0);
  });

  it("finds no test command it cannot read", () => {
    expect(runs.findings).toEqual([]);
  });

  it("runs, or lists, every root integration tier and file a workflow runs; no listed entry is stale", () => {
    expect(judgeCoverage({ runs, coveredTiers, coveredFiles: COVERED_FILES, listed })).toEqual({ uncovered: [], stale: [] });
  });

  it("names only files that exist and tiers that are tiers", () => {
    for (const t of Object.keys(listed.tiers)) expect(tiers.has(t), t).toBe(true);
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
