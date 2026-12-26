import { afterEach, describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractRunBlocks,
  pinnedTestsInBlock,
  findMissingPinnedTests,
  resolveWorkflowPins,
  parseRootVitestTestGlobs,
  parseArrayElements,
  parseConditionalSpread,
  splitTopLevelElements,
  extractArrayLiteral,
  stripLineComments,
  stripShellComment,
  reachesRunner,
  runnerArgv,
  argvUntilRedirect,
  splitShellSegments,
  invokesRootSuite,
  rootSuiteShardOf,
  rootSuiteShardSetComplete,
  rootSuiteScriptRunsVitest,
  jobIsLiterallyDisabled,
  isLiterallyFalse,
  findRootSuiteInvocations,
  globToRegExp,
  ridesRootVitestRun,
  auditTestFiles,
  findUngatedAuditTests,
  findStaleRootExclusions,
  trackedTestPaths,
  shellTokens,
  wholesaleVitestArgv,
  packageScriptIsWholesaleVitest,
  packageScriptInvocation,
  segmentTargetDir,
  findWholesalePackageRuns,
  parseVitestTestGlobs,
  packageDiscoverySet,
  readPackageSuiteExceptions,
  auditPackageSuiteRunners,
  rootTierConfigs,
  rootPackageScripts,
  vitestConfigTokens,
  argvNamesConfig,
  scriptRunsTierWholesale,
  scriptChainSegments,
  scriptsReachingTier,
  rootTierIsEnforced,
  readRootTierExceptions,
  auditRootIntegrationTiers,
  bareNodeScriptRun,
  auditGateIsEnforced,
  auditSection6Gates,
  SECTION_6_GATES,
  COMMAND_PREFIX_WORDS,
  segmentHasCommandPrefix,
  ROOT_TIER_EXCEPTIONS_FILE,
  ROOT_TIER_CONFIG_RE,
  isNonUnitTierFile,
  hasUnquotedExpansion,
  hasTopLevelRedirect,
  workflowRunsOnChanges,
  splitShellCommands,
  stepContinuesOnError,
  jobContinuesOnError,
  isLiterallyTrue,
  groupShellLists,
  errexitSetting,
  isErrexitBashShell,
  findRivalVitestConfig,
  resolveEnforcedPins,
  rootSuiteIsEnforced,
  packageTestFiles,
  enforcingSegmentsInBlock,
  runKeyIsStep,
  stripEnvPrefix,
  hasTerminalFlag,
  isShellControlCommand,
  invocationCannotProveExecution,
  jobRunsOnLinux,
  testBlockHasShorthand,
  PACKAGE_EXCEPTIONS_FILE,
  AUDIT_TEST_DIR,
  REPO_ROOT,
  LEDGER_BASE_VAR,
  checkLedgersAgainstBase,
} from "../ci-pinned-tests-exist.mjs";
import {
  NO_PULL_REQUEST_RUN,
  PULL_REQUEST_RUN,
  UNREADABLE_BASE_RUN,
  envWithoutBase,
  makeFloorRepo,
} from "./floor-base-fixture.mjs";

describe("ci-pinned-tests-exist — run-block extraction", () => {
  it("extracts inline, block-literal (|) and folded (>-) run scripts", () => {
    const yaml = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: pnpm exec vitest run src/x.test.ts --no-coverage",
      "      - name: folded",
      "        run: >-",
      "          pnpm exec vitest run",
      "          src/y.test.ts",
      "          src/z.test.ts",
      "      - run: |",
      "          cd packages/p && pnpm exec vitest run src/w.test.ts && cd ../..",
      "      - uses: actions/checkout@v4",
    ].join("\n");
    const blocks = extractRunBlocks(yaml);
    expect(blocks.length).toBe(3);
    expect(blocks[0].body).toContain("src/x.test.ts");
    expect(blocks[1].body).toContain("src/y.test.ts");
    expect(blocks[1].body).toContain("src/z.test.ts");
    expect(blocks[2].body).toContain("packages/p");
  });
});

