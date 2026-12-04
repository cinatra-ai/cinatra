#!/usr/bin/env node
// Core's unit and integration suites with only the required extensions present
// (cinatra#5058).
//
// The jobs "Presence-degraded root unit suite", "Presence-degraded agents unit
// suite" and "Presence-degraded agents integration suite" (build-image.yml) each
// remove every extension outside `cinatra.extensions` and regenerate the maps.
// This script then runs one of core's suites there (`--suite`, default `root`;
// see SUITES), each with the exact command its required job runs, with the files
// of that suite's ONE list excluded:
//   root      `pnpm test:root` at the repository root ("Perpetual core invariants");
//   agents    `pnpm test` in packages/agents ("Typecheck and unit tests");
//   packages  `pnpm test` in each workspace package its list names, one after
//             the other, every package even after a red one, so one run prints
//             all failing files ("Workspace package unit suites");
//   agents-integration
//             `pnpm test:integration` in packages/agents with the arguments of
//             "Agents integration — gated set" (no coverage, no file
//             parallelism and that job's own known-red carve-out, SUITES.args),
//             against the database of its own job. Next stage: these
//             arguments are written in this script; that they stay equal to
//             the gated job's step is not checked yet.
//   root-integration
//             `pnpm <script>` at the repository root for each root integration
//             tier its list names (`test:<name>`, each a plain `vitest run
//             --config vitest/integration/<n>.config.ts`), one after the other,
//             against the database and Redis of its own job ("Presence-degraded
//             root integration suites").
//
// THE ROOT INTEGRATION LIST (required-only-root-integration-suite.list.json)
// is a group list like the packages list below, keyed by root package script
// instead of package folder: a tier joins by a list change, no file is added
// against the base to a tier the base lists, and no tier the base lists leaves.
//
// THE PACKAGES LIST (required-only-packages-suite.list.json) is DATA: it names
// the packages (`packages/<name>`, each with a plain `vitest run` test script; a bare
// `vitest` script runs as `vitest run`, the same suite without watch mode)
// and, per package, the files that cannot pass with only the required
// extensions present. A package joins the run by a list change only. It only
// shrinks the same way: no file is added against the base to a package the
// base lists, and no package the base lists leaves it. A package that fails
// with an empty list turns the run red and prints its failing files.
//
// EACH LIST (required-only-<suite>-suite.list.json, next to this file) holds the
// core test FILES of its suite that cannot pass while the optional extensions
// are absent, each with the issue that moves that proof into the extension. It
// names test files (repository-relative), never extensions. It only shrinks:
//   - a file added against the base branch fails (lib/floor-base-guard.mjs, base
//     from REQUIRED_ONLY_LIST_BASE, else the pull request's base branch);
//   - a listed file that is not on disk fails;
//   - a listed file that PASSES with only the required extensions fails: the
//     listed files run in a second pass, which may fail per file, and every
//     file that passes there must leave the list.
//
// A FULLY SKIPPED FILE DID NOT PASS (FULLY_SKIPPED_DID_NOT_PASS). The runner
// reads vitest's JSON report per file: `testResults[].status` ("passed" or
// "failed") and each test's `testResults[].assertionResults[].status`
// ("passed", "failed", "skipped", "pending", "todo"). A file passes only when
// its status is "passed" AND at least one of its tests has status "passed". A
// file in which no test ran (every test skipped, pending or todo, or its suite
// skipped; also a report row without tests) did not pass: in pass 1 it is
// reported like a failing file, and in pass 2 a listed file that did not pass
// stays listed. So a test that skips itself when an optional extension is
// absent can no longer pass there without proving anything. Limit, stated: a
// file that skips only SOME of its cases for lack of an extension still
// passes when one of its cases ran; it is not seen.
// THE RECORD TABLE (RECORDS in the code). Every test file of a suite has
// exactly one record, and each record requires one status per tree. A file
// "passed": a test passed and none failed; "failed": a test failed or the file
// did not load; "skipped": no test ran; in the full tree "ran": a test passed
// or failed (its result is not this proof's matter). Pass 3 (see A TEST THAT
// ASSERTS NOTHING) runs with --expect.requireAssertions: "asserts": no test
// failed (passed, or skipped); "asserts nothing": a test failed and every
// failed test failed with the no-assertion error alone. In the full tree a
// `noAssertions` row runs with the same option: "passed (asserts)": a test
// ran and none failed, so every test that ran asserted.
//
//   record                     required-only tree             full tree
//                              pass 1/2         pass 3
//   unlisted                   passed (pass 1)  asserts (1)    not proven here
//   `files` only               failed (pass 2)  not run        not proven here
//   `files` + `fullySkipped`   skipped (pass 2) not run        ran (full-tree proof)
//   `files` + `noAssertions`   passed (pass 2)  asserts        passed (asserts)
//                                               nothing        (full-tree proof)
//   `skippedInBothTrees`       skipped (pass 2) not run        skipped (full-tree proof)
//
//   (1) only for a subject file (its text holds `existsSync` and `extensions`
//   and imports no assert module) of a unit suite (root, agents, packages); an unlisted file without both
//   words is not run in pass 3. Its run may fail ONLY with the no-assertion
//   error: such a file is a finding (record it as `noAssertions`), a file
//   that fails there with any other error is a wrong status. A `files`-only
//   or `fullySkipped` row is not run in pass 3: it fails or is skipped in pass
//   2 already, so whether a test asserts is not its matter.
//
// Every other status is a failure that names the way out:
//   - unlisted and failed: fix it or list it with its issue; unlisted and
//     skipped: record it, needs an optional extension (`files` with the issue
//     and `fullySkipped`) or never runs in this job (`skippedInBothTrees`).
//   - `files` only and passed: remove the row; and skipped: name it in
//     `fullySkipped` too, or move it to `skippedInBothTrees`.
//   - `fullySkipped` and passed or failed in pass 2: remove it from
//     `fullySkipped`; and skipped in the full tree: SKIPPED_WITH_EXTENSIONS (it
//     belongs in `skippedInBothTrees`).
//   - `skippedInBothTrees` and ran, in either tree: it runs now / it runs
//     with the extensions present (RUNS_WITH_EXTENSIONS; it belongs in
//     `files` and `fullySkipped`).
//   - `noAssertions` and failed in pass 2: a test fails, not only asserts
//     nothing: remove it from `noAssertions` (it stays in `files`); and
//     skipped in pass 2: no test ran, it belongs in `fullySkipped`; and in
//     pass 3 anything but "asserts nothing" (passed, another failure, skipped,
//     not run): remove it from `noAssertions`; and in the full tree "asserts
//     nothing" there as well: the early return is no extension matter, make
//     the test assert; failed or skipped there: fix the test or record it as
//     the table says.
//   - unlisted subject file that asserts nothing in pass 3: make the test
//     assert, or add it to `files` with its issue and name it in
//     `noAssertions` (not `fullySkipped`: its tests ran; not
//     `skippedInBothTrees`: it runs in this job).
//   - Any listed file that pass 2 does not report: not in the suite.
//   - In the full tree, a file that failed without any test running did not
//     load: UNJUDGED, a failure, never a pass.
// A partly skipped file (one test ran) counts as run; stated limit.
//
// A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES (runError). Every nested
// vitest run of this script (pass 1, pass 2, pass 3, the full-tree proof) is read file
// by file only when the run itself is consistent with those files' results:
//   0. The run ended by itself: it started, it was not ended by a signal, and
//      it gave an exit status. Otherwise "the test run did not end by itself"
//      (the signal or the error that kept it from starting), and no file of
//      that run is judged, whatever its report says. (The script sets no
//      timeout on a run; one would end it by a signal, so rule 0 holds it too.)
//   1. Its JSON report exists and parses, and holds only the files the run was
//      asked for: in pass 2, pass 3 and the full-tree proof only the files it
//      names, in pass 1 none of the files it excludes. vitest takes a named path as a
//      substring filter, so a file whose path holds a named one could come in;
//      that fails the run as "the run reported a file it was not asked for". A
//      report row's absolute `name` is made repository-relative the way
//      reportRows does (against the real path of the repository root) and
//      compared with the file as the list writes it. A named file the report
//      does not hold is judged as before ("not run" in pass 2, "unjudged" in
//      the full tree). And the report's run-level fields
//      agree with its rows: `success` is true exactly when no row failed, and
//      `numFailedTestSuites` / `numFailedTests` are 0 when no row failed (a
//      row failed: `testResults[].status` "failed" or a test "failed"; its
//      error is `testResults[].message`). Vitest 4's JSON reporter writes no
//      list of unhandled errors: one shows only as a non-zero exit. Otherwise
//      "the test runner reported an error outside the files' results", and no
//      file of that run is judged.
//   2. A run whose files may only pass or be skipped must exit 0 with
//      `success` true; a non-zero exit with no failed file fails the run,
//      whatever the rows say (a failed file there is a wrong status itself).
//   3. A run that holds files expected to fail, or only required to have run,
//      may exit non-zero, but only when at least one of its files failed;
//      otherwise the exit is unexplained and the run fails.
// So each folder's rows run apart by the status the record table requires of
// them (runsByExpectation): pass 2 runs the `files`-only rows (failed) apart
// from the skipped rows and the `noAssertions` rows (both may only pass or be
// skipped), the full-tree proof runs the `skippedInBothTrees` and
// `noAssertions` rows (skipped; passed) apart from the `fullySkipped` rows
// (ran), and pass 3 runs by its own cell: the unlisted subject files
// ("asserts") apart from the `noAssertions` rows ("asserts nothing"). Both pass
// 3 runs are rule-3 runs: a no-assertion failure is a failed row (vitest
// reports it as a failed test, the report's `success` false and its failure
// counts above 0), so it explains a non-zero exit; in the "asserts" run it is
// then a finding, not a runner error, and any other failure a wrong status.
// An error of one run cannot be passed off as the expected failure of another
// file.
//
// Who proves the full-tree column: proveSkippedInFullTree(), called by a test
// of __tests__/required-only-root-suite.test.mjs that the root unit job
// ("Perpetual core invariants", `pnpm test:root`) runs on every pull request.
// Per suite folder it runs those rows (the skipped ones apart from the ones
// that must run, see A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES), with the suite's own
// command in its own folder, in that job's environment without the signal and
// without the variables vitest sets on its own workers; the worker cap
// (VITEST_MAX_WORKERS) is kept
// (no database, no registry, no live service, no browser flag; a suite whose
// config needs CINATRA_TEST_DB_URL gets the root suite's placeholder, see
// fullTreeEnv). Under the signal that test skips itself; pass 2 proves the
// required-only column there.
//
// The group lists. The packages list takes every record of the table, and
// both columns are proven for it: `files`, `fullySkipped` and `noAssertions`
// (a flat list of files, each in one package's `files`) as in a plain list, and `skippedInBothTrees` keyed by package as `packages` is
// (`{ "packages/<name>": { file: reason } }`); each package's rows run in
// that package's folder with its command, in pass 2 and in the full-tree
// proof. The root integration list takes `files` only: its tiers need a
// database the root unit job does not have, so neither skip record could be
// proven there in the full tree, and both are refused (next stage); a fully
// skipped tier file therefore has no record yet and fails pass 1 or pass 2.
// For the same reason `noAssertions` is refused by the root integration list
// and by the agents integration list (a full-tree run of their files without
// a database fails before any assertion, so "asserts" cannot be proven), and
// pass 3 runs only for the unit suites root, agents and packages (next stage
// for the integration suites).
//
//   A `skippedInBothTrees` row is `{ file: reason }`, the reason a short phrase
// ("needs WAYFLOW_HEALTH_URL"): an env flag or a live service no job of this
// suite sets, a manual proof, a `describe.skip`. It is not a border matter and
// takes no issue, and it is not counted with `files` (so not against the root
// list's ceiling).
//   Limit, stated: the claim is about THIS kind of job, not every job. A file
// that is skipped here but runs in another full-tree job that starts a
// service or sets a flag is still recorded here; two rows today:
// tests/e2e/steps/__tests__/browser-control-names.test.mjs (the step tests
// job sets E2E_STEPS_UNIT_BROWSER=1) and
// packages/agents/src/__tests__/agent-source-publish-claim-preflight.integration.test.ts
// (the gated agents integration job starts a disposable registry).
//   The two fields differ on purpose. `files` records a border debt: a proof
// that belongs in an extension, which must only shrink. `skippedInBothTrees`
// records a fact about where a test runs, proven in both trees on every run;
// so it is not compared with the base and may grow at any time (a new
// env-gated or manual test file is fine work). Each row still needs a reason
// phrase (not empty, not an issue), its file on disk and in the suite's
// folder, and the file not also in `files`.
//   The root integration list does not take `skippedInBothTrees` yet (next
// stage): besides its database, its tiers all run at the repository root, so
// a row would need to name its tier.
//   The change that brings in this rule may add to the lists the files it
// names, and only those, with proof. A list may carry `fullySkipped`: listed
// files that this rule reports as fully skipped. Against a base whose copy of
// this script does not hold the rule (the word FULLY_SKIPPED_DID_NOT_PASS),
// --check accepts a list only when every row new against that base is named
// in `fullySkipped` (newRows: a row of a plain list; in a group list, a file
// added to a member the base lists and every file of a member that exists only
// at head); any other new row fails as growth, and a member that left still
// fails. Pass 2 then proves the claim: a listed file named in `fullySkipped`
// that pass 2 does not report as fully skipped (a failing or passing file)
// fails the run. From the next change on every list's `files` only shrinks
// again (a member that joins may still bring its files, as before).
//
// A TEST THAT ASSERTS NOTHING DID NOT PASS (A_TEST_THAT_ASSERTS_NOTHING_DID_NOT_PASS,
// cinatra#5525). What it reads: the TEXT of each test file pass 1 ran. A file
// whose text holds the word `existsSync` and the word `extensions` (each as a
// whole word, anywhere in the file: a plain text test, no names are followed)
// is a subject file, unless it asserts by means vitest's assertion count does
// not see (assertsUncounted, read with the TypeScript parser, loaded on first
// use; when `typescript` cannot be loaded, pass 3 fails the run with that
// reason): (a) it imports Node's assert module (an import declaration that
// brings a value binding: default, namespace, or a named specifier that is not
// type-only; a bare `import "node:assert"` binds nothing; an `import x =
// require(...)` that is not type-only; a `require(...)` or `import(...)` call;
// each with a string literal or a template without substitutions equal to one
// of ASSERT_MODULES), or (b) it imports `expectTypeOf` or `assertType` from
// "vitest" as a value (a named specifier that is not type-only), or calls one
// as a property of a namespace import of "vitest"; a namespace or default
// import alone does not count. An import written over several lines counts;
// text in a string, template, comment or regular expression does not. Why:
// --expect.requireAssertions fails a test whose `assertionCalls` is 0
// (vitest 4.1.10, dist/chunks/test.DNmyFkvJ.js:4366), and only `expect`
// raises that count: node:assert does not, `assertType` is an empty function
// (dist/chunks/index.DdgEv5B1.js:8), and `expectTypeOf` (expect-type 1.3.0,
// dist/index.js:47) returns no-op checks; such a file would be called
// assertionless when it is not. What it does: pass 3 (unit suites only, see the group
// lists above) runs the subject files of pass 1 and, in shard 1, the
// `noAssertions` rows once more, with the suite's own command plus
// `--expect.requireAssertions` (vitest fails a test that ran no `expect`
// assertion). It reads vitest's JSON report:
// `testResults[].assertionResults[].failureMessages[]`, whose first line is
// exactly "Error: expected any number of assertion, but got none" for such a
// test, and judges each file by the pass 3 column of THE RECORD TABLE. So a
// test that returns early because an extension folder is absent
// (`if (!existsSync(<extension path>)) return;`) no longer passes there
// unseen. A `noAssertions` row without both words fails the run (pass 3 would
// not run it). A file skipped in both trees is never a subject (it is not in
// pass 1).
//   The records stay apart: `noAssertions` names files of `files` only (so
// never a `skippedInBothTrees` row, which may not stand in `files`), and never
// one in `fullySkipped` (no test ran there; here tests ran): --check refuses
// both. A subject file whose tests are all skipped in pass 3 is not a finding
// (pass 1 already reports a fully skipped file).
//   Growth: against a base whose copy of this script holds neither rule's
// word, every row new against the base needs `fullySkipped` or `noAssertions`
// (newRows); against a base that holds FULLY_SKIPPED_DID_NOT_PASS but not this
// rule's word, a row the shrink rule refuses is accepted only when
// `noAssertions` names it; against a base that holds both, `files` only
// shrinks. A group member that left always fails.
//   Stated limits: a test that asserts something (even something unrelated)
// before it returns early is not seen; a file that reaches an extension folder
// without the word `existsSync` is not a subject. Today 22 tracked test files
// hold `extensions` with `readdirSync` or `statSync` (none with `lstatSync` or
// `accessSync`) and not `existsSync`; those calls THROW on an absent folder, so
// the test fails loudly unless it catches the error, and one of the 22
// (llm-usage-ledger-chokepoint) asserts nothing in the full tree too, for an
// empty ledger: the subject words stay `existsSync` alone. A try/catch around
// such a call that returns early is not seen. A name built from pieces of
// these words is not seen. A subject file that asserts through node:assert is
// not judged by pass 3, so its run-time early returns are not seen (today 2
// tracked root-suite files, both node:test files:
// scripts/audit/__tests__/agent-extension-code-gate.test.mjs and
// route-graph-ratchet.test.mjs); the same holds for a subject file that
// imports vitest's type assertions (today none). A file that loads the assert
// module through a specifier built at run time, reaches the type assertions
// through vitest globals, a destructured `await import("vitest")` or an alias
// of the namespace, or asserts through another library, is still a subject.
//
// SHARDS. `--run --shard <i>/<n>` runs pass 1 as vitest's own `--shard=<i>/<n>`:
// every shard has the same command, config and list, so each test file of the
// suite runs in exactly one shard, and every shard leaves out the listed files
// and those skipped in both trees. Pass 2 (both kinds, each with its verdict) is
// not split: it runs whole in shard 1, because its verdict names a listed file
// that did not run and a split would call the other shard's files "not run";
// so a file of either kind is proven in shard 1, whichever shard pass 1 would
// have given it. The list check runs at the start of every shard (it is a read
// of the same files; both shards give the same verdict).
//
// THE SIGNAL. Every pass runs vitest with REQUIRED_ONLY_VAR set to "1"
// (suiteEnv). A test case that reads the whole extension tree and fails closed
// when an extension is missing (cinatra#5323) skips when requiredOnlyTree() is
// true. Only this runner sets it; the full-tree job runs `pnpm test:root`
// without it, so there those cases run and still fail on a missing extension.
//
// A SUITE THAT READS THE SIGNAL IS RECORDED AT RUN TIME (cinatra#5525). What it
// does: every pass also sets READERS_VAR to a report file of its own, and
// requiredOnlyTree(), the one reader of the signal, appends the test file that
// called it to that file: the file the test runner is running, read by
// runningTestFile() through vitest's documented `expect.getState().testPath`
// on the global expect vitest sets in each worker (read in vitest 4.1.10; no
// import, so the script still runs outside vitest, where it reads nothing), else
// "(unknown caller)". A reader passes nothing. After the passes, the recorded files are compared with
// `signalReaders` in required-only-signal-readers.list.json (suites that drop
// cases under the signal, each with the issue that removes the reading) and
// with its `machinery` (tests of the required-only machinery itself, which
// read the signal to do their work, each with a reason phrase, no issue: today
// this script's own test, whose full-tree proof skips itself under the
// signal): a recorded file that is in neither fails,
// "(unknown caller)" fails, and a listed file that ran in this run (it is in a
// pass's report) and was not recorded fails as stale. A tree without the list
// fails when a file read the signal (in this repository a test requires the
// list). No code is read.
//   A reader must go through requiredOnlyTree(). The test
// scripts/ci/__tests__/required-only-signal-readers.test.mjs checks that in
// CODE (unlistedSignalNameHolders, holdsSignalName: the TypeScript parser): no
// tracked test file holds a name of REQUIRED_ONLY_NAMES (the variable's name
// and the constant's) as an identifier (`process.env.NAME`, `env.NAME`, an
// object key, an imported or referenced name) or as a string literal or
// template without substitutions whose whole value is the name
// (`process.env["NAME"]`, `getenv("NAME")`), except the files in
// `signalReaders` and `machinery`; the list takes no other exception. A
// comment, a regular expression, or a longer string that merely contains the
// name (a fixture's file text, a message) is no reading. The same
// test requires each listed file to be one the ROOT suite runs, by the root
// suite's own file list (listedReadersNotRun: `vitest list --filesOnly` with
// the root suite's command, the file set vitest itself globs from the root
// configuration's include and exclude); a listed file it does not run fails as
// "listed, but no required-only suite runs it".
//   So the loop is closed: a test file may spell the signal's name only when it
// stands in `signalReaders` or `machinery`, each of those is a file the root
// suite runs, and the root required-only run fails one that ran without a
// recorded read as stale (each shard judges the files its own passes ran, and
// every file of the suite runs in exactly one shard). A file that reads the
// signal without requiredOnlyTree() therefore cannot hide behind a list entry:
// the text check names it, and listing it makes the run demand a recorded read
// it never makes, or fails because no required-only suite runs it.
//   Stated limits: a name built from pieces (`"CINATRA_" + x`) or read through
// another module than this script's is not seen by the text check; a non-test
// module that calls requiredOnlyTree() is recorded as the test file that runs
// it.
//
// WHICH ROOT INTEGRATION TIERS THE WORKFLOWS RUN is not read by this script:
// scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs takes them from scripts/audit/ci-pinned-tests-exist.mjs and fails on one that this run does not cover and scripts/ci/required-only-tiers-not-yet-run.list.json does not name (cinatra#5528).
//
// LIMITS, NEXT STAGE (not built).
// A non-test helper module or a vitest config or setup file that reads the signal is not covered by the text check, a pass 3 subject that asserts through node:assert is not judged for an early return, and the readers list takes only files of the root suite: a reader in another suite (agents, packages; none today) is refused until the check reads that suite's file list (next stage, cinatra#5525).
// The single root integration test files that workflows run one by one do not run in the required-only tree yet (next stage, cinatra#5528); the tiers a workflow runs are compared with this run by the test named above.
// The integration suite of packages/a2a is not run here yet (next stage,
// cinatra#5528). Before it can join: (1) packages/a2a/vitest.integration.config.ts
// (resolve, lines 18-26) cannot resolve the workspace packages that root src/
// and packages/agents import without a root node_modules link (first:
// src/lib/org-write/authority.ts:22, @cinatra-ai/org-write-kernel); (2)
// packages/a2a/src/__tests__/round-trip.integration.test.ts:128-133 returns
// early, and passes, when no published agent template exists; (3)
// packages/a2a/src/__tests__/resubscribe-integration.test.ts is a real-Redis
// integration test (its header, lines 1-18) that the config's include
// (vitest.integration.config.ts:29, `*.integration.test.ts`) does not select,
// and its mock at line 29 names `@cinatra/agent-builder`, not the
// `@cinatra-ai/agents` import the handler uses.
// The integration suite of packages/dashboards is not run here yet either
// (next stage, cinatra#5528); no job runs it with DASH_DB_IT/TWIN_DB_IT today.
// Run against a real database with only the required extensions (pull request
// 5529), 4 of its 8 files failed for reasons that are not extensions:
// adopt-extension-dashboards, mutation-service-v12-wrap,
// upgrade-extension-dashboards and workspace-dashboards-2811
// (.integration.test.ts). The errors: "DashboardOrgWriteAuthorityError:
// dashboards org-write seam: the actor carries no org-write authority"
// (adopt-extension-dashboards), code 42703, an unknown column, on the insert
// into and select from "cinatra"."dashboards" (mutation-service-v12-wrap),
// "expected +0 to be 1" (upgrade-extension-dashboards), and `null value in
// column "slug" of relation "organization"`. Its vitest.integration.config.ts also
// lacks `tsconfigPaths`, so twin-writer-substrate and twin-backfill-substrate
// cannot resolve @cinatra-ai/artifacts from root src/lib/artifacts/artifact-read.ts:9.
//
// Modes (each takes `--suite <name>`, default `root`; `--run` also `--shard <i>/<n>`):
//   --check   the list: readable, every file on disk and in the suite's folder,
//             no growth against the base.
//   --run     pass 1: the suite without the listed files and those skipped
//             in both trees (must pass; one shard of it with --shard); pass 2:
//             both kinds alone (each listed file must still fail, each file
//             skipped in both trees must still be fully skipped; with --shard, in
//             shard 1 only); pass 3 (unit suites): the subject files with
//             --expect.requireAssertions (see A TEST THAT ASSERTS NOTHING).
//             Each failure prints the exact file list to add or remove.
//   --derive  print a candidate list: every test file of the suite whose strings
//             name an optional extension (a pinned package outside
//             `cinatra.extensions`) by package name or by `extensions/` path,
//             read the way scripts/audit/core-pack-pin-gate.mjs reads them.
//             A static, conservative seed; the CI run of --run is the proof.
//
// Exit 0 ok, 1 failed, 2 error.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCRIPT_REL = "scripts/ci/required-only-root-suite.mjs";
/**
 * The suites: the list, the folder the suite runs in, the package.json script of
 * that folder it runs, and the arguments added to that script (`args`, optional).
 */