describe("ci-pinned-tests-exist — token + cwd resolution", () => {
  it("collects root-relative tokens from a folded block (cwd empty)", () => {
    const body = "pnpm exec vitest run\nsrc/a.test.ts\nsrc/b.test.tsx\n--no-coverage";
    const pins = pinnedTestsInBlock(body, "folded");
    expect(pins.map((p) => p.token).sort()).toEqual(["src/a.test.ts", "src/b.test.tsx"]);
    expect(pins.every((p) => p.cwd === "")).toBe(true);
  });

  it("scopes a token to its `cd <pkg>` and resets on `cd ../..`", () => {
    const body = "cd packages/objects && pnpm exec vitest run src/__tests__/x.test.ts --no-coverage && cd ../..";
    const pins = pinnedTestsInBlock(body);
    expect(pins).toEqual([{ token: "src/__tests__/x.test.ts", cwd: "packages/objects", runner: "vitest", narrowed: false }]);
  });

  it("ignores glob filters and non-runner segments", () => {
    const body = "pnpm exec vitest run src/lib/authz --exclude '**/build-actor-context-from-run.test.ts'";
    expect(pinnedTestsInBlock(body)).toEqual([]); // glob token skipped; dir filter has no .test. token
    expect(pinnedTestsInBlock("echo src/not-a-runner.test.ts")).toEqual([]);
  });

  it("recognizes `node --test` as a runner", () => {
    const pins = pinnedTestsInBlock("node --test scripts/audit/__tests__/foo.test.mjs");
    expect(pins).toEqual([{ token: "scripts/audit/__tests__/foo.test.mjs", cwd: "", runner: "node", narrowed: false }]);
  });

  it("requires the runner in COMMAND position — quoted text, comments and other commands do not count", () => {
    expect(reachesRunner("node --test x.test.mjs")).toBe("node");
    expect(reachesRunner("pnpm exec vitest run x.test.ts")).toBe("vitest");
    expect(reachesRunner("CI=1 pnpm --filter @scope/a exec vitest run x.test.ts")).toBe("vitest");
    expect(reachesRunner("timeout --kill-after=60 780 pnpm exec vitest run x.test.ts")).toBe("vitest");
    // …and the shapes that execute nothing
    expect(reachesRunner('echo "node --test x.test.mjs"')).toBe(null);
    expect(reachesRunner("# node --test x.test.mjs")).toBe(null);
    expect(reachesRunner("./run-things.sh vitest run x.test.ts")).toBe(null);
    expect(reachesRunner("git grep 'vitest run' -- x.test.ts")).toBe(null);
    // `cd` does not launch what follows it — `cd . node --test x` is a cd with
    // two arguments, and behind `|| true` it would advertise coverage it lacks.
    expect(reachesRunner("cd . node --test x.test.mjs")).toBe(null);
  });

  it("does not collect pins from an echoed or commented runner phrase", () => {
    expect(pinnedTestsInBlock('echo "node --test a.test.mjs"')).toEqual([]);
    expect(pinnedTestsInBlock("# node --test a.test.mjs")).toEqual([]);
    expect(pinnedTestsInBlock("cd . node --test a.test.mjs")).toEqual([]);
  });

  it("collects only the runner's OWN argv — not a trailing comment or a pre-runner env value", () => {
    expect(stripShellComment("node --test real.test.mjs # dark.test.mjs")).toBe("node --test real.test.mjs ");
    // trailing `#` comment naming another file
    expect(pinnedTestsInBlock("node --test real.test.mjs # dark.test.mjs")).toEqual([
      { token: "real.test.mjs", cwd: "", runner: "node", narrowed: false },
    ]);
    // env assignment BEFORE the runner carries a path that is not an argument
    expect(pinnedTestsInBlock("TARGET=deep/dark.test.mjs node --test real.test.mjs")).toEqual([
      { token: "real.test.mjs", cwd: "", runner: "node", narrowed: false },
    ]);
    // argv itself is still read in full
    expect(runnerArgv("pnpm exec vitest run a.test.ts b.test.ts --no-coverage").argv).toEqual([
      "a.test.ts",
      "b.test.ts",
      "--no-coverage",
    ]);
  });

  it("strips comments BEFORE splitting on separators — a commented-out `&&` must not resurrect its tail", () => {
    // Split-then-strip would leave `node --test dark.test.mjs` as a live segment.
    expect(splitShellSegments("echo ok # && node --test dark.test.mjs").filter((x) => x.trim())).toEqual([
      "echo ok ",
    ]);
    expect(pinnedTestsInBlock("echo ok # && node --test dark.test.mjs")).toEqual([]);
  });

  it("does not credit a redirection TARGET or a post-pipe command", () => {
    // `> dark.test.mjs` is a file the shell TRUNCATES, not a test that runs.
    expect(pinnedTestsInBlock("node --test real.test.mjs > dark.test.mjs").map((p) => p.token)).toEqual([
      "real.test.mjs",
    ]);
    expect(pinnedTestsInBlock("node --test real.test.mjs | echo dark.test.mjs").map((p) => p.token)).toEqual([
      "real.test.mjs",
    ]);
    expect(argvUntilRedirect(["a.test.ts", ">", "b.test.ts"])).toEqual(["a.test.ts"]);
    expect(argvUntilRedirect(["a.test.ts", "2>/dev/null"])).toEqual(["a.test.ts"]);
  });

  it("is quote-aware and control-flow aware — statically dead commands are not credited", () => {
    // a separator INSIDE a quoted string is not a separator
    expect(pinnedTestsInBlock('echo "safe && node --test dark.test.mjs"')).toEqual([]);
    // `#` also starts a comment straight after a separator
    expect(pinnedTestsInBlock("echo safe;# && node --test dark.test.mjs")).toEqual([]);
    // statically dead branches
    expect(pinnedTestsInBlock("true || node --test dark.test.mjs")).toEqual([]);
    expect(pinnedTestsInBlock("false && node --test dark.test.mjs || true")).toEqual([]);
    // …while live chains are untouched
    expect(pinnedTestsInBlock("node --test a.test.mjs && node --test b.test.mjs").map((p) => p.token)).toEqual([
      "a.test.mjs",
      "b.test.mjs",
    ]);
    // a newline ends the dead branch
    expect(
      pinnedTestsInBlock("true || node --test dark.test.mjs\nnode --test real.test.mjs").map((p) => p.token),
    ).toEqual(["real.test.mjs"]);
  });

  it("ignores escaped separators and heredoc BODIES (both are data, not commands)", () => {
    // `\;` is an echoed literal semicolon, so nothing runs after it.
    expect(pinnedTestsInBlock("echo safe \\; node --test dark.test.mjs")).toEqual([]);
    // a heredoc body is `cat` input, not a command list
    expect(
      pinnedTestsInBlock("cat <<EOF\nnode --test dark.test.mjs\nEOF\nnode --test real.test.mjs").map((p) => p.token),
    ).toEqual(["real.test.mjs"]);
    // `<<-` strips leading TABS only, so a tab-indented terminator is real…
    expect(pinnedTestsInBlock("cat <<-EOF\n\tnode --test dark.test.mjs\n\tEOF\n")).toEqual([]);
    // …while a SPACE-indented line is not a terminator for either form, so the
    // body must not end there and expose the commands after it.
    expect(pinnedTestsInBlock("cat <<EOF\n  EOF\nnode --test dark.test.mjs\nEOF")).toEqual([]);
    // several heredocs on one command: their bodies are consumed in order
    expect(
      pinnedTestsInBlock("cat <<A <<B\nx\nA\nnode --test dark.test.mjs\nB\nnode --test real.test.mjs").map(
        (p) => p.token,
      ),
    ).toEqual(["real.test.mjs"]);
  });

  it("skips a step disabled by a literal-false `if:` but keeps an expression-shaped one", () => {
    const disabled = "jobs:\n  a:\n    steps:\n      - name: off\n        if: ${{ false }}\n        run: node --test dark.test.mjs\n";
    expect(extractRunBlocks(disabled)).toEqual([]);
    const live = "jobs:\n  a:\n    steps:\n      - name: on\n        if: ${{ needs.detect.outputs.skip != 'true' }}\n        run: node --test real.test.mjs\n";
    expect(extractRunBlocks(live).length).toBe(1);
    // a trailing YAML comment on the `if:` value must not hide the literal
    const commented = "jobs:\n  a:\n    steps:\n      - name: off\n        if: false # disabled\n        run: node --test dark.test.mjs\n";
    expect(extractRunBlocks(commented)).toEqual([]);
    expect(isLiterallyFalse("false # disabled")).toBe(true);
    expect(isLiterallyFalse("${{ github.event_name == 'push' }}")).toBe(false);
  });

  it("skips every step of a JOB disabled by a literal-false `if:`", () => {
    const off = "jobs:\n  a:\n    if: false\n    steps:\n      - run: node --test dark.test.mjs\n";
    expect(extractRunBlocks(off)).toEqual([]);
    const lines = off.split("\n");
    expect(jobIsLiterallyDisabled(lines, lines.findIndex((l) => l.includes("run:")))).toBe(true);
    const on = "jobs:\n  a:\n    if: ${{ always() }}\n    steps:\n      - run: node --test real.test.mjs\n";
    expect(extractRunBlocks(on).length).toBe(1);
  });

  it("does not credit a `node --test` pin that carries a narrowing flag", () => {
    // `node --test --test-shard=2/2 <file>` exits 0 having run zero tests.
    expect(pinnedTestsInBlock("node --test --test-shard=2/2 a.test.mjs")[0].narrowed).toBe(true);
    expect(pinnedTestsInBlock("node --test --test-name-pattern=x a.test.mjs")[0].narrowed).toBe(true);
    expect(pinnedTestsInBlock("node --test a.test.mjs")[0].narrowed).toBe(false);
    const shard = fixtureRepo(
      `jobs:\n  a:\n    steps:\n      - run: node --test --test-shard=2/2 ${AUDIT_TEST_DIR}/carved.test.mjs\n`,
      [`${AUDIT_TEST_DIR}/carved.test.mjs`],
    );
    const pins = resolveWorkflowPins(shard, join(shard, ".github", "workflows"), [
      `${AUDIT_TEST_DIR}/carved.test.mjs`,
    ]);
    expect(pins.resolved.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(true); // the file exists
    expect(pins.nodeExact.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(false); // but is not proven to run
  });

  it("resolves a `node --test` pin by EXACT path — never by vitest's suffix semantics", () => {
    // node runs the file it is handed; a same-named file elsewhere is not it.
    const root = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: node --test dup.test.mjs\n",
      ["deep/nested/dup.test.mjs"],
    );
    const { resolved, missing } = resolveWorkflowPins(root, join(root, ".github", "workflows"), [
      "deep/nested/dup.test.mjs",
    ]);
    expect(resolved.has("deep/nested/dup.test.mjs")).toBe(false);
    expect(missing.map((m) => m.token)).toEqual(["dup.test.mjs"]);
    // …while a vitest pin keeps the documented path-suffix behaviour
    const vroot = fixtureRepo("jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run dup.test.ts\n", []);
    expect(
      resolveWorkflowPins(vroot, join(vroot, ".github", "workflows"), ["deep/nested/dup.test.ts"]).resolved.has(
        "deep/nested/dup.test.ts",
      ),
    ).toBe(true);
  });

  it("follows shell `\\` line-continuations in a literal block", () => {
    const body = "node --test \\\n  scripts/a.test.mjs \\\n  scripts/b.test.mjs --no-coverage";
    const pins = pinnedTestsInBlock(body, "literal");
    expect(pins.map((p) => p.token).sort()).toEqual(["scripts/a.test.mjs", "scripts/b.test.mjs"]);
  });

  it("skips `--exclude=` equals-form values (not a pin)", () => {
    expect(pinnedTestsInBlock("pnpm exec vitest run src/a.test.ts --exclude=src/b.test.ts")).toEqual([
      { token: "src/a.test.ts", cwd: "", runner: "vitest", narrowed: false },
    ]);
  });

  it("scopes `--filter` cwd to its own command, not a later unfiltered runner", () => {
    const pins = pinnedTestsInBlock(
      "pnpm -F @scope/a exec vitest run x.test.ts\npnpm exec vitest run y.test.ts",
      "literal",
      "",
      new Map([["@scope/a", "packages/a"]]),
    );
    expect(pins).toEqual([
      { token: "x.test.ts", cwd: "packages/a", runner: "vitest", narrowed: false },
      { token: "y.test.ts", cwd: "", runner: "vitest", narrowed: false },
    ]);
  });
});

// A throwaway repo root holding one workflow (and optionally some real files),
// so the parser can be driven against hand-built shapes.
function fixtureRepo(workflowBody, files) {
  const root = mkdtempSync(join(tmpdir(), "ci-pin-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "build-image.yml"), workflowBody);
  for (const f of files) {
    const abs = join(root, f);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, "// test");
  }
  return root;
}

describe("ci-pinned-tests-exist — missing detection", () => {
  it("FLAGS a pin whose file exists nowhere (the extension-install-e2e.test.ts class of bug)", () => {
    const root = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: >-\n          pnpm exec vitest run\n          src/lib/__tests__/present.test.ts\n          src/lib/__tests__/ghost.test.ts\n",
      ["src/lib/__tests__/present.test.ts"],
    );
    const missing = findMissingPinnedTests(root, join(root, ".github", "workflows"), ["src/lib/__tests__/present.test.ts"]);
    expect(missing.map((m) => m.token)).toEqual(["src/lib/__tests__/ghost.test.ts"]);
  });

  it("does NOT flag a pin resolvable only via working-directory/--filter (path suffix matches)", () => {
    const root = fixtureRepo("jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run __tests__/oas.test.ts\n", []);
    // the real file lives under a package dir (the --filter/working-directory case);
    // the pin token is a path-SUFFIX of it → resolved, not flagged.
    const missing = findMissingPinnedTests(root, join(root, ".github", "workflows"), ["packages/agents/src/__tests__/oas.test.ts"]);
    expect(missing).toEqual([]);
  });

  it("STILL flags a missing pin when only a same-basename file exists elsewhere (suffix soundness)", () => {
    const root = fixtureRepo("jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run src/app/missing/route.test.ts\n", []);
    // a different route.test.ts exists, but NOT at the pinned path → must flag
    const missing = findMissingPinnedTests(root, join(root, ".github", "workflows"), ["src/other/route.test.ts"]);
    expect(missing.map((m) => m.token)).toEqual(["src/app/missing/route.test.ts"]);
  });

  it("STILL flags a cd-scoped pin satisfied only by a sibling-package same-suffix file (cwd-constrained)", () => {
    const root = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/a && pnpm exec vitest run src/__tests__/same.test.ts && cd ../..\n",
      [],
    );
    const missing = findMissingPinnedTests(root, join(root, ".github", "workflows"), ["packages/b/src/__tests__/same.test.ts"]);
    expect(missing.map((m) => m.token)).toEqual(["src/__tests__/same.test.ts"]);
  });

  it("does NOT flag a cd-scoped pin when the EXACT resolved path is tracked", () => {
    const root = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/a && pnpm exec vitest run src/__tests__/same.test.ts && cd ../..\n",
      [],
    );
    const missing = findMissingPinnedTests(root, join(root, ".github", "workflows"), ["packages/a/src/__tests__/same.test.ts"]);
    expect(missing).toEqual([]);
  });

  it("honors step-level working-directory: — flags a sibling-package miss, not the exact-package hit", () => {
    const wf = "jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: packages/a\n        run: pnpm exec vitest run src/__tests__/wd.test.ts\n";
    const rootMiss = fixtureRepo(wf, []);
    expect(
      findMissingPinnedTests(rootMiss, join(rootMiss, ".github", "workflows"), ["packages/b/src/__tests__/wd.test.ts"]).map((m) => m.token),
    ).toEqual(["src/__tests__/wd.test.ts"]); // wrong package → flagged
    const rootHit = fixtureRepo(wf, []);
    expect(
      findMissingPinnedTests(rootHit, join(rootHit, ".github", "workflows"), ["packages/a/src/__tests__/wd.test.ts"]),
    ).toEqual([]); // exact package → resolved
  });

  it("honors working-directory: AFTER run, and as the first `- ` step key", () => {
    // working-directory AFTER run
    const wfAfter = "jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run src/__tests__/wd.test.ts\n        working-directory: packages/a\n";
    const r1 = fixtureRepo(wfAfter, []);
    expect(
      findMissingPinnedTests(r1, join(r1, ".github", "workflows"), ["packages/b/src/__tests__/wd.test.ts"]).map((m) => m.token),
    ).toEqual(["src/__tests__/wd.test.ts"]);
    // working-directory as the FIRST step key (on the `- ` marker line)
    const wfFirst = "jobs:\n  a:\n    steps:\n      - working-directory: packages/a\n        run: pnpm exec vitest run src/__tests__/wd.test.ts\n";
    const r2 = fixtureRepo(wfFirst, []);
    expect(
      findMissingPinnedTests(r2, join(r2, ".github", "workflows"), ["packages/b/src/__tests__/wd.test.ts"]).map((m) => m.token),
    ).toEqual(["src/__tests__/wd.test.ts"]);
    // ...and the exact-package hit resolves under both shapes
    const r3 = fixtureRepo(wfFirst, []);
    expect(findMissingPinnedTests(r3, join(r3, ".github", "workflows"), ["packages/a/src/__tests__/wd.test.ts"])).toEqual([]);
  });

  it("resolves `pnpm --filter <pkg>` to the package dir — flags a sibling-package miss", () => {
    const wf = "jobs:\n  a:\n    steps:\n      - run: pnpm --filter @scope/a exec vitest run src/__tests__/f.test.ts\n";
    const pkgDirs = new Map([["@scope/a", "packages/a"]]);
    const rootMiss = fixtureRepo(wf, []);
    expect(
      findMissingPinnedTests(rootMiss, join(rootMiss, ".github", "workflows"), ["packages/b/src/__tests__/f.test.ts"], pkgDirs).map((m) => m.token),
    ).toEqual(["src/__tests__/f.test.ts"]); // resolved to packages/a, not satisfied by packages/b
    const rootHit = fixtureRepo(wf, []);
    expect(
      findMissingPinnedTests(rootHit, join(rootHit, ".github", "workflows"), ["packages/a/src/__tests__/f.test.ts"], pkgDirs),
    ).toEqual([]);
  });

  it("the LIVE repo workflows have zero missing pinned tests", () => {
    expect(findMissingPinnedTests(REPO_ROOT)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Direction 2 — every audit-gate suite is executed by SOMETHING.
//
// The negative half is the point: this guard exists because an audit suite can
// be carved out of the root vitest include (the node:test convention) without
// anyone adding the `node --test` step on the other side, and nothing said so.
// ---------------------------------------------------------------------------

describe("root vitest config parsing", () => {
  it("strips // comments but leaves a // inside a string literal alone", () => {
    expect(stripLineComments('const a = "x"; // drop me\nconst b = "http://keep";')).toBe(
      'const a = "x"; \nconst b = "http://keep";',
    );
  });

  it("extracts a bracket-balanced array literal, nested arrays included", () => {
    const src = 'test: { include: ["a/*", ...(f ? [] : ["b/*"])], exclude: ["c/*"] }';
    expect(extractArrayLiteral(src, "include")).toContain('"b/*"');
    expect(extractArrayLiteral(src, "exclude")).toContain('"c/*"');
  });

  it("REFUSES an absent or duplicated key rather than returning an empty set", () => {
    expect(() => extractArrayLiteral("test: { exclude: [] }", "include")).toThrow(/found 0/);
    expect(() => extractArrayLiteral('{ include: ["a/*"], x: { include: ["b/*"] } }', "include")).toThrow(/found 2/);
  });

  it("splits top-level elements without breaking on commas inside a spread or a string", () => {
    expect(splitTopLevelElements('"a/*", ...(f ? [] : ["b/*", "c/*"]), "d,e/*"')).toEqual([
      '"a/*"',
      '...(f ? [] : ["b/*", "c/*"])',
      '"d,e/*"',
    ]);
  });

  it("folds a conditional tier's literals into exclude and drops the ternary CONDITION operand", () => {
    const src = 'test: {\n include: ["src/**/*.test.ts"],\n exclude: [\n "**/node_modules/**",\n ...(process.env.FLAG === "1" ? [] : ["**/*.integration.test.ts"]),\n ],\n}';
    const { include, exclude } = parseRootVitestTestGlobs(undefined, src);
    expect(include).toEqual(["src/**/*.test.ts"]);
    // the guarded tier literal is kept; the `"1"` condition operand is not
    expect(exclude).toEqual(["**/node_modules/**", "**/*.integration.test.ts"]);
  });

  it("REFUSES an element that is neither a path nor a glob (unmodelled shape)", () => {
    const src = 'test: { include: ["src/**/*.test.ts"], exclude: ["node"] }';
    expect(() => parseRootVitestTestGlobs(undefined, src)).toThrow(/neither a path nor a glob/);
  });

  it("REFUSES a spread of an identifier instead of silently dropping those exclusions", () => {
    // The fail-OPEN shape: `...auditExclusions` parses fine for a naive scanner
    // and quietly removes every exclusion it holds, re-classifying carved-out
    // suites as covered by the root run.
    expect(() => parseArrayElements('"a/*", ...auditExclusions', "exclude", { conditionalSpreads: true })).toThrow(
      /not a plain string literal/,
    );
    expect(() => parseArrayElements('"a/*", someGlobs.map(f)', "exclude", { conditionalSpreads: true })).toThrow(
      /not a plain string literal/,
    );
  });

  it("validates a conditional spread STRUCTURALLY — a non-array branch throws, it is not scraped", () => {
    // Both branches literal → folded in.
    expect(parseConditionalSpread('...(process.env.F === "1" ? [] : ["a/*", "b/*"])', "exclude")).toEqual([
      "a/*",
      "b/*",
    ]);
    // An identifier branch would be silently dropped by a string-scrape; refuse.
    expect(() => parseConditionalSpread('...(f ? auditExclusions : ["known/*"])', "exclude")).toThrow(
      /non-array branch/,
    );
    expect(() => parseConditionalSpread('...(f ? [...more] : ["known/*"])', "exclude")).toThrow(
      /not a plain string literal/,
    );
    expect(() => parseConditionalSpread("...(someCall())", "exclude")).toThrow(/no top-level `\?`/);
  });

  it("REFUSES a conditional spread in include (a spread there would fail OPEN)", () => {
    expect(() => parseArrayElements('...(f ? [] : ["a/*"])', "include", { conditionalSpreads: false })).toThrow(
      /not a plain string literal\. Refusing/,
    );
  });

  it("accepts a conditional spread whose branches are both empty arrays (it contributes nothing)", () => {
    expect(parseArrayElements("...(f ? [] : [])", "exclude", { conditionalSpreads: true })).toEqual([]);
  });

  it("REFUSES an empty include or exclude", () => {
    expect(() => parseRootVitestTestGlobs(undefined, 'test: { include: [], exclude: ["a/*"] }')).toThrow(/EMPTY test.include/);
    expect(() => parseRootVitestTestGlobs(undefined, 'test: { include: ["a/*"], exclude: [] }')).toThrow(/EMPTY test.exclude/);
  });
});

describe("glob matching", () => {
  it("models **/, trailing **, single * and {a,b} alternation", () => {
    expect(globToRegExp("scripts/audit/__tests__/**/*.test.{ts,mjs}").test("scripts/audit/__tests__/x.test.mjs")).toBe(true);
    expect(globToRegExp("scripts/audit/__tests__/**/*.test.{ts,mjs}").test("scripts/audit/__tests__/deep/x.test.ts")).toBe(true);
    expect(globToRegExp("scripts/audit/__tests__/**/*.test.{ts,mjs}").test("scripts/other/__tests__/x.test.ts")).toBe(false);
    // `*` must not cross a path separator
    expect(globToRegExp("src/*/x.test.ts").test("src/a/b/x.test.ts")).toBe(false);
    expect(globToRegExp("src/lib/__tests__/integration/**").test("src/lib/__tests__/integration/a.test.ts")).toBe(true);
    expect(globToRegExp("**/node_modules/**").test("packages/a/node_modules/x.test.ts")).toBe(true);
  });

  it("throws on an unbalanced brace instead of mis-matching", () => {
    expect(() => globToRegExp("a/*.test.{ts")).toThrow(/unbalanced/);
  });

  it("REFUSES glob syntax it does not implement rather than escaping it to a literal", () => {
    // vitest honours a character class; escaping it here would make the
    // exclusion match nothing and the carved-out suites look root-run.
    expect(() => globToRegExp("scripts/audit/__tests__/*.test.[mj]s")).toThrow(/unmodelled glob syntax/);
    expect(() => globToRegExp("src/**/!(vendor)/*.test.ts")).toThrow(/unmodelled glob syntax/);
    // picomatch expands wildcards inside a brace branch; this converter does not
    expect(() => globToRegExp("scripts/audit/__tests__/{foo,*.test.mjs}")).toThrow(/wildcard inside a brace branch/);
  });
});

describe("audit-suite → runner coverage", () => {
  const globs = { include: [`${AUDIT_TEST_DIR}/**/*.test.{ts,mjs}`], exclude: [`${AUDIT_TEST_DIR}/carved.test.mjs`] };

  it("a suite the include selects and no exclusion removes rides `pnpm test:root`", () => {
    expect(ridesRootVitestRun(`${AUDIT_TEST_DIR}/normal.test.mjs`, globs)).toBe(true);
    expect(ridesRootVitestRun(`${AUDIT_TEST_DIR}/carved.test.mjs`, globs)).toBe(false);
  });

  it("FLAGS a suite that is excluded from the root run AND pinned by no workflow", () => {
    const ungated = findUngatedAuditTests(REPO_ROOT, undefined, {
      globs,
      auditFiles: [`${AUDIT_TEST_DIR}/normal.test.mjs`, `${AUDIT_TEST_DIR}/carved.test.mjs`],
      nodeExact: new Set(),
    });
    expect(ungated).toEqual([`${AUDIT_TEST_DIR}/carved.test.mjs`]);
  });

  it("accepts ONLY an exact `node --test` pin for a root-excluded suite", () => {
    // vitest resolves include/exclude BEFORE applying CLI positionals, so
    // `vitest run <excluded-file>` selects nothing and the step still passes.
    // Crediting it would advertise coverage that provably does not run.
    expect(
      findUngatedAuditTests(REPO_ROOT, undefined, {
        globs,
        auditFiles: [`${AUDIT_TEST_DIR}/carved.test.mjs`],
        nodeExact: new Set([`${AUDIT_TEST_DIR}/carved.test.mjs`]),
      }),
    ).toEqual([]);
    const vitestOnly = fixtureRepo(
      `jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run ${AUDIT_TEST_DIR}/carved.test.mjs\n`,
      [`${AUDIT_TEST_DIR}/carved.test.mjs`],
    );
    const pins = resolveWorkflowPins(vitestOnly, join(vitestOnly, ".github", "workflows"), [
      `${AUDIT_TEST_DIR}/carved.test.mjs`,
    ]);
    expect(pins.resolved.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(true); // direction 1: the pin exists
    expect(pins.nodeExact.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(false); // direction 2: it runs nothing
    expect(
      findUngatedAuditTests(vitestOnly, join(vitestOnly, ".github", "workflows"), {
        globs,
        auditFiles: [`${AUDIT_TEST_DIR}/carved.test.mjs`],
        nodeExact: pins.nodeExact,
      }),
    ).toEqual([`${AUDIT_TEST_DIR}/carved.test.mjs`]);
  });

  it("FLAGS every audit suite if the include glob is narrowed away (the carve-the-whole-dir shape)", () => {
    const narrowed = { include: ["src/**/*.test.ts"], exclude: ["**/node_modules/**"] };
    const files = [`${AUDIT_TEST_DIR}/a.test.mjs`, `${AUDIT_TEST_DIR}/b.test.mjs`];
    expect(findUngatedAuditTests(REPO_ROOT, undefined, { globs: narrowed, auditFiles: files, nodeExact: new Set() })).toEqual(files);
  });

  it("a workflow reference that is NOT a runner invocation does not count as coverage", () => {
    // `paths:` filters, prose, an `echo` of the runner phrase and a commented-out
    // step body all NAME the file without executing it. Counting any of them as
    // coverage is the fail-OPEN outcome this guard exists to prevent.
    const root = fixtureRepo(
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - 'scripts/audit/__tests__/carved.test.mjs'",
        "jobs:",
        "  a:",
        "    steps:",
        "      - run: echo scripts/audit/__tests__/carved.test.mjs",
        "      - run: |",
        '          echo "node --test scripts/audit/__tests__/carved.test.mjs"',
        "          # node --test scripts/audit/__tests__/carved.test.mjs",
        "          ./some-script.sh vitest run scripts/audit/__tests__/carved.test.mjs",
      ].join("\n"),
      [],
    );
    const { resolved } = resolveWorkflowPins(root, join(root, ".github", "workflows"), [
      `${AUDIT_TEST_DIR}/carved.test.mjs`,
    ]);
    expect(resolved.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(false);
    expect(
      findUngatedAuditTests(root, join(root, ".github", "workflows"), {
        globs,
        auditFiles: [`${AUDIT_TEST_DIR}/carved.test.mjs`],
        nodeExact: new Set(),
      }),
    ).toEqual([`${AUDIT_TEST_DIR}/carved.test.mjs`]);
  });

  it("a real `node --test` invocation DOES count as coverage", () => {
    const root = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: node --test scripts/audit/__tests__/carved.test.mjs\n",
      [`${AUDIT_TEST_DIR}/carved.test.mjs`],
    );
    const { resolved } = resolveWorkflowPins(root, join(root, ".github", "workflows"), [
      `${AUDIT_TEST_DIR}/carved.test.mjs`,
    ]);
    expect(resolved.has(`${AUDIT_TEST_DIR}/carved.test.mjs`)).toBe(true);
  });

  it("FLAGS a literal-path exclusion whose file no longer exists, and ignores glob tiers", () => {
    const stale = findStaleRootExclusions(REPO_ROOT, {
      include: [],
      exclude: ["**/node_modules/**", `${AUDIT_TEST_DIR}/gone-in-a-rebase.test.mjs`, "vitest.config.ts"],
    });
    expect(stale).toEqual([`${AUDIT_TEST_DIR}/gone-in-a-rebase.test.mjs`]);
  });

  it("verifies the wholesale root suite is actually INVOKED, not just configured", () => {
    // "rides the root include" is a coverage claim only while something runs
    // `pnpm test:root`. Deleting that one step darkens every root-only suite.
    expect(invokesRootSuite("pnpm test:root")).toBe(true);
    expect(invokesRootSuite("pnpm run test:root")).toBe(true);
    expect(invokesRootSuite("CI=1 pnpm test:root")).toBe(true);
    expect(invokesRootSuite("echo pnpm test:root")).toBe(false);
    expect(invokesRootSuite("# pnpm test:root")).toBe(false);
    // the script name alone is not an invocation — a package manager must run it
    expect(invokesRootSuite("command -v test:root")).toBe(false);
    expect(invokesRootSuite("pnpm exec test:root")).toBe(false);
    // …and a package-scoped invocation is a DIFFERENT package's script
    expect(invokesRootSuite("pnpm --filter @x/y test:root")).toBe(false);
    // the script must still BE the wholesale run — parsed in command position,
    // with any narrowing operand or foreign config rejected
    expect(rootSuiteScriptRunsVitest(REPO_ROOT)).toBe(true);
    const withScript = (cmd) => {
      const root = mkdtempSync(join(tmpdir(), "ci-pin-pkg-"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:root": cmd } }));
      return rootSuiteScriptRunsVitest(root);
    };
    expect(withScript("vitest run --config vitest.config.ts --no-coverage")).toBe(true);
    expect(withScript("vitest run")).toBe(true);
    expect(withScript("true")).toBe(false);
    expect(withScript("echo vitest run")).toBe(false);
    expect(withScript("vitest run --config not-vitest.config.ts")).toBe(false);
    expect(withScript("vitest run --config vitest.config.ts scripts/audit")).toBe(false);
    expect(withScript("vitest run --config vitest.config.ts one.test.mjs")).toBe(false);
    // the short `-c=` form and every other NARROWING flag are rejected too
    expect(withScript("vitest run -c=not-vitest.config.ts")).toBe(false);
    expect(withScript("vitest run -c=vitest.config.ts")).toBe(true);
    expect(withScript("vitest run --config vitest.config.ts --dir packages/objects")).toBe(false);
    expect(withScript("vitest run --config vitest.config.ts --exclude 'scripts/audit/**'")).toBe(false);
    expect(withScript("vitest run --config vitest.config.ts --project unit")).toBe(false);
    // ALLOWLIST, not a denylist: flags that run zero/fewer tests are rejected
    // because they are unknown to the safe set, so a NEW such vitest flag fails
    // closed instead of quietly passing.
    expect(withScript("vitest run --clearCache")).toBe(false);
    expect(withScript("vitest run --mergeReports")).toBe(false);
    expect(withScript("vitest run --changed")).toBe(false);
    expect(withScript("vitest run --typecheck.only")).toBe(false);
    // a non-narrowing value flag is fine
    expect(withScript("vitest run --config vitest.config.ts --reporter dot")).toBe(true);
    // forwarded args narrow the workflow-side invocation
    expect(invokesRootSuite("pnpm test:root -- scripts/audit")).toBe(false);
    expect(invokesRootSuite("pnpm test:root -- --dir packages/objects")).toBe(false);
    const withStep = fixtureRepo("jobs:\n  a:\n    steps:\n      - run: pnpm test:root\n", []);
    expect(findRootSuiteInvocations(join(withStep, ".github", "workflows"))).toEqual(["build-image.yml"]);
    const withoutStep = fixtureRepo("jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n", []);
    expect(findRootSuiteInvocations(join(withoutStep, ".github", "workflows"))).toEqual([]);
    // …and it must run from the REPO ROOT, not inside a package
    const inPackage = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: packages/objects\n        run: pnpm test:root\n",
      [],
    );
    expect(findRootSuiteInvocations(join(inPackage, ".github", "workflows"))).toEqual([]);
    const afterCd = fixtureRepo(
      "jobs:\n  a:\n    steps:\n      - run: cd packages/objects && pnpm test:root\n",
      [],
    );
    expect(findRootSuiteInvocations(join(afterCd, ".github", "workflows"))).toEqual([]);
  });

  it("credits the root suite run in shards only as a COMPLETE set in one file (cinatra#3477)", () => {
    expect(typeof rootSuiteShardOf, "the gate exports rootSuiteShardOf").toBe("function");
    expect(typeof rootSuiteShardSetComplete, "the gate exports rootSuiteShardSetComplete").toBe("function");
    expect(rootSuiteShardOf("pnpm test:root --shard=1/2")).toEqual({ index: 1, count: 2 });
    expect(rootSuiteShardOf("CI=1 pnpm run test:root --shard=2/2")).toEqual({ index: 2, count: 2 });
    // not a shard of the wholesale run
    expect(rootSuiteShardOf("pnpm test:root")).toBe(null);
    expect(rootSuiteShardOf("pnpm test:root --shard=3/2")).toBe(null);
    expect(rootSuiteShardOf("pnpm test:root --shard=0/2")).toBe(null);
    expect(rootSuiteShardOf("pnpm test:root -- scripts/audit --shard=1/2")).toBe(null);
    expect(rootSuiteShardOf("pnpm test:root --shard 1/2")).toBe(null);
    expect(rootSuiteShardOf("pnpm exec vitest run --shard=1/2")).toBe(null);
    expect(rootSuiteShardOf("echo pnpm test:root --shard=1/2")).toBe(null);
    // a shard is never the whole run by itself
    expect(invokesRootSuite("pnpm test:root --shard=1/2")).toBe(false);
    expect(rootSuiteShardSetComplete([{ index: 1, count: 2 }, { index: 2, count: 2 }])).toBe(true);
    expect(rootSuiteShardSetComplete([{ index: 1, count: 2 }, { index: 1, count: 2 }])).toBe(false);
    expect(rootSuiteShardSetComplete([{ index: 1, count: 2 }, { index: 2, count: 3 }])).toBe(false);
    const job = (i, n) => `  s${i}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm test:root --shard=${i}/${n}\n`;
    const fx = (body) => {
      const root = fixtureRepo(`on:\n  pull_request:\njobs:\n${body}`, []);
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:root": "vitest run --config vitest.config.ts --no-coverage" } }));
      return root;
    };
    const both = fx(job(1, 2) + job(2, 2));
    expect(findRootSuiteInvocations(join(both, ".github", "workflows"))).toEqual(["build-image.yml"]);
    expect(rootSuiteIsEnforced(join(both, ".github", "workflows"), both)).toBe(true);
    for (const partial of [fx(job(1, 2)), fx(job(1, 2) + job(2, 3))]) {
      expect(findRootSuiteInvocations(join(partial, ".github", "workflows"))).toEqual([]);
      expect(rootSuiteIsEnforced(join(partial, ".github", "workflows"), partial)).toBe(false);
    }
  });

  it("the LIVE repo: every audit suite has a runner, the root suite is invoked, and no exclusion is stale", () => {
    expect(auditTestFiles(REPO_ROOT).length).toBeGreaterThan(20);
    expect(findUngatedAuditTests(REPO_ROOT)).toEqual([]);
    expect(findStaleRootExclusions(REPO_ROOT)).toEqual([]);
    expect(findRootSuiteInvocations()).toContain("build-image.yml");
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — packages/** suite → runner (cinatra#2439)
//
// The adversarial bar is the one #2434 set for direction 2: every way a
// workflow line can LOOK like a wholesale package run without being one, and
// every way the ledger can drift from CI's real shape, has a case here. A
// false POSITIVE (crediting a run that does not happen) is the failure this
// direction exists to prevent, so most of these assert a REFUSAL.
// ---------------------------------------------------------------------------

/** A fixture workspace: workflows + package dirs with configs and test files. */
function pkgFixture({ workflow = "", packages = {}, exceptions, trigger = "on: [pull_request, push]\n" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-pkg-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  // Every fixture workflow gets a change trigger unless a case is testing the
  // trigger check itself — findWholesalePackageRuns credits nothing from a
  // workflow that never fires on a PR or a main push.
  // Every real job declares `runs-on`, and the guard reads it: the runner
  // decides the default shell, so a job without a recognisable Linux runner is
  // refused. Injected here so each fixture states only what its case is about.
  const withRunner = workflow.includes("runs-on:")
    ? workflow
    : workflow.replace(/\n(\s*)steps:/g, "\n$1runs-on: ubuntu-latest\n$1steps:");
  writeFileSync(join(root, ".github", "workflows", "build-image.yml"), trigger + withRunner);
  const tracked = [];
  const pkgDirs = new Map();
  for (const [name, spec] of Object.entries(packages)) {
    const dir = `packages/${name}`;
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(
      join(root, dir, "package.json"),
      JSON.stringify({ name: spec.pkgName ?? `@cinatra-ai/${name}`, scripts: spec.scripts ?? {} }),
    );
    pkgDirs.set(spec.pkgName ?? `@cinatra-ai/${name}`, dir);
    if (spec.config !== undefined) writeFileSync(join(root, dir, "vitest.config.ts"), spec.config);
    for (const f of spec.files ?? []) {
      const abs = join(root, dir, f);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, "// test");
      tracked.push(`${dir}/${f}`);
    }
  }
  if (exceptions !== undefined) {
    writeFileSync(join(root, PACKAGE_EXCEPTIONS_FILE), JSON.stringify({ exceptions }));
  }
  return { root, tracked, pkgDirs, workflowDir: join(root, ".github", "workflows") };
}

/** Root globs that select nothing, so a fixture's coverage comes only from workflows. */
const NO_ROOT_GLOBS = { include: ["src/**/*.test.ts"], exclude: ["**/node_modules/**"] };
const NO_PINS = { resolved: new Set(), nodeExact: new Set(), missing: [] };

function auditFixture(fx, extra = {}) {
  return auditPackageSuiteRunners(fx.root, fx.workflowDir, {
    tracked: fx.tracked,
    // The fixture is not a git repo, so the git-backed inventory would come
    // back empty; the fixture's own file list stands in for it.
    packageFiles: fx.tracked,
    pkgDirs: fx.pkgDirs,
    globs: NO_ROOT_GLOBS,
    pins: NO_PINS,
    rootEnforced: true,
    exceptions: [],
    ...extra,
  });
}

describe("direction 3 — sharded package runs", () => {
  const first = "cd packages/p && pnpm test --shard=1/2";
  const second = "cd packages/p && pnpm test --shard=2/2";
  const workflow = (...commands) => "jobs:\n" + commands.map((cmd, i) =>
    `  job${i}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${cmd}\n`
  ).join("");
  const fixture = (commands, test = "vitest run") => pkgFixture({
    workflow: workflow(...commands),
    packages: {
      p: {
        scripts: { test },
        config: "export default { test: { include: ['src/**/*.test.ts'] } };",
        files: ["src/a.test.ts"],
      },
      q: { scripts: { test: "vitest run" } },
    },
  });
  const runs = (fx) => findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs);

  it("credits all indices across jobs in one file and reports a redundant exception", () => {
    const fx = fixture([second, first], "vitest run --config vitest.config.ts");
    const entry = { file: fx.tracked[0] };
    const audit = auditFixture(fx, { exceptions: [entry] });
    expect(audit.wholesale.get("packages/p")).toEqual(new Set(["build-image.yml"]));
    expect(audit.redundantExceptions).toEqual([entry]);
    const gates = [{ kind: "package-suite", artifact: entry.file, clause: "fixture" }];
    expect(auditSection6Gates(fx.root, fx.workflowDir, {
      gates, packageAudit: audit, globs: NO_ROOT_GLOBS, scripts: {},
    }).unwired).toEqual([]);
  });

  it("allows different wholesale-safe flags before or after a shard", () => {
    expect(runs(fixture([first, second + " --no-coverage"])).size).toBe(1);
    expect(runs(fixture([first.replace("test ", "test --no-coverage "), second])).size).toBe(1);
  });

  it.each([
    "cd packages/p && pnpm test --shard 2/2",
    'cd packages/p && pnpm run test --shard="2/2"',
    'pnpm -C packages/p test "--shard=2/2"',
    "cd packages/p && pnpm test --shard '2/2'",
    "cd packages/p && pnpm exec vitest run --shard=2/2",
    'cd packages/p && pnpm exec vitest run "--shard" "2/2"',
    'cd packages/p && pnpm exec vitest run --reporter="two words" --shard="2/2"',
    "|\n          cd packages/p && pnpm test \\\n            --shard 2/2",
  ])("completes the set with %s", (command) => {
    expect(runs(fixture([first, command])).has("packages/p")).toBe(true);
  });

  it.each([
    "--shard", "--shard=", "--shard bad", "--shard 2/2 --shard=2/2",
    "-- --shard 2/2", "--shard 2/2 --changed", "--shard 2/2 src/a.test.ts",
    '"--shard 2/2"', '--shard "2/2 extra"',
  ])("refuses %s on scripts and direct runners", (args) => {
    for (const command of ["pnpm test", "pnpm exec vitest run"]) {
      expect(runs(fixture([first, `cd packages/p && ${command} ${args}`])).size).toBe(0);
    }
  });

  it.each([
    ["one shard", [first]],
    ["duplicate indices", [first, first]],
    ["missing middle index", [first.replace("1/2", "1/3"), second.replace("2/2", "3/3")]],
    ["mixed counts", [first, second.replace("2/2", "2/3")]],
    ["zero index", [first, second.replace("2/2", "0/2")]],
    ["out-of-range index", [first, second.replace("2/2", "3/2")]],
    ["different packages", [first, second.replace("packages/p", "packages/q")]],
    ["narrowing flag", [first, second + " --changed"]],
    ["two shard arguments", [first, second + " --shard=2/2"]],
    ["positional filter", [first, second.replace("test --", "test src/a.test.ts --")]],
    ["non-enforcing segment", [first, second + " || true"]],
  ])("refuses %s", (_, commands) => {
    expect(runs(fixture(commands)).size).toBe(0);
  });

  it("keeps shards separate across workflow files", () => {
    const fx = fixture([first]);
    writeFileSync(join(fx.workflowDir, "other.yml"), "on: [pull_request, push]\n" + workflow(second));
    expect(runs(fx).size).toBe(0);
  });

  it("requires a wholesale script for the package config and keeps sharded pins narrowed", () => {
    for (const script of ["vitest run src/a.test.ts", "vitest run --config other.ts"]) {
      expect(runs(fixture([first, second], script)).size).toBe(0);
    }
    expect(invocationCannotProveExecution("vitest run src/a.test.ts --shard=1/2")).toBe(true);
  });

  it("credits packages/agents in the LIVE build workflow", () => {
    expect(findWholesalePackageRuns().get("packages/agents")).toContain("build-image.yml");
  });
});

describe("direction 3 — quote-aware tokenization", () => {
  it("keeps a quoted value with spaces as ONE token", () => {
    expect(shellTokens(`a --outputFile.json="one two/x.json" b`)).toEqual([
      "a",
      `--outputFile.json="one two/x.json"`,
      "b",
    ]);
  });

  it("keeps an UNQUOTED ${{ … }} expression atomic", () => {
    expect(shellTokens("pnpm test --out ${{ github.workspace }}/r.json")).toEqual([
      "pnpm",
      "test",
      "--out",
      "${{ github.workspace }}/r.json",
    ]);
  });

  it("handles single quotes, escaped spaces and an unterminated quote without losing text", () => {
    expect(shellTokens("a 'b c' d")).toEqual(["a", "'b c'", "d"]);
    expect(shellTokens("a b\\ c d")).toEqual(["a", "b\\ c", "d"]);
    expect(shellTokens(`a "b c`)).toEqual(["a", `"b c`]);
  });

  it("is what makes the real execution-plane step read as WHOLESALE", () => {
    // The regression this tokenizer exists for: a naive /\s+/ split turns the
    // GitHub expression into three words, two of which look like positional
    // filters, so 36 genuinely-covered suites report as unrun.
    const seg =
      'pnpm --filter @cinatra-ai/execution-plane run test --reporter=default --reporter=json --outputFile.json="${{ github.workspace }}/execution-plane-unit-report.json"';
    const call = packageScriptInvocation(seg);
    expect(call.script).toBe("test");
    expect(wholesaleVitestArgv(call.forwarded, "vitest.config.ts")).toBe(true);
  });
});

describe("direction 3 — wholesale vitest argv", () => {
  it("accepts an unnarrowed run and the dotted --outputFile.<reporter> form", () => {
    expect(wholesaleVitestArgv([], null)).toBe(true);
    expect(wholesaleVitestArgv(["--no-coverage"], null)).toBe(true);
    expect(wholesaleVitestArgv(["--reporter", "dot", "--outputFile.json=/tmp/x.json"], null)).toBe(true);
    expect(wholesaleVitestArgv(["--outputFile.junit", "/tmp/x.xml"], null)).toBe(true);
  });

  it("REFUSES a positional operand — every positional is a filter", () => {
    expect(wholesaleVitestArgv(["src/a.test.ts"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--no-coverage", "src/a.test.ts"], null)).toBe(false);
  });

  it("REFUSES an unknown flag rather than assuming it is harmless", () => {
    // vitest keeps adding options that run FEWER tests; an allowlist is the
    // only shape that does not silently accept each new one.
    expect(wholesaleVitestArgv(["--exclude", "src/a.test.ts"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--changed"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--shard=1/2"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--testNamePattern=foo"], null)).toBe(false);
  });

  it("does not mistake a value-flag's VALUE for a positional", () => {
    expect(wholesaleVitestArgv(["--reporter", "dot"], null)).toBe(true);
    expect(wholesaleVitestArgv(["--maxWorkers", "2", "--no-coverage"], null)).toBe(true);
  });

  it("REFUSES --config when no config is expected, and enforces the value when one is", () => {
    expect(wholesaleVitestArgv(["--config", "vitest.integration.config.ts"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--config", "vitest.config.ts"], "vitest.config.ts")).toBe(true);
    expect(wholesaleVitestArgv(["--config", "vitest.integration.config.ts"], "vitest.config.ts")).toBe(false);
    expect(wholesaleVitestArgv(["-c=vitest.config.ts"], "vitest.config.ts")).toBe(true);
  });
});

describe("direction 3 — package script resolution", () => {
  const scriptFixture = (scripts) => {
    const root = mkdtempSync(join(tmpdir(), "ci-pkgscript-"));
    mkdirSync(join(root, "packages", "p"), { recursive: true });
    writeFileSync(join(root, "packages", "p", "package.json"), JSON.stringify({ name: "@x/p", scripts }));
    return root;
  };

  it("accepts a script that is a wholesale `vitest run`", () => {
    const root = scriptFixture({ test: "vitest run" });
    expect(packageScriptIsWholesaleVitest(root, "packages/p", "test", "vitest.config.ts")).toBe(true);
  });

  it("REFUSES a script that narrows the run with a positional", () => {
    const root = scriptFixture({ test: "vitest run src/a.test.ts src/b.test.ts" });
    expect(packageScriptIsWholesaleVitest(root, "packages/p", "test", "vitest.config.ts")).toBe(false);
  });

  it("REFUSES a script that does not run vitest at all (the `\"test\": \"true\"` rewrite)", () => {
    expect(packageScriptIsWholesaleVitest(scriptFixture({ test: "true" }), "packages/p", "test", null)).toBe(false);
    expect(packageScriptIsWholesaleVitest(scriptFixture({ test: "echo vitest run" }), "packages/p", "test", null)).toBe(
      false,
    );
  });

  it("REFUSES a missing script, a missing package.json and a non-string script", () => {
    expect(packageScriptIsWholesaleVitest(scriptFixture({}), "packages/p", "test", null)).toBe(false);
    expect(packageScriptIsWholesaleVitest(scriptFixture({ test: "vitest run" }), "packages/gone", "test", null)).toBe(
      false,
    );
    expect(packageScriptIsWholesaleVitest(scriptFixture({ test: ["vitest", "run"] }), "packages/p", "test", null)).toBe(
      false,
    );
  });

  it("reads a &&-chained script body as the commands it is", () => {
    const root = scriptFixture({ test: "rimraf dist && vitest run --no-coverage" });
    expect(packageScriptIsWholesaleVitest(root, "packages/p", "test", "vitest.config.ts")).toBe(true);
    // …but a chain whose vitest half is narrowed still refuses.
    const narrowed = scriptFixture({ test: "rimraf dist && vitest run src/a.test.ts" });
    expect(packageScriptIsWholesaleVitest(narrowed, "packages/p", "test", "vitest.config.ts")).toBe(false);
  });

  it("bare `vitest` (no `run`) is NOT a wholesale run — it is watch mode outside CI", () => {
    expect(packageScriptIsWholesaleVitest(scriptFixture({ test: "vitest" }), "packages/p", "test", null)).toBe(false);
  });
});

describe("direction 3 — script invocation + target directory", () => {
  it("recognises `pnpm test`, `pnpm run test` and `pnpm --filter <pkg> run test`", () => {
    expect(packageScriptInvocation("pnpm test").script).toBe("test");
    expect(packageScriptInvocation("pnpm run test").script).toBe("test");
    expect(packageScriptInvocation("pnpm --filter @x/p run test").script).toBe("test");
    expect(packageScriptInvocation("pnpm test:invariants").script).toBe("test:invariants");
  });

  it("collects forwarded arguments, cut at a redirection", () => {
    expect(packageScriptInvocation("pnpm test --no-coverage").forwarded).toEqual(["--no-coverage"]);
    expect(packageScriptInvocation("pnpm test > out.log").forwarded).toEqual([]);
  });

  it("REFUSES a binary word — `pnpm exec vitest` is a runner, not a script", () => {
    expect(packageScriptInvocation("pnpm exec vitest run")).toBe(null);
    expect(packageScriptInvocation("pnpm dlx something")).toBe(null);
    expect(packageScriptInvocation("npx vitest run")).toBe(null);
  });

  it("REFUSES a bare command word with no package manager in front", () => {
    expect(packageScriptInvocation("test")).toBe(null);
    expect(packageScriptInvocation("./run-tests.sh")).toBe(null);
    expect(packageScriptInvocation("run test")).toBe(null);
  });

  it("ignores env assignments, flags and a trailing comment", () => {
    expect(packageScriptInvocation("CI=1 pnpm --silent test").script).toBe("test");
    expect(packageScriptInvocation("pnpm test # pnpm other")).toEqual({ script: "test", forwarded: [] });
    expect(packageScriptInvocation("# pnpm test")).toBe(null);
  });

  it("resolves the target dir from --filter, -C and the carried cwd", () => {
    const pkgDirs = new Map([["@x/p", "packages/p"]]);
    expect(segmentTargetDir("pnpm --filter @x/p test", "", pkgDirs)).toBe("packages/p");
    expect(segmentTargetDir("pnpm --filter=@x/p test", "", pkgDirs)).toBe("packages/p");
    expect(segmentTargetDir("pnpm -C packages/q exec vitest run", "", pkgDirs)).toBe("packages/q");
    expect(segmentTargetDir("pnpm -C ./packages/q/ exec vitest run", "", pkgDirs)).toBe("packages/q");
    expect(segmentTargetDir("pnpm test", "packages/carried", pkgDirs)).toBe("packages/carried");
  });

  it("returns null for an UNRESOLVABLE --filter rather than falling back to the cwd", () => {
    // A glob/path filter credited to whatever dir the block happened to be
    // sitting in would be a coverage claim about a package nobody ran.
    const pkgDirs = new Map([["@x/p", "packages/p"]]);
    expect(segmentTargetDir("pnpm --filter './packages/*' test", "packages/p", pkgDirs)).toBe(null);
    expect(segmentTargetDir("pnpm --filter @x/unknown test", "packages/p", pkgDirs)).toBe(null);
  });
});

describe("direction 3 — wholesale run discovery in workflows", () => {
  const wf = (body) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
    });
    return { fx, runs: findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs) };
  };

  it("credits `cd packages/p && pnpm test`", () => {
    const { runs } = wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n");
    expect([...runs.keys()]).toEqual(["packages/p"]);
  });

  it("credits `pnpm -C packages/p exec vitest run --no-coverage`", () => {
    const { runs } = wf("jobs:\n  a:\n    steps:\n      - run: pnpm -C packages/p exec vitest run --no-coverage\n");
    expect([...runs.keys()]).toEqual(["packages/p"]);
  });

  it("credits a step-level working-directory: with `pnpm exec vitest run`", () => {
    const { runs } = wf(
      "jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: packages/p\n        run: pnpm exec vitest run --no-coverage\n",
    );
    expect([...runs.keys()]).toEqual(["packages/p"]);
  });

  it("does NOT credit a run narrowed by a positional or an --exclude", () => {
    expect([...wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run src/a.test.ts\n").runs.keys()]).toEqual([]);
    expect(
      [...wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run --exclude '**/b.test.ts'\n").runs.keys()],
    ).toEqual([]);
  });

  it("does NOT credit a run redirected to another config", () => {
    // packages/agents' integration tier runs under vitest.integration.config.ts;
    // crediting that as the UNIT suite would be a different suite wearing this
    // package's name.
    expect(
      [...wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run --config vitest.integration.config.ts\n").runs.keys()],
    ).toEqual([]);
  });

  it("does NOT credit an echoed, commented-out, short-circuited or heredoc'd runner", () => {
    expect([...wf('jobs:\n  a:\n    steps:\n      - run: echo "cd packages/p && pnpm test"\n').runs.keys()]).toEqual([]);
    expect([...wf("jobs:\n  a:\n    steps:\n      - run: |\n          # cd packages/p && pnpm test\n").runs.keys()]).toEqual([]);
    expect([...wf("jobs:\n  a:\n    steps:\n      - run: true || pnpm -C packages/p test\n").runs.keys()]).toEqual([]);
    expect(
      [...wf("jobs:\n  a:\n    steps:\n      - run: |\n          cat <<EOF\n          cd packages/p && pnpm test\n          EOF\n").runs.keys()],
    ).toEqual([]);
  });

  it("does NOT credit a step or job switched OFF with a literal-false if:", () => {
    expect(
      [...wf("jobs:\n  a:\n    steps:\n      - name: x\n        if: false\n        run: cd packages/p && pnpm test\n").runs.keys()],
    ).toEqual([]);
    expect(
      [...wf("jobs:\n  a:\n    if: ${{ false }}\n    steps:\n      - run: cd packages/p && pnpm test\n").runs.keys()],
    ).toEqual([]);
  });

  it("does NOT credit a package whose `test` script is not a wholesale vitest run", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n",
      packages: { p: { scripts: { test: "vitest run src/a.test.ts" }, files: ["src/a.test.ts"] } },
    });
    expect([...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()]).toEqual([]);
  });

  it("does NOT credit `cd <pkg> && pnpm test && cd ../..` mid-block — that shape CANNOT fail its step", () => {
    // Measured against `bash -e`, GitHub's default run shell:
    //   bash -e -c 'cd /tmp && false && cd /'           → 1
    //   bash -e -c $'cd /tmp && false && cd /\ncd /tmp' → 0
    // errexit does not fire for a command inside an `&&`-list, and the next
    // line overwrites the list's status. This is the exact shape build-image.yml
    // carried on four pinned package runs, none of which could turn red.
    const { runs } = wf(
      "jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p && pnpm test && cd ../..\n          echo next\n",
    );
    expect([...runs.keys()]).toEqual([]);
    // The same list AS THE LAST list does gate: `&&` short-circuits, so the
    // list ends on the runner's failure and that becomes the step's status.
    expect([...wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n").runs.keys()]).toEqual([
      "packages/p",
    ]);
    // …and the repaired shape — one SIMPLE command per line — gates on every
    // line, because errexit fires on a simple command wherever it sits.
    expect(
      [...wf("jobs:\n  a:\n    steps:\n      - run: |\n          pnpm -C packages/p exec vitest run --no-coverage\n          echo next\n").runs.keys()],
    ).toEqual(["packages/p"]);
  });

  it("tracks `cd ../..` back out, so a later bare run is not credited to the package", () => {
    const { runs } = wf(
      "jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          pnpm test\n          cd ../..\n          pnpm exec vitest run\n",
    );
    expect([...runs.keys()]).toEqual(["packages/p"]);
  });

  it("credits nothing outside packages/** (a repo-root wholesale run is direction 2's business)", () => {
    const { runs } = wf("jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run\n");
    expect([...runs.keys()]).toEqual([]);
  });
});

describe("direction 3 — per-package vitest config parsing", () => {
  const cfg = (text) => {
    const root = mkdtempSync(join(tmpdir(), "ci-cfg-"));
    writeFileSync(join(root, "vitest.config.ts"), text);
    return join(root, "vitest.config.ts");
  };

  it("an ABSENT config means vitest's defaults (include null = every test file)", () => {
    const g = parseVitestTestGlobs(join(mkdtempSync(join(tmpdir(), "ci-cfg-")), "vitest.config.ts"));
    expect(g.include).toBe(null);
    expect(g.exclude).toEqual(["**/node_modules/**", "**/.git/**"]);
  });

  it("an absent `exclude` falls back to vitest's default exclude, not to nothing", () => {
    const g = parseVitestTestGlobs(cfg("export default { test: { include: ['src/**/*.test.ts'] } };"));
    expect(g.include).toEqual(["src/**/*.test.ts"]);
    expect(g.exclude).toEqual(["**/node_modules/**", "**/.git/**"]);
  });

  it("REFUSES a `root:` key rather than resolving every glob against the wrong base", () => {
    expect(() => parseVitestTestGlobs(cfg("export default { root: '../..', test: { include: ['a/*.test.ts'] } };"))).toThrow(
      /root:/,
    );
  });

  it("REFUSES a DUPLICATED include (it cannot tell which one governs)", () => {
    expect(() =>
      parseVitestTestGlobs(cfg("export default { test: { include: ['a/*.test.ts'] }, x: { include: ['b/*.test.ts'] } };")),
    ).toThrow(/at most one/);
  });

  it("REFUSES an empty include and an unmodelled element shape", () => {
    expect(() => parseVitestTestGlobs(cfg("export default { test: { include: [] } };"))).toThrow(/EMPTY/);
    expect(() => parseVitestTestGlobs(cfg("export default { test: { include: [...others] } };"))).toThrow(/Refusing/);
  });

  it("folds a conditional exclude tier's literals in (the fail-CLOSED reading)", () => {
    const g = parseVitestTestGlobs(
      cfg(
        "export default { test: { include: ['src/**/*.test.ts'], exclude: [...(process.env.F === '1' ? [] : ['**/*.integration.test.ts'])] } };",
      ),
    );
    expect(g.exclude).toEqual(["**/*.integration.test.ts"]);
  });
});

describe("direction 3 — package discovery sets", () => {
  it("applies include and exclude, relative to the package dir", () => {
    const fx = pkgFixture({
      packages: {
        p: {
          config: "export default { test: { include: ['src/**/*.test.ts'], exclude: ['**/*.manual.test.ts'] } };",
          files: ["src/a.test.ts", "src/b.manual.test.ts", "tests/c.test.ts"],
        },
      },
    });
    expect([...packageDiscoverySet("packages/p", fx.tracked, fx.root)]).toEqual(["packages/p/src/a.test.ts"]);
  });

  it("a config-less package discovers EVERY tracked test file under it (vitest's default include)", () => {
    const fx = pkgFixture({
      packages: { p: { files: ["src/a.test.ts", "src/__tests__/b.test.tsx", "tests/c.test.mjs"] } },
    });
    expect(packageDiscoverySet("packages/p", fx.tracked, fx.root).size).toBe(3);
  });

  it("never reaches into a sibling package", () => {
    const fx = pkgFixture({
      packages: { p: { files: ["src/a.test.ts"] }, q: { files: ["src/a.test.ts"] } },
    });
    expect([...packageDiscoverySet("packages/p", fx.tracked, fx.root)]).toEqual(["packages/p/src/a.test.ts"]);
  });
});

describe("direction 3 — the quarantine ledger", () => {
  const ok = {
    file: "packages/p/src/a.test.ts",
    kind: "quarantine",
    issue: "https://github.com/cinatra-ai/cinatra/issues/2440",
    reason: "A written reason long enough to be a real sentence.",
  };

  it("accepts a well-formed entry", () => {
    expect(readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [ok] }))).toEqual([ok]);
    expect(readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [] }))).toEqual([]);
  });

  it("THROWS on malformed JSON or a missing exceptions array rather than reading as 'no exceptions'", () => {
    expect(() => readPackageSuiteExceptions(".", "{oops")).toThrow(/not valid JSON/);
    expect(() => readPackageSuiteExceptions(".", "{}")).toThrow(/exceptions/);
    expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: {} }))).toThrow(/exceptions/);
    expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: ["x"] }))).toThrow(/expected an object/);
  });

  it("REFUSES a file outside packages/**, a non-test path, and a duplicate", () => {
    const bad = (f) => JSON.stringify({ exceptions: [{ ...ok, file: f }] });
    expect(() => readPackageSuiteExceptions(".", bad("src/a.test.ts"))).toThrow(/packages/);
    expect(() => readPackageSuiteExceptions(".", bad("packages/p/src/a.ts"))).toThrow(/packages/);
    expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [ok, ok] }))).toThrow(/duplicate/);
  });

  it("REFUSES any kind but `quarantine` — main-only is a RUNNER, never an exception", () => {
    for (const kind of ["main-only", "skip", "", undefined]) {
      expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [{ ...ok, kind }] }))).toThrow(/quarantine/);
    }
  });

  it("REFUSES a missing/!GitHub issue link and a throwaway reason", () => {
    // A quarantine without a filed follow-up is an unrun test with paperwork.
    for (const issue of ["", "see the tracker", "https://example.com/issues/1", "https://github.com/o/r/pull/1"]) {
      expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [{ ...ok, issue }] }))).toThrow(/issue/);
    }
    expect(() => readPackageSuiteExceptions(".", JSON.stringify({ exceptions: [{ ...ok, reason: "broken" }] }))).toThrow(
      /reason/,
    );
  });
});

describe("direction 3 — the verdict", () => {
  const wholesalePkg = {
    scripts: { test: "vitest run" },
    config: "export default { test: { include: ['src/**/*.test.ts'] } };",
  };

  it("FLAGS a package suite that no workflow runs — the cinatra#2439 shape", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { llm: { ...wholesalePkg, files: ["src/a.test.ts"] } },
    });
    const v = auditFixture(fx);
    expect(v.ungated.map((u) => u.file)).toEqual(["packages/llm/src/a.test.ts"]);
    expect(v.ungated[0].wholesale).toBe(false);
  });

  it("CLEARS it once a wholesale runner exists — including a file added later", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/llm && pnpm test\n",
      packages: { llm: { ...wholesalePkg, files: ["src/a.test.ts", "src/added-later.test.ts"] } },
    });
    expect(auditFixture(fx).ungated).toEqual([]);
  });

  it("FLAGS a file the package config EXCLUDES even though the package has a wholesale runner", () => {
    // The carve-out-with-no-other-runner shape: excluded from the package run
    // and reachable by nothing else.
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/llm && pnpm test\n",
      packages: {
        llm: {
          scripts: { test: "vitest run" },
          config: "export default { test: { include: ['src/**/*.test.ts'], exclude: ['src/dark.test.ts'] } };",
          files: ["src/a.test.ts", "src/dark.test.ts"],
        },
      },
    });
    const v = auditFixture(fx);
    expect(v.ungated.map((u) => u.file)).toEqual(["packages/llm/src/dark.test.ts"]);
    expect(v.ungated[0].discovered).toBe(false);
  });

  it("does NOT credit a vitest PIN for a file the package config excludes", () => {
    // vitest applies include/exclude BEFORE the CLI positional, so the pin
    // selects nothing and the step passes green — the same trap direction 2
    // already refuses for the root config.
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/llm && pnpm exec vitest run src/dark.test.ts\n",
      packages: {
        llm: {
          scripts: { test: "vitest run" },
          config: "export default { test: { include: ['src/**/*.test.ts'], exclude: ['src/dark.test.ts'] } };",
          files: ["src/dark.test.ts"],
        },
      },
    });
    const v = auditFixture(fx, { pins: { resolved: new Set(["packages/llm/src/dark.test.ts"]), nodeExact: new Set(), missing: [] } });
    expect(v.ungated.map((u) => u.file)).toEqual(["packages/llm/src/dark.test.ts"]);
  });

  it("DOES credit an exact `node --test` pin for a config-excluded file (node takes a path, not a filter)", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: node --test packages/llm/src/dark.test.ts\n",
      packages: {
        llm: {
          config: "export default { test: { include: ['src/**/*.test.ts'], exclude: ['src/dark.test.ts'] } };",
          files: ["src/dark.test.ts"],
        },
      },
    });
    const v = auditFixture(fx, { pins: { resolved: new Set(), nodeExact: new Set(["packages/llm/src/dark.test.ts"]), missing: [] } });
    expect(v.ungated).toEqual([]);
  });

  it("credits the ROOT include independently of the package's own config", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { llm: { files: ["src/a.test.ts"] } },
    });
    const v = auditFixture(fx, { globs: { include: ["packages/llm/src/**/*.test.ts"], exclude: ["**/node_modules/**"] } });
    expect(v.ungated).toEqual([]);
  });

  it("a ledger entry EXEMPTS an unrun file — and only that file", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { llm: { ...wholesalePkg, files: ["src/quarantined.test.ts", "src/other.test.ts"] } },
    });
    const v = auditFixture(fx, {
      exceptions: [
        {
          file: "packages/llm/src/quarantined.test.ts",
          kind: "quarantine",
          issue: "https://github.com/cinatra-ai/cinatra/issues/1",
          reason: "A written reason long enough to be a real sentence.",
        },
      ],
    });
    expect(v.exempt.map((e) => e.file)).toEqual(["packages/llm/src/quarantined.test.ts"]);
    expect(v.ungated.map((u) => u.file)).toEqual(["packages/llm/src/other.test.ts"]);
  });

  it("FLAGS a ledger entry whose file is gone, and one whose file DOES run", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/llm && pnpm test\n",
      packages: { llm: { ...wholesalePkg, files: ["src/a.test.ts"] } },
    });
    const v = auditFixture(fx, {
      exceptions: [
        { file: "packages/llm/src/gone.test.ts", kind: "quarantine", issue: "https://github.com/o/r/issues/1", reason: "A written reason long enough to be a real sentence." },
        { file: "packages/llm/src/a.test.ts", kind: "quarantine", issue: "https://github.com/o/r/issues/2", reason: "A written reason long enough to be a real sentence." },
      ],
    });
    expect(v.staleExceptions.map((e) => e.file)).toEqual(["packages/llm/src/gone.test.ts"]);
    expect(v.redundantExceptions.map((e) => e.file)).toEqual(["packages/llm/src/a.test.ts"]);
  });

  it("leaves the non-unit tiers out of the governed set — but only when nothing runs them", () => {
    expect(isNonUnitTierFile("packages/p/src/a.integration.test.ts")).toBe(true);
    expect(isNonUnitTierFile("packages/p/src/a.integration.test.tsx")).toBe(true);
    expect(isNonUnitTierFile("packages/p/src/__tests__/e2e/a.e2e.test.ts")).toBe(true);
    expect(isNonUnitTierFile("packages/p/src/a.manual.test.ts")).toBe(true);
    expect(isNonUnitTierFile("packages/p/src/a.test.ts")).toBe(false);
    // Unrun tier file → out of scope, not a failure and NOT reported as a
    // quarantine (that would put a filed-issue claim on a file nobody filed).
    const unrun = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { agents: { ...wholesalePkg, files: ["src/a.integration.test.ts"] } },
    });
    const uv = auditFixture(unrun);
    expect(uv.ungated).toEqual([]);
    expect(uv.exempt).toEqual([]);
    expect(uv.tierExcluded).toEqual(["packages/agents/src/a.integration.test.ts"]);
    // A tier file a runner DOES execute stays credited as covered, so the tier
    // list can never HIDE a suite that runs.
    const run = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/agents && pnpm test\n",
      packages: { agents: { ...wholesalePkg, files: ["src/a.integration.test.ts"] } },
    });
    expect(auditFixture(run).tierExcluded).toEqual([]);
  });
});