export const SUITES = {
  root: { list: "scripts/ci/required-only-root-suite.list.json", dir: ".", script: "test:root" },
  agents: { list: "scripts/ci/required-only-agents-suite.list.json", dir: "packages/agents", script: "test" },
  // A group: the packages and their folders come from the list (parsePackagesList).
  packages: { list: "scripts/ci/required-only-packages-suite.list.json", group: true, key: "packages", script: "test" },
  // A group of root package scripts: each member is a script of the root
  // package.json, run at the repository root (parseGroupList, key "scripts").
  "root-integration": { list: "scripts/ci/required-only-root-integration-suite.list.json", group: true, key: "scripts" },
  // The arguments of the step "Agents integration tests — gated set
  // (packages/agents)" after its script's own `vitest run --config ...`: the
  // files it excludes are that job's known-red carve-out (not files that need an
  // optional extension), so they are left out here too and are not on the list.
  // Next stage: these arguments are written here; that they stay equal to the
  // gated job's step is not checked yet.
  "agents-integration": {
    list: "scripts/ci/required-only-agents-integration-suite.list.json",
    dir: "packages/agents",
    script: "test:integration",
    args: [
      "--no-coverage",
      "--no-file-parallelism",
      ...[
        "extension-handler",
        "lifecycle-repair-dispatch",
        "lifecycle-repair-successor-batch",
        "store-auth-policy",
        "trigger-gate",
        "trigger-gate-integration",
        "trigger-handlers",
        "trigger-schedule",
      ].flatMap((name) => ["--exclude", `**/${name}.integration.test.ts`]),
    ],
  },
};
export const LIST_REL = SUITES.root.list;
export const BASE_VAR = "REQUIRED_ONLY_LIST_BASE";
export const DEFAULT_ISSUE = "cinatra#4853";
export const REQUIRED_ONLY_VAR = "CINATRA_REQUIRED_ONLY_SUITE";
/** The names the readers text check searches as whole words: the variable's name and this constant's name. */
export const REQUIRED_ONLY_NAMES = Object.freeze([REQUIRED_ONLY_VAR, "REQUIRED_ONLY_VAR"]);

/** The report file of the signal's readers (see A SUITE THAT READS THE SIGNAL); set by suiteEnv with a path. */
export const READERS_VAR = "CINATRA_REQUIRED_ONLY_READERS";
export const READERS_LIST_REL = "scripts/ci/required-only-signal-readers.list.json";
export const UNKNOWN_CALLER = "(unknown caller)";

/**
 * True only when the environment says the suite runs with only the required
 * extensions (set by suiteEnv, never by default). When the environment names a
 * readers report, it also appends the test file the test runner is running
 * there (runningTestFile()), else UNKNOWN_CALLER.
 */
export function requiredOnlyTree(env = process.env) {
  const report = env?.[READERS_VAR];
  if (report) appendFileSync(report, `${runningTestFile() ?? UNKNOWN_CALLER}\n`);
  return env?.[REQUIRED_ONLY_VAR] === "1";
}

/**
 * The test file vitest is running, or null outside a vitest worker: vitest's
 * documented `expect.getState().testPath`, read on the global expect that
 * vitest defines in each worker under Symbol.for("expect-global") (the
 * GLOBAL_EXPECT that @vitest/expect exports), so this script imports nothing
 * from vitest.
 */
export function runningTestFile() {
  const path = globalThis[Symbol.for("expect-global")]?.getState?.()?.testPath;
  return typeof path === "string" && path ? path : null;
}

/** The environment of every pass: the caller's, with the signal set (and the readers report, when given). */
export const suiteEnv = (env = process.env, readers = undefined) => ({ ...env, [REQUIRED_ONLY_VAR]: "1", ...(readers ? { [READERS_VAR]: readers } : {}) });

/** The signal readers list: `{ readers: { file: issue }, machinery: { file: reason } }`; throws on a list that is not one, or one with `textExceptions`. */
export function parseReadersList(text) {
  const doc = JSON.parse(text);
  const sr = doc?.signalReaders;
  if (!sr || typeof sr !== "object" || Array.isArray(sr)) throw new Error("the list has no `signalReaders` object");
  const readers = parseList(JSON.stringify({ files: sr }));
  const machinery = doc?.machinery ?? {};
  if (!machinery || typeof machinery !== "object" || Array.isArray(machinery)) throw new Error("its `machinery` is not an object of file: reason");
  for (const [file, reason] of Object.entries(machinery)) {
    if (typeof reason !== "string" || !reason.trim() || ISSUE_RE.test(reason.trim())) throw new Error(`the reason of ${file} in \`machinery\` is empty or an issue: a part of the required-only machinery takes a reason phrase, not an issue`);
    if (Object.hasOwn(readers, file)) throw new Error(`${file} stands in both \`signalReaders\` and \`machinery\`: one of them`);
  }
  if (doc && Object.hasOwn(doc, "textExceptions")) throw new Error("the list has a `textExceptions` key: a test file may spell the signal's name only when it stands in `signalReaders` or `machinery`, which the run proves; remove the key");
  return { readers, machinery: { ...machinery } };
}

/** The recorded readers report as repository-relative files (UNKNOWN_CALLER kept as itself). */
export function recordedReaders(text, root) {
  const real = existsSync(root) ? realpathSync(root) : root;
  const out = new Set();
  for (const line of String(text).split("\n")) {
    if (!line) continue;
    if (line === UNKNOWN_CALLER) out.add(line);
    else out.add(relative(line.startsWith(real + sep) ? real : root, line).split(sep).join("/"));
  }
  return out;
}

/** The readers verdict: recorded files not listed (add), listed files that ran and were not recorded (stale). */
export function judgeReaders(recorded, listed, ran, machinery = {}) {
  const all = { ...listed, ...machinery };
  const unlisted = [...recorded].filter((f) => !Object.hasOwn(all, f)).sort();
  const stale = Object.keys(all).filter((f) => ran.has(f) && !recorded.has(f)).sort();
  return { unlisted, stale };
}


/** A suite by name; throws on an unknown one. */
export function suiteOf(name = "root") {
  if (!Object.hasOwn(SUITES, name)) throw new Error(`unknown suite "${name}" (known: ${Object.keys(SUITES).join(", ")})`);
  return { name, tag: `[required-only-${name}-suite]`, ...SUITES[name] };
}

/** A listed (repository-relative) file as a path relative to the suite's folder; null when it is outside it. */
export function suitePath(suite, file) {
  if (suite.dir === ".") return file;
  return file.startsWith(`${suite.dir}/`) ? file.slice(suite.dir.length + 1) : null;
}
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;
/** The word the base's copy of this script holds once the fully-skipped rule is in (see the header). */
export const SKIP_RULE = "FULLY_SKIPPED_DID_NOT_PASS";
const NOTE =
  "Core test files that cannot pass with only the required extensions present (cinatra#5058), each with the issue that moves its proof into the extension. " +
  "Shrink-only: no file is added against the base branch, and a file that passes without the optional extensions must leave the list.";

/** The list as `{ file: issue }`; throws on a list that is not one. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!doc?.files || typeof doc.files !== "object" || Array.isArray(doc.files)) throw new Error("the list has no `files` object");
  for (const [file, issue] of Object.entries(doc.files)) {
    if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of ${file} is not of the form repo#N`);
    if (!isRepoRelative(file)) throw new Error(`${file} is not a repository-relative path`);
  }
  return doc.files;
}

const isRepoRelative = (file) => !(file.startsWith("/") || file.includes("\\") || file.split("/").includes(".."));

/**
 * A list's `skippedInBothTrees` (see A FILE SKIPPED IN BOTH TREES) as
 * `{ file: reason }`; throws when it is not one, when a reason is empty or an
 * issue, or when a file also stands in `files`. The packages list takes it
 * keyed by package (`groupKey` "packages"); the root integration list refuses it.
 */
export function parseSkippedInBothTrees(text, listedFiles = [], groupKey = null) {
  const doc = JSON.parse(text);
  const field = doc?.skippedInBothTrees;
  if (field === undefined) return {};
  if (groupKey === "scripts") throw new Error("its `skippedInBothTrees` is not taken by the root integration list: the full-tree proof runs in the root unit job, which has no database for its tiers (next stage)");
  if (!field || typeof field !== "object" || Array.isArray(field)) throw new Error("its `skippedInBothTrees` is not an object of file: reason");
  // The packages list keys the field by package, as `packages`: { "packages/<name>": { file: reason } }.
  let rows = field;
  if (groupKey) {
    rows = {};
    for (const [member, files] of Object.entries(field)) {
      if (!Object.hasOwn(doc?.[groupKey] ?? {}, member)) throw new Error(`its \`skippedInBothTrees\` names ${member}, a ${GROUP_KINDS[groupKey].noun} the list does not hold`);
      if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error(`its \`skippedInBothTrees\` of ${member} is not an object of file: reason`);
      for (const [file, reason] of Object.entries(files)) {
        if (!file.startsWith(`${member}/`)) throw new Error(`${file} in \`skippedInBothTrees\` is outside ${member}/`);
        rows[file] = reason;
      }
    }
  }
  for (const [file, reason] of Object.entries(rows)) {
    if (typeof reason !== "string" || !reason.trim()) throw new Error(`the reason of ${file} in \`skippedInBothTrees\` is empty`);
    if (ISSUE_RE.test(reason.trim())) throw new Error(`the reason of ${file} in \`skippedInBothTrees\` is an issue: a file skipped in both trees is not a border matter; name why it is skipped`);
    if (!isRepoRelative(file)) throw new Error(`${file} is not a repository-relative path`);
    if (listedFiles.includes(file)) throw new Error(`${file} stands both in \`files\` and in \`skippedInBothTrees\`: it is skipped for an absent extension or in both trees, not both`);
  }
  return { ...rows };
}

/**
 * A list's `fullySkipped` (see A FULLY SKIPPED FILE DID NOT PASS): a set of
 * listed files; throws when it is not an array of listed files.
 */
export function parseFullySkipped(text, listedFiles) {
  const doc = JSON.parse(text);
  if (doc?.fullySkipped === undefined) return new Set();
  if (!Array.isArray(doc.fullySkipped) || doc.fullySkipped.some((f) => typeof f !== "string")) throw new Error("its `fullySkipped` is not a list of files");
  const outside = doc.fullySkipped.filter((f) => !listedFiles.includes(f));
  if (outside.length) throw new Error(`its \`fullySkipped\` names file(s) the list does not hold: ${outside.join(", ")}`);
  return new Set(doc.fullySkipped);
}