describe("direction 3 — the LIVE repo", () => {
  it("every packages/** unit suite has a statically detected runner", () => {
    const v = auditPackageSuiteRunners();
    expect(v.ungated).toEqual([]);
    expect(v.staleExceptions).toEqual([]);
    expect(v.redundantExceptions).toEqual([]);
    expect(v.packageFiles.length).toBeGreaterThan(900);
  });

  it("the eighteen packages cinatra#2439 wired have a WHOLESALE runner, not a file pin", () => {
    const wholesale = findWholesalePackageRuns();
    for (const p of [
      "llm", "objects", "chat", "agent-ui-protocol", "registries", "metric-cost-api", "memory",
      "marketplace-mcp-client", "webhooks", "streams", "extension-types", "artifacts",
      "connectors-catalog", "marketplace-application-reconcile", "marketplace-sync",
      "metric-contracts", "pm-schedule-reconcile", "projects",
      // …plus the packages that already had one, which must not regress.
      "extensions", "agents", "skills", "a2a", "execution-plane", "dashboards", "org-write-kernel",
    ]) {
      expect(wholesale.has(`packages/${p}`), `packages/${p} has no wholesale CI runner`).toBe(true);
    }
  });

  it("the LIVE ledger parses, and every entry names a file that exists and is excluded in its package config", () => {
    // An EMPTY ledger is the HEALTHY end state, not a failure: the ledger's own
    // contract says an entry is retired by repairing the suite and deleting the
    // exclusion + the entry together, so "there is at least one quarantined
    // suite" was never an invariant (cinatra#2455 retired the last three).
    // What must hold is the PAIRING contract, for however many entries exist —
    // and readPackageSuiteExceptions() throws on a malformed one, which the
    // fixture-driven cases above prove.
    // The ledger FILE stays, empty or not: the reader maps a missing file to
    // [], so without this the whole ledger could be deleted and every check
    // below would pass vacuously.
    expect(
      existsSync(join(REPO_ROOT, "scripts/audit/package-suite-runner-exceptions.json")),
      "the quarantine ledger must remain a durable policy artifact even when empty",
    ).toBe(true);
    const entries = readPackageSuiteExceptions();
    const tracked = new Set(trackedTestPaths());
    for (const e of entries) {
      expect(tracked.has(e.file), `${e.file} is not tracked`).toBe(true);
      const pkgDir = e.file.split("/").slice(0, 2).join("/");
      const configText = readFileSync(join(REPO_ROOT, pkgDir, "vitest.config.ts"), "utf8");
      // The exclusion and the ledger entry are a PAIR; neither may outlive the
      // other, so the config must name the same file.
      expect(configText.includes(e.file.slice(pkgDir.length + 1)), `${pkgDir}/vitest.config.ts does not exclude ${e.file}`).toBe(true);
    }
  });
});