/** The word the base's copy of this script holds once the no-assertion rule is in (see A TEST THAT ASSERTS NOTHING). */
export const NO_ASSERTION_RULE = "A_TEST_THAT_ASSERTS_NOTHING_DID_NOT_PASS";
/** The error vitest's `expect.requireAssertions` throws for a test that ran no assertion (vitest 4.1). */
export const NO_ASSERTION_ERROR = "Error: expected any number of assertion, but got none";
/** The option pass 3 and the full-tree proof of a `noAssertions` row add to the suite's command. */
export const REQUIRE_ASSERTIONS = "--expect.requireAssertions";
/** The suites pass 3 runs for (unit suites: the root unit job can prove their full-tree column). */
export const PASS3_SUITES = new Set(["root", "agents", "packages"]);

/** The words of a pass 3 subject: its text holds the word `existsSync` and the word `extensions` (a plain text test). */
export const subjectText = (text) => /\bexistsSync\b/.test(text) && /\bextensions\b/.test(text);

/** The specifiers of Node's assert module. */
export const ASSERT_MODULES = Object.freeze(["node:assert", "node:assert/strict", "assert", "assert/strict"]);
let tsParser = null;
/** The TypeScript parser (a root devDependency), loaded on first use; a plain error when it cannot be loaded. */
function typescript() {
  if (tsParser) return tsParser;
  try {
    tsParser = createRequire(import.meta.url)("typescript");
  } catch (e) {
    throw new Error(`the package \`typescript\` (a root devDependency) could not be loaded to read the test files: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  return tsParser;
}

/** The type-assertion functions vitest exports; they never touch the assertion count (see A TEST THAT ASSERTS NOTHING). */
export const TYPE_ASSERTIONS = Object.freeze(["expectTypeOf", "assertType"]);

/** A source file read with the TypeScript parser, by the file's extension. */
function parse(rel, text) {
  const ts = typescript();
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : /\.jsx$/.test(rel) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  return { ts, sf: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, kind) };
}

/**
 * Whether a test file asserts by means vitest's assertion count does not see,
 * read with the TypeScript parser:
 *   (a) it imports Node's assert module: an import declaration that brings a
 *       value binding (a default or namespace import, or a named specifier
 *       that is not type-only, in a clause that is not type-only), an `import
 *       x = require(...)` that is not type-only, a `require(...)` call or an
 *       `import(...)` call whose specifier is a string literal or a template
 *       without substitutions in ASSERT_MODULES;
 *   (b) it imports a type-assertion function of TYPE_ASSERTIONS from "vitest"
 *       as a value (a named specifier that is not type-only, in a clause that
 *       is not type-only), or calls one as a property of a namespace import of
 *       "vitest" (`import * as v from "vitest"; v.expectTypeOf(...)`); a
 *       namespace or default import of "vitest" alone does not count.
 * A re-export (`export ... from`) binds nothing here and a `typeof import(...)`
 * is a type, not a call: neither counts. Throws when `typescript` cannot be
 * loaded.
 */
export function assertsUncounted(rel, text) {
  const { ts, sf } = parse(rel, text);
  const spec = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null);
  // A value binding, as connector-artifact-road-gate.mjs reads it per specifier:
  // a default or namespace import, or a named specifier that is not type-only,
  // in a clause that is not type-only. A bare `import "node:assert"` binds nothing.
  const valueBinding = (clause) =>
    Boolean(clause) &&
    !clause.isTypeOnly &&
    (Boolean(clause.name) ||
      (Boolean(clause.namedBindings) &&
        (ts.isNamespaceImport(clause.namedBindings) || clause.namedBindings.elements.some((el) => ts.isImportSpecifier(el) && !el.isTypeOnly))));
  // The namespace imports of "vitest" (top-level statements, before any call is read).
  const namespaces = new Set();
  for (const st of sf.statements) {
    const clause = ts.isImportDeclaration(st) && spec(st.moduleSpecifier) === "vitest" ? st.importClause : null;
    if (clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
  }
  let hit = false;
  const visit = (node) => {
    if (hit) return;
    if (ts.isImportDeclaration(node)) {
      const from = spec(node.moduleSpecifier);
      const clause = node.importClause;
      if (ASSERT_MODULES.includes(from) && valueBinding(clause)) hit = true;
      else if (from === "vitest" && clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        hit = clause.namedBindings.elements.some((el) => !el.isTypeOnly && TYPE_ASSERTIONS.includes((el.propertyName ?? el.name).text));
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      hit = !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && ASSERT_MODULES.includes(spec(node.moduleReference.expression));
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if ((callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) && ASSERT_MODULES.includes(spec(node.arguments[0]))) hit = true;
      else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && TYPE_ASSERTIONS.includes(callee.name.text)) hit = true;
    }
    if (!hit) ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

/** A subject file of pass 3: it holds the two words (subjectText) and asserts by no means the assertion count does not see (assertsUncounted). */
export const isSubject = (rel, text) => subjectText(text) && !assertsUncounted(rel, text);

/**
 * Whether a test file holds a name of `names` in CODE, read with the
 * TypeScript parser: an identifier with that text (the property name of
 * `process.env.NAME` or `env.NAME`, an object key, an imported or referenced
 * name), or a string literal or template without substitutions whose WHOLE
 * value is the name (`process.env["NAME"]`, `getenv("NAME")`, `["NAME"]`,
 * `{ "NAME": 1 }`). A comment, a regular expression, and a longer string or
 * template that merely contains the name (a fixture's file text, a message)
 * do not count.
 */
export function holdsSignalName(rel, text, names = REQUIRED_ONLY_NAMES) {
  const { ts, sf } = parse(rel, text);
  let hit = false;
  const visit = (node) => {
    if (hit) return;
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) hit = names.includes(node.text);
    if (!hit) ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

/** The tracked test files (a `__tests__` folder or a `.test`/`.spec` name) that hold a signal name in code (holdsSignalName), sorted. */
export function signalNameHolders(root = REPO_ROOT) {
  const r = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files exited ${r.status}`);
  const tests = r.stdout.split("\0").filter((f) => /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && /\.[cm]?[jt]sx?$/.test(f));
  return tests.filter((f) => existsSync(join(root, f)) && holdsSignalName(f, readFileSync(join(root, f), "utf8"))).sort();
}

/** The holders of a signal name (signalNameHolders) that stand in neither `signalReaders` nor `machinery`. */
export function unlistedSignalNameHolders(root = REPO_ROOT) {
  const { readers, machinery } = parseReadersList(readFileSync(join(root, READERS_LIST_REL), "utf8"));
  return signalNameHolders(root).filter((f) => !Object.hasOwn(readers, f) && !Object.hasOwn(machinery, f));
}

/**
 * A list's `noAssertions`: a flat set of files of `files` (in a group list, of
 * any member's `files`), none of them also in `fullySkipped`; refused by the
 * integration lists (`suiteName`, see THE RECORD TABLE); throws on anything else.
 */
export function parseNoAssertions(text, listedFiles, fullySkipped = new Set(), suiteName = "root") {
  const doc = JSON.parse(text);
  if (doc?.noAssertions === undefined) return new Set();
  if (!PASS3_SUITES.has(suiteName)) throw new Error(`its \`noAssertions\` is not taken by the ${suiteName} list: the full-tree proof runs in the root unit job, which has no database, so "asserts" cannot be proven there (next stage)`);
  if (!Array.isArray(doc.noAssertions) || doc.noAssertions.some((f) => typeof f !== "string")) throw new Error("its `noAssertions` is not a list of files");
  const outside = doc.noAssertions.filter((f) => !listedFiles.includes(f));
  if (outside.length) throw new Error(`its \`noAssertions\` names file(s) its \`files\` does not hold: ${outside.join(", ")}`);
  const both = doc.noAssertions.filter((f) => fullySkipped.has(f));
  if (both.length) throw new Error(`${both.join(", ")} stand(s) in both \`fullySkipped\` (no test ran) and \`noAssertions\` (tests ran and asserted nothing): one of them`);
  return new Set(doc.noAssertions);
}

/**
 * One report row read with REQUIRE_ASSERTIONS: "asserts nothing" when at least
 * one test failed and every failed test failed with NO_ASSERTION_ERROR alone
 * (the first line of each of its `failureMessages`); "mixed" when a test
 * failed so and another failed otherwise; "failed" when tests failed, none
 * so, or the file did not load; "skipped" when it loaded and no test ran;
 * "passed" when tests ran and none failed (every test that ran asserted).
 */
export function noAssertionStatus(row) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  const failed = tests.filter((t) => t?.status === "failed");
  const isNone = (t) => Array.isArray(t.failureMessages) && t.failureMessages.length > 0 && t.failureMessages.every((m) => String(m).split("\n")[0] === NO_ASSERTION_ERROR);
  const none = failed.filter(isNone).length;
  if (none && none === failed.length) return "asserts nothing";
  if (none) return "mixed";
  if (failed.length || row?.status !== "passed") return "failed";
  return tests.some((t) => t?.status === "passed") ? "passed" : "skipped";
}

/** The two kinds of group: the members' key in the list, the form of a member, and the word for one. */
const GROUP_KINDS = {
  packages: { re: /^packages\/[a-z0-9][a-z0-9._-]*$/, form: "a workspace package folder of the form packages/<name>", noun: "package" },
  scripts: { re: /^test:[a-z0-9][a-z0-9:-]*$/, form: "a root package script of the form test:<name>", noun: "tier" },
};

/** A group list as `{ member: { file: issue } }` (members under `key`); throws on a list that is not one. */
export function parseGroupList(text, key = "packages") {
  const kind = GROUP_KINDS[key];
  const doc = JSON.parse(text);
  if (!doc?.[key] || typeof doc[key] !== "object" || Array.isArray(doc[key])) throw new Error(`the list has no \`${key}\` object`);
  const out = {};
  for (const [member, files] of Object.entries(doc[key])) {
    if (!kind.re.test(member)) throw new Error(`${member} is not ${kind.form}`);
    out[member] = parseList(JSON.stringify({ files }));
  }
  return out;
}

/** The packages list as `{ "packages/<name>": { file: issue } }`; throws on a list that is not one. */
export const parsePackagesList = (text) => parseGroupList(text, "packages");

/** Growth of a group list: a file added to a member the base lists, or a member the base lists that is gone. */
export function groupGrowth(base, head, noun = "package") {
  const out = [];
  for (const member of Object.keys(base)) if (!Object.hasOwn(head, member)) out.push(`${member} (the ${noun} left the run)`);
  // The shrink rule: a file added to a member the base lists (a member that
  // joins may bring its files; newRows names those too, for the proof).
  const inBaseMembers = Object.fromEntries(Object.entries(head).filter(([member]) => Object.hasOwn(base, member)));
  out.push(...newRows(base, inBaseMembers, true));
  return out.sort();
}

/**
 * The file rows of a list that are new against its copy on the base, whatever
 * their shape: a row of a plain list; in a group list, a file added to a member
 * the base lists, and every file of a member that exists only at head.
 */
export function newRows(base, head, group) {
  if (!group) return newKeys(Object.keys(base ?? {}), Object.keys(head ?? {})).sort();
  const out = [];
  for (const [member, files] of Object.entries(head ?? {})) {
    const before = Object.hasOwn(base ?? {}, member) ? Object.keys(base[member]) : [];
    out.push(...newKeys(before, Object.keys(files)));
  }
  return [...new Set(out)].sort();
}

/** Growth of the packages list. */
export const packagesGrowth = (base, head) => groupGrowth(base, head, "package");

/**
 * The list compared with its copy on the base. A base without the list, whose
 * copy of this script is absent or does not name the list, is the introducing
 * change; a base whose script names the list but lacks it fails closed.
 * Only `files` (with `fullySkipped`) is compared: `skippedInBothTrees` is not
 * (see A FILE SKIPPED IN BOTH TREES).
 */
export function checkBase({ root, env, files, suite = suiteOf(), proven = new Set(), named = new Set() }) {
  const result = compareFloorWithBase({
    gate: `required-only-${suite.name}-suite`,
    envVar: BASE_VAR,
    floorPath: suite.list,
    headFloor: files,
    parse: suite.group ? (text) => parseGroupList(text, suite.key) : parseList,
    grown: suite.group ? (base, head) => groupGrowth(base, head, GROUP_KINDS[suite.key].noun) : (base, head) => newKeys(Object.keys(base), Object.keys(head)),
    repoRoot: root,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(root, result.ref, suite.list).ok) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    const introducing = scriptAtBase.ok ? !scriptAtBase.text.includes(suite.list) : /is not on the base/.test(scriptAtBase.reason);
    if (introducing) {
      return { ok: true, lines: [`${suite.tag} the base "${result.ref}" holds neither the list ${suite.list} nor a script that names it: the introducing change; nothing to compare.`] };
    }
  }
  if ((result.status === "grew" || result.status === "held") && result.ref && result.baseFloor && Object.hasOwn(SUITES, suite.name.split(" ")[0])) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    const noSkipRule = scriptAtBase.ok && !scriptAtBase.text.includes(SKIP_RULE);
    const noNoneRule = scriptAtBase.ok && !scriptAtBase.text.includes(NO_ASSERTION_RULE);
    if (noSkipRule || noNoneRule) {
      // Against a base without the fully-skipped rule, every row new against it
      // needs proof, whatever its shape (newRows); against a base that has it but
      // not the no-assertion rule, only a row the shrink rule refuses does. A
      // group member that left still fails.
      const all = newRows(result.baseFloor, files, Boolean(suite.group));
      const rows = noSkipRule ? all : all.filter((f) => (result.growth ?? []).includes(f));
      const left = (result.growth ?? []).filter((g) => !rows.includes(g));
      const accepted = new Set([...(noSkipRule ? proven : []), ...(noNoneRule ? named : [])]);
      const unproven = rows.filter((f) => !accepted.has(f));
      const which = noSkipRule
        ? `against a base without the fully-skipped rule, a row new against the base is accepted only when the list's \`fullySkipped\` names it${noNoneRule ? " (or its `noAssertions`)" : ""}`
        : "against a base without the no-assertion rule, a row new against the base is accepted only when the list's `noAssertions` names it";
      if (left.length || unproven.length) {
        return {
          ...result,
          ok: false,
          lines: [
            ...(result.status === "grew" ? result.lines : []),
            ...(unproven.length ? [`${suite.tag} FAIL — ${which}; these are not:`, ...unproven.map((f) => `  + ${f}`)] : []),
            ...(left.length && result.status !== "grew" ? left.map((g) => `  + ${g}`) : []),
          ],
        };
      }
      if (rows.length) {
        return {
          ok: true,
          grewByRule: true,
          lines: [
            noSkipRule
              ? `${suite.tag} the base "${result.ref}" counts a fully skipped file as passing: this change brings in the rule that it did not pass, and every row new against the base is named in the list's \`fullySkipped\`${noNoneRule ? " or `noAssertions`" : ""} (pass 2 or pass 3 proves each one):`
              : `${suite.tag} the base "${result.ref}" counts a test that asserts nothing as passing: this change brings in the rule that it did not pass, and every row new against the base is named in the list's \`noAssertions\` (pass 3 proves each one):`,
            ...rows.map((f) => `  + ${f}`),
          ],
        };
      }
    }
  }
  return result;
}

/**
 * A member of a group as a suite of its own: a package (its folder, the group's
 * script) or a root script (the repository root, that script).
 */
export function packageSuite(group, member) {
  const where = group.key === "scripts" ? { dir: ".", script: member } : { dir: member, script: group.script };
  return { name: `${group.name} ${member}`, tag: `[required-only-${group.name}-suite ${member}]`, list: group.list, ...where };
}

/** --check of a group: `{ ok, lines, members, files }` (and `packages` for the packages group). */
function checkGroup({ root, env, suite }) {
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  const { noun } = GROUP_KINDS[suite.key];
  let packages;
  let proven;
  let named;
  let everywhere;
  try {
    const text = readFileSync(p, "utf8");
    packages = parseGroupList(text, suite.key);
    const listedFiles = Object.values(packages).flatMap((f) => Object.keys(f));
    proven = parseFullySkipped(text, listedFiles);
    named = parseNoAssertions(text, listedFiles, proven, suite.name);
    if (suite.key === "scripts" && proven.size) throw new Error("its `fullySkipped` is not taken by the root integration list: the full-tree proof runs in the root unit job, which has no database for its tiers (next stage)");
    everywhere = parseSkippedInBothTrees(text, listedFiles, suite.key);
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files: packages, suite, proven, named });
  const lines = [...guard.lines];
  let ok = guard.ok;
  for (const [dir, files] of Object.entries(packages)) {
    const one = packageSuite(suite, dir);
    try {
      testArgv(root, one);
    } catch (e) {
      ok = false;
      lines.push(`${one.tag} FAIL — ${e.message}; a ${noun} runs here only with a plain \`vitest run\` (or bare \`vitest\`) script.`);
    }
    const outside = Object.keys(files).filter((f) => suitePath(one, f) === null).sort();
    if (outside.length) lines.push(`${one.tag} FAIL — ${outside.length} listed file(s) are outside ${one.dir}/; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
    if (outside.length) ok = false;
  }
  const gone = [...Object.values(packages).flatMap((f) => Object.keys(f)), ...Object.keys(everywhere)].filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) {
    ok = false;
    lines.push(`${tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
  }
  const count = Object.values(packages).reduce((n, f) => n + Object.keys(f).length, 0);
  if (ok) lines.push(`${tag} OK — ${Object.keys(packages).length} ${noun}(s), ${count} listed file(s) and ${Object.keys(everywhere).length} skipped in both trees, all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  return { ok, lines, members: packages, ...(suite.key === "packages" ? { packages } : {}), files: Object.assign({}, ...Object.values(packages)), proven, named, everywhere };
}

/** The rows of `skippedInBothTrees` that lie in one member's folder. */
const rowsOfMember = (everywhere, one) => Object.fromEntries(Object.entries(everywhere ?? {}).filter(([f]) => suitePath(one, f) !== null));

/** --check: `{ ok, lines, files }` (and `packages` for the packages group). */
export function runCheck({ root = REPO_ROOT, env = process.env, suite: name = "root" } = {}) {
  const suite = suiteOf(name);
  if (suite.group) return checkGroup({ root, env, suite });
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  let files;
  let proven;
  let named;
  let everywhere;
  try {
    const text = readFileSync(p, "utf8");
    files = parseList(text);
    proven = parseFullySkipped(text, Object.keys(files));
    named = parseNoAssertions(text, Object.keys(files), proven, suite.name);
    everywhere = parseSkippedInBothTrees(text, Object.keys(files));
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files, suite, proven, named });
  const lines = [...guard.lines];
  const all = [...Object.keys(files), ...Object.keys(everywhere)];
  const outside = all.filter((f) => suitePath(suite, f) === null).sort();
  if (outside.length) lines.push(`${tag} FAIL — ${outside.length} listed file(s) are outside ${suite.dir}/, the suite's folder; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
  const gone = all.filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) lines.push(`${tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
  const ok = guard.ok && outside.length === 0 && gone.length === 0;
  const counts = `${Object.keys(files).length} listed file(s) and ${Object.keys(everywhere).length} skipped in both trees`;
  if (ok) lines.push(`${tag} OK — ${counts}, all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  return { ok, lines, files, proven, named, everywhere };
}

/** A path as a glob that matches only itself (vitest --exclude takes globs). */
export const literalGlob = (rel) => rel.replace(/[\\[\]{}()*?!+@]/g, "\\$&");

/** The rows of a vitest JSON report by repository-relative file: `Map<relPath, row>`. */
export function reportRows(report, root) {
  const out = new Map();
  const real = existsSync(root) ? realpathSync(root) : root;
  for (const r of report?.testResults ?? []) {
    const name = String(r.name);
    out.set(relative(name.startsWith(real + sep) ? real : root, name).split(sep).join("/"), r);
  }
  return out;
}

/** Per-file verdicts of a vitest JSON report: `Map<relPath, "passed" | "failed" | "skipped">` (fileStatus). */
export function fileStatuses(report, root) {
  return new Map([...reportRows(report, root)].map(([f, r]) => [f, fileStatus(r)]));
}

/**
 * One report row in the full tree: "ran" (at least one test passed or
 * failed: it ran with the extensions present, whatever its result),
 * "skipped" (the file loaded and no test ran) or "unjudged" (the file failed
 * without any test running: it did not load, so it cannot be judged).
 */
export function fullTreeStatus(row) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  if (tests.some((t) => t?.status === "passed" || t?.status === "failed")) return "ran";
  return row?.status === "passed" ? "skipped" : "unjudged";
}

/**
 * THE RECORD TABLE (see the header): for each record of a file, the status
 * its required-only run must report (pass 1 for an unlisted file, pass 2 for a
 * listed one) and the status the full-tree proof must report (null: none).
 */
export const RECORDS = {
  // pass3: what pass 3 must report (null: not run there). "asserts": passed or skipped; a file that fails
  // there with the no-assertion error is a finding (add it to `noAssertions`), with any other error a wrong status.
  unlisted: { requiredOnly: "passed", pass3: "asserts", fullTree: null },
  files: { requiredOnly: "failed", pass3: null, fullTree: null },
  fullySkipped: { requiredOnly: "skipped", pass3: null, fullTree: "ran" },
  noAssertions: { requiredOnly: "passed", pass3: "asserts nothing", fullTree: "passed" },
  skippedInBothTrees: { requiredOnly: "skipped", pass3: null, fullTree: "skipped" },
};

/** Whether a pass 3 status (noAssertionStatus) is the one a record requires there. */
export const pass3Holds = (required, status) => (required === "asserts" ? status === "passed" || status === "skipped" : status === required);

/** The record of a listed or named file. */
export function recordOf(file, { proven = new Set(), bothTrees = {}, noAssertions = new Set() } = {}) {
  if (Object.hasOwn(bothTrees, file)) return "skippedInBothTrees";
  if (noAssertions.has(file)) return "noAssertions";
  return proven.has(file) ? "fullySkipped" : "files";
}

/**
 * Pass 2 by the record table: every listed or named file whose status is not
 * the one its record requires, as `{ file, record, status }` ("not run" when
 * the report does not hold it).
 */
export function judgeRecords({ listed, proven = new Set(), bothTrees = {}, noAssertions = new Set() }, statuses) {
  const wrong = [];
  for (const file of [...listed, ...Object.keys(bothTrees)].sort()) {
    const record = recordOf(file, { proven, bothTrees, noAssertions });
    const status = statuses.has(file) ? statuses.get(file) : "not run";
    if (status !== RECORDS[record].requiredOnly) wrong.push({ file, record, status });
  }
  return wrong;
}

/** What each wrong cell of pass 2 tells the author (`<record>:<status>`, else `*:<status>`). */
const PASS2_WRONG = {
  "files:passed": "listed file(s) PASS without the optional extensions; REMOVE them from",
  "files:skipped":
    "listed file(s) run no test here: name each in `fullySkipped` too (if it runs with the extensions present) or move it to `skippedInBothTrees` (if it is skipped there as well), in",
  "fullySkipped:passed": "file(s) named in the list's `fullySkipped` are not reported fully skipped by pass 2; REMOVE them from `fullySkipped` in",
  "fullySkipped:failed": "file(s) named in the list's `fullySkipped` are not reported fully skipped by pass 2; REMOVE them from `fullySkipped` in",
  "skippedInBothTrees:passed": "file(s) named in `skippedInBothTrees` ran a test: it runs now: REMOVE them from `skippedInBothTrees` in",
  "skippedInBothTrees:failed": "file(s) named in `skippedInBothTrees` ran a test: it runs now: REMOVE them from `skippedInBothTrees` in",
  "noAssertions:failed": "file(s) named in the list's `noAssertions` fail in pass 2 (a test fails, not only asserts nothing): REMOVE them from `noAssertions` (they stay in `files`) in",
  "noAssertions:skipped": "file(s) named in the list's `noAssertions` run no test in pass 2: they belong in `fullySkipped`, not `noAssertions`, in",
  "*:not run": "listed file(s) are not in the suite (not run); REMOVE them from",
};

/**
 * Pass 3 by the record table: `subjects` (unlisted subject files of pass 1)
 * and `named` (the `noAssertions` rows it ran) whose noAssertionStatus is not
 * the one RECORDS requires, as `{ file, record, status }` ("not run" when the
 * report does not hold it).
 */
export function judgeThirdPass(report, root, subjects, named) {
  const byFile = reportRows(report, root);
  const wrong = [];
  for (const [file, record] of [...[...subjects].map((f) => [f, "unlisted"]), ...[...named].map((f) => [f, "noAssertions"])].sort()) {
    const status = byFile.has(file) ? noAssertionStatus(byFile.get(file)) : "not run";
    if (!pass3Holds(RECORDS[record].pass3, status)) wrong.push({ file, record, status });
  }
  return wrong;
}
export const pass2Message = (record, status) => PASS2_WRONG[`${record}:${status}`] ?? PASS2_WRONG[`*:${status}`];

/**
 * One report row as "passed", "failed" or "skipped" (no test ran: see A FULLY
 * SKIPPED FILE DID NOT PASS). A row without an `assertionResults` array is
 * read as one where no test ran.
 */
export function fileStatus(row) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  if (row?.status !== "passed" || tests.some((t) => t?.status === "failed")) return "failed";
  return tests.some((t) => t?.status === "passed") ? "passed" : "skipped";
}