describe("direction 3 — a credited runner must be able to turn the check RED", () => {
  const wf = (body) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("does NOT credit a step marked continue-on-error: true", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: true\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: ${{ true }}\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    // An EXPRESSION cannot be evaluated here, and `continue-on-error: ${{ 1 == 1 }}`
    // is an ordinary way to write `true` — so an unevaluable value reads as
    // NON-blocking. (Unlike the `if:` residual this costs nothing: no workflow
    // in this repo writes an expression for continue-on-error.)
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: ${{ github.event_name == 'push' }}\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: ${{ 1 == 1 }}\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: false\n        run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
  });

  it("does NOT credit a JOB marked continue-on-error: true", () => {
    expect(wf("jobs:\n  a:\n    continue-on-error: true\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a runner reached after `set +e` (the informational-tier shape)", () => {
    // build-image.yml's whole-tier integration step is exactly this: the run
    // reports its failure as a ::warning:: and the step exits 0.
    expect(
      wf("jobs:\n  a:\n    steps:\n      - run: |\n          set +e\n          cd packages/p && pnpm test\n          exit 0\n"),
    ).toEqual([]);
    // …and errexit coming back ON restores the credit.
    expect(
      wf("jobs:\n  a:\n    steps:\n      - run: |\n          set +e\n          echo probing\n          set -e\n          cd packages/p && pnpm test\n"),
    ).toEqual(["packages/p"]);
    // `set -euo pipefail` / `set -uxo pipefail` are read for their `e` correctly.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          set -euo pipefail\n          cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          set +uxe\n          cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a runner whose failure is swallowed by `|| true`", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test || true\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test || echo failed\n")).toEqual([]);
  });

  it("the LIVE repo: the informational whole-tier agents step credits nothing", () => {
    // It runs a wholesale vitest under vitest.integration.config.ts inside
    // `set +e … exit 0`. Two independent reasons it must not be credited (the
    // config redirect AND the swallowed exit); packages/agents is credited only
    // by the blocking `cd packages/agents && pnpm test` step in the `test` job.
    const runs = findWholesalePackageRuns();
    expect(runs.get("packages/agents")).toEqual(new Set(["build-image.yml"]));
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — the fail-open holes a Codex adversarial pass found, each closed
// and each pinned here so it cannot reopen. Every case asserts a REFUSAL.
// ---------------------------------------------------------------------------
describe("direction 3 — adversarial fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: {
        p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] },
        q: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] },
      },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("credits NOTHING from a workflow that never fires on a change", () => {
    const body = "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n";
    expect(wf(body, { trigger: "on: [workflow_dispatch]\n" })).toEqual([]);
    expect(wf(body, { trigger: "on:\n  schedule:\n    - cron: '0 6 * * *'\n" })).toEqual([]);
    expect(wf(body, { trigger: "on:\n  workflow_call:\n" })).toEqual([]);
    expect(wf(body, { trigger: "" })).toEqual([]);
    // …and DOES credit each real change trigger, in both YAML shapes.
    expect(wf(body, { trigger: "on:\n  pull_request:\n  workflow_dispatch:\n" })).toEqual(["packages/p"]);
    expect(wf(body, { trigger: "on: push\n" })).toEqual(["packages/p"]);
    expect(wf(body, { trigger: "# a leading comment block\n# second line\non:\n  merge_group:\n" })).toEqual(["packages/p"]);
  });

  it("REFUSES two selectors — `-C p --filter q` runs q, so crediting p would be WRONG, not merely absent", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: pnpm -C packages/p --filter @cinatra-ai/q test\n")).toEqual([]);
    expect(segmentTargetDir("pnpm -C packages/p --filter @x/q test", "", new Map([["@x/q", "packages/q"]]))).toBe(null);
  });

  it("REFUSES a selector or a `cd` whose value is an unquoted expansion", () => {
    expect(segmentTargetDir("pnpm -C $PKG_DIR test", "", new Map())).toBe(null);
    expect(segmentTargetDir("pnpm --filter $PKG test", "", new Map())).toBe(null);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd $DIR && pnpm test\n")).toEqual([]);
  });

  it("does NOT propagate a `cd` that ran in a pipeline or behind `||`", () => {
    // `cd x | y` runs the cd in a SUBSHELL; the parent's cwd is untouched.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p | cat\n          pnpm test\n")).toEqual([]);
    // The second `cd` may never have run, so the cwd from there on is unknown.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p || cd packages/q\n          pnpm test\n")).toEqual([]);
  });

  it("stops at a top-level `exit` — nothing after it runs", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          exit 0\n          pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a runner in a pipeline (the last command's status wins)", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test | tee out.log\n")).toEqual([]);
  });

  it("does NOT credit a runner carrying a redirection, which hides operands after it", () => {
    // `vitest run >out src/a.test.ts` passes a positional filter the argv walk
    // never sees, because argv recovery stops at the redirect.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run > out.log src/a.test.ts\n")).toEqual([]);
    expect(hasTopLevelRedirect("vitest run > out.log")).toBe(true);
    expect(hasTopLevelRedirect("vitest run --reporter='a>b'")).toBe(false);
  });

  it("REFUSES an unquoted expansion in a vitest argument — it WORD-SPLITS into positionals", () => {
    // ARGS='default src/a.test.ts' turns `--reporter=$ARGS` into a reporter
    // plus a filter.
    expect(wholesaleVitestArgv(["--reporter=$ARGS"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--reporter", "$ARGS"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--reporter=$(cat r)"], null)).toBe(false);
    // …but a QUOTED expansion cannot word-split, so it stays acceptable — this
    // is the real `--outputFile.json="${{ github.workspace }}/…"` shape.
    expect(wholesaleVitestArgv(['--outputFile.json="${{ github.workspace }}/r.json"'], null)).toBe(true);
    expect(hasUnquotedExpansion('--outputFile.json="${{ x }}/r.json"')).toBe(false);
    expect(hasUnquotedExpansion("--outputFile.json=${{ x }}/r.json")).toBe(true);
  });

  it("REFUSES --mode: it can change test.include through a mode-dependent config", () => {
    expect(wholesaleVitestArgv(["--mode", "ci"], null)).toBe(false);
    expect(wholesaleVitestArgv(["--mode=ci"], null)).toBe(false);
  });

  it("REFUSES a package script whose vitest failure does not become the script's status", () => {
    const scriptFixture = (test) => {
      const root = mkdtempSync(join(tmpdir(), "ci-pkgscript2-"));
      mkdirSync(join(root, "packages", "p"), { recursive: true });
      writeFileSync(join(root, "packages", "p", "package.json"), JSON.stringify({ name: "@x/p", scripts: { test } }));
      return root;
    };
    const wholesale = (test) => packageScriptIsWholesaleVitest(scriptFixture(test), "packages/p", "test", "vitest.config.ts");
    // A pnpm script runs with errexit OFF, so the LAST command's status wins.
    expect(wholesale("vitest run")).toBe(true);
    expect(wholesale("rimraf dist && vitest run")).toBe(true);
    expect(wholesale("vitest run && echo done")).toBe(true);
    expect(wholesale("vitest run || true")).toBe(false);
    expect(wholesale("vitest run; true")).toBe(false);
    expect(wholesale("vitest run; echo done")).toBe(false);
    expect(wholesale("vitest run | tee out.log")).toBe(false);
    expect(wholesale("vitest run & wait")).toBe(false);
    expect(wholesale("(true) || vitest run")).toBe(false);
    expect(wholesale('test -z "$SKIP" || vitest run')).toBe(false);
    expect(wholesale("vitest run > out.log")).toBe(false);
    expect(wholesale("vitest run $EXTRA_ARGS")).toBe(false);
  });

  it("the LIVE repo still credits every wired package after all of the above", () => {
    const runs = findWholesalePackageRuns();
    expect(runs.size).toBeGreaterThanOrEqual(23);
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-2 adversarial closures. Every case here is a shape a
// second Codex pass credited before the fix, each verified against real `bash
// -e` semantics rather than assumed.
// ---------------------------------------------------------------------------
describe("direction 3 — round-2 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("groups commands into &&/|| LISTS with their terminator", () => {
    expect(groupShellLists(splitShellCommands("a && b\nc"))).toEqual([
      { commands: [{ text: "a ", op: "&&" }, { text: " b", op: null }], terminator: "\n" },
      { commands: [{ text: "c", op: null }], terminator: "" },
    ]);
  });

  it("reads every `set` spelling that moves errexit", () => {
    expect(errexitSetting("set +e")).toBe(false);
    expect(errexitSetting("set -e")).toBe(true);
    expect(errexitSetting("set +o errexit")).toBe(false);
    expect(errexitSetting("set -o errexit")).toBe(true);
    expect(errexitSetting("set -euo pipefail")).toBe(true);
    expect(errexitSetting("set +uxe")).toBe(false);
    expect(errexitSetting("set -o pipefail")).toBe(null); // does not touch errexit
    expect(errexitSetting("setup")).toBe(null);
    // …and the long form is honoured end to end.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          set +o errexit\n          cd packages/p && pnpm test\n          true\n")).toEqual([]);
  });

  it("does NOT credit a runner after `exec`, which REPLACES the shell", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          exec true\n          cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a BACKGROUNDED runner in a workflow block", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          pnpm test & wait\n")).toEqual([]);
  });

  it("does NOT credit a runner in a list that also holds `||`, however it is reached", () => {
    // `test -d /missing && pnpm test; true` exits 0 under bash -e (measured).
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          [ -d node_modules ] || pnpm test\n          echo next\n")).toEqual([]);
  });

  it("only credits a shell whose failure semantics are modelled", () => {
    expect(isErrexitBashShell(undefined)).toBe(true);
    expect(isErrexitBashShell("bash")).toBe(true);
    expect(isErrexitBashShell("sh")).toBe(true);
    expect(isErrexitBashShell("bash {0}")).toBe(false); // custom template, no -e
    expect(isErrexitBashShell("pwsh")).toBe(false);
    expect(isErrexitBashShell("python")).toBe(false);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        shell: bash {0}\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        shell: pwsh\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        shell: bash\n        run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
  });

  it("does NOT count a change trigger narrowed by a path filter", () => {
    const body = "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n";
    expect(wf(body, { trigger: "on:\n  pull_request:\n    paths:\n      - 'src/**'\n" })).toEqual([]);
    expect(wf(body, { trigger: "on:\n  push:\n    paths-ignore:\n      - '**'\n" })).toEqual([]);
    // A trigger carrying only `branches`/`types` still fires on every change
    // to the package, so it counts — this is build-image.yml's real shape.
    expect(wf(body, { trigger: "on:\n  pull_request:\n    types: [opened, synchronize]\n" })).toEqual(["packages/p"]);
    // …and one FILTERED trigger does not poison an unfiltered sibling.
    expect(wf(body, { trigger: "on:\n  push:\n    paths-ignore: ['docs/**']\n  pull_request:\n" })).toEqual(["packages/p"]);
  });

  it("REFUSES a computed or conditional `include` instead of reading it as 'discovers everything'", () => {
    const cfg = (text) => {
      const root = mkdtempSync(join(tmpdir(), "ci-cfg2-"));
      writeFileSync(join(root, "vitest.config.ts"), text);
      return join(root, "vitest.config.ts");
    };
    expect(() => parseVitestTestGlobs(cfg("export default { test: { include: buildInclude() } };"))).toThrow(/array literal/);
    expect(() => parseVitestTestGlobs(cfg("export default { test: { include: MINIMAL ? ['a/*.test.ts'] : ['b/*.test.ts'] } };"))).toThrow(/array literal/);
    // A conditional SPREAD inside the array is refused too — folding both
    // branches would UNION them and credit files only one branch discovers.
    expect(() =>
      parseVitestTestGlobs(cfg("export default { test: { include: [...(process.env.M === '1' ? ['a/*.test.ts'] : ['b/*.test.ts'])] } };")),
    ).toThrow(/Refusing/);
  });

  it("REFUSES a package whose discovery is governed by a config filename this parser does not read", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-cfg3-"));
    writeFileSync(join(root, "vitest.config.mts"), "export default { test: { include: ['a/*.test.ts'] } };");
    expect(() => parseVitestTestGlobs(join(root, "vitest.config.ts"))).toThrow(/does not read/);
    expect(findRivalVitestConfig(join(root, "vitest.config.ts"))).toContain("vitest.config.mts");
    // No rival ⇒ vitest's defaults, as before.
    const bare = mkdtempSync(join(tmpdir(), "ci-cfg4-"));
    expect(parseVitestTestGlobs(join(bare, "vitest.config.ts")).include).toBe(null);
  });

  it("credits a PIN only where it can turn the check red", () => {
    // A `node --test` pin in a manual-only workflow, or in a
    // continue-on-error step, proves the file exists and nothing more.
    const mk = (workflow, trigger) => {
      const fx = pkgFixture({ workflow, trigger, packages: { p: { files: ["src/a.test.mjs"] } } });
      return resolveEnforcedPins(fx.root, fx.workflowDir, fx.tracked, fx.pkgDirs);
    };
    const enforcing = mk("jobs:\n  a:\n    steps:\n      - run: node --test packages/p/src/a.test.mjs\n", undefined);
    expect([...enforcing.nodeExact]).toEqual(["packages/p/src/a.test.mjs"]);
    const dispatchOnly = mk("jobs:\n  a:\n    steps:\n      - run: node --test packages/p/src/a.test.mjs\n", "on: [workflow_dispatch]\n");
    expect([...dispatchOnly.nodeExact]).toEqual([]);
    const soft = mk("jobs:\n  a:\n    steps:\n      - name: x\n        continue-on-error: true\n        run: node --test packages/p/src/a.test.mjs\n", undefined);
    expect([...soft.nodeExact]).toEqual([]);
  });

  it("drops root-include coverage when the root suite is not ENFORCED anywhere", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { llm: { files: ["src/a.test.ts"] } },
    });
    const globs = { include: ["packages/llm/src/**/*.test.ts"], exclude: ["**/node_modules/**"] };
    expect(auditFixture(fx, { globs, rootEnforced: true }).ungated).toEqual([]);
    expect(auditFixture(fx, { globs, rootEnforced: false }).ungated.map((u) => u.file)).toEqual([
      "packages/llm/src/a.test.ts",
    ]);
  });

  it("governs `*.spec.*` too — vitest's default include is {test,spec}", () => {
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm typecheck\n",
      packages: { llm: { files: ["src/a.spec.ts"] } },
    });
    expect(auditFixture(fx).ungated.map((u) => u.file)).toEqual(["packages/llm/src/a.spec.ts"]);
  });

  it("the LIVE repo: the enforced view still covers everything, and the root suite IS enforced", () => {
    expect(rootSuiteIsEnforced()).toBe(true);
    expect(packageTestFiles().length).toBeGreaterThan(900);
    const v = auditPackageSuiteRunners();
    expect(v.ungated).toEqual([]);
    expect(v.staleExceptions).toEqual([]);
    expect(v.redundantExceptions).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-3 adversarial closures.
// ---------------------------------------------------------------------------
describe("direction 3 — round-3 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("credits only a `run:` that belongs to a STEP, never one that is just data", () => {
    // `env: { run: … }` is a variable named `run`; nothing executes it.
    expect(wf("env:\n  run: cd packages/p && pnpm test\njobs:\n  a:\n    steps:\n      - run: echo hi\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    env:\n      run: cd packages/p && pnpm test\n    steps:\n      - run: echo hi\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - uses: ./x\n        with:\n          run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
  });

  it("stops at `exit`/`exec` ANYWHERE in a list, not just at its head", () => {
    // `true && exit 0 && pnpm test` reaches the exit and never the runner.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          true && exit 0 && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          true && exec true\n          pnpm test\n")).toEqual([]);
  });

  it("honours a `set +e` that appears mid-list", () => {
    expect(
      wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          true && set +e\n          pnpm test\n          echo survived\n"),
    ).toEqual([]);
  });

  it("refuses a block installing an ERR trap — it can turn every later failure green", () => {
    // `trap "exit 0" ERR` + a failing runner exits 0 under `bash -eo pipefail`.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          trap \"exit 0\" ERR\n          cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("refuses a package script whose vitest command is unreachable or whose errexit moves", () => {
    const scriptFixture = (test) => {
      const root = mkdtempSync(join(tmpdir(), "ci-pkgscript3-"));
      mkdirSync(join(root, "packages", "p"), { recursive: true });
      writeFileSync(join(root, "packages", "p", "package.json"), JSON.stringify({ name: "@x/p", scripts: { test } }));
      return root;
    };
    const wholesale = (t) => packageScriptIsWholesaleVitest(scriptFixture(t), "packages/p", "test", "vitest.config.ts");
    expect(wholesale("true && exit 0 && vitest run --config vitest.config.ts")).toBe(false);
    expect(wholesale("trap 'exit 0' ERR && vitest run")).toBe(false);
    expect(wholesale("set +e && vitest run")).toBe(false);
    expect(wholesale("vitest run")).toBe(true);
  });

  it("treats a backslash-quoted heredoc body as DATA", () => {
    // `cat <<\EOF … EOF` quotes the body exactly like `<<'EOF'`.
    expect(
      wf("jobs:\n  a:\n    steps:\n      - run: |\n          cat <<\\EOF\n          cd packages/p && pnpm test\n          EOF\n"),
    ).toEqual([]);
  });

  it("detects a FLOW-style path filter, not only the block-style one", () => {
    const body = "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n";
    expect(wf(body, { trigger: "on:\n  pull_request: { paths: ['docs/**'] }\n" })).toEqual([]);
    expect(wf(body, { trigger: "on: { pull_request: { paths-ignore: ['**'] } }\n" })).toEqual([]);
    expect(wf(body, { trigger: "on: { pull_request: null }\n" })).toEqual(["packages/p"]);
  });

  it("the LIVE gate uses the ENFORCED pin view (the CLI no longer passes the raw one)", () => {
    // A pin in a manual-only workflow must not count as coverage anywhere.
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: node --test packages/llm/src/a.test.mjs\n",
      trigger: "on: [workflow_dispatch]\n",
      packages: { llm: { files: ["src/a.test.mjs"] } },
    });
    const enforced = resolveEnforcedPins(fx.root, fx.workflowDir, fx.tracked, fx.pkgDirs);
    expect([...enforced.nodeExact]).toEqual([]);
    const v = auditPackageSuiteRunners(fx.root, fx.workflowDir, {
      tracked: fx.tracked,
      packageFiles: fx.tracked,
      pkgDirs: fx.pkgDirs,
      globs: NO_ROOT_GLOBS,
      rootEnforced: true,
      exceptions: [],
    });
    expect(v.ungated.map((u) => u.file)).toEqual(["packages/llm/src/a.test.mjs"]);
  });

  it("the LIVE repo is still fully covered after every round-3 closure", () => {
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
    expect(findWholesalePackageRuns().size).toBeGreaterThanOrEqual(23);
    expect(rootSuiteIsEnforced()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-4 adversarial closures.
// ---------------------------------------------------------------------------
describe("direction 3 — round-4 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("abandons a block containing a shell CONTROL construct — a dead branch runs nothing", () => {
    // `if false; then pnpm test; fi` exits 0 having executed no suite.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          if false; then pnpm test; fi\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          for i in 1; do pnpm test; done\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          while false; do pnpm test; done\n")).toEqual([]);
  });

  it("keeps a trailing `&&`/`||` joined to the next LINE", () => {
    // `true ||\n  pnpm test` is one list; the runner is short-circuited away.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          true ||\n            pnpm test\n")).toEqual([]);
    // …and a genuine `&&` continuation still gates as the block's last list.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p &&\n            pnpm test\n")).toEqual(["packages/p"]);
  });

  it("sees `exit` behind an env prefix, and `set -x +e` mid-flags", () => {
    expect(stripEnvPrefix("X=1 Y=2 exit 0")).toBe("exit 0");
    expect(errexitSetting("set -x +e")).toBe(false);
    expect(errexitSetting("set +x -e")).toBe(true);
    expect(errexitSetting("set -x")).toBe(null);
    expect(errexitSetting("set +o errexit")).toBe(false);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          X=1 exit 0\n          pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          set -x +e\n          cd packages/p && pnpm test\n          true\n")).toEqual([]);
  });

  it("treats a NUMERIC heredoc delimiter as a delimiter", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cat <<123\n          cd packages/p && pnpm test\n          123\n")).toEqual([]);
  });

  it("does NOT count a trigger narrowed by branches-ignore", () => {
    const body = "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n";
    expect(wf(body, { trigger: "on:\n  push:\n    branches-ignore: ['**']\n" })).toEqual([]);
    // A plain `branches:` allowlist is build-image.yml's real shape and stays credited.
    expect(wf(body, { trigger: "on:\n  push:\n    branches: [main]\n" })).toEqual(["packages/p"]);
  });

  it("requires `steps:` to belong to a JOB", () => {
    expect(runKeyIsStep(["jobs:", "  a:", "    steps:", "      - run: x"], 3, 8)).toBe(true);
    expect(runKeyIsStep(["steps:", "  - run: x"], 1, 4)).toBe(false);
    expect(wf("steps:\n  - run: cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a package script that `cd`s into another package", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-pkgscript4-"));
    mkdirSync(join(root, "packages", "p"), { recursive: true });
    writeFileSync(
      join(root, "packages", "p", "package.json"),
      JSON.stringify({ name: "@x/p", scripts: { test: "cd ../agents && vitest run --config vitest.config.ts" } }),
    );
    expect(packageScriptIsWholesaleVitest(root, "packages/p", "test", "vitest.config.ts")).toBe(false);
  });

  it("does NOT read a workspace-recursive invocation as the repo-root suite", () => {
    expect(invokesRootSuite("npm --workspaces --if-present run test:root")).toBe(false);
    expect(invokesRootSuite("pnpm -r run test:root")).toBe(false);
    expect(invokesRootSuite("pnpm test:root")).toBe(true);
  });

  it("does NOT read an unparseable working-directory as the repo root", () => {
    // A trailing comment used to break the value match and fall back to "",
    // which would credit a package-local script as the wholesale root suite.
    const commented = extractRunBlocks(
      "jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: packages/p # note\n        run: pnpm exec vitest run\n",
    );
    expect(commented[0].baseCwd).toBe("packages/p");
    expect(commented[0].baseCwdUnknown).toBe(false);
    const expanded = extractRunBlocks(
      "jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: ${{ env.WD }}\n        run: pnpm exec vitest run\n",
    );
    expect(expanded[0].baseCwdUnknown).toBe(true);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: ${{ env.WD }}\n        run: pnpm exec vitest run\n")).toEqual([]);
  });

  it("REFUSES a computed, shorthand or imported discovery config instead of defaulting open", () => {
    const cfg = (text) => {
      const root = mkdtempSync(join(tmpdir(), "ci-cfg5-"));
      writeFileSync(join(root, "vitest.config.ts"), text);
      return join(root, "vitest.config.ts");
    };
    expect(() => parseVitestTestGlobs(cfg("export default { test: { include: ['a/*.test.ts'], exclude: exclusions } };"))).toThrow(/exclude/);
    expect(() => parseVitestTestGlobs(cfg("const include = ['a/*.test.ts']; export default { test: { include } };"))).toThrow(/include/);
    expect(() => parseVitestTestGlobs(cfg("import { test } from './shared'; export default { test };"))).toThrow(/object literal/);
    // The ordinary shape still parses.
    expect(parseVitestTestGlobs(cfg("export default { test: { include: ['a/*.test.ts'] } };")).include).toEqual(["a/*.test.ts"]);
  });

  it("the LIVE repo survives every round-4 closure", () => {
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
    expect(findWholesalePackageRuns().size).toBe(26);
    expect(rootSuiteIsEnforced()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-5 adversarial closures.
// ---------------------------------------------------------------------------
describe("direction 3 — round-5 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("refuses a TERMINAL flag — `--help`/`--version` print and exit 0, running nothing", () => {
    expect(hasTerminalFlag(["pnpm", "--help", "run", "test:root"])).toBe(true);
    expect(invokesRootSuite("pnpm --help run test:root")).toBe(false);
    expect(invokesRootSuite("pnpm --version")).toBe(false);
    expect(runnerArgv("pnpm exec vitest run --help a.test.ts")).toBe(null);
    expect(runnerArgv("node --test --help a.test.mjs")).toBe(null);
    expect(packageScriptInvocation("pnpm --help test")).toBe(null);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm --help test\n")).toEqual([]);
    // The ordinary invocations are untouched.
    expect(invokesRootSuite("pnpm test:root")).toBe(true);
    expect(runnerArgv("pnpm exec vitest run a.test.ts")?.runner).toBe("vitest");
  });

  it("sees a terminator or a `set` behind `command`/`builtin`, and behind a quoted env value", () => {
    expect(stripEnvPrefix("command exit 0")).toBe("exit 0");
    expect(stripEnvPrefix("builtin set +e")).toBe("set +e");
    expect(stripEnvPrefix('FOO="a b" exit 0')).toBe("exit 0");
    expect(stripEnvPrefix('"exit" 0')).toBe("exit 0");
    expect(errexitSetting("command set +e")).toBe(false);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          command exit 0\n          cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          command set +e\n          cd packages/p && pnpm test\n          true\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          FOO=\"a b\" exit 0\n          cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("abandons a block defining a shell FUNCTION — its body is never called", () => {
    expect(isShellControlCommand("demo() {")).toBe(true);
    expect(isShellControlCommand("function demo {")).toBe(true);
    expect(isShellControlCommand("pnpm test")).toBe(false);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          demo() {\n          cd packages/p && pnpm test\n          }\n")).toEqual([]);
  });

  it("treats a dotted heredoc delimiter as a delimiter", () => {
    expect(
      wf("jobs:\n  a:\n    steps:\n      - run: |\n          cat <<\"END.DOC\"\n          cd packages/p && pnpm test\n          END.DOC\n"),
    ).toEqual([]);
  });

  it("does NOT let a subshell `cd` (either side of a pipe, or backgrounded) move the cwd", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          true | cd packages/p\n          pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p & wait\n          pnpm test\n")).toEqual([]);
  });

  it("does NOT credit a package for a run pnpm redirects to the WORKSPACE ROOT", () => {
    const pkgDirs = new Map([["@x/p", "packages/p"]]);
    expect(segmentTargetDir("pnpm -w test", "packages/p", pkgDirs)).toBe("");
    expect(segmentTargetDir("pnpm --workspace-root run test", "packages/p", pkgDirs)).toBe("");
    expect(
      wf("jobs:\n  a:\n    steps:\n      - name: x\n        working-directory: packages/p\n        run: pnpm -w test\n"),
    ).toEqual([]);
  });

  it("the LIVE repo survives every round-5 closure", () => {
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
    expect(findWholesalePackageRuns().size).toBe(26);
    expect(rootSuiteIsEnforced()).toBe(true);
    expect(findRootSuiteInvocations()).toContain("build-image.yml");
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-6 adversarial closures.
// ---------------------------------------------------------------------------
describe("direction 3 — round-6 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: {
        p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] },
        q: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] },
      },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("does NOT apply a CONDITIONAL `cd` — only the first command of a list is unconditional", () => {
    // `test -d missing && cd ../q` leaves the shell where it was.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          test -d missing && cd ../q\n          pnpm test\n")).toEqual([]);
    // The ordinary `cd <pkg> && pnpm test` (cd first) still credits.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
  });

  it("sees a `cd` behind an env prefix rather than silently keeping the old cwd", () => {
    // `X=1 cd ../q` DOES move the shell; keeping packages/p would credit the
    // wrong package's suite.
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cd packages/p\n          X=1 cd ../q\n          pnpm test\n")).toEqual(["packages/q"]);
  });

  it("recognises `demo () { … }` with a space before the parens", () => {
    expect(isShellControlCommand("demo () {")).toBe(true);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          demo () {\n          cd packages/p && pnpm test\n          }\n")).toEqual([]);
  });

  it("accepts any non-metacharacter heredoc delimiter (`END+DOC`)", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - run: |\n          cat <<END+DOC\n          cd packages/p && pnpm test\n          END+DOC\n")).toEqual([]);
  });

  it("honours a QUOTED disabling key (`\"if\": false`)", () => {
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        \"if\": false\n        run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        'continue-on-error': true\n        run: cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("REFUSES a `test.dir` that re-bases discovery, exactly like `root:`", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-cfg6-"));
    writeFileSync(join(root, "vitest.config.ts"), 'export default { test: { dir: "src/unit-only" } };');
    expect(() => parseVitestTestGlobs(join(root, "vitest.config.ts"))).toThrow(/re-bases/);
  });

  it("the LIVE repo survives every round-6 closure", () => {
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
    expect(findWholesalePackageRuns().size).toBe(26);
    expect(rootSuiteIsEnforced()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-7 adversarial closures (the last mechanical class:
// quoted YAML keys, case-insensitive booleans, non-Linux runners, and pins
// that select nothing).
// ---------------------------------------------------------------------------
describe("direction 3 — round-7 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("does NOT credit a pin that can select nothing (`--exclude`, `--passWithNoTests`)", () => {
    expect(invocationCannotProveExecution("pnpm exec vitest run src/dark.test.ts --exclude=**/dark.test.ts")).toBe(true);
    expect(invocationCannotProveExecution("pnpm exec vitest run src/dark.test.ts --passWithNoTests")).toBe(true);
    expect(invocationCannotProveExecution("pnpm exec vitest run src/dark.test.ts --no-coverage")).toBe(false);
    // …and `--passWithNoTests` no longer makes a WHOLESALE run acceptable
    // either: a run that exits 0 having collected nothing is the vacuous green
    // this gate exists to catch.
    expect(wholesaleVitestArgv(["--passWithNoTests"], null)).toBe(false);
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run src/a.test.ts --exclude=**/a.test.ts --passWithNoTests\n",
      packages: { p: { config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
    });
    expect([...resolveEnforcedPins(fx.root, fx.workflowDir, fx.tracked, fx.pkgDirs).resolved]).toEqual([]);
  });

  it("does NOT let a REPO-ROOT vitest pin stand in for a package config's discovery", () => {
    // `vitest run packages/p/a.test.ts` from the root is filtered by the ROOT
    // config, so it says nothing about what packages/p's own config discovers.
    const fx = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run packages/p/src/a.test.ts\n",
      packages: { p: { config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
    });
    expect([...resolveEnforcedPins(fx.root, fx.workflowDir, fx.tracked, fx.pkgDirs).resolved]).toEqual([]);
    // A pin scoped INSIDE the package still counts.
    const scoped = pkgFixture({
      workflow: "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm exec vitest run src/a.test.ts\n",
      packages: { p: { config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
    });
    expect([...resolveEnforcedPins(scoped.root, scoped.workflowDir, scoped.tracked, scoped.pkgDirs).resolved]).toEqual([
      "packages/p/src/a.test.ts",
    ]);
  });

  it("reads QUOTED vitest config keys", () => {
    const cfg = (text) => {
      const root = mkdtempSync(join(tmpdir(), "ci-cfg7-"));
      writeFileSync(join(root, "vitest.config.ts"), text);
      return join(root, "vitest.config.ts");
    };
    expect(() => parseVitestTestGlobs(cfg('export default { test: { "dir": "src" } };'))).toThrow(/re-bases/);
    expect(parseVitestTestGlobs(cfg('export default { test: { "include": ["src/only.test.ts"] } };')).include).toEqual([
      "src/only.test.ts",
    ]);
  });

  it("treats npm's --prefix as the directory selector it is", () => {
    const pkgDirs = new Map();
    expect(segmentTargetDir("npm --prefix=../q test", "packages/p", pkgDirs)).toBe("../q");
    expect(segmentTargetDir("npm --prefix ../q test", "packages/p", pkgDirs)).toBe("../q");
  });

  it("honours a QUOTED job id and a case-insensitive YAML boolean", () => {
    expect(isLiterallyFalse("FALSE")).toBe(true);
    expect(isLiterallyFalse("False")).toBe(true);
    expect(isLiterallyTrue("TRUE")).toBe(true);
    expect(wf("jobs:\n  \"gate\":\n    if: false\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - name: x\n        if: FALSE\n        run: cd packages/p && pnpm test\n")).toEqual([]);
  });

  it("honours a QUOTED block-style path filter key", () => {
    const body = "jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n";
    expect(wf(body, { trigger: "on:\n  pull_request:\n    \"paths\":\n      - 'docs/**'\n" })).toEqual([]);
  });

  it("refuses a job whose runner is not demonstrably Linux (the default shell differs)", () => {
    expect(wf("jobs:\n  a:\n    runs-on: windows-latest\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual([]);
    expect(wf("jobs:\n  a:\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]); // fixture injects ubuntu-latest
    expect(wf("jobs:\n  a:\n    runs-on: [self-hosted, linux]\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
    // …but an explicit modelled `shell:` overrides the runner default.
    expect(
      wf("jobs:\n  a:\n    runs-on: windows-latest\n    steps:\n      - name: x\n        shell: bash\n        run: cd packages/p && pnpm test\n"),
    ).toEqual(["packages/p"]);
  });

  it("the LIVE repo survives every round-7 closure", () => {
    expect(auditPackageSuiteRunners().ungated).toEqual([]);
    expect(findWholesalePackageRuns().size).toBe(26);
    expect(rootSuiteIsEnforced()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Direction 3 — round-8 adversarial closures. This is where the review loop was
// closed: every finding from here on was a narrower spelling of a class already
// modelled, and the residual is documented in the module header rather than
// chased further.
// ---------------------------------------------------------------------------
describe("direction 3 — round-8 fail-open closures", () => {
  const wf = (body, opts = {}) => {
    const fx = pkgFixture({
      workflow: body,
      packages: { p: { scripts: { test: "vitest run" }, config: "export default { test: { include: ['src/**/*.test.ts'] } };", files: ["src/a.test.ts"] } },
      ...opts,
    });
    return [...findWholesalePackageRuns(fx.root, fx.workflowDir, fx.pkgDirs).keys()];
  };

  it("sees a narrowing pin flag however it is quoted, and covers -t / --config", () => {
    expect(invocationCannotProveExecution('vitest run a.test.ts "--exclude=a.test.ts"')).toBe(true);
    expect(invocationCannotProveExecution("vitest run a.test.ts '--passWithNoTests'")).toBe(true);
    expect(invocationCannotProveExecution("vitest run a.test.ts -t nope")).toBe(true);
    expect(invocationCannotProveExecution("vitest run a.test.ts --config other.ts")).toBe(true);
    expect(invocationCannotProveExecution("vitest run a.test.ts --no-coverage")).toBe(false);
  });

  it("treats yarn's --cwd as a directory selector", () => {
    expect(segmentTargetDir("yarn --cwd=../q test", "packages/p", new Map())).toBe("../q");
  });

  it("does NOT accept an EXPANSION in runs-on as a demonstrable Linux runner", () => {
    expect(jobRunsOnLinux(["jobs:", "  a:", "    runs-on: ${{ vars.R || 'ubuntu-latest' }}", "    steps:", "      - run: x"], 4)).toBe(false);
    expect(jobRunsOnLinux(["jobs:", "  a:", "    runs-on: ubuntu-latest", "    steps:", "      - run: x"], 4)).toBe(true);
    expect(
      wf("jobs:\n  a:\n    runs-on: ${{ vars.R || 'ubuntu-latest' }}\n    steps:\n      - run: cd packages/p && pnpm test\n"),
    ).toEqual([]);
  });

  it("reads a literal runs-on value label by label, never as one joined string", () => {
    const job = (...value) => ["jobs:", "  a:", ...value.map((v, i) => (i === 0 ? "    runs-on: " + v : v)), "    steps:", "      - run: x"];
    // A label that only CONTAINS the word is not a Linux label.
    expect(jobRunsOnLinux(job("windows-linux-tools"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("[self-hosted, windows, windows-linux-tools]"), 4)).toBe(false);
    expect(jobRunsOnLinux(job('["self-hosted", "windows-linux-tools"]'), 4)).toBe(false);
    expect(jobRunsOnLinux(job("", "      - self-hosted", "      - windows-linux-tools"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("", "      group: ci-pool", "      labels: windows-linux-tools"), 4)).toBe(false);
    // A group NAME is not a label either.
    expect(jobRunsOnLinux(job("", "      group: linux-pool", "      labels: windows-8core"), 4)).toBe(false);
    // The real Linux spellings keep their reading in every literal form.
    expect(jobRunsOnLinux(job("ubuntu-latest"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("ubuntu-24.04"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("'ubuntu-latest'"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("[self-hosted, linux, x64, cinatra-ci]"), 4)).toBe(true);
    expect(jobRunsOnLinux(job('["self-hosted","linux","x64","cinatra-ci"]'), 4)).toBe(true);
    expect(jobRunsOnLinux(job("[self-hosted, windows, linux-arm64]"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("", "      - self-hosted", "      - linux"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("", "      group: ci-pool", "      labels: ubuntu-latest"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("", "      group: ci-pool", "      labels: [self-hosted, linux]"), 4)).toBe(true);
    // Other labels without Linux stay refused.
    expect(jobRunsOnLinux(job("windows-latest"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("macos-latest"), 4)).toBe(false);
    // The expression forms the repository's workflows use keep their reading.
    expect(
      jobRunsOnLinux(
        job("${{ inputs.cohort == 'large' && fromJSON('{\"group\":\"ci-build-trial-3316\",\"labels\":\"ci-build-trial-3316-8core\"}') || 'ubuntu-24.04' }}"),
        4,
      ),
    ).toBe(false);
    expect(
      jobRunsOnLinux(
        job("${{ (github.event_name != 'pull_request') && fromJSON(vars.CI_RUNNER_DEV_SMOKE || '\"ubuntu-latest\"') || 'ubuntu-latest' }}"),
        4,
      ),
    ).toBe(false);
  });

  it("READS the variable-driven fromJSON runs-on form by the expression's DEFAULT literal", () => {
    const job = (value) => ["jobs:", "  a:", "    runs-on: " + value, "    steps:", "      - run: x"];
    // The plain scalar is the reference classification every other spelling of
    // the same runner has to match.
    expect(jobRunsOnLinux(job("ubuntu-latest"), 4)).toBe(true);
    // `runs-on: ${{ fromJSON(vars.CI_RUNNER_<CLASS> || '"ubuntu-latest"') }}` routes the
    // job through a repository variable, and the literal CI falls back to when
    // that variable is unset is written right there in the expression. A quoted
    // label default names the runner exactly as the scalar it stands for.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '\"ubuntu-latest\"') }}"), 4)).toBe(true);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_GATE || '\"ubuntu-24.04\"') }}"), 4)).toBe(true);
    // A JSON label ARRAY default is read the same way — the labels are joined
    // and classified exactly as a `runs-on:` list of the same labels would be.
    expect(
      jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_HEAVY || '[\"self-hosted\",\"linux\",\"x64\",\"cinatra-ci\"]') }}"), 4),
    ).toBe(true);
    // …and the default still has to NAME linux/ubuntu. A self-hosted array that
    // does not is refused, because nothing there says which shell CI gets.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_E2E || '\"windows-latest\"') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_E2E || '[\"self-hosted\",\"windows\"]') }}"), 4)).toBe(false);
    // No readable default literal ⇒ the value stays an unreadable expansion.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL) }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ inputs.runner }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '{not json') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '\"ubuntu-latest\"') }} ${{ steps.x.outputs.y }}"), 4)).toBe(false);
    // Only the DOCUMENTED routing variables are read. Any other `vars.` name is
    // outside the contract this parser is allowed to assume, so it stays refused.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.MY_RUNNER || '\"ubuntu-latest\"') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_BUILD_RUNNER || '\"ubuntu-latest\"') }}"), 4)).toBe(false);
    // …and only a literal that actually NAMES labels is read as one.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '[]') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '[\"ubuntu-latest\",3]') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '{\"labels\":[\"ubuntu-latest\"]}') }}"), 4)).toBe(false);
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '7') }}"), 4)).toBe(false);
    // A label is read LABEL BY LABEL, never as one joined string: a label only
    // names Linux when it IS `linux`/`ubuntu` or is a variant spelled off one of
    // them. A vendor label that merely CONTAINS the word proves nothing about
    // the shell, so it is refused rather than credited.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '\"windows-linux-tools\"') }}"), 4)).toBe(false);
    expect(
      jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_E2E || '[\"self-hosted\",\"windows-linux-tools\",\"x64\"]') }}"), 4),
    ).toBe(false);
    // …while the real spellings of a Linux label all still read as Linux.
    expect(jobRunsOnLinux(job("${{ fromJSON(vars.CI_RUNNER_POOL || '[\"self-hosted\",\"linux-arm64\"]') }}"), 4)).toBe(true);
    // The JOB is recognised, so the wholesale package run inside it is enforcing
    // — the same verdict the plain `ubuntu-latest` scalar earns. Both default
    // shapes are asserted end to end, not just at the classifier.
    expect(
      wf("jobs:\n  a:\n    runs-on: ${{ fromJSON(vars.CI_RUNNER_POOL || '\"ubuntu-latest\"') }}\n    steps:\n      - run: cd packages/p && pnpm test\n"),
    ).toEqual(["packages/p"]);
    expect(
      wf("jobs:\n  a:\n    runs-on: ${{ fromJSON(vars.CI_RUNNER_HEAVY || '[\"self-hosted\",\"linux\",\"x64\",\"cinatra-ci\"]') }}\n    steps:\n      - run: cd packages/p && pnpm test\n"),
    ).toEqual(["packages/p"]);
    expect(wf("jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
    // The routing DEFAULT is the repository's declared floor, not proof of what a
    // SET variable resolves to — a fact no text parser can read. Held narrow (the
    // documented variables and label shapes only) and recorded here on purpose.
  });

  it("reads a QUOTED `run:` key", () => {
    const blocks = extractRunBlocks("jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - \"run\": pnpm exec vitest run\n");
    expect(blocks.length).toBe(1);
    expect(wf("jobs:\n  a:\n    steps:\n      - \"run\": cd packages/p && pnpm test\n")).toEqual(["packages/p"]);
  });

  it("REFUSES a re-basing key in the ROOT config too, and a `dir` SHORTHAND in the test block", () => {
    expect(() => parseRootVitestTestGlobs(".", "export default { root: 'src', test: { include: ['a/*.test.ts'], exclude: ['x'] } };")).toThrow(/re-bases/);
    expect(testBlockHasShorthand("export default { test: { dir, include: ['a'] } };", "dir")).toBe(true);
    // …but a local `root` used as a FUNCTION ARGUMENT is not a config key —
    // every package config that aliases paths writes `path.join(root, "…")`.
    expect(testBlockHasShorthand("const x = path.join(root, 'a'); export default { test: { include: ['a'] } };", "dir")).toBe(false);
    expect(parseVitestTestGlobs("/nonexistent/vitest.config.ts", "const p = path.join(\n  root,\n  'x',\n);\nexport default { test: { include: ['a/*.test.ts'] } };").include).toEqual(["a/*.test.ts"]);
  });

  it("the LIVE repo survives every round-8 closure — the final state", () => {
    const v = auditPackageSuiteRunners();
    expect(v.ungated).toEqual([]);
    expect(v.staleExceptions).toEqual([]);
    expect(v.redundantExceptions).toEqual([]);
    expect(findWholesalePackageRuns().size).toBe(26);
    expect(rootSuiteIsEnforced()).toBe(true);
    expect(findUngatedAuditTests(REPO_ROOT)).toEqual([]);
    expect(findMissingPinnedTests()).toEqual([]);
  });
});


// ---------------------------------------------------------------------------
// DIRECTION 4 — root integration tiers (cinatra#2936).
//
// The failure this direction exists to prevent is a FALSE POSITIVE: crediting a
// tier as run when nothing runs it. So most cases below assert a REFUSAL, and
// the adversarial bar is the one directions 2 and 3 set — every way a workflow
// line or a package script can LOOK like a tier runner without being one.
// ---------------------------------------------------------------------------

/** A fixture repository root: root package.json scripts, tier configs, workflows. */
function tierFixture({ workflow = "", scripts = {}, configs = [], exceptions, trigger = "on: [pull_request, push]\n" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-tier-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, "vitest", "integration"), { recursive: true });
  const withRunner = workflow.includes("runs-on:")
    ? workflow
    : workflow.replace(/\n(\s*)steps:/g, "\n$1runs-on: ubuntu-latest\n$1steps:");
  writeFileSync(join(root, ".github", "workflows", "build-image.yml"), trigger + withRunner);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", scripts }));
  for (const c of configs) writeFileSync(join(root, c), "export default {};\n");
  if (exceptions !== undefined) {
    mkdirSync(join(root, "scripts", "audit"), { recursive: true });
    writeFileSync(join(root, ROOT_TIER_EXCEPTIONS_FILE), JSON.stringify({ exceptions }));
  }
  return { root, workflowDir: join(root, ".github", "workflows") };
}

/** One tier, one script, one workflow body — the shape most cases only vary in. */
function enforced(workflowBody, { script = "test:x", body = "vitest run --config vitest/integration/1.config.ts" } = {}) {
  const fx = tierFixture({
    workflow: workflowBody,
    scripts: { [script]: body },
    configs: ["vitest/integration/1.config.ts"],
  });
  return rootTierIsEnforced("vitest/integration/1.config.ts", { repoRoot: fx.root, workflowDir: fx.workflowDir });
}

const STEP = (run) => `jobs:\n  j:\n    steps:\n      - run: ${run}\n`;

describe("direction 4 — the tier config vocabulary", () => {
  it("recognises the root tier naming convention and nothing else", () => {
    for (const ok of ["vitest/integration/2882.config.ts", "vitest/integration/2936.config.ts", "vitest/integration/a.b-c.config.ts"]) {
      expect(ROOT_TIER_CONFIG_RE.test(ok), ok).toBe(true);
    }
    for (const no of ["vitest.config.ts", "vitest.integration.config.ts", "packages/x/vitest/integration/1.config.ts", "vitest/integration/1.config.mts"]) {
      expect(ROOT_TIER_CONFIG_RE.test(no), no).toBe(false);
    }
  });

  it("names a config only when the ARGV carries it", () => {
    expect(argvNamesConfig(["--config", "a.ts"], "a.ts")).toBe(true);
    expect(argvNamesConfig(["--config=a.ts"], "a.ts")).toBe(true);
    expect(argvNamesConfig(["-c", "a.ts"], "a.ts")).toBe(true);
    expect(argvNamesConfig(['--config', '"a.ts"'], "a.ts")).toBe(true);
    expect(argvNamesConfig(["--config", "b.ts"], "a.ts")).toBe(false);
    expect(argvNamesConfig([], "a.ts")).toBe(false);
    expect(argvNamesConfig(["a.ts"], "a.ts")).toBe(false);
    expect(argvNamesConfig(["--project", "a.ts"], "a.ts")).toBe(false);
  });

  it("reads --config in every spelling, and reads nothing else", () => {
    expect(vitestConfigTokens("vitest run --config a.ts")).toEqual(["a.ts"]);
    expect(vitestConfigTokens("vitest run --config=a.ts")).toEqual(["a.ts"]);
    expect(vitestConfigTokens("vitest run -c a.ts")).toEqual(["a.ts"]);
    expect(vitestConfigTokens("vitest run -c=a.ts")).toEqual(["a.ts"]);
    expect(vitestConfigTokens('vitest run --config "a.ts"')).toEqual(["a.ts"]);
    expect(vitestConfigTokens("vitest run --project a.ts")).toEqual([]);
    expect(vitestConfigTokens("vitest run a.ts")).toEqual([]);
  });

  it("lists the tier configs that exist on disk", () => {
    const fx = tierFixture({ configs: ["vitest/integration/1.config.ts", "vitest/integration/2.config.ts"] });
    writeFileSync(join(fx.root, "vitest.config.ts"), "export default {};\n");
    expect(rootTierConfigs(fx.root)).toEqual(["vitest/integration/1.config.ts", "vitest/integration/2.config.ts"]);
    expect(rootPackageScripts(fx.root)).toEqual({});
  });
});

describe("direction 4 — a package script body that can carry a failure", () => {
  it("accepts an unconditional && chain", () => {
    expect(scriptChainSegments("a && b && c")).toEqual(["a", "b", "c"]);
    expect(scriptChainSegments("vitest run")).toEqual(["vitest run"]);
  });

  it("refuses every separator and construct that masks a status", () => {
    for (const cmd of [
      "vitest run; echo done",
      "vitest run || true",
      "vitest run | tee out",
      "vitest run & wait",
      "(vitest run)",
      "vitest run > out",
      "cd packages/x && vitest run",
      "exit 0 && vitest run",
      "set +e && vitest run",
      "vitest run $EXTRA",
    ]) {
      expect(scriptChainSegments(cmd), cmd).toBeNull();
    }
    expect(scriptChainSegments(42)).toBeNull();
  });
});

describe("direction 4 — which scripts reach a tier", () => {
  const CONFIG = "vitest/integration/1.config.ts";
  const reach = (scripts) => {
    const fx = tierFixture({ scripts, configs: [CONFIG] });
    return [...scriptsReachingTier(fx.root, CONFIG)].sort();
  };

  it("credits the script whose body is a wholesale run of that config", () => {
    expect(reach({ "test:x": `vitest run --config ${CONFIG} --no-coverage` })).toEqual(["test:x"]);
  });

  it("credits an AGGREGATE script that invokes it, transitively", () => {
    expect(
      reach({ "test:x": `vitest run --config ${CONFIG}`, "test:all": "pnpm test:x", "test:everything": "pnpm test:all" }),
    ).toEqual(["test:all", "test:everything", "test:x"]);
  });

  it("refuses a script narrowed by a positional, pointed elsewhere, or neutralised", () => {
    expect(reach({ "test:x": `vitest run --config ${CONFIG} src/a.test.ts` })).toEqual([]);
    expect(reach({ "test:x": "vitest run --config vitest.config.ts" })).toEqual([]);
    expect(reach({ "test:x": "true" })).toEqual([]);
    expect(reach({ "test:x": `vitest run --config ${CONFIG}; echo done` })).toEqual([]);
  });

  it("refuses a DECOY: the tier config beside an invocation that never receives it", () => {
    // The config token is in the script, and the script really does run vitest
    // wholesale — but on the DEFAULT config, which for a repository-root run is
    // the root unit tier and not this tier at all.
    expect(reach({ "test:x": `echo --config ${CONFIG} && vitest run` })).toEqual([]);
    expect(reach({ "test:x": `X=--config vitest run` })).toEqual([]);
    expect(reach({ "test:x": "vitest run" })).toEqual([]);
  });

  it("refuses an aggregate whose chain cannot carry the tier's failure", () => {
    const scripts = { "test:x": `vitest run --config ${CONFIG}`, "test:all": "pnpm test:x || true" };
    expect(reach(scripts)).toEqual(["test:x"]);
  });
});

describe("direction 4 — what a workflow has to say to be credited", () => {
  it("credits a bare `pnpm <script>` step at the repository root", () => {
    expect(enforced(STEP("pnpm test:x"))).toBe(true);
    expect(enforced(STEP("pnpm run test:x"))).toBe(true);
    expect(enforced(STEP("nice -n 10 pnpm test:x"))).toBe(true);
  });

  it("credits a direct wholesale `vitest run --config <tier>`", () => {
    expect(enforced(STEP("pnpm exec vitest run --config vitest/integration/1.config.ts --no-coverage"))).toBe(true);
  });

  it("refuses a direct run that names a DIFFERENT config, or names none", () => {
    expect(enforced(STEP("pnpm exec vitest run --config vitest.config.ts"))).toBe(false);
    expect(enforced(STEP("pnpm exec vitest run"))).toBe(false);
  });

  it("refuses a direct DECOY: the config named beside the run, not passed to it", () => {
    expect(enforced(STEP("X=--config=vitest/integration/1.config.ts pnpm exec vitest run"))).toBe(false);
  });

  it("refuses a narrowed direct run", () => {
    expect(enforced(STEP("pnpm exec vitest run --config vitest/integration/1.config.ts src/a.test.ts"))).toBe(false);
  });

  it("refuses a forwarded argument on the script call — a flag it cannot tell from a filter", () => {
    expect(enforced(STEP("pnpm test:x --maxWorkers=2"))).toBe(false);
    expect(enforced(STEP("pnpm test:x -- src/a.test.ts"))).toBe(false);
  });

  it("refuses a step that cannot turn the check red", () => {
    expect(enforced("jobs:\n  j:\n    steps:\n      - run: pnpm test:x\n        continue-on-error: true\n")).toBe(false);
    expect(enforced("jobs:\n  j:\n    if: false\n    steps:\n      - run: pnpm test:x\n")).toBe(false);
    expect(enforced(STEP("pnpm test:x || true"))).toBe(false);
    expect(enforced(STEP("pnpm test:x | tee out"))).toBe(false);
  });

  it("refuses a workflow that never fires on a change", () => {
    const fx = tierFixture({
      workflow: STEP("pnpm test:x"),
      trigger: "on: workflow_dispatch\n",
      scripts: { "test:x": "vitest run --config vitest/integration/1.config.ts" },
      configs: ["vitest/integration/1.config.ts"],
    });
    expect(rootTierIsEnforced("vitest/integration/1.config.ts", { repoRoot: fx.root, workflowDir: fx.workflowDir })).toBe(false);
  });

  it("refuses a run that happens somewhere other than the repository root", () => {
    expect(enforced("jobs:\n  j:\n    steps:\n      - run: pnpm test:x\n        working-directory: packages/x\n")).toBe(false);
    expect(enforced(STEP("cd packages/x && pnpm test:x"))).toBe(false);
  });

  it("credits the tier through an aggregate script named in the workflow", () => {
    const fx = tierFixture({
      workflow: STEP("pnpm test:all"),
      scripts: { "test:x": "vitest run --config vitest/integration/1.config.ts", "test:all": "pnpm test:x" },
      configs: ["vitest/integration/1.config.ts"],
    });
    expect(rootTierIsEnforced("vitest/integration/1.config.ts", { repoRoot: fx.root, workflowDir: fx.workflowDir })).toBe(true);
  });
});

describe("direction 4 — the ledger", () => {
  const ok = {
    config: "vitest/integration/1.config.ts",
    slice: "https://github.com/cinatra-ai/cinatra/issues/1",
    reason: "no workflow runs this tier and wiring it belongs to its own slice",
  };
  const ledger = (entries) => JSON.stringify({ exceptions: entries });

  it("accepts a well-formed ledger", () => {
    expect(readRootTierExceptions(".", ledger([ok]))).toEqual([ok]);
    expect(readRootTierExceptions(".", ledger([]))).toEqual([]);
  });

  it("throws on a malformed ledger rather than degrading in either direction", () => {
    expect(() => readRootTierExceptions(".", "{oops")).toThrow(/not valid JSON/);
    expect(() => readRootTierExceptions(".", "{}")).toThrow(/exceptions/);
    expect(() => readRootTierExceptions(".", ledger(["x"]))).toThrow(/expected an object/);
    expect(() => readRootTierExceptions(".", ledger([{ ...ok, config: "vitest.config.ts" }]))).toThrow(/config/);
    expect(() => readRootTierExceptions(".", ledger([ok, ok]))).toThrow(/duplicate/);
    expect(() => readRootTierExceptions(".", ledger([{ ...ok, slice: "cinatra#1" }]))).toThrow(/slice/);
    expect(() => readRootTierExceptions(".", ledger([{ ...ok, slice: "https://github.com/o/r/pull/1" }]))).toThrow(/slice/);
    expect(() => readRootTierExceptions(".", ledger([{ ...ok, reason: "later" }]))).toThrow(/reason/);
  });

  it("a missing ledger file reads as no exceptions", () => {
    const fx = tierFixture({});
    expect(readRootTierExceptions(fx.root)).toEqual([]);
  });
});

describe("direction 4 — the verdict", () => {
  const CONFIG = "vitest/integration/1.config.ts";
  const base = {
    scripts: { "test:x": `vitest run --config ${CONFIG}` },
    configs: [CONFIG],
  };
  const verdict = (fx) => auditRootIntegrationTiers(fx.root, fx.workflowDir);

  it("a wired tier is enforced and reported by the script that reaches it", () => {
    const v = verdict(tierFixture({ ...base, workflow: STEP("pnpm test:x") }));
    expect(v.ungated).toEqual([]);
    expect(v.enforced).toEqual([{ config: CONFIG, scripts: ["test:x"] }]);
  });

  it("an unwired tier with no ledger entry is a HARD failure that names it", () => {
    const v = verdict(tierFixture({ ...base, workflow: STEP("echo nothing") }));
    expect(v.ungated).toEqual([{ config: CONFIG, scripts: ["test:x"] }]);
    expect(v.exempt).toEqual([]);
  });

  it("a tier no script reaches at all is still governed", () => {
    const v = verdict(tierFixture({ workflow: STEP("echo nothing"), scripts: {}, configs: [CONFIG] }));
    expect(v.ungated).toEqual([{ config: CONFIG, scripts: [] }]);
  });

  it("a ledger entry moves an unwired tier from ungated to exempt", () => {
    const entry = { config: CONFIG, slice: "https://github.com/cinatra-ai/cinatra/issues/1", reason: "its own slice owns the wiring of this tier" };
    const v = verdict(tierFixture({ ...base, workflow: STEP("echo nothing"), exceptions: [entry] }));
    expect(v.ungated).toEqual([]);
    expect(v.exempt).toEqual([entry]);
  });

  it("a ledger entry for a tier that IS run, or for a config that is gone, is itself a failure", () => {
    const redundant = { config: CONFIG, slice: "https://github.com/cinatra-ai/cinatra/issues/1", reason: "claims a gap that CI does not have any more" };
    const wired = verdict(tierFixture({ ...base, workflow: STEP("pnpm test:x"), exceptions: [redundant] }));
    expect(wired.redundantExceptions).toEqual([redundant]);

    const stale = { config: "vitest/integration/9.config.ts", slice: "https://github.com/cinatra-ai/cinatra/issues/9", reason: "names a config file that no longer exists at all" };
    const gone = verdict(tierFixture({ ...base, workflow: STEP("pnpm test:x"), exceptions: [stale] }));
    expect(gone.staleExceptions).toEqual([stale]);
  });
});

describe("direction 4 — the LIVE repo", () => {
  it("every root integration tier is run by CI or recorded in the ledger", () => {
    const v = auditRootIntegrationTiers();
    expect(v.ungated).toEqual([]);
    expect(v.staleExceptions).toEqual([]);
    expect(v.redundantExceptions).toEqual([]);
    expect(v.tiers.length).toBeGreaterThan(0);
  });

  it("this plan's four proof tiers are wired (cinatra#2936)", () => {
    const enforcedConfigs = new Set(auditRootIntegrationTiers().enforced.map((e) => e.config));
    for (const config of [
      "vitest/integration/2928.config.ts",
      "vitest/integration/2932.config.ts",
      "vitest/integration/2935.config.ts",
      // W5b (cinatra#2933). It landed after the other three were wired, so it
      // spent the interval as a ledger row rather than as a step — which is the
      // two lawful states working, not an exception to them. Named here for the
      // same reason as its three siblings: this list is what makes a silent
      // un-wiring of THIS plan's proof cost a red.
      "vitest/integration/2933.config.ts",
      // The negative control: the one tier that was already wired. A green
      // above cannot mean "this direction credits everything".
      "vitest/integration/2882.config.ts",
    ]) {
      expect(enforcedConfigs.has(config), `${config} is run by no workflow`).toBe(true);
    }
  });

  it("…and none of the four is ALSO recorded as unwired (cinatra#2933)", () => {
    // THE OTHER HALF OF WIRING ONE. A tier has exactly two lawful states, so
    // wiring the W5b tier had to delete its ledger row in the same change; a row
    // that outlived its gap would describe a CI this repository is not running.
    // Said of these four BY NAME, so re-recording one of them reds a case whose
    // title says which tier, and the two halves of "wired" fail separately
    // rather than as one line number.
    //
    // READ OFF THE LEDGER FILE, NOT off `exempt`. A row for a tier a workflow
    // DOES run never reaches `exempt` at all — `auditRootIntegrationTiers`
    // classifies enforced first and only then looks the config up — it is
    // reported as `redundantExceptions`. Asserting the absence on `exempt`
    // would therefore be vacuous for exactly the mutation this arm exists to
    // catch, which is the false-green direction, so the ledger is read directly.
    const recorded = new Set(readRootTierExceptions().map((e) => e.config));
    for (const config of [
      "vitest/integration/2928.config.ts",
      "vitest/integration/2932.config.ts",
      "vitest/integration/2933.config.ts",
      "vitest/integration/2935.config.ts",
    ]) {
      expect(recorded.has(config), `${config} is wired AND recorded as unwired`).toBe(false);
    }
  });

  it("the LIVE ledger parses, and every entry names a config on disk that no workflow runs", () => {
    // The ledger FILE stays even when empty — an empty one is the healthy end
    // state, and the reader maps a missing file to [], so without this the whole
    // ledger could be deleted and every check here would pass vacuously.
    expect(
      existsSync(join(REPO_ROOT, ROOT_TIER_EXCEPTIONS_FILE)),
      "the root-tier ledger must remain a durable policy artifact even when empty",
    ).toBe(true);
    const entries = readRootTierExceptions();
    const onDisk = new Set(rootTierConfigs());
    for (const e of entries) {
      expect(onDisk.has(e.config), `${e.config} is not a root tier config on disk`).toBe(true);
      expect(rootTierIsEnforced(e.config), `${e.config} IS run — delete its ledger entry`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// DIRECTION 5 — plan (B) §6's own named gates (cinatra#2936).
//
// The failure this direction exists to prevent is the one that let the one-card
// gate sit unrun through five waves: a FALSE POSITIVE, crediting a gate as run
// when no step runs it. So most cases below assert a REFUSAL, at the adversarial
// bar directions 3 and 4 set.
// ---------------------------------------------------------------------------

const GATE = "scripts/audit/x-gate.mjs";

/** A fixture whose root carries an audit gate script, plus workflows/scripts. */
function gateFixture({ workflow = "", scripts = {}, trigger = "on: [pull_request, push]\n", gate = GATE } = {}) {
  const fx = tierFixture({ workflow, scripts, trigger });
  mkdirSync(join(fx.root, "scripts", "audit"), { recursive: true });
  writeFileSync(join(fx.root, gate), "// fixture gate\n");
  return fx;
}

/** Is the fixture gate credited by this workflow body? */
const gateRun = (workflowBody, scripts = {}) => {
  const fx = gateFixture({ workflow: workflowBody, scripts });
  return auditGateIsEnforced(GATE, { repoRoot: fx.root, workflowDir: fx.workflowDir });
};

describe("direction 5 — a BARE `node <path>` run", () => {
  it("reads the script a segment runs, in the spellings a step really uses", () => {
    expect(bareNodeScriptRun(`node ${GATE}`)).toBe(GATE);
    expect(bareNodeScriptRun(`node ./${GATE}`)).toBe(GATE);
    expect(bareNodeScriptRun(`  node ${GATE}  `)).toBe(GATE);
    expect(bareNodeScriptRun(`node "${GATE}"`)).toBe(GATE);
  });

  it("refuses a MODE flag — the weaker question is not the done-check", () => {
    // `--audit` asks "no NEW false claim" and `--complete` a different question
    // again. A step that ran only one of those would hold nothing, so the gate
    // must be run with no argument at all to be credited.
    expect(bareNodeScriptRun(`node ${GATE} --audit`)).toBeNull();
    expect(bareNodeScriptRun(`node ${GATE} --complete`)).toBeNull();
    expect(bareNodeScriptRun(`node ${GATE} extra`)).toBeNull();
  });

  it("refuses everything that is not one node process running that file", () => {
    for (const seg of [
      `node --test ${GATE}`, // a test-runner invocation, direction 2's business
      `node ${GATE} > out`, // the target is a file the shell writes
      `node ${GATE} | tee out`, // the exit status is tee's
      `pnpm gate:x`, // resolved through the script table, not here
      `nice -n 10 node ${GATE}`, // a wrapper this reader does not model
      `node --version`, // prints and exits 0
      `node`,
      `# node ${GATE}`,
      ``,
    ]) {
      expect(bareNodeScriptRun(seg), seg).toBeNull();
    }
  });

  it("reads a prefix off the head word alone, and an unprefixed command as unprefixed", () => {
    expect(segmentHasCommandPrefix(`node ${GATE}`)).toBe(false);
    expect(segmentHasCommandPrefix("pnpm gate:x")).toBe(false);
    expect(segmentHasCommandPrefix("")).toBe(false);
    expect(segmentHasCommandPrefix(`CI=1 node ${GATE}`)).toBe(true);
    expect(segmentHasCommandPrefix("cross-env X=1 pnpm gate:x")).toBe(true);
  });

  it("refuses an ENVIRONMENT PREFIX, because the prefix decides which node runs", () => {
    // THE FAIL-OPEN THIS SHAPE EXISTS TO CLOSE. A prefix can point `node` at a
    // different binary or start the real one already neutered, and neither is
    // distinguishable from a harmless `CI=1` without modelling the shell's own
    // lookup. So every prefix is refused, harmless ones included — the cost is a
    // step written bare, and the alternative is a gate credited for a process
    // that never read it.
    for (const seg of [
      `PATH=./fake-bin node ${GATE}`, // a `node` that can exit 0 having read nothing
      `NODE_OPTIONS=--require=./exit-zero.cjs node ${GATE}`, // the real node, short-circuited
      `NODE_PATH=./fake node ${GATE}`,
      `CI=1 node ${GATE}`, // harmless, and refused all the same
      `command node ${GATE}`,
      `eval node ${GATE}`,
      `nohup node ${GATE}`,
    ]) {
      expect(bareNodeScriptRun(seg), seg).toBeNull();
    }
  });

  it("counts RAW shell words, so an empty quoted argument is still an argument", () => {
    // `node <gate> ''` is three words and passes one. Dropping the empty token
    // before counting would read it as the bare two-word form.
    expect(bareNodeScriptRun(`node ${GATE} ''`)).toBeNull();
    expect(bareNodeScriptRun(`node ${GATE} ""`)).toBeNull();
    expect(bareNodeScriptRun(`node ''`)).toBeNull();
  });

  it("…and the same refusal holds through a workflow step and a root script", () => {
    // Not only the parser: the two doors a gate can actually be credited
    // through both close on it.
    expect(gateRun(STEP(`PATH=./fake-bin node ${GATE}`))).toBe(false);
    expect(gateRun(STEP("pnpm gate:x"), { "gate:x": `NODE_OPTIONS=--require=./x.cjs node ${GATE}` })).toBe(false);
  });

  it("refuses a prefix on the PACKAGE-SCRIPT door, where the two-word rule cannot reach", () => {
    // `invokesRootSuite` steps OVER an environment assignment, so without an
    // explicit refusal a fake `pnpm` — or a preload that exits 0 while starting
    // the real one — would be credited for a gate it never ran.
    const scripts = { "gate:x": `node ${GATE}` };
    expect(gateRun(STEP("pnpm gate:x"), scripts)).toBe(true); // the control
    expect(gateRun(STEP("PATH=./fake-bin pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("NODE_OPTIONS=--require=./exit-zero.cjs pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("env NODE_OPTIONS=--require=./exit-zero.cjs pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("command pnpm gate:x"), scripts)).toBe(false);
    // The ENVIRONMENT-ALTERING LAUNCHERS this file already steps over. Each one
    // can put a preload in front of the package manager, or point it at a
    // different binary, and still look like a bare invocation.
    expect(gateRun(STEP("cross-env NODE_OPTIONS=--require=./exit-zero.cjs pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("dotenv -e .env -- pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("env pnpm gate:x"), scripts)).toBe(false);
    // …and the plain wrappers, refused with them rather than modelled.
    expect(gateRun(STEP("nice -n 10 pnpm gate:x"), scripts)).toBe(false);
    expect(gateRun(STEP("timeout 600 pnpm gate:x"), scripts)).toBe(false);
  });

  it("derives the wrapper list from this file's own launcher set, so it cannot fall behind it", () => {
    // The round that found `cross-env` missing found it because the list was
    // written out by hand. It is derived now: every launcher word this file
    // steps over, except the package managers that ARE the invocation.
    for (const w of ["env", "cross-env", "dotenv", "nice", "time", "timeout", "command", "exec"]) {
      expect(COMMAND_PREFIX_WORDS.has(w), `${w} must be refused as a prefix`).toBe(true);
    }
    for (const w of ["pnpm", "pnpx", "npm", "yarn", "corepack"]) {
      expect(COMMAND_PREFIX_WORDS.has(w), `${w} is the invocation, not a prefix`).toBe(false);
    }
  });

  it("…and the prefix cannot hide one aggregate script further up", () => {
    const inner = { "gate:x": `node ${GATE}` };
    expect(gateRun(STEP("pnpm gates"), { ...inner, gates: "pnpm gate:x" })).toBe(true); // the control
    expect(gateRun(STEP("pnpm gates"), { ...inner, gates: "PATH=./fake-bin pnpm gate:x" })).toBe(false);
    expect(gateRun(STEP("pnpm gates"), { ...inner, gates: `PATH=./fake-bin node ${GATE}` })).toBe(false);
    expect(gateRun(STEP("pnpm gates"), { ...inner, gates: "cross-env X=1 pnpm gate:x" })).toBe(false);
  });
});

describe("direction 5 — what a workflow has to say to run an audit gate", () => {
  it("credits a bare step at the repository root", () => {
    expect(gateRun(STEP(`node ${GATE}`))).toBe(true);
  });

  it("credits the gate through a root package script, and transitively", () => {
    expect(gateRun(STEP("pnpm gate:x"), { "gate:x": `node ${GATE}` })).toBe(true);
    expect(gateRun(STEP("pnpm run gate:x"), { "gate:x": `node ${GATE}` })).toBe(true);
    expect(gateRun(STEP("pnpm gates"), { "gate:x": `node ${GATE}`, gates: "pnpm gate:x" })).toBe(true);
  });

  it("refuses a script whose chain cannot carry the gate's failure", () => {
    for (const body of [`node ${GATE} || true`, `node ${GATE}; echo done`, `node ${GATE} & wait`, "true"]) {
      expect(gateRun(STEP("pnpm gate:x"), { "gate:x": body }), body).toBe(false);
    }
  });

  it("refuses a forwarded argument on the script call", () => {
    // `pnpm gate:x --audit` reaches the gate in a mode this direction does not
    // credit, and the walk cannot tell a mode flag from a harmless one.
    expect(gateRun(STEP("pnpm gate:x --audit"), { "gate:x": `node ${GATE}` })).toBe(false);
  });

  it("refuses a step that cannot turn the check RED", () => {
    expect(gateRun(`jobs:\n  j:\n    steps:\n      - run: node ${GATE}\n        continue-on-error: true\n`)).toBe(false);
    expect(gateRun(`jobs:\n  j:\n    if: false\n    steps:\n      - run: node ${GATE}\n`)).toBe(false);
    expect(gateRun(STEP(`node ${GATE} || true`))).toBe(false);
    expect(gateRun(STEP(`node ${GATE} | tee out`))).toBe(false);
  });

  it("refuses a step whose SHELL is not known to carry a failure", () => {
    // THE MUTATION cinatra#3021 CALLED LOAD-BEARING, held here. A `runs-on:` that is an
    // expression can resolve to anything, so an omitted `shell:` cannot be read
    // as `bash -e` and the step is refused; the explicit line is what makes it
    // countable.
    const expr = (extra) =>
      `jobs:\n  j:\n    runs-on: \${{ vars.CI_BUILD_RUNNER || 'ubuntu-latest' }}\n    steps:\n      - run: node ${GATE}\n${extra}`;
    expect(gateRun(expr(""))).toBe(false);
    expect(gateRun(expr("        shell: bash\n"))).toBe(true);
  });

  it("refuses a run that happens somewhere other than the repository root", () => {
    expect(gateRun(`jobs:\n  j:\n    steps:\n      - run: node ${GATE}\n        working-directory: packages/x\n`)).toBe(false);
    expect(gateRun(STEP(`cd packages/x && node ${GATE}`))).toBe(false);
  });

  it("refuses a workflow that never fires on a change", () => {
    const fx = gateFixture({ workflow: STEP(`node ${GATE}`), trigger: "on: workflow_dispatch\n" });
    expect(auditGateIsEnforced(GATE, { repoRoot: fx.root, workflowDir: fx.workflowDir })).toBe(false);
  });

  it("refuses a step that runs a DIFFERENT gate", () => {
    expect(gateRun(STEP("node scripts/audit/other-gate.mjs"))).toBe(false);
  });
});

describe("direction 5 — the shared aggregate walk keeps direction 4's behaviour", () => {
  it("credits direction 4's aggregate chain exactly as before the refusal hook", () => {
    // The hook defaults to refusing nothing, so direction 4 reads the same
    // scripts the same way. Asserted here because the walk is now shared.
    const CONFIG = "vitest/integration/1.config.ts";
    const fx = tierFixture({
      workflow: STEP("pnpm test:all"),
      scripts: { "test:x": `vitest run --config ${CONFIG}`, "test:all": "PATH=./fake-bin pnpm test:x" },
      configs: [CONFIG],
    });
    expect([...scriptsReachingTier(fx.root, CONFIG)].sort()).toEqual(["test:all", "test:x"]);
  });
});

describe("direction 5 — the verdict", () => {
  const oneCard = { clause: "the one-card gate", artifact: GATE, kind: "audit-gate" };

  it("splits the clause's gates into run and not-run", () => {
    const fx = gateFixture({ workflow: STEP(`node ${GATE}`) });
    const v = auditSection6Gates(fx.root, fx.workflowDir, { gates: [oneCard] });
    expect(v.unwired).toEqual([]);
    expect(v.enforced.map((g) => g.clause)).toEqual(["the one-card gate"]);

    const bare = tierFixture({ workflow: STEP(`node ${GATE}`) });
    const gone = auditSection6Gates(bare.root, bare.workflowDir, { gates: [oneCard] });
    expect(gone.enforced).toEqual([]);
    expect(gone.unwired[0].why).toMatch(/not on disk/);
  });

  it("reports a gate no step runs, and names the clause it belongs to", () => {
    const fx = gateFixture({ workflow: STEP("pnpm lint") });
    const v = auditSection6Gates(fx.root, fx.workflowDir, { gates: [oneCard] });
    expect(v.enforced).toEqual([]);
    expect(v.unwired).toHaveLength(1);
    expect(v.unwired[0].clause).toBe("the one-card gate");
    expect(v.unwired[0].artifact).toBe(GATE);
  });

  it("refuses a kind it does not model rather than passing it", () => {
    const fx = gateFixture({ workflow: STEP(`node ${GATE}`) });
    expect(() =>
      auditSection6Gates(fx.root, fx.workflowDir, { gates: [{ ...oneCard, kind: "vibes" }] }),
    ).toThrow(/unknown kind/);
  });
});

describe("direction 5 — the LIVE repo", () => {
  it("governs exactly the three gates the plan's Conformance clause names", () => {
    // The clause is: "The lifecycle-screens epic's own gates — the one-card
    // gate, the host-parity ratchet, the held-turn card contract — stay green
    // through every wave." Three, written out, so a silent fourth cannot be
    // slipped in and the three cannot be quietly reduced to two.
    expect(SECTION_6_GATES.map((g) => g.clause)).toEqual([
      "the one-card gate",
      "the host-parity ratchet",
      "the held-turn card contract",
    ]);
    for (const g of SECTION_6_GATES) {
      expect(existsSync(join(REPO_ROOT, g.artifact)), `${g.artifact} is not on disk`).toBe(true);
    }
  });

  it("every gate the clause names is executed by a CI runner", () => {
    expect(auditSection6Gates().unwired).toEqual([]);
  });

  it("the ONE-CARD GATE is run by a workflow step (cinatra#3014 made it green; this keeps it watched)", () => {
    // NAMED, so deleting its step reds a case whose title says which gate went
    // dark — the same reason direction 4 names this plan's four tiers one by
    // one rather than asserting a count.
    expect(auditGateIsEnforced("scripts/audit/chat-hitl-one-card-gate.mjs")).toBe(true);
  });

  it("…and a gate no step runs is NOT credited, so the green above is not vacuous", () => {
    expect(auditGateIsEnforced("scripts/audit/__no-such-gate__.mjs")).toBe(false);
  });
});

// cinatra#3832: the two exception files are compared with their copies on the
// base branch, so a pull request cannot excuse its own unrun suite or tier.
describe("ci-pinned-tests-exist — exception files compared with the base", () => {
  const fixtures = [];
  afterEach(() => {
    while (fixtures.length) fixtures.pop().cleanup();
  });
  const issue = "https://github.com/cinatra-ai/cinatra/issues/1";
  const pkgItem = (file) => ({ file, kind: "quarantine", issue, reason: "a written reason of twenty chars" });
  const tierItem = (config) => ({ config, slice: issue, reason: "a written reason of twenty chars" });
  const ledgers = (pkgFiles, tierConfigs) => ({
    [PACKAGE_EXCEPTIONS_FILE]: { exceptions: pkgFiles.map(pkgItem) },
    [ROOT_TIER_EXCEPTIONS_FILE]: { exceptions: tierConfigs.map(tierItem) },
  });
  function repo(base, head) {
    const f = makeFloorRepo({ base: ledgers(...base), head: ledgers(...head) });
    fixtures.push(f);
    return f.root;
  }
  const byFile = (results) => Object.fromEntries(results.map((r) => [r.lines[0].includes(ROOT_TIER_EXCEPTIONS_FILE) ? "tier" : "pkg", r]));

  it("a raised floor (a new item in either file) FAILS against the base", () => {
    const root = repo(
      [["packages/a/src/x.test.ts"], ["vitest/integration/1.config.ts"]],
      [["packages/a/src/x.test.ts", "packages/a/src/y.test.ts"], ["vitest/integration/1.config.ts", "vitest/integration/2.config.ts"]],
    );
    const r = byFile(checkLedgersAgainstBase({ repoRoot: root, env: PULL_REQUEST_RUN }));
    expect(r.pkg.ok).toBe(false);
    expect(r.pkg.growth).toEqual(["packages/a/src/y.test.ts"]);
    expect(r.tier.ok).toBe(false);
    expect(r.tier.growth).toEqual(["vitest/integration/2.config.ts"]);
  });

  it("a lowered floor (a retired item) PASSES", () => {
    const root = repo(
      [["packages/a/src/x.test.ts"], ["vitest/integration/1.config.ts"]],
      [[], []],
    );
    const results = checkLedgersAgainstBase({ repoRoot: root, env: PULL_REQUEST_RUN });
    expect(results).toHaveLength(2);
    for (const r of results) expect(r).toMatchObject({ ok: true, status: "held" });
  });

  it("a base that cannot be read on a pull request's run FAILS with its reason", () => {
    const root = repo([[], []], [[], []]);
    for (const r of checkLedgersAgainstBase({ repoRoot: root, env: UNREADABLE_BASE_RUN })) {
      expect(r.ok).toBe(false);
      expect(r.lines[0]).toMatch(/did not resolve/);
    }
  });

  it("no pull request PASSES with its line", () => {
    const root = repo([[], []], [["packages/a/src/x.test.ts"], []]);
    for (const r of checkLedgersAgainstBase({ repoRoot: root, env: NO_PULL_REQUEST_RUN })) {
      expect(r).toMatchObject({ ok: true, status: "no-base" });
      expect(r.lines[0]).toContain(LEDGER_BASE_VAR);
    }
  });

  it("a malformed exception file in the checkout FAILS the guard with its reason", () => {
    const f = makeFloorRepo({
      base: ledgers([], []),
      head: { [PACKAGE_EXCEPTIONS_FILE]: "{ not json" },
    });
    fixtures.push(f);
    const r = byFile(checkLedgersAgainstBase({ repoRoot: f.root, env: PULL_REQUEST_RUN }));
    expect(r.pkg.ok).toBe(false);
    expect(r.pkg.lines[0]).toMatch(/not valid JSON/);
  });

  it("the gate itself runs the guard: an unreadable base fails it with the reason", () => {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "audit", "ci-pinned-tests-exist.mjs")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...envWithoutBase(process.env), ...UNREADABLE_BASE_RUN },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/cannot be compared with the base: the base "origin\/no-such-base-3832" did not resolve/);
  });
});

// cinatra#5528: `pnpm -C <package> exec vitest run <files>` (a form the
// workflows use) runs in that package, so its pins resolve there, not root-wide.
describe("a pin under `pnpm -C <package>` resolves in that package (cinatra#5528)", () => {
  const fixture = (run) => {
    const root = mkdtempSync(join(tmpdir(), "pin-c-"));
    const workflowDir = join(root, ".github", "workflows");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(join(workflowDir, "w.yml"), `on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`);
    return { root, workflowDir };
  };
  const tracked = ["packages/q/src/live.test.ts", "packages/r/src/stale.test.ts"];

  it("reports a stale pin that only another package's file would satisfy", () => {
    const { root, workflowDir } = fixture("pnpm -C packages/q exec vitest run src/stale.test.ts src/live.test.ts --no-coverage");
    expect(findMissingPinnedTests(root, workflowDir, tracked, new Map()).map((m) => m.resolved)).toEqual(["packages/q/src/stale.test.ts"]);
  });

  it("credits only the package's own file as run", () => {
    const { root, workflowDir } = fixture("pnpm -C packages/q exec vitest run src/stale.test.ts src/live.test.ts --no-coverage");
    expect([...resolveWorkflowPins(root, workflowDir, tracked, new Map()).resolved]).toEqual(["packages/q/src/live.test.ts"]);
    expect([...resolveEnforcedPins(root, workflowDir, tracked, new Map()).resolved]).toEqual(["packages/q/src/live.test.ts"]);
  });
});