/** Pass 1 verdict: the files that did not pass are the ones to add (or fix). */
export function judgeFirstPass(statuses) {
  return [...statuses].filter(([, s]) => s !== "passed").map(([f]) => f).sort();
}

/** The required statuses of a run that may only pass or be skipped (rule 2 of A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES); any other (failed, ran) may fail (rule 3). */
const ONLY_PASS_OR_SKIP = new Set(["passed", "skipped"]);

/**
 * The files of one folder as separate runs by the status the record table
 * requires of each (`expected(file)`, a RECORDS cell): `[{ strict, files }]`,
 * the run that may fail first, the run that may only pass or be skipped
 * (`strict`) second; an empty run is left out.
 */
export function runsByExpectation(files, expected) {
  const loose = files.filter((f) => !ONLY_PASS_OR_SKIP.has(expected(f))).sort();
  const strict = files.filter((f) => ONLY_PASS_OR_SKIP.has(expected(f))).sort();
  return [...(loose.length ? [{ strict: false, files: loose }] : []), ...(strict.length ? [{ strict: true, files: strict }] : [])];
}

/** The verdict on a run whose report does not agree with its files. */
export const RUNNER_ERROR = "the test runner reported an error outside the files' results";
/** The verdict on a run that was ended by a signal, could not start, or gave no exit status (rule 0). */
export const DID_NOT_END = "the test run did not end by itself";
/** The verdict on a run whose report holds a file it was not asked for (rule 1). */
export const NOT_ASKED = "the run reported a file it was not asked for";

/**
 * A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES (see the header): `null`
 * when the run `{ status, signal, error, report }` may be judged file by file,
 * else `{ rule, message }`. Rule 0: a signal, a spawn error or no numeric exit
 * status. Rule 1: no readable report, a report row for a file outside `asked`
 * (repository-relative; null: any) or inside `excluded`, or `success`,
 * `numFailedTestSuites` or `numFailedTests` that its rows do not explain; no
 * file of the run is judged then. Rules 2 (`strict`) and 3: a non-zero exit
 * with no failed file. The report's own failure rule is the one of
 * scripts/ci/vitest-tier-coverage.mjs (`success !== true` fails a run).
 */
export function runError({ status, signal = null, error = null, report }, { strict, root = REPO_ROOT, asked = null, excluded = [] }) {
  if (signal || error || typeof status !== "number") {
    return { rule: 0, message: `${DID_NOT_END}: ${signal ? `signal ${signal}` : error ? String(error.message ?? error) : `no exit status (${JSON.stringify(status)})`}` };
  }
  if (!report || !Array.isArray(report.testResults)) return { rule: 1, message: `${RUNNER_ERROR}: no readable JSON report (vitest exit ${status})` };
  const reported = [...reportRows(report, root).keys()];
  const allowed = asked ? new Set(asked) : null;
  const refused = new Set(excluded);
  const extra = reported.filter((f) => (allowed ? !allowed.has(f) : refused.has(f))).sort();
  if (extra.length) return { rule: 1, message: `${NOT_ASKED}: ${extra.join(", ")}` };
  const failed = report.testResults.filter((r) => fileStatus(r) === "failed").length;
  const fields = ["success", "numFailedTestSuites", "numFailedTests"].map((k) => `${k}=${JSON.stringify(report[k])}`).join(", ");
  if (failed ? report.success !== false : report.success !== true || report.numFailedTestSuites > 0 || report.numFailedTests > 0) {
    return { rule: 1, message: `${RUNNER_ERROR}: the report says ${fields} while ${failed} of its ${report.testResults.length} file(s) failed (vitest exit ${status})` };
  }
  if (status !== 0 && !failed) {
    const why = strict ? "in a run whose files may only pass or be skipped, and no file failed" :"and no file of the run failed, so the exit is unexplained";
    return { rule: strict ? 2 : 3, message: `${RUNNER_ERROR}: vitest exited ${status} ${why} (read the vitest output above)` };
  }
  return null;
}

/** The suite's script (in its folder's package.json) as argv after `pnpm exec`; a bare `vitest` becomes `vitest run`; refuses any other script. */
export function testArgv(root, suite = suiteOf()) {
  const pkg = join(suite.dir, "package.json");
  const script = JSON.parse(readFileSync(join(root, pkg), "utf8"))?.scripts?.[suite.script];
  const argv = typeof script === "string" ? script.trim().split(/\s+/) : [];
  if (argv.length === 1 && argv[0] === "vitest") argv.push("run"); // a bare `vitest` watches on a terminal: run it once
  if (argv[0] !== "vitest" || argv[1] !== "run" || /[;&|<>$`]/.test(script)) {
    throw new Error(`${pkg} "${suite.script}" is not a plain \`vitest run ...\` command (${JSON.stringify(script)})`);
  }
  return argv;
}

/** The suite's whole command after `pnpm exec`: its script, then its `args`. */
export function suiteArgv(root, suite = suiteOf()) {
  return [...testArgv(root, suite), ...(suite.args ?? [])];
}

function vitest(cwd, argv, out, env = suiteEnv()) {
  const r = spawnSync("pnpm", ["exec", ...argv, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`], { cwd, stdio: "inherit", env });
  let report = null;
  try {
    report = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    // no report: vitest died before writing it
  }
  // What spawnSync really gave: an exit status, or the signal that ended the run, or the error that kept it from starting.
  return { status: r.status, signal: r.signal ?? null, error: r.error ?? null, report };
}

const snippet = (files, issue = DEFAULT_ISSUE) => files.map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(issue)},`);

/** A `--shard` value `<i>/<n>` as `{ index, count }`; throws on anything else. */
export function parseShard(value) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(value));
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`--shard takes <i>/<n> with 1 <= i <= n, not ${JSON.stringify(value)}`);
  return { index: Number(m[1]), count: Number(m[2]) };
}

/** --run: both passes (one shard of pass 1 when `shard` is given; pass 2 then runs in shard 1 only); a group runs each member in turn. */
export function runSuite({ root = REPO_ROOT, env = process.env, suite: name = "root", shard = null } = {}) {
  const suite = suiteOf(name);
  if (suite.group && shard) throw new Error(`--shard is not taken by the suite "${name}"`);
  const check = runCheck({ root, env, suite: name });
  if (!check.ok) return check;
  if (!suite.group) {
    const r = runPasses({ root, suite, files: check.files, shard, proven: check.proven, named: check.named, everywhere: check.everywhere });
    return { ok: r.ok, lines: [...check.lines, ...r.lines] };
  }
  let ok = true;
  const lines = [];
  for (const member of Object.keys(check.members).sort()) {
    const one = packageSuite(suite, member);
    const r = runPasses({ root, suite: one, files: check.members[member], shard: null, proven: check.proven, named: check.named, everywhere: rowsOfMember(check.everywhere, one) });
    ok = ok && r.ok;
    lines.push(...r.lines);
  }
  return { ok, lines: [...check.lines, ...lines] };
}

/** Both passes of one suite (one folder) over its listed `files`. */
function runPasses({ root, suite, files, shard, proven = new Set(), named: allNoAssertions = new Set(), everywhere = {} }) {
  const { tag, list } = suite;
  const listed = Object.keys(files).sort();
  const named = Object.keys(everywhere).sort();
  // Both kinds leave pass 1 and run in pass 2, each with its own verdict.
  const local = [...listed, ...named].map((f) => suitePath(suite, f));
  const base = suiteArgv(root, suite);
  const cwd = join(root, suite.dir);
  const dir = mkdtempSync(join(tmpdir(), "required-only-"));
  const lines = [];
  let ok = true;
  const both = `${listed.length} listed file(s) and the ${named.length} skipped in both trees`;
  const noAssertions = new Set(listed.filter((f) => allNoAssertions.has(f)));

  const part = shard ? ` shard ${shard.index}/${shard.count}` : "";
  const shardArgs = shard ? [`--shard=${shard.index}/${shard.count}`] : [];
  console.log(`${tag} pass 1${part}: \`${base.join(" ")}${shardArgs.length ? ` ${shardArgs[0]}` : ""}\` in ${suite.dir} without the ${both}`);
  // Every pass names its own readers report (A SUITE THAT READS THE SIGNAL IS RECORDED AT RUN TIME).
  const readers = join(dir, "readers.txt");
  const ranFiles = new Set();
  const first = vitest(cwd, [...base, ...shardArgs, ...local.flatMap((f) => ["--exclude", literalGlob(f)])], join(dir, "pass1.json"), suiteEnv(process.env, readers));
  if (first.report) for (const f of reportRows(first.report, root).keys()) ranFiles.add(f);
  // Every file of pass 1 must pass: a strict run (rule 2).
  const firstError = runError(first, { strict: true, root, excluded: [...listed, ...named] });
  if (firstError) {
    ok = false;
    lines.push(`${tag} FAIL — pass 1: ${firstError.message}.`);
  }
  // A run that breaks rule 1 is not judged file by file.
  const firstStatuses = firstError && firstError.rule <= 1 ? null : fileStatuses(first.report, root);
  if (firstStatuses && judgeFirstPass(firstStatuses).length) {
    ok = false;
    const statuses = firstStatuses;
    const failed = [...statuses].filter(([, st]) => st === "failed").map(([f]) => f).sort();
    const skipped = [...statuses].filter(([, st]) => st === "skipped").map(([f]) => f).sort();
    if (failed.length) {
      lines.push(
        `${tag} FAIL — pass 1 (vitest exit ${first.status}): ${failed.length} file(s) fail with only the required extensions present.`,
        `${tag} Fix them, or ADD them to ${list} with the issue that moves the proof into the extension:`,
        ...snippet(failed),
      );
    }
    if (skipped.length) {
      lines.push(
        `${tag} FAIL — pass 1: ${skipped.length} file(s) ran no test with only the required extensions present (every test skipped): they prove nothing here.`,
        `${tag} RECORD each of them in ${list}, one of two ways:`,
        `${tag}   A file that needs an optional extension goes in \`files\` with the issue that moves its proof into the extension, and in \`fullySkipped\`.`,
        `${tag}   A file that never runs in this job, with or without the extensions (an env flag or live service the job does not set, a manual proof, a describe.skip), goes in \`skippedInBothTrees\` with the reason, not an issue.`,
        ...snippet(skipped),
      );
    }
  } else if (!firstError) {
    lines.push(`${tag} pass 1${part} OK — ${firstStatuses.size} test file(s) ran and pass with only the required extensions, ${both} excluded.`);
  }

  if (shard && shard.index !== 1) {
    lines.push(`${tag} pass 2 (the ${both}, alone) runs in shard 1, not in${part}.`);
  } else if (listed.length || named.length) {
    console.log(`${tag} pass 2: the ${both}, alone; each listed file must still fail, each file skipped in both trees must still be fully skipped`);
    // The rows expected to fail run apart from the rows expected to be skipped (the record table's required-only column).
    const expected = (f) => RECORDS[recordOf(f, { proven, bothTrees: everywhere, noAssertions })].requiredOnly;
    const runs = runsByExpectation([...listed, ...named], expected);
    const wrong = [];
    let runsOk = true;
    for (const [i, run] of runs.entries()) {
      const kind = run.strict ? (run.files.some((f) => noAssertions.has(f)) ? "the files that must be fully skipped, or pass as `noAssertions` names them" : "the files that must be fully skipped") : "the files that must still fail";
      const second = vitest(cwd, [...base, ...run.files.map((f) => suitePath(suite, f))], join(dir, `pass2-${i + 1}.json`), suiteEnv(process.env, readers));
      if (second.report) for (const f of reportRows(second.report, root).keys()) ranFiles.add(f);
      const error = runError(second, { strict: run.strict, root, asked: run.files });
      if (error) {
        runsOk = false;
        lines.push(`${tag} FAIL — pass 2, ${kind} (${run.files.length}): ${error.message}.`);
      }
      if (error && error.rule <= 1) continue; // rules 0 and 1: no file of the run is judged
      const inRun = new Set(run.files);
      const bothTrees = Object.fromEntries(Object.entries(everywhere).filter(([f]) => inRun.has(f)));
      wrong.push(...judgeRecords({ listed: listed.filter((f) => inRun.has(f)), proven, bothTrees, noAssertions }, fileStatuses(second.report, root)));
    }
    wrong.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    // One block per message, in the order of the table.
    const groups = new Map();
    for (const w of wrong) {
      const message = pass2Message(w.record, w.status);
      if (!groups.has(message)) groups.set(message, []);
      groups.get(message).push(w);
    }
    for (const [message, ws] of groups) {
      runsOk = false;
      lines.push(`${tag} FAIL — ${ws.length} ${message} ${list}:`, ...ws.map((w) => `  - ${w.file} (${w.status})`));
    }
    if (runsOk) {
      const skippedListed = listed.filter((f) => proven.has(f)).length;
      lines.push(
        `${tag} pass 2 OK — every listed file still fails without the optional extensions (${listed.length - skippedListed - noAssertions.size}), or is fully skipped as \`fullySkipped\` names it (${skippedListed})${noAssertions.size ? `, or passes as \`noAssertions\` names it (${noAssertions.size}, proven by pass 3)` : ""}; every file skipped in both trees is still fully skipped (${named.length}); in ${runs.length} run(s), each agreeing with its files.`,
      );
    }
    ok = ok && runsOk;
  }

  // Pass 3 (see A TEST THAT ASSERTS NOTHING): the unit suites only. Its files
  // run apart by the record table's pass 3 cell, each run a nested run judged
  // by runError (A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES): the unlisted
  // subject files of pass 1 (cell "asserts": a file may fail there only with
  // the no-assertion error, a finding) and, in shard 1, the `noAssertions` rows
  // (cell "asserts nothing": each must fail with it). Both may exit non-zero,
  // and only when a file of the run failed (rule 3).
  if (PASS3_SUITES.has(suite.name.split(" ")[0])) {
    // A file that cannot be read is no subject; a parser that cannot be loaded fails the run.
    const holdsWords = (f) => {
      let text;
      try {
        text = readFileSync(join(root, f), "utf8");
      } catch {
        return false;
      }
      return isSubject(f, text);
    };
    let subjects = [];
    let proving = [];
    let notSubject = [];
    try {
      // A pass 1 that is not judged file by file (rules 0 and 1) gives no subjects.
      subjects = firstStatuses ? [...firstStatuses.keys()].filter((f) => !Object.hasOwn(everywhere, f) && holdsWords(f)).sort() : [];
      proving = shard && shard.index !== 1 ? [] : [...noAssertions].sort();
      notSubject = proving.filter((f) => !holdsWords(f));
    } catch (e) {
      ok = false;
      lines.push(`${tag} FAIL — pass 3 cannot choose its files: ${e.message}`);
      subjects = [];
      proving = [];
    }
    if (notSubject.length) {
      ok = false;
      lines.push(`${tag} FAIL — ${notSubject.length} file(s) named in the list's \`noAssertions\` do not hold both words \`existsSync\` and \`extensions\` or import an assert module, so they are no subject files and pass 3 does not run them; REMOVE them from \`noAssertions\` in ${list}:`, ...notSubject.map((f) => `  - ${f}`));
    }
    const proved = proving.filter((f) => !notSubject.includes(f));
    const runs3 = [
      { record: "unlisted", kind: "the subject files, which must assert", files: subjects },
      { record: "noAssertions", kind: "the files named in `noAssertions`, which must assert nothing", files: proved },
    ].filter((r) => r.files.length);
    const found = [];
    const other = [];
    const unproven = [];
    let runs3Ok = true;
    for (const [i, run] of runs3.entries()) {
      console.log(`${tag} pass 3${part}: ${run.kind} (${run.files.length}), with ${REQUIRE_ASSERTIONS}`);
      const out = vitest(cwd, [...base, REQUIRE_ASSERTIONS, ...run.files.map((f) => suitePath(suite, f))], join(dir, `pass3-${i + 1}.json`), suiteEnv(process.env, readers));
      // Not strict (rule 3): a no-assertion failure is a failed row, so it explains a non-zero exit.
      const error = runError(out, { strict: false, root, asked: run.files });
      if (error) {
        runs3Ok = false;
        lines.push(`${tag} FAIL — pass 3, ${run.kind} (${run.files.length}): ${error.message}.`);
      }
      if (error && error.rule <= 1) continue; // rules 0 and 1: no file of the run is judged
      for (const w of judgeThirdPass(out.report, root, run.record === "unlisted" ? run.files : [], run.record === "noAssertions" ? new Set(run.files) : new Set())) {
        if (w.record === "noAssertions") unproven.push(w);
        else if (w.status === "asserts nothing" || w.status === "mixed") found.push(w.file);
        else other.push(w);
      }
    }
    if (found.length) {
      runs3Ok = false;
      lines.push(
        `${tag} FAIL — pass 3: ${found.length} file(s) have a test that RAN and asserted nothing with only the required extensions present (${NO_ASSERTION_ERROR}).`,
        `${tag} Make the test assert, or ADD them to \`files\` of ${list} with the issue that moves the proof into the extension AND name them in its \`noAssertions\` (not \`fullySkipped\`: their tests ran; not \`skippedInBothTrees\`: they run in this job):`,
        ...snippet(found),
      );
    }
    if (other.length) {
      runs3Ok = false;
      lines.push(`${tag} FAIL — pass 3: ${other.length} subject file(s) passed pass 1 and fail in pass 3 with another error than the no-assertion one (read the vitest output above):`, ...other.map((w) => `  - ${w.file} (${w.status})`));
    }
    if (unproven.length) {
      runs3Ok = false;
      lines.push(
        `${tag} FAIL — ${unproven.length} file(s) named in the list's \`noAssertions\` do not fail in pass 3 with the no-assertion error alone; REMOVE them from \`noAssertions\` in ${list} (one reported "skipped" ran no test: it belongs in \`fullySkipped\`):`,
        ...unproven.map((w) => `  - ${w.file} (${w.status})`),
      );
    }
    if (runs3.length && runs3Ok) {
      lines.push(`${tag} pass 3${part} OK — ${subjects.length + proved.length} file(s) that hold \`existsSync\` and \`extensions\` ran with ${REQUIRE_ASSERTIONS}, in ${runs3.length} run(s), each agreeing with its files; every test that asserts nothing is in a file named in \`noAssertions\`.`);
    }
    ok = ok && runs3Ok;
  }

  // The signal's readers (see A SUITE THAT READS THE SIGNAL IS RECORDED AT RUN TIME).
  // A tree without the readers list in which nothing read the signal has
  // nothing to compare (a made-up suite); in this repository the list's
  // presence is a test of its own (required-only-signal-readers.test.mjs).
  const recorded = recordedReaders(existsSync(readers) ? readFileSync(readers, "utf8") : "", root);
  let readersList;
  let machinery = {};
  const listPath = join(root, READERS_LIST_REL);
  if (existsSync(listPath) || recorded.size) {
    try {
      ({ readers: readersList, machinery } = parseReadersList(readFileSync(listPath, "utf8")));
    } catch (e) {
      ok = false;
      lines.push(`${tag} FAIL — the signal readers list ${READERS_LIST_REL} is missing or not readable (${e.message}) while ${recorded.size} file(s) read the signal; an absent list is not an empty one.`);
    }
  }
  if (readersList) {
    const { unlisted, stale } = judgeReaders(recorded, readersList, ranFiles, machinery);
    if (unlisted.length) {
      ok = false;
      lines.push(
        `${tag} FAIL — ${unlisted.length} test file(s) read the required-only signal and are not in \`signalReaders\` or \`machinery\`; ADD them to ${READERS_LIST_REL}: a suite that drops cases under the signal goes in \`signalReaders\` with the issue that removes the reading; a test of the required-only machinery itself goes in \`machinery\` with a reason:`,
        ...snippet(unlisted),
      );
    }
    if (stale.length) {
      ok = false;
      lines.push(`${tag} FAIL — ${stale.length} file(s) in \`signalReaders\` or \`machinery\` ran and did not read the signal; REMOVE them from ${READERS_LIST_REL}:`, ...stale.map((f) => `  - ${f}`));
    }
    if (!unlisted.length && !stale.length) lines.push(`${tag} signal readers OK — ${recorded.size} file(s) read the required-only signal, each in \`signalReaders\` or \`machinery\`.`);
  }
  return { ok, lines };
}

/** What a `skippedInBothTrees` row that runs in the full tree is. */
export const RUNS_WITH_EXTENSIONS =
  "it runs with the extensions present, so it is skipped here only because an extension is absent: it belongs in `files` with its issue and in `fullySkipped`";
/** What a `fullySkipped` row that is fully skipped in the full tree as well is. */
export const SKIPPED_WITH_EXTENSIONS =
  "it is skipped with the extensions present as well: it belongs in `skippedInBothTrees` with the reason, not in `files`";
/** What a row whose file fails without any test running in the full tree is. */
export const UNJUDGED =
  "it could not be judged: no test of it ran and it did not load cleanly in the full tree (read the vitest output above); fix the load, the record cannot be proven";
/** What a `noAssertions` row that asserts nothing in the full tree as well is. */
export const ASSERTS_NOTHING_WITH_EXTENSIONS =
  "it asserts nothing with the extensions present as well: the early return is no extension matter; make the test assert (then it leaves `noAssertions`)";
/** What a `noAssertions` row that does not pass in the full tree is. */
export const NOT_PASSED_WITH_EXTENSIONS =
  "it does not pass in the full tree (a test fails, or none ran): fix the test, or record it as the table says (`fullySkipped` when no test runs here)";
const FULL_TREE_WRONG = {
  "skippedInBothTrees:ran": RUNS_WITH_EXTENSIONS,
  "fullySkipped:skipped": SKIPPED_WITH_EXTENSIONS,
  "noAssertions:asserts nothing": ASSERTS_NOTHING_WITH_EXTENSIONS,
  "noAssertions:mixed": ASSERTS_NOTHING_WITH_EXTENSIONS,
  "noAssertions:failed": NOT_PASSED_WITH_EXTENSIONS,
  "noAssertions:skipped": NOT_PASSED_WITH_EXTENSIONS,
};

/**
 * The variables vitest 4.1 SETS on its own workers (read in vitest's dist):
 * VITEST and VITEST_MODE in the worker env of resolveOptions (cli-api chunk;
 * prepareVitest also sets VITEST on the main process), VITEST_POOL_ID and
 * VITEST_WORKER_ID in the worker's "start" handler (init chunk), VITEST_VM_POOL
 * in the vm pool's setup (vm chunk). They name the running worker, so a nested
 * run must not inherit them. The VITEST_* variables vitest only READS as
 * configuration (VITEST_MAX_WORKERS, the worker cap of
 * scripts/audit/vitest-worker-cap.mjs, among them) are not in this list.
 */
export const VITEST_WORKER_VARS = Object.freeze(["VITEST", "VITEST_MODE", "VITEST_POOL_ID", "VITEST_WORKER_ID", "VITEST_VM_POOL"]);

/**
 * The environment of the full-tree proof: the caller's without the signal, its
 * readers report (READERS_VAR) and the variables vitest sets on its own workers (VITEST_WORKER_VARS; the
 * nested run is a run of its own); every other variable, the worker cap
 * included, passes through. A suite
 * whose config needs CINATRA_TEST_DB_URL (the agents integration config throws
 * without it) gets the caller's SUPABASE_DB_URL, which in the root unit job is
 * the root suite's placeholder: no database, as the job has none.
 */
export function fullTreeEnv(env = process.env) {
  // Nor the readers report of a required-only run (A SUITE THAT READS THE SIGNAL): the nested full-tree run is no part of it.
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => k !== REQUIRED_ONLY_VAR && k !== READERS_VAR && !VITEST_WORKER_VARS.includes(k)));
  if (!out.CINATRA_TEST_DB_URL && out.SUPABASE_DB_URL) out.CINATRA_TEST_DB_URL = out.SUPABASE_DB_URL;
  return out;
}

/**
 * The full-tree column of the record table (see THE RECORD TABLE): for every
 * `skippedInBothTrees` and `fullySkipped` row, per suite folder one vitest run
 * of the `skippedInBothTrees` files and one of the `fullySkipped` files
 * (runsByExpectation), each with the suite's own command in its own folder,
 * without the signal. A run that does not agree with its files (runError)
 * fails each of its files with status "run error"; otherwise each file's
 * fullTreeStatus must be the one RECORDS requires.
 * Covers the plain suites and the members of the packages group (the root
 * integration list takes neither field). Returns `{ rows, failures }`; a
 * failure is `{ suite, file, record, status, message }`.
 */
export function proveSkippedInFullTree({ root = REPO_ROOT, env = process.env } = {}) {
  const rows = [];
  const failures = [];
  for (const name of Object.keys(SUITES)) {
    const suite = suiteOf(name);
    if (suite.key === "scripts" || !existsSync(join(root, suite.list))) continue;
    const text = readFileSync(join(root, suite.list), "utf8");
    const members = suite.group ? parseGroupList(text, suite.key) : { [suite.dir]: parseList(text) };
    const proven = parseFullySkipped(text, Object.values(members).flatMap((f) => Object.keys(f)));
    const noAssertions = parseNoAssertions(text, Object.values(members).flatMap((f) => Object.keys(f)), proven, name);
    const bothTrees = parseSkippedInBothTrees(text, Object.values(members).flatMap((f) => Object.keys(f)), suite.group ? suite.key : null);
    for (const member of Object.keys(members).sort()) {
      const one = suite.group ? packageSuite(suite, member) : suite;
      const named = [...Object.keys(rowsOfMember(bothTrees, one)), ...Object.keys(members[member]).filter((f) => proven.has(f) || noAssertions.has(f))].sort();
      if (!named.length) continue;
      const dir = mkdtempSync(join(tmpdir(), "required-only-full-"));
      const rowsFrom = rows.length;
      const failuresFrom = failures.length;
      // The rows that must be skipped run apart from the rows that must run (the record table's full-tree column).
      // A `noAssertions` row must pass (exit 0 included) and runs with REQUIRE_ASSERTIONS; the option
      // changes no other row's reading of that run (a skipped test is not judged).
      const runs = runsByExpectation(named, (f) => RECORDS[recordOf(f, { proven, bothTrees, noAssertions })].fullTree);
      for (const [i, run] of runs.entries()) {
        const option = run.files.some((f) => noAssertions.has(f)) ? [REQUIRE_ASSERTIONS] : [];
        const r = vitest(join(root, one.dir), [...suiteArgv(root, one), ...option, ...run.files.map((f) => suitePath(one, f))], join(dir, `full-${i + 1}.json`), fullTreeEnv(env));
        const error = runError(r, { strict: run.strict, root, asked: run.files });
        // Rule 1: no file of the run is judged; rules 2 and 3: the run fails, each file of it with the run's verdict.
        const byFile = error ? new Map() : reportRows(r.report, root);
        for (const file of run.files) {
          rows.push(file);
          const record = recordOf(file, { proven, bothTrees, noAssertions });
          if (error) {
            failures.push({ suite: one.name, file, record, status: "run error", message: error.message });
            continue;
          }
          const row = byFile.get(file);
          // A `noAssertions` row is read as pass 3 reads it; a file that did not load stays unjudged.
          const status = !byFile.has(file) || fullTreeStatus(row) === "unjudged" ? "unjudged" : record === "noAssertions" ? noAssertionStatus(row) : fullTreeStatus(row);
          if (status !== RECORDS[record].fullTree) failures.push({ suite: one.name, file, record, status, message: FULL_TREE_WRONG[`${record}:${status}`] ?? UNJUDGED });
        }
      }
      // The member's rows and failures in file order, whichever run each came from.
      rows.splice(rowsFrom, rows.length - rowsFrom, ...rows.slice(rowsFrom).sort());
      failures.splice(failuresFrom, failures.length - failuresFrom, ...failures.slice(failuresFrom).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)));
    }
  }
  return { rows, failures };
}

/** The optional extensions: every package the two locks pin that `cinatra.extensions` does not declare. */
export function optionalPackages(root) {
  const declared = new Set(
    (JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.cinatra?.extensions ?? []).map((e) => {
      const t = String(e).trim();
      const at = t.lastIndexOf("@");
      return at <= 0 ? t : t.slice(0, at);
    }),
  );
  if (declared.size === 0) throw new Error("cinatra.extensions is empty or absent");
  const all = new Set();
  for (const lock of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    for (const r of JSON.parse(readFileSync(join(root, lock), "utf8"))?.packages ?? []) if (r?.packageName) all.add(r.packageName);
  }
  return [...all].filter((n) => !declared.has(n)).sort();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * True when a test file LOADS or READS an optional extension: a module
 * specifier (import / export from / import() / require() / require.resolve /
 * vi.importActual / vi.importMock) that is an optional package or a subpath of
 * it, or any string that STARTS with a relative `extensions/<scope>/<name>` or
 * `node_modules/@<scope>/<name>` path of one (`./` and `../` steps allowed: the
 * form a read through join(process.cwd(), ...) or path.resolve(__dirname, ...)
 * takes). Not counted: a type-only import (erased), vi.mock (a factory stands
 * in for the module), an absolute or URL path (a made-up path of a mocked file
 * system or an error message), and a package name used as a label.
 * Strings are read with the TypeScript parser, as core-pack-pin-gate.mjs does.
 */
export async function loadsOptional(rel, text, optional) {
  const { default: ts } = await import("typescript");
  const { stringsOfScript } = await import("../audit/core-pack-pin-gate.mjs");
  const lower = optional.map((n) => n.toLowerCase());
  const pathRe = lower.map((n) => {
    const [scope, short] = n.slice(1).split("/");
    return new RegExp(`^(?:\\.{1,2}[/\\\\])*(?:extensions[/\\\\]${esc(scope)}|node_modules[/\\\\]@${esc(scope)})[/\\\\]${esc(short)}(?![a-z0-9_-]|\\.[a-z0-9_-])`, "i");
  });
  const isOptionalSpecifier = (s) => {
    const t = s.toLowerCase();
    return lower.some((n) => t === n || t.startsWith(`${n}/`)) || pathRe.some((re) => re.test(s));
  };
  for (const s of stringsOfScript(rel, text)) if (pathRe.some((re) => re.test(s))) return true;
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
  let hit = false;
  const lit = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && isOptionalSpecifier(n.text);
  const loader = (call) => {
    const e = call.expression;
    if (e.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(e)) return e.text === "require";
    if (ts.isPropertyAccessExpression(e)) {
      const head = e.expression;
      if (ts.isIdentifier(head) && head.text === "require") return true; // require.resolve
      return ts.isIdentifier(head) && (head.text === "vi" || head.text === "vitest") && /^import(?:Actual|Mock)$/.test(e.name.text);
    }
    return false;
  };
  const visit = (node) => {
    if (hit) return;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isCallExpression(node) && loader(node) && lit(node.arguments[0])) hit = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

/** --derive: the candidate list document. `files` are the suite's test files (repo-relative). */
export async function derive({ root = REPO_ROOT, files } = {}) {
  const optional = optionalPackages(root);
  const out = {};
  for (const rel of files) {
    let loads;
    try {
      loads = await loadsOptional(rel, readFileSync(join(root, rel), "utf8"), optional);
    } catch {
      loads = true; // a file that cannot be read is listed: the CI run decides
    }
    if (loads) out[rel] = DEFAULT_ISSUE;
  }
  const sorted = Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
  return { note: NOTE, files: sorted };
}

/**
 * The files of `signalReaders` and `machinery` that the root suite does not
 * run, by the root suite's own file list (suiteFiles: `vitest list
 * --filesOnly` with its command): "listed, but no required-only suite runs it".
 */
export function listedReadersNotRun(root = REPO_ROOT) {
  const { readers, machinery } = parseReadersList(readFileSync(join(root, READERS_LIST_REL), "utf8"));
  const runs = new Set(suiteFiles(root, suiteOf("root")));
  return [...Object.keys(readers), ...Object.keys(machinery)].filter((f) => !runs.has(f)).sort();
}

/** The suite's test files (repository-relative), as vitest lists them with the suite's own command. */
export function suiteFiles(root, suite) {
  const out = join(mkdtempSync(join(tmpdir(), "required-only-")), "files.json");
  const r = spawnSync("pnpm", ["exec", ...suiteArgv(root, suite), "--filesOnly", `--json=${out}`].map((a) => (a === "run" ? "list" : a)), { cwd: join(root, suite.dir), stdio: "ignore" });
  if (r.status !== 0) throw new Error(`vitest list exited ${r.status}`);
  const real = realpathSync(root); // vitest writes real paths (a temporary folder may sit behind a link)
  return JSON.parse(readFileSync(out, "utf8")).map((x) => relative(x.file.startsWith(real + sep) ? real : root, x.file).split(sep).join("/"));
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const opt = (flag) => {
    const at = rest.indexOf(flag);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const name = opt("--suite") ?? "root";
  const shardValue = opt("--shard");
  const shard = shardValue === undefined ? null : parseShard(shardValue);
  const given = ["--suite", "--shard"].filter((f) => rest.includes(f)).length * 2;
  if (rest.length !== given || (shard && mode !== "--run")) throw new Error("usage: --check | --run [--shard <i>/<n>] | --derive [--suite <name>]");
  const suite = suiteOf(name);
  if (mode === "--derive") {
    if (suite.group) throw new Error(`--derive takes a suite with one folder, not "${name}"`);
    console.log(JSON.stringify(await derive({ files: suiteFiles(REPO_ROOT, suite) }), null, 2));
    return 0;
  }
  const result = mode === "--check" ? runCheck({ suite: name }) : mode === "--run" ? runSuite({ suite: name, shard }) : null;
  if (!result) {
    console.error(`${suite.tag} usage: --check | --run [--shard <i>/<n>] | --derive [--suite <name>]`);
    return 2;
  }
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[required-only-suite] ${e?.message ?? e}`);
      process.exit(2);
    },
  );
}
