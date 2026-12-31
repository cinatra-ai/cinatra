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
//             --config vitest/integration/<n>.config.ts`). Each of two shards
//             runs its tiers in sequence with its own database and Redis.
//   root-integration-files
//             `vitest run <file>` at the repository root for each root test
//             file its list names under `tests` (the files "Extension-anchor
//             lifecycle DB tests" runs one by one, each in a step of its own),
//             in two parts after each shard's root integration tiers
//             (cinatra#5528). Each file runs with the variables its list's
//             `env` names for it (`{ file: { NAME: "literal" } }`, the ones its
//             full-tree step sets), over the job's own environment. --check
//             refuses a member without an `env` entry, an `env` entry for a
//             non-member, a value that is not a plain literal and the signal
//             variable as a name, and fails a member not on disk. A member's
//             `files` may name only the member itself; a member so named has
//             no pass 1, pass 2 runs it.
//
// THE ROOT INTEGRATION LIST (required-only-root-integration-suite.list.json)
// is a group list like the packages list below, keyed by root package script
// instead of package folder: a tier joins by a list change, no file is added
// against the base to a tier the base lists, and no tier the base lists leaves
// (a renamed one: see A RENAMED PACKAGE FOLDER OR SCRIPT).
//
// THE PACKAGES LIST (required-only-packages-suite.list.json) is DATA: it names
// the packages (`packages/<name>`, each with a plain `vitest run` test script; a bare
// `vitest` script runs as `vitest run`, the same suite without watch mode)
// and, per package, the files that cannot pass with only the required
// extensions present. A package joins the run by a list change only. It only
// shrinks the same way: no file is added against the base to a package the
// base lists, and no package the base lists leaves it
// (a renamed one: see A RENAMED PACKAGE FOLDER OR SCRIPT). A package that fails
// with an empty list turns the run red and prints its failing files.
//
// EACH LIST (required-only-<suite>-suite.list.json, next to this file) holds the
// core test FILES of its suite that cannot pass while the optional extensions
// are absent, each with the issue that moves that proof into the extension. It
// names test files (repository-relative), never extensions. It only shrinks:
//   - a file added against the base branch fails (lib/floor-base-guard.mjs, base
//     from REQUIRED_ONLY_LIST_BASE, else the pull request's base branch);
//   - a listed file that is not on disk fails;
//   - a renamed file keeps its entry (see A RENAMED FILE);
//   - a listed file that PASSES with only the required extensions fails: the
//     listed files run in a second pass, which may fail per file, and every
//     file that passes there must leave the list.
//
// A RENAMED FILE (cinatra#8167). An entry of `files`, a file listed under a
// member of a group list, a member of the root integration files list, and a
// file of `returnsEarlyHere` are each one test file. Such a file may be renamed
// or moved together with its entry: the old and the new name count as one entry
// when git pairs the two files as a rename between the base and the checkout
// (`git diff -M`, its default similarity of 50%; a new file that git does not
// track yet is not seen), and everything the list says about the old name stands
// unchanged, at the same place, under the new one. A dropped entry, a new file,
// and a new file that is not like the old one are judged as before, with one
// addition: a file of `returnsEarlyHere` that is renamed keeps all its recorded
// tests. A rename that also takes some or all of them off the list fails; they
// leave the list in a change of their own. Limit, stated: only the list is
// compared, not the cases inside the file, so a rename that cuts cases passes
// here while git still pairs the files, as cutting them without a rename does.
// Only names are carried over: a value, such as a variable in `env` or a field
// of `fullTree`, is compared as it stands, also when it equals the old name.
//
// A RENAMED PACKAGE FOLDER OR SCRIPT (cinatra#8221). A member of the packages
// list or of the root integration list may be renamed with its entries. It
// counts as one member when everything the list says about it, and about each
// file in the folder, stands unchanged under the new name, and
//   - a package: the base has no package at the new folder, the old folder has
//     no package.json any more, and git pairs at least half of its test files
//     (`*.test.*`, `*.spec.*`), and each file the list names in it, with a file
//     in the new folder, there a test file too. No file that the list names
//     moves in from outside the old folder: it would bring its entry with it.
//     Manifests are not evidence: they are alike.
//   - a script: the old name left package.json, the new one is new there, and
//     the command is the same text.
// When several members are renamed, the entries decide which new name fits which
// old one, and all are assigned together, so no order in a list matters. When
// more old names fit than there are new ones, none of them is taken and the
// refusal names them. Otherwise the member left the run. Limits, stated: a
// rename that also drops or changes an entry, or a script renamed together with
// its command (its config file, say), fails and goes in two changes; test files
// that the list does not name may be cut with the rename, up to half of them,
// and nothing here names them, as without a rename.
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
// or failed (its result is not this proof's matter).
//
//   record                     required-only tree        full tree
//   unlisted                   passed (pass 1)           not proven here
//   `files` only               failed (pass 2)           not proven here
//   `files` + `fullySkipped`   skipped (pass 2)          ran (full-tree proof)
//   `skippedInBothTrees`       skipped (pass 2)          skipped (full-tree proof)
//
// On the root integration files list, `files` + `fullySkipped` has no proof in
// the full-tree column: not proven in the full tree here; the full-tree job
// "Extension-anchor lifecycle DB tests" runs the file, and does not fail when
// it is skipped there (stated limit; see The group lists).
//
// Two records name one TEST (file and full test name), not a file; see A TEST
// THAT ASSERTS NOTHING HERE IS RECORDED BY NAME. "asserts nothing": the test
// failed under --expect.requireAssertions with vitest's no-assertion error
// alone; "passed": it ran and passed under that option.
//
//   record                     required-only tree        full tree
//   `returnsEarlyHere`         asserts nothing (pass 1)  passed (test proof)
//   `countsNothingAnywhere`    asserts nothing (pass 1)  asserts nothing (test proof)
//   (a test of a passing pass 1 file with neither record must not assert nothing)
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
//   - Any listed file that pass 2 does not report: not in the suite.
//   - In the full tree, a file that failed without any test running did not
//     load: UNJUDGED, a failure, never a pass.
// A partly skipped file (one test ran) counts as run; stated limit.
//
// A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES (runError). Every nested
// vitest run of this script (pass 1, pass 2, the full-tree proof) is read file
// by file only when the run itself is consistent with those files' results:
//   0. The run ended by itself: it started, it was not ended by a signal, and
//      it gave an exit status. Otherwise "the test run did not end by itself"
//      (the signal or the error that kept it from starting), and no file of
//      that run is judged, whatever its report says. (The script sets no
//      timeout on a run; one would end it by a signal, so rule 0 holds it too.)
//   1. Its JSON report exists and parses, and holds only the files the run was
//      asked for: in pass 2 and the full-tree proof only the files it names, in
//      pass 1 none of the files it excludes. vitest takes a named path as a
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
//      list of unhandled errors, so every nested run also names this file as a
//      reporter, which records the runner's unhandled errors (THE RUNNER'S OWN
//      ERRORS, RunErrorsReporter): a run with one is "the test runner reported
//      unhandled error(s) outside the tests", even when its rows explain a
//      non-zero exit (a run that expects failing tests: pass 2, the
//      full-tree proofs); pass 1 of a unit suite and the test proof also
//      require the record itself. A run without a record (a stand-in for vitest) is judged by its
//      exit and rows, as before. Otherwise
//      "the test runner reported an error outside the files' results", and no
//      file of that run is judged. The exit agrees with the rows both ways: a
//      run exits 0 exactly when no row failed, so a run that exits 0 although
//      a row failed fails as "the test runner exited 0 although a file failed",
//      and no file of that run is judged (a non-zero exit with no failed row:
//      rules 2 and 3).
//   2. A run whose files may only pass or be skipped must exit 0 with
//      `success` true; a non-zero exit with no failed file fails the run,
//      whatever the rows say (a failed file there is a wrong status itself).
//   3. A run that holds files expected to fail, or only required to have run,
//      may exit non-zero, but only when at least one of its files failed;
//      otherwise the exit is unexplained and the run fails.
// So each folder's rows run apart by the status the record table requires of
// them (runsByExpectation): pass 2 runs the `files`-only rows (failed) apart
// from the skipped rows, and the full-tree proof runs the `skippedInBothTrees`
// rows (skipped) apart from the `fullySkipped` rows (ran); an error of one run
// cannot be passed off as the expected failure of another file.
//
// The full-tree proof covers the lists of the suites root, agents, packages and
// agents-integration (FULL_TREE_SUITES); the rows of root-integration and
// root-integration-files are not proven there.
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
// both columns are proven for it: `files` and `fullySkipped` as in a plain
// list, and `skippedInBothTrees` keyed by package as `packages` is
// (`{ "packages/<name>": { file: reason } }`); each package's rows run in
// that package's folder with its command, in pass 2 and in the full-tree
// proof. The root integration list takes `files` only: its tiers need a
// database the root unit job does not have, so neither skip record could be
// proven there in the full tree, and both are refused (next stage); a fully
// skipped tier file therefore has no record yet and fails pass 1 or pass 2.
// The root integration files list takes `files` and `fullySkipped`, not
// `skippedInBothTrees`. Its files need a database too, so its `fullySkipped`
// rows are proven in the required-only column only (pass 2): a file that runs
// only when an optional extension is on disk (such as the blog-pipeline
// install-record heal test) is fully skipped here and needs that record.
// Limit, stated: the full-tree column is not proven here; the full-tree job
// "Extension-anchor lifecycle DB tests" runs the file but passes it as well when
// it is skipped there.
//
//   A `skippedInBothTrees` row is `{ file: reason }`, the reason a short phrase
// ("needs WAYFLOW_HEALTH_URL"): an env flag or a live service no job of this
// suite sets, a manual proof, a `describe.skip`. It is not a border matter and
// takes no issue, and it is not counted with `files` (so not against the root
// list's ceiling).
//   Limit, stated: the claim is about THIS kind of job, not every job. A file
// that is skipped here but runs in another full-tree job that starts a
// service or sets a flag is still recorded here; one row today:
// tests/e2e/steps/__tests__/browser-control-names.test.mjs (the step tests
// job sets E2E_STEPS_UNIT_BROWSER=1).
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
// SHARDS. For a suite that is not a group, `--run --shard <i>/<n>` runs
// pass 1 as vitest's own `--shard=<i>/<n>`:
// every shard has the same command, config and list, so each test file of the
// suite runs in exactly one shard, and every shard leaves out the listed files
// and those skipped in both trees. Pass 2 (both kinds, each with its verdict) is
// not split: it runs whole in shard 1, because its verdict names a listed file
// that did not run and a split would call the other shard's files "not run";
// so a file of either kind is proven in shard 1, whichever shard pass 1 would
// have given it. The list check runs at the start of every shard (it is a read
// of the same files; both shards give the same verdict).
//
// The two root integration groups each sort their own list. Member k
// (0-based) runs both passes in part (k mod n) + 1, with n fixed in SUITES.
// Every part checks the whole list. Other groups refuse --shard.
//
// THE SIGNAL (cinatra#5618). Every pass of a folder (1, 2 and 3) runs vitest
// with READERS_VAR set to one report file (suiteEnv); that variable is the
// signal. requiredOnlyTree() is true only when it is set, and records the
// caller each time it is true. suiteEnv removes the public name
// REQUIRED_ONLY_VAR (CINATRA_REQUIRED_ONLY_SUITE) when the caller's
// environment holds it, so a test that reads that name directly sees the full
// tree: it runs its case, and a case that needs a missing extension fails
// pass 1. A test case that reads the whole extension tree and fails closed when
// an extension is missing (cinatra#5323) skips when requiredOnlyTree() is true.
// The full-tree runs never carry READERS_VAR: the full-tree job runs `pnpm
// test:root` without it, and the full-tree proofs of this script run in
// fullTreeEnv, which removes both names; there requiredOnlyTree() is false,
// and those cases run and still fail on a missing extension. A list's `env`
// may set neither name (parseEnvs).
//
// A SUITE THAT READS THE SIGNAL IS RECORDED AT RUN TIME (cinatra#5525). What it
// does: requiredOnlyTree(), the one reader of the signal, appends the test
// file that called it to the READERS_VAR report: the file the test runner is
// running, read by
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
//   WHAT THIS STAGE READS: what requiredOnlyTree() records at run time, a
// test that reads the signal THROUGH THE ONE READER. The test
// scripts/ci/__tests__/required-only-signal-readers.test.mjs requires each
// listed file to be one the ROOT suite or a ROOT INTEGRATION TIER runs, by
// their own file lists (listedReadersNotRun: `vitest list --filesOnly` with
// their commands); a listed file none of them runs fails as "listed, but no
// required-only suite runs it", so no list entry is an exception that no run
// ever judges (each shard judges the files its own passes ran, and every file
// of the suite runs in exactly one shard). --check refuses a list that is not
// of this shape (a file in both kinds among it).
//   Stated limits: a test that reads READERS_VAR itself on purpose, without
// requiredOnlyTree(), reads the signal unrecorded (deliberate evasion, a stated
// limit by owner ruling 1279 A). A non-test module that calls
// requiredOnlyTree() is recorded as the test file that runs it; a file in
// `machinery` is trusted to read the signal only for the machinery's own work
// (the run proves that it reads it, not why).
//
// A TEST THAT ASSERTS NOTHING HERE IS RECORDED BY NAME (cinatra#5525,
// cinatra#5618, NO_ASSERTION_TEST_RECORDED_BY_NAME). A test whose body returns
// early when an optional extension is absent (`if (!existsSync(<extension
// path>)) return;`, or a loop over the extensions on disk that runs zero
// times) passes without the option below and proves nothing. In every suite
// (the unit suites and the integration suites) pass 1 itself runs with
// ENFORCING_ARGS: vitest's option --expect.requireAssertions
// (REQUIRE_ASSERTIONS), --bail=0 and --retry=0. WHAT THE CHECK READS: every
// test of every file that pass 1 runs, by the runner's own result; no file is
// selected by its text. Under REQUIRE_ASSERTIONS vitest 4.1.10 fails a test
// whose body returned without an error and made no `expect` assertion with the
// error "expected any number of assertion, but got none"
// (NO_ASSERTION_MESSAGE). The runner gives no other mark for it: the error is
// a plain Error and its JSON report holds only the failure message, so a test
// "asserts nothing" (testStatus) when it failed with at least one failure
// message and every message's first line is "Error: " and that message (one
// message per attempt when the test is retried by its own `retry` option; any
// other message in any attempt makes it a real failure); a test of the
// suite's own file pins the message against the installed vitest. Pass 1
// sorts its failures (fileStatus with `enforcing`): a test that asserts
// nothing counts, for the file's verdict, as a test that ran and passed (as it
// would without the option); any other failed test, and a file that failed
// outside its tests, is a failure of pass 1 as before. Over the files pass 1
// judged passed, each test that asserts nothing is keyed by its file and the
// runner's full test name (`assertionResults[].fullName`: the describe titles
// and the test title joined by a space); a test whose full name another test
// of its file shares cannot be named and fails the run.
//   Every test that asserts nothing in pass 1 must stand in ONE of two records
// of its suite's list, `{ "<file>": { "<full test name>": value } }`:
//   - `returnsEarlyHere`, value the issue that moves its proof into the
//     extension: it asserts with the extensions present and nothing here.
//     Shrink-only against the base, by file and name (the base guard), except
//     against a base whose copy of this script does not hold the rule's word.
//   - `countsNothingAnywhere`, value a reason phrase (not an issue): it
//     reports the same no-assertion failure with the extensions present (it
//     asserts by other means: its own throwing helper, node:assert, a type
//     check), so the absent extensions change nothing for it. Not shrink-only,
//     but every entry is proven like the other kind.
// An unrecorded test that asserts nothing fails the run; the run prints, per
// file, one line to paste into the list:
//     "<file>": { "<full test name>": "cinatra#<issue>" or "<reason>", ... },
// A recorded test of a file that passed pass 1 and that did not assert
// nothing there is stale and fails. --check refuses a record whose file is not
// on disk, not in the suite's folder (for the packages list: not in a package
// it lists), or stands in `files` or `skippedInBothTrees` (those files do not
// run in pass 1), a test in both kinds, and both kinds in the integration
// lists. THE INTEGRATION LISTS TAKE NO RECORDS (cinatra#5618): only the lists of
// the unit suites (root, agents, packages: TEST_RECORD_SUITES) take them,
// because the one job that proves a record, the root unit job, has no
// database. In an integration suite (agents-integration, root-integration,
// root-integration-files) every test that asserts nothing in pass 1 fails the
// run by file and full test name; the way out is a test that asserts.
//   Who proves the full-tree column: proveTestRecordsInFullTree(), called by a
// test of __tests__/required-only-test-records.test.mjs in the root unit job
// ("Perpetual core invariants"), in fullTreeEnv, without the signal. Per
// recorded file it runs the file alone with the suite's own command in its
// folder, with ENFORCING_ARGS and `-t` set to a pattern that matches
// exactly the recorded names (each escaped, `^(?:a|b)$`; vitest matches the
// pattern against the same full name its JSON report writes), the
// `returnsEarlyHere` tests apart from the `countsNothingAnywhere` tests
// (runsByExpectation, runError). Then the report must hold the asked file
// alone, without an error outside its tests, every test that ran must be an
// asked one ("the run reported a test it was not asked for" is a run error),
// and each asked name must stand in the file exactly once. A
// `returnsEarlyHere` test must have run and passed (skipped or todo fails:
// a test that skips itself in the full tree proves nothing either); a
// `countsNothingAnywhere` test must report the no-assertion failure (passed:
// misrecorded, it belongs in `returnsEarlyHere`). A recorded test that is not
// in its file fails.
//   A RUN THAT ENFORCES ASSERTIONS NEVER STOPS EARLY (ENFORCING_ARGS). Pass 1
// of a unit suite and the test proof add, on the command line, which wins over
// a suite's config, --expect.requireAssertions, --bail=0 (fail-fast off: a
// no-assertion failure must not stop the run before a later test) and
// --retry=0 (the suite's default; a test's own `retry` option still retries,
// and no test file of the suites sets one today). No real suite's config sets
// bail or retry, so in them the two switches change nothing else.
//   A TEST DECLARED TO FAIL (`it.fails`, `test.fails`). Under
// REQUIRE_ASSERTIONS vitest 4.1.10 takes the no-assertion error as the
// expected failure: a test declared to fail whose body returns early is
// reported "passed" with no failure message, exactly as one whose assertion
// fails as intended, and the JSON report carries no mark of the declaration.
// The run-errors reporter reads the runner's own mark (TestCase.options.fails)
// and names the files that hold such a test (`declaredToFail`). After pass 1,
// those of them that pass run again with pass 1's command without
// ENFORCING_ARGS, and each must pass there, as in a run without the option
// (a test declared to fail whose body ran to its end fails there). A test of
// the suite's own file pins both reports.
//   Stated limits: a test recorded in `countsNothingAnywhere` is trusted to be
// a test worth having (the proof shows the extensions change nothing for it,
// not that it checks something); a test that asserts something before it
// returns early is not seen; a hook that asserts in every test (a setup file
// that calls expect in beforeEach) hides an early return (no real suite's
// setup file asserts); an early return taken only under a condition other than
// the tree (an env flag, the clock) is judged as the run finds it; a test
// whose name changes from run to run (dynamic names) cannot be recorded; the
// tests of a file listed in `files` (it fails as a whole) or fully skipped are
// not judged one by one.
//
// WHICH ROOT INTEGRATION TIERS THE WORKFLOWS RUN is not read by this script:
// scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs takes them from scripts/audit/ci-pinned-tests-exist.mjs and fails on one that this run does not cover and scripts/ci/required-only-tiers-not-yet-run.list.json does not name (cinatra#5528).
//
// LIMITS, NEXT STAGE (not built). A record in an integration list would need its full-tree proof in a job with a database; no such job runs the proof today, and adding one is a workflow change (next stage).
// The readers list takes only files of the root suite and of the root integration tiers: a reader in another suite (agents, packages, root-integration-files; none today) is refused until the check reads that suite's file list (next stage, cinatra#5525).
// The single root integration test files a workflow runs (the suite root-integration-files) are not compared with the workflow's steps by any test: the list is written by hand from "Extension-anchor lifecycle DB tests" (next stage, cinatra#5528). The tiers a workflow runs are compared with this run by the test named above.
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
//             no growth against the base, each member in exactly one part
//             for groups with parts.
//   --run     all members unless --shard selects a part (see SHARDS).
//             Pass 1: the suite without the listed files and those skipped
//             in both trees (must pass); pass 2:
//             both kinds alone (each listed file must still fail, each file
//             skipped in both trees must still be fully skipped).
//             Pass 1 runs with --expect.requireAssertions
//             (every test that asserts nothing is recorded by name in a unit
//             suite, and fails the run in an integration suite).
//             Each failure prints the exact file list to add or remove.
//   --derive  print a candidate list: every test file of the suite whose strings
//             name an optional extension (a pinned package outside
//             `cinatra.extensions`) by package name or by `extensions/` path,
//             read the way scripts/audit/core-pack-pin-gate.mjs reads them.
//             A static, conservative seed; the CI run of --run is the proof.
//
// Exit 0 ok, 1 failed, 2 error.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, introducesList, isNotOnBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";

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
  "root-integration": { list: "scripts/ci/required-only-root-integration-suite.list.json", group: true, key: "scripts", parts: 2 },
  // A group of single root test files: each member is a test file, run at the
  // repository root as `vitest run <file>` with the variables the list's `env`
  // names for it (parseGroupList, key "tests"; parseEnvs).
  "root-integration-files": { list: "scripts/ci/required-only-root-integration-files.list.json", group: true, key: "tests", parts: 2 },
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
        "store-auth-policy",
        "trigger-gate",
        "trigger-gate-integration",
        "trigger-handlers",
      ].flatMap((name) => ["--exclude", `**/${name}.integration.test.ts`]),
    ],
  },
};
export const LIST_REL = SUITES.root.list;
export const BASE_VAR = "REQUIRED_ONLY_LIST_BASE";
export const DEFAULT_ISSUE = "cinatra#4853";
/** The public name of the signal before cinatra#5618: never set in a required-only pass (suiteEnv removes it), so a direct read sees the full tree; reserved in a list's `env`. */
export const REQUIRED_ONLY_VAR = "CINATRA_REQUIRED_ONLY_SUITE";

/** The report file of the signal's readers, and the signal itself (see THE SIGNAL); set by suiteEnv with a path. */
export const READERS_VAR = "CINATRA_REQUIRED_ONLY_READERS";
export const READERS_LIST_REL = "scripts/ci/required-only-signal-readers.list.json";
export const UNKNOWN_CALLER = "(unknown caller)";

/**
 * True only when the environment names a readers report (READERS_VAR, set by
 * suiteEnv in the required-only passes only, never by default); then it also
 * appends the test file the test runner is running there (runningTestFile()),
 * else UNKNOWN_CALLER. So every true answer is recorded.
 */
export function requiredOnlyTree(env = process.env) {
  const report = env?.[READERS_VAR];
  if (typeof report !== "string" || !report) return false;
  appendFileSync(report, `${runningTestFile() ?? UNKNOWN_CALLER}\n`);
  return true;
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

/**
 * The environment of the required-only passes: the caller's without the public
 * name REQUIRED_ONLY_VAR (removed when inherited), with the readers report
 * READERS_VAR, which is the signal; throws without a report.
 */
export function suiteEnv(env = process.env, readers = undefined) {
  if (typeof readers !== "string" || !readers) throw new Error(`suiteEnv needs the readers report: ${READERS_VAR} is the required-only signal`);
  const out = Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => k !== REQUIRED_ONLY_VAR));
  return { ...out, [READERS_VAR]: readers };
}

/**
 * The signal readers list: `{ readers: { file: issue }, machinery: { file: reason } }`;
 * throws on a list that is not one, or on a file in both kinds.
 */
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
  if (groupKey === "scripts" || groupKey === "tests") throw new Error("its `skippedInBothTrees` is not taken by the root integration list: the full-tree proof runs in the root unit job, which has no database for its tiers (next stage)");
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

/** The word the base's copy of this script holds once tests are recorded by name (see A TEST THAT ASSERTS NOTHING HERE). */
export const TEST_RECORD_RULE = "NO_ASSERTION_TEST_RECORDED_BY_NAME";
/** The two records of one test, keyed by file and full test name. */
export const TEST_RECORD_KINDS = Object.freeze(["returnsEarlyHere", "countsNothingAnywhere"]);
/** The suites whose lists take the two records (the unit suites: the root unit job proves a record, and it has no database); pass 1 enforces assertions in every suite. */
export const TEST_RECORD_SUITES = Object.freeze(["root", "agents", "packages"]);
/** The option of pass 1 in a unit suite and of the test proof. */
export const REQUIRE_ASSERTIONS = "--expect.requireAssertions";
/**
 * The switches of every run that enforces assertions (pass 1 of a unit suite, the test proof),
 * given on the command line, which wins over a suite's config (vitest 4.1.10,
 * checked on a made-up suite whose config sets bail: 1, retry: 2 and
 * expect.requireAssertions: false): the option itself, fail-fast off (a
 * no-assertion failure must not stop the run before a later test), and no
 * retry by default (a test's own `retry` option still retries; testStatus
 * reads every attempt's message).
 */
export const ENFORCING_ARGS = Object.freeze([REQUIRE_ASSERTIONS, "--bail=0", "--retry=0"]);

/**
 * The error vitest 4.1.10 gives a test that ran no assertion under
 * REQUIRE_ASSERTIONS: created in node_modules/vitest/dist/chunks/test.DNmyFkvJ.js:4370
 * (TestRunner.extendTaskContext), thrown at :4366 (onAfterTryTask) only after
 * the test body returned without an error.
 */
export const NO_ASSERTION_MESSAGE = "expected any number of assertion, but got none";

/**
 * A list's two test records (see A TEST THAT ASSERTS NOTHING HERE) as
 * `{ returnsEarlyHere: { file: { name: issue } }, countsNothingAnywhere: { file: { name: reason } } }`;
 * throws when one is not of that shape, when a value is not an issue
 * (`returnsEarlyHere`) or not a reason phrase (`countsNothingAnywhere`), when
 * one test stands in both, when a file stands in `files` or `skippedInBothTrees`
 * (`notRun`), or when the suite takes neither (`suiteName` outside TEST_RECORD_SUITES).
 */
export function parseTestRecords(text, { suiteName = "root", notRun = [] } = {}) {
  const doc = JSON.parse(text);
  const out = { returnsEarlyHere: {}, countsNothingAnywhere: {} };
  for (const kind of TEST_RECORD_KINDS) {
    const field = doc?.[kind];
    if (field === undefined) continue;
    if (!TEST_RECORD_SUITES.includes(suiteName)) throw new Error(`its \`${kind}\` is not taken by the ${suiteName} list: records are taken in the unit suites only (${TEST_RECORD_SUITES.join(", ")}): the root unit job, which proves a record, has no database`);
    if (!field || typeof field !== "object" || Array.isArray(field)) throw new Error(`its \`${kind}\` is not an object of file: { full test name: value }`);
    for (const [file, tests] of Object.entries(field)) {
      if (!isRepoRelative(file)) throw new Error(`${file} in \`${kind}\` is not a repository-relative path`);
      if (notRun.includes(file)) throw new Error(`${file} in \`${kind}\` stands in \`files\` or \`skippedInBothTrees\`: those files do not run in pass 1, so no test of them is recorded by name`);
      if (!tests || typeof tests !== "object" || Array.isArray(tests) || !Object.keys(tests).length) throw new Error(`${file} in \`${kind}\` is not a non-empty object of full test name: value`);
      for (const [name, value] of Object.entries(tests)) {
        if (!name) throw new Error(`${file} in \`${kind}\` names a test with an empty name`);
        const v = typeof value === "string" ? value.trim() : "";
        if (kind === "returnsEarlyHere" && !ISSUE_RE.test(v)) throw new Error(`the issue of ${file} > ${JSON.stringify(name)} in \`returnsEarlyHere\` is not of the form repo#N`);
        if (kind === "countsNothingAnywhere" && (!v || ISSUE_RE.test(v))) throw new Error(`the reason of ${file} > ${JSON.stringify(name)} in \`countsNothingAnywhere\` is empty or an issue: a test that asserts nothing in both trees takes a reason phrase, not an issue`);
      }
      out[kind][file] = { ...tests };
    }
  }
  for (const [file, tests] of Object.entries(out.returnsEarlyHere)) {
    for (const name of Object.keys(tests)) if (Object.hasOwn(out.countsNothingAnywhere[file] ?? {}, name)) throw new Error(`${file} > ${JSON.stringify(name)} stands in both \`returnsEarlyHere\` and \`countsNothingAnywhere\`: one of them`);
  }
  return out;
}

/** The tests of one record kind as `[{ file, test }]`, sorted by file, then name. */
export const testsOf = (field) =>
  Object.keys(field ?? {})
    .sort()
    .flatMap((file) => Object.keys(field[file]).sort().map((test) => ({ file, test })));

/** One test as a key and as a line: `<file> > "<full test name>"`. */
export const testKey = ({ file, test }) => `${file} > ${JSON.stringify(test)}`;


/** The kinds of group: the members' key in the list, the form of a member, and the word for one. */
const GROUP_KINDS = {
  packages: { re: /^packages\/[a-z0-9][a-z0-9._-]*$/, form: "a workspace package folder of the form packages/<name>", noun: "package" },
  scripts: { re: /^test:[a-z0-9][a-z0-9:-]*$/, form: "a root package script of the form test:<name>", noun: "tier" },
  tests: { re: /^src\/(?:(?!\.{1,2}\/)[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.[cm]?[jt]sx?$/, form: "a root test file of the form src/<path>.test.<ext>", noun: "file" },
};

export const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * The `env` of the root integration files list: `{ member: { NAME: "value" } }`,
 * one mapping of plain literals per member (the variables its full-tree step
 * sets). Throws when a member has none, when it names a file that is no member,
 * on a name that is not NAME form or is one of the signal's two names
 * (REQUIRED_ONLY_VAR, READERS_VAR), and on a value that is not
 * a string without `$` or a backquote.
 */
export function parseEnvs(text, members) {
  const envs = JSON.parse(text)?.env;
  if (!envs || typeof envs !== "object" || Array.isArray(envs)) throw new Error("the list has no `env` object");
  for (const m of members) if (!Object.hasOwn(envs, m)) throw new Error(`${m} has no \`env\` entry`);
  for (const [m, vars] of Object.entries(envs)) {
    if (!members.includes(m)) throw new Error(`its \`env\` names ${m}, which is not a member`);
    if (!vars || typeof vars !== "object" || Array.isArray(vars)) throw new Error(`the \`env\` of ${m} is not an object`);
    for (const [k, v] of Object.entries(vars)) {
      if (!ENV_NAME_RE.test(k) || k === REQUIRED_ONLY_VAR || k === READERS_VAR || typeof v !== "string" || /[$`]/.test(v)) throw new Error(`the \`env\` of ${m} has ${k}, not a plain NAME: "literal" pair`);
    }
  }
  return envs;
}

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

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** The parts of a list whose entries hold file names one level down: the members (under `key`), and `skippedInBothTrees` of the packages list. */
const holdsRows = (field, key) => field === key || field === "skippedInBothTrees";

/** The list with each name that `names` (old: new) has written as the new one. Only names: a value stands as it is. */
function withNames(doc, key, names) {
  const to = (name) => names.get(name) ?? name;
  const rows = (o, of = (v) => v) => Object.fromEntries(Object.entries(o).map(([k, v]) => [to(k), of(v)]));
  const field = (k, v) => (Array.isArray(v) ? v.map(to) : isObject(v) ? rows(v, (r) => (holdsRows(k, key) && isObject(r) ? rows(r) : r)) : v);
  return Object.fromEntries(Object.entries(doc).map(([k, v]) => [k, field(k, v)]));
}

/** Each place of a list that holds a name (a file or a member): `{ at, name, says }`. */
function placesOf(doc, key) {
  const inRows = (at, o) => Object.entries(o).map(([name, says]) => ({ at, name, says }));
  return Object.entries(doc).flatMap(([k, v]) => {
    if (Array.isArray(v)) return v.map((name) => ({ at: [k], name, says: null }));
    if (!isObject(v)) return [];
    return [...inRows([k], v), ...(holdsRows(k, key) ? Object.entries(v).flatMap(([m, r]) => (isObject(r) ? inRows([k, m], r) : [])) : [])];
  });
}

/** Everything a list says about `name`, and about each file in it when it is a folder, as one text that no order changes. */
function saidAbout(doc, key, name) {
  const sorted = (v) => (isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  const about = placesOf(doc, key).filter((p) => p.name === name || String(p.name).startsWith(`${name}/`));
  return JSON.stringify(about.map((p) => JSON.stringify([p.at, p.name, sorted(p.says)])).sort());
}

/** The renames git reads from `ref` to the checkout, as `[old, new]`; throws when git cannot tell, so the comparison fails. */
function gitRenames(root, ref) {
  const r = spawnSync("git", ["diff", "--no-ext-diff", "--name-status", "-z", "-M", "--diff-filter=R", ref, "--"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git cannot read the renames against ${ref}: ${(r.stderr || r.error?.message || "").trim()}`);
  const parts = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 2 < parts.length; i += 3) out.push([parts[i + 1], parts[i + 2]]);
  return out;
}

/** Whether the package folder `from` of the base is the folder `to` now (see A RENAMED PACKAGE FOLDER OR SCRIPT); `named`: the names in the base's list. */
function folderMoved({ root, ref, pairs, named }, from, to) {
  const there = readFileAtBase(root, ref, `${to}/package.json`);
  if (!isNotOnBase(there) || existsSync(join(root, from, "package.json"))) return false;
  const r = spawnSync("git", ["ls-tree", "-r", "--full-tree", "--name-only", "-z", ref, "--", `${from}/`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git cannot read the files of ${from} on ${ref}: ${(r.stderr || r.error?.message || "").trim()}`);
  const isTest = (f) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f);
  const testFiles = r.stdout.split("\0").filter(isTest);
  const movedIn = pairs.filter(([, b]) => b.startsWith(`${to}/`));
  // A file of another package that the list names would bring its entry in.
  if (movedIn.some(([a]) => named.has(a) && !a.startsWith(`${from}/`))) return false;
  const moved = new Set(movedIn.filter(([, b]) => isTest(b)).map(([a]) => a));
  const kept = testFiles.filter((f) => moved.has(f)).length;
  return kept > 0 && kept * 2 >= testFiles.length && [...named].filter((n) => n.startsWith(`${from}/`)).every((f) => moved.has(f));
}

/** Whether the root script `from` of the base is the script `to` now. */
function scriptRenamed({ root, ref }, from, to) {
  const read = readFileAtBase(root, ref, "package.json");
  if (!read.ok) throw new Error(read.reason);
  const before = JSON.parse(read.text).scripts ?? {};
  const now = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
  return Object.hasOwn(before, from) && !Object.hasOwn(before, to) && !Object.hasOwn(now, from) && before[from] === now[to];
}

/**
 * One new name for one old, over all of them at once: `fits` holds, for each old
 * name, the new names it can stand under. A choice made for one old name is
 * changed when another one needs it. `pairs`: the assignment as `[old, new]`;
 * `unclear`: when more old names compete than there are new names for them,
 * those old and new names (none of them is in `pairs`), else null.
 */
function assignNames(fits) {
  const holder = new Map(); // new name -> old name
  const contested = new Set();
  const left = [];
  const place = (from, tried) => fits.get(from).some((to) => {
    if (tried.has(to)) return false;
    tried.add(to);
    if (holder.has(to) && !place(holder.get(to), tried)) return false;
    holder.set(to, from);
    return true;
  });
  for (const from of fits.keys()) {
    const tried = new Set();
    if (place(from, tried) || !tried.size) continue;
    left.push(from);
    for (const to of tried) contested.add(to);
  }
  const unclear = left.length ? { olds: [...left, ...[...contested].map((to) => holder.get(to))].sort(), news: [...contested].sort() } : null;
  return { pairs: [...holder].filter(([to]) => !contested.has(to)).map(([to, from]) => [from, to]), unclear };
}

/**
 * The members that left the list and stand renamed among those that joined it
 * (assignNames). A new name fits an old one when the package or script is the
 * same and the head says of the new name what the base says of the old one.
 */
function memberRenames(about, key, base, head) {
  const isRename = { packages: folderMoved, scripts: scriptRenamed }[key];
  if (!isRename) return { pairs: [], unclear: null }; // no group, or members that are files: git pairs those
  const sameEntries = (from, to) => saidAbout(withNames(base, key, new Map([...about.pairs, [from, to]])), key, to) === saidAbout(head, key, to);
  const joined = Object.keys(head[key]).filter((m) => !Object.hasOwn(base[key], m));
  const gone = Object.keys(base[key]).filter((m) => !Object.hasOwn(head[key], m));
  return assignNames(new Map(gone.map((from) => [from, joined.filter((to) => sameEntries(from, to) && isRename(about, from, to))])));
}

/**
 * The text of the base's list with each file and member that this change
 * renames under its new name, those renames as `[old, new]`, and the members
 * whose new name is not clear (assignNames). All possible
 * renames are written at once; each one about which the head says something
 * else is taken back, until the rest stands (a member with a file that fails
 * fails with it).
 */
function withRenames(text, { root, ref, suite }) {
  const { list, key } = suite;
  const base = JSON.parse(text);
  const head = JSON.parse(readFileSync(join(root, list), "utf8"));
  const pairs = gitRenames(root, ref);
  const named = new Set(placesOf(base, key).map((p) => p.name));
  const members = memberRenames({ root, ref, pairs, named }, key, base, head);
  let renamed = [...pairs.filter(([from]) => named.has(from)), ...members.pairs];
  for (;;) {
    const doc = withNames(base, key, new Map(renamed));
    const stands = renamed.filter(([, to]) => saidAbout(doc, key, to) === saidAbout(head, key, to));
    if (stands.length === renamed.length) return { renamed, unclear: members.unclear, text: JSON.stringify(doc) };
    renamed = stands;
  }
}

/** What a refusal says about a renamed member, by the kind of group. */
const MEMBER_RULES = {
  packages: "a renamed package folder passes only when the base has no package at the new folder, the old folder has no package.json any more, git pairs at least half of its test files, and each file the list names in it, with test files in the new folder, no file the list names moves in from elsewhere, and all its entries stand unchanged under the new name.",
  scripts: "a renamed script passes only when the old name left package.json, the new one is new there, its command is the same text and all its entries stand unchanged under the new name.",
};

/** The lines on renames below a comparison: each one that passed, the members whose new name is not clear, and the rule when the list grew. */
const renameLines = (suite, renamed, grew, unclear = null) => [
  ...renamed.map(([from, to]) => `${suite.tag} renamed with its entry: ${from} -> ${to}`),
  ...(unclear ? [`${suite.tag} cannot tell which of ${unclear.olds.join(", ")} is ${unclear.news.join(", ")} now: each fits by its entries, and one new name stands for one old name only.`] : []),
  ...(grew ? [`${suite.tag} a renamed test file passes only when git pairs the old and the new file as a rename and its entry stands unchanged under the new name.`, ...(MEMBER_RULES[suite.key] ? [`${suite.tag} ${MEMBER_RULES[suite.key]}`] : [])] : []),
];

/** Growth of the packages list. */
export const packagesGrowth = (base, head) => groupGrowth(base, head, "package");

/**
 * The list compared with its copy on the base. A base without the list, whose
 * copy of this script is absent or does not name the list, is the introducing
 * change; a base whose script names the list but lacks it fails closed.
 * Only `files` (with `fullySkipped`) is compared: `skippedInBothTrees` is not
 * (see A FILE SKIPPED IN BOTH TREES), except for what a rename carries over.
 */
export function checkBase({ root, env, files, suite = suiteOf(), proven = new Set() }) {
  const parse = suite.group ? (text) => parseGroupList(text, suite.key) : parseList;
  let renamed = [];
  let unclear = null;
  /** The base's list, with each entry that this change renames under its new name. */
  const parseBase = (text, { ref }) => {
    const floor = parse(text); // a base that is no list fails here
    const entries = suite.group ? Object.entries(floor).flatMap(([member, rows]) => [member, ...Object.keys(rows)]) : Object.keys(floor);
    const carried = withRenames(text, { root, ref, suite });
    renamed = carried.renamed.filter(([from]) => entries.includes(from));
    unclear = carried.unclear;
    return parse(carried.text);
  };
  const compared = compareFloorWithBase({
    gate: `required-only-${suite.name}-suite`,
    envVar: BASE_VAR,
    floorPath: suite.list,
    headFloor: files,
    parse: parseBase,
    grown: suite.group ? (base, head) => groupGrowth(base, head, GROUP_KINDS[suite.key].noun) : (base, head) => newKeys(Object.keys(base), Object.keys(head)),
    repoRoot: root,
    env,
  });
  const result = {
    ...compared,
    lines: [...compared.lines, ...renameLines(suite, renamed, compared.status === "grew", unclear)],
  };
  if (result.status === "unreadable" && result.ref && introducesList(root, result.ref, { list: suite.list, script: SCRIPT_REL, unnamed: true })) {
    return { ok: true, introducing: true, lines: [`${suite.tag} the base "${result.ref}" holds neither the list ${suite.list} nor a script that names it: the introducing change; nothing to compare.`] };
  }
  if ((result.status === "grew" || result.status === "held") && result.ref && result.baseFloor && Object.hasOwn(SUITES, suite.name.split(" ")[0])) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    if (!scriptAtBase.ok && !isNotOnBase(scriptAtBase)) return { ...result, ok: false, lines: [...result.lines, `${suite.tag} FAIL — ${scriptAtBase.reason}.`] };
    if (scriptAtBase.ok && !scriptAtBase.text.includes(SKIP_RULE)) {
      // Against a base without the rule, every row new against it needs proof,
      // whatever its shape (newRows); a group member that left still fails.
      const rows = newRows(result.baseFloor, files, Boolean(suite.group));
      const left = (result.growth ?? []).filter((g) => !rows.includes(g));
      const unproven = rows.filter((f) => !proven.has(f));
      if (left.length || unproven.length) {
        return {
          ...result,
          ok: false,
          lines: [
            ...(result.status === "grew" ? result.lines : []),
            ...(unproven.length ? [`${suite.tag} FAIL — against a base without the fully-skipped rule, a row new against the base is accepted only when the list's \`fullySkipped\` names it; these are not:`, ...unproven.map((f) => `  + ${f}`)] : []),
            ...(left.length && result.status !== "grew" ? left.map((g) => `  + ${g}`) : []),
          ],
        };
      }
      if (rows.length) {
        return {
          ok: true,
          grewByRule: true,
          lines: [`${suite.tag} the base "${result.ref}" counts a fully skipped file as passing: this change brings in the rule that it did not pass, and every row new against the base is named in the list's \`fullySkipped\` (pass 2 proves each one):`, ...rows.map((f) => `  + ${f}`)],
        };
      }
    }
  }
  return result;
}

/**
 * The base guard of `returnsEarlyHere` (see A TEST THAT ASSERTS NOTHING HERE):
 * a test added against the base, by file and name, fails, and so does the
 * rename of a file whose tests leave the list with it (a renamed file keeps its
 * tests, see A RENAMED FILE), except against a
 * base whose copy of this script does not hold TEST_RECORD_RULE (the
 * introducing change). Nothing to compare when the list's own guard found no
 * list on the base to compare with (`guard.introducing`, or no base named).
 */
export function checkTestRecordsBase({ root, env, suite, tests, guard }) {
  const rows = tests.returnsEarlyHere;
  const head = testsOf(rows).map(testKey);
  if (guard.introducing || guard.status === "no-base") return { ok: true, lines: [] };
  const recorded = (text) => parseTestRecords(text, { suiteName: suite.name }).returnsEarlyHere;
  let renamed = [];
  let left = [];
  /** The tests the base records, those of a file that this change renames under its new name. */
  const parseBase = (text, { ref }) => {
    const entries = Object.keys(recorded(text));
    const carried = withRenames(text, { root, ref, suite });
    renamed = carried.renamed.filter(([from]) => entries.includes(from));
    // A renamed file with no test left under either name: nothing is new, so the growth does not show it.
    left = gitRenames(root, ref)
      .filter(([from, to]) => entries.includes(from) && !Object.hasOwn(rows, from) && !Object.hasOwn(rows, to))
      .map(([from, to]) => `${from} (its tests left the list with its rename to ${to}; take them off in a change of their own)`);
    return testsOf(recorded(carried.text)).map(testKey);
  };
  const result = compareFloorWithBase({
    gate: `required-only-${suite.name}-suite returnsEarlyHere`,
    envVar: BASE_VAR,
    floorPath: suite.list,
    headFloor: head,
    parse: parseBase,
    grown: (base, now) => [...newKeys(base, now), ...left],
    repoRoot: root,
    env,
  });
  if (result.status !== "grew") return { ok: result.ok, lines: [...(result.ok ? [] : result.lines), ...renameLines(suite, renamed, false)] };
  const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
  if (!scriptAtBase.ok && !isNotOnBase(scriptAtBase)) return { ok: false, lines: [...result.lines, `${suite.tag} FAIL — ${scriptAtBase.reason}.`] };
  if (scriptAtBase.ok && scriptAtBase.text.includes(TEST_RECORD_RULE)) {
    return { ok: false, lines: [...result.lines, ...renameLines(suite, renamed, true), `${suite.tag} \`returnsEarlyHere\` only shrinks: a test that returns early because an optional extension is absent is not added; move its proof into the extension, or fix the test.`] };
  }
  return { ok: true, lines: [`${suite.tag} the base "${result.ref}" does not record tests by name: this change brings in \`returnsEarlyHere\`, and the test proof proves each row:`, ...result.growth.map((g) => `  + ${g}`)] };
}

/**
 * --check of the two test records of a list (see A TEST THAT ASSERTS NOTHING
 * HERE): every recorded file on disk and in `inFolder`, and the base guard.
 */
function checkTestRecords({ root, env, suite, tests, guard, inFolder }) {
  const lines = [];
  const files = [...new Set(TEST_RECORD_KINDS.flatMap((k) => Object.keys(tests[k])))].sort();
  const outside = files.filter((f) => !inFolder(f));
  if (outside.length) lines.push(`${suite.tag} FAIL — ${outside.length} file(s) of \`returnsEarlyHere\` or \`countsNothingAnywhere\` are outside the suite's folders; REMOVE them from ${suite.list}:`, ...outside.map((f) => `  - ${f}`));
  const gone = files.filter((f) => !existsSync(join(root, f)));
  if (gone.length) lines.push(`${suite.tag} FAIL — ${gone.length} file(s) of \`returnsEarlyHere\` or \`countsNothingAnywhere\` are not on disk; REMOVE them from ${suite.list}:`, ...gone.map((f) => `  - ${f}`));
  const base = checkTestRecordsBase({ root, env, suite, tests, guard });
  lines.push(...base.lines);
  const ok = !outside.length && !gone.length && base.ok;
  const count = (k) => testsOf(tests[k]).length;
  if (ok && files.length) lines.push(`${suite.tag} OK — ${count("returnsEarlyHere")} test(s) in \`returnsEarlyHere\` and ${count("countsNothingAnywhere")} in \`countsNothingAnywhere\`, their files on disk.`);
  return { ok, lines };
}

/**
 * A member of a group as a suite of its own: a package (its folder, the group's
 * script), a root script (the repository root, that script) or a root test file
 * (the repository root, `vitest run <file>`, with its `env`).
 */
export function packageSuite(group, member, env = {}) {
  const where =
    group.key === "tests"
      ? { dir: ".", only: member, argv: ["vitest", "run", member], env }
      : group.key === "scripts"
        ? { dir: ".", script: member }
        : { dir: member, script: group.script };
  return { name: `${group.name} ${member}`, tag: `[required-only-${group.name}-suite ${member}]`, list: group.list, ...where };
}

/** Take one part of the sorted members, starting at index - 1 and stepping by count. */
export function shareOf(members, { index, count }) {
  return [...members].sort().filter((_, k) => k % count + 1 === index);
}

/** Check that the parts contain each member exactly once and no unknown members. */
export function judgeShares(members, shares) {
  const counts = new Map(members.map((name) => [name, 0]));
  const errors = [];
  for (const name of shares.flat()) {
    if (!counts.has(name)) errors.push(`unknown member: ${name}`);
    else counts.set(name, counts.get(name) + 1);
  }
  for (const [name, count] of counts) if (count !== 1) errors.push(`${name} occurs ${count} times`);
  return { ok: !errors.length, errors };
}

/** --check of a group: `{ ok, lines, members, files }` (and `packages` for the packages group). */
function checkGroup({ root, env, suite }) {
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  const { noun } = GROUP_KINDS[suite.key];
  let packages;
  let proven;
  let everywhere;
  let envs = {};
  let tests;
  try {
    const text = readFileSync(p, "utf8");
    packages = parseGroupList(text, suite.key);
    const listedFiles = Object.values(packages).flatMap((f) => Object.keys(f));
    proven = parseFullySkipped(text, listedFiles);
    if (suite.key === "scripts" && proven.size) throw new Error("its `fullySkipped` is not taken by the root integration list: the full-tree proof runs in the root unit job, which has no database for its tiers (next stage)");
    everywhere = parseSkippedInBothTrees(text, listedFiles, suite.key);
    if (suite.key === "tests") envs = parseEnvs(text, Object.keys(packages));
    tests = parseTestRecords(text, { suiteName: suite.name, notRun: [...listedFiles, ...Object.keys(everywhere)] });
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files: packages, suite, proven });
  const lines = [...guard.lines];
  let ok = guard.ok;
  const recorded = checkTestRecords({ root, env, suite, tests, guard, inFolder: (f) => Object.keys(packages).some((m) => f.startsWith(`${m}/`)) });
  lines.push(...recorded.lines);
  ok = ok && recorded.ok;
  for (const [dir, files] of Object.entries(packages)) {
    const one = packageSuite(suite, dir, envs[dir]);
    if (one.only && !existsSync(join(root, one.only))) {
      ok = false;
      lines.push(`${one.tag} FAIL — the ${noun} ${one.only} is not on disk; REMOVE it from ${list}.`);
    }
    try {
      testArgv(root, one);
    } catch (e) {
      ok = false;
      lines.push(`${one.tag} FAIL — ${e.message}; a ${noun} runs here only with a plain \`vitest run\` (or bare \`vitest\`) script.`);
    }
    // A single test file's `files` may name only that file.
    const outside = Object.keys(files).filter((f) => suitePath(one, f) === null || (one.only && f !== one.only)).sort();
    if (outside.length) lines.push(`${one.tag} FAIL — ${outside.length} listed file(s) are outside ${one.only ?? `${one.dir}/`}; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
    if (outside.length) ok = false;
  }
  const gone = [...Object.values(packages).flatMap((f) => Object.keys(f)), ...Object.keys(everywhere)].filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) {
    ok = false;
    lines.push(`${tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
  }
  if (suite.parts) {
    const members = Object.keys(packages);
    const shares = Array.from({ length: suite.parts }, (_, i) => shareOf(members, { index: i + 1, count: suite.parts }));
    const verdict = judgeShares(members, shares);
    if (!verdict.ok) ok = false;
    lines.push(verdict.ok ? `${tag} OK — each member stands in exactly one of the ${suite.parts} parts.` : `${tag} FAIL — ${verdict.errors.join(", ")}`);
  }
  const count = Object.values(packages).reduce((n, f) => n + Object.keys(f).length, 0);
  if (ok) lines.push(`${tag} OK — ${Object.keys(packages).length} ${noun}(s), ${count} listed file(s) and ${Object.keys(everywhere).length} skipped in both trees, all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  return { ok, lines, members: packages, ...(suite.key === "packages" ? { packages } : {}), ...(suite.key === "tests" ? { envs } : {}), files: Object.assign({}, ...Object.values(packages)), proven, everywhere, tests };
}

/** The rows of `skippedInBothTrees` that lie in one member's folder. */
const rowsOfMember = (everywhere, one) => Object.fromEntries(Object.entries(everywhere ?? {}).filter(([f]) => suitePath(one, f) !== null));
/** The two test records (parseTestRecords) of the files that lie in one member's folder. */
const testsOfMember = (tests, one) => Object.fromEntries(TEST_RECORD_KINDS.map((k) => [k, rowsOfMember(tests[k], one)]));

/** Why the signal readers list (when on disk) is not readable (parseReadersList: a file in two kinds among them), else null. */
function readersListError(root) {
  const p = join(root, READERS_LIST_REL);
  if (!existsSync(p)) return null;
  try {
    parseReadersList(readFileSync(p, "utf8"));
    return null;
  } catch (e) {
    return e.message;
  }
}

/** --check: `{ ok, lines, files }` (and `packages` for the packages group). */
export function runCheck({ root = REPO_ROOT, env = process.env, suite: name = "root" } = {}) {
  const suite = suiteOf(name);
  const readersError = readersListError(root);
  if (readersError) return { ok: false, lines: [`${suite.tag} FAIL — the signal readers list ${READERS_LIST_REL} is not readable (${readersError}).`] };
  if (suite.group) return checkGroup({ root, env, suite });
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  let files;
  let proven;
  let everywhere;
  let tests;
  try {
    const text = readFileSync(p, "utf8");
    files = parseList(text);
    proven = parseFullySkipped(text, Object.keys(files));
    everywhere = parseSkippedInBothTrees(text, Object.keys(files));
    tests = parseTestRecords(text, { suiteName: suite.name, notRun: [...Object.keys(files), ...Object.keys(everywhere)] });
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files, suite, proven });
  const recorded = checkTestRecords({ root, env, suite, tests, guard, inFolder: (f) => suitePath(suite, f) !== null });
  const lines = [...guard.lines, ...recorded.lines];
  const all = [...Object.keys(files), ...Object.keys(everywhere)];
  const outside = all.filter((f) => suitePath(suite, f) === null).sort();
  if (outside.length) lines.push(`${tag} FAIL — ${outside.length} listed file(s) are outside ${suite.dir}/, the suite's folder; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
  const gone = all.filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) lines.push(`${tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
  const ok = guard.ok && recorded.ok && outside.length === 0 && gone.length === 0;
  const counts = `${Object.keys(files).length} listed file(s) and ${Object.keys(everywhere).length} skipped in both trees`;
  if (ok) lines.push(`${tag} OK — ${counts}, all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  return { ok, lines, files, proven, everywhere, tests };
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

/** Per-file verdicts of a vitest JSON report: `Map<relPath, "passed" | "failed" | "skipped">` (fileStatus, with `enforcing`). */
export function fileStatuses(report, root, { enforcing = false } = {}) {
  return new Map([...reportRows(report, root)].map(([f, r]) => [f, fileStatus(r, { enforcing })]));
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
  unlisted: { requiredOnly: "passed", fullTree: null },
  files: { requiredOnly: "failed", fullTree: null },
  fullySkipped: { requiredOnly: "skipped", fullTree: "ran" },
  skippedInBothTrees: { requiredOnly: "skipped", fullTree: "skipped" },
  // Records of one test (file and full name), judged by pass 1 and the test proof.
  returnsEarlyHere: { requiredOnly: "asserts nothing", fullTree: "passed" },
  countsNothingAnywhere: { requiredOnly: "asserts nothing", fullTree: "asserts nothing" },
};

/**
 * The record of a listed or named file; with `test` (a full test name), the
 * record of that test of the file in `tests` (parseTestRecords), "unlisted"
 * when neither of its kinds names it.
 */
export function recordOf(file, { proven = new Set(), bothTrees = {}, tests = null, test = undefined } = {}) {
  if (test !== undefined) return TEST_RECORD_KINDS.find((k) => Object.hasOwn(tests?.[k]?.[file] ?? {}, test)) ?? "unlisted";
  if (Object.hasOwn(bothTrees, file)) return "skippedInBothTrees";
  return proven.has(file) ? "fullySkipped" : "files";
}

/**
 * Pass 2 by the record table: every listed or named file whose status is not
 * the one its record requires, as `{ file, record, status }` ("not run" when
 * the report does not hold it). With `tests` (parseTestRecords) and `found`
 * (pass 1: the tests that assert nothing, `[{ file, test }]`) and `ran` (the
 * files pass 1 judged passed), also every test whose status is not the one its record
 * requires, as `{ file, test, record, status }`: a test that asserts nothing
 * with no record ("unlisted", "asserts nothing"), and a recorded test of a
 * file that ran that did not assert nothing ("asserts": stale).
 */
export function judgeRecords({ listed, proven = new Set(), bothTrees = {}, tests = null, found = [], ran = new Set() }, statuses) {
  const wrong = [];
  for (const file of [...listed, ...Object.keys(bothTrees)].sort()) {
    const record = recordOf(file, { proven, bothTrees });
    const status = statuses.has(file) ? statuses.get(file) : "not run";
    if (status !== RECORDS[record].requiredOnly) wrong.push({ file, record, status });
  }
  if (tests) {
    const seen = new Set(found.map(testKey));
    for (const t of found) {
      const record = recordOf(t.file, { tests, test: t.test });
      if (record === "unlisted") wrong.push({ ...t, record, status: "asserts nothing" });
    }
    for (const kind of TEST_RECORD_KINDS) {
      for (const t of testsOf(tests[kind])) if (ran.has(t.file) && !seen.has(testKey(t))) wrong.push({ ...t, record: kind, status: "asserts" });
    }
    wrong.sort((a, b) => (testKey(a) < testKey(b) ? -1 : testKey(a) > testKey(b) ? 1 : 0));
  }
  return wrong;
}

/** The first line of a failure message (vitest writes an error's stack, else its message). */
const firstLine = (m) => String(m).split("\n")[0];

/**
 * One test of a vitest JSON report run with REQUIRE_ASSERTIONS: "asserts
 * nothing" (failed, with at least one failure message and every message's
 * first line `Error: ` NO_ASSERTION_MESSAGE: one per attempt when the test is
 * retried by its own `retry` option), "passed", "failed" (any other failure in
 * any attempt) or "skipped" (skipped, pending or todo: it did not run).
 */
export function testStatus(t) {
  if (t?.status === "passed") return "passed";
  if (t?.status !== "failed") return "skipped";
  const msgs = Array.isArray(t.failureMessages) ? t.failureMessages : [];
  return msgs.length > 0 && msgs.every((m) => firstLine(m) === `Error: ${NO_ASSERTION_MESSAGE}`) ? "asserts nothing" : "failed";
}

/**
 * A run with ENFORCING_ARGS read from its report: the tests that assert nothing (`found`,
 * `[{ file, test }]`), the tests that failed for another reason and the files
 * that failed outside their tests (`other`, lines), and the tests
 * that assert nothing and whose full name another test of their file shares
 * (`unnamed`). Files not in `judged` (null: all) are left out.
 */
export function noAssertionTests(report, root, judged = null) {
  const found = [];
  const other = [];
  const unnamed = [];
  for (const [file, row] of reportRows(report, root)) {
    if (judged && !judged.has(file)) continue;
    const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
    if (failedOutsideTests(row)) other.push(`${file}: the file failed outside its tests (${firstLine(row?.message ?? "")})`);
    for (const t of tests) {
      const status = testStatus(t);
      const name = String(t?.fullName ?? "");
      if (status === "failed") other.push(`${testKey({ file, test: name })}: failed for another reason than asserting nothing (${firstLine(t.failureMessages?.[0] ?? "")})`);
      if (status !== "asserts nothing") continue;
      if (tests.filter((u) => String(u?.fullName ?? "") === name).length !== 1 || !name) unnamed.push({ file, test: name });
      else found.push({ file, test: name });
    }
  }
  return { found, other: [...new Set(other)], unnamed };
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
  "*:not run": "listed file(s) are not in the suite (not run); REMOVE them from",
};
export const pass2Message = (record, status) => PASS2_WRONG[`${record}:${status}`] ?? PASS2_WRONG[`*:${status}`];

/**
 * One report row as "passed", "failed" or "skipped" (no test ran: see A FULLY
 * SKIPPED FILE DID NOT PASS). A row without an `assertionResults` array is
 * read as one where no test ran. With `enforcing` (a pass 1 run with
 * ENFORCING_ARGS), a test whose testStatus is "asserts nothing" counts as a
 * test that ran and passed, as it would without REQUIRE_ASSERTIONS; the
 * file still fails on any other failed test or on a failure outside its tests
 * (failedOutsideTests).
 */
export function fileStatus(row, { enforcing = false } = {}) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  if (!enforcing) {
    if (row?.status !== "passed" || tests.some((t) => t?.status === "failed")) return "failed";
    return tests.some((t) => t?.status === "passed") ? "passed" : "skipped";
  }
  const statuses = tests.map(testStatus);
  if (failedOutsideTests(row) || statuses.includes("failed")) return "failed";
  return statuses.some((st) => st === "passed" || st === "asserts nothing") ? "passed" : "skipped";
}

/** A report row that failed outside its tests: it carries a file-level message, or it failed while none of its tests failed. */
export function failedOutsideTests(row) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  return Boolean(row?.message) || (row?.status !== "passed" && !tests.some((t) => t?.status === "failed"));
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
/** The verdict on a run whose runner reported unhandled errors outside the tests (THE RUNNER'S OWN ERRORS). */
export const UNHANDLED = "the test runner reported unhandled error(s) outside the tests";
/** The verdict on a run that was ended by a signal, could not start, or gave no exit status (rule 0). */
export const DID_NOT_END = "the test run did not end by itself";
/** The verdict on a run that exited 0 while a row of its report failed (rule 1). */
export const EXITED_ZERO = "the test runner exited 0 although a file failed";
/** The verdict on a run whose report holds a file it was not asked for (rule 1). */
export const NOT_ASKED = "the run reported a file it was not asked for";

/**
 * A RUN COUNTS ONLY WHEN IT AGREES WITH ITS FILES (see the header): `null`
 * when the run `{ status, signal, error, report }` may be judged file by file,
 * else `{ rule, message }`. Rule 0: a signal, a spawn error or no numeric exit
 * status. Rule 1: no readable report, a report row for a file outside `asked`
 * (repository-relative; null: any) or inside `excluded`, or `success`,
 * `numFailedTestSuites` or `numFailedTests` that its rows do not explain, or an
 * exit 0 while a row failed; no file of the run is judged then. Rules 2 (`strict`) and 3: a non-zero exit
 * with no failed file. The report's own failure rule is the one of
 * scripts/ci/vitest-tier-coverage.mjs (`success !== true` fails a run).
 */
export function runError({ status, signal = null, error = null, report, unhandled = null, unhandledMessages = [], requireRecord = false }, { strict, root = REPO_ROOT, asked = null, excluded = [] }) {
  if (signal || error || typeof status !== "number") {
    return { rule: 0, message: `${DID_NOT_END}: ${signal ? `signal ${signal}` : error ? String(error.message ?? error) : `no exit status (${JSON.stringify(status)})`}` };
  }
  if (!report || !Array.isArray(report.testResults)) return { rule: 1, message: `${RUNNER_ERROR}: no readable JSON report (vitest exit ${status})` };
  // THE RUNNER'S OWN ERRORS: an unhandled error is a run error, whatever the rows say.
  if (unhandled > 0) return { rule: 1, message: `${UNHANDLED}: ${unhandled} (${unhandledMessages.slice(0, 3).join("; ")})` };
  if (requireRecord && unhandled === null) return { rule: 1, message: `${RUNNER_ERROR}: the run wrote no record of its unhandled errors (the run-errors reporter did not run)` };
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
  if (status === 0 && failed) return { rule: 1, message: `${EXITED_ZERO}: ${failed} of its ${report.testResults.length} file(s) failed` };
  if (status !== 0 && !failed) {
    const why = strict ? "in a run whose files may only pass or be skipped, and no file failed" :"and no file of the run failed, so the exit is unexplained";
    return { rule: strict ? 2 : 3, message: `${RUNNER_ERROR}: vitest exited ${status} ${why} (read the vitest output above)` };
  }
  return null;
}

/** The suite's script (in its folder's package.json) as argv after `pnpm exec`; a bare `vitest` becomes `vitest run`; refuses any other script. */
export function testArgv(root, suite = suiteOf()) {
  if (suite.argv) return [...suite.argv]; // a single test file: `vitest run <file>`, as its full-tree step runs it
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

/** The environment of one suite's passes: suiteEnv() with the readers report (the signal), then the suite's own variables (a single test file's `env`). */
export const passEnv = (suite, env = process.env, readers = undefined) => ({ ...suiteEnv(env, readers), ...(suite?.env ?? {}) });

/** The file the run-errors reporter writes its record to (see THE RUNNER'S OWN ERRORS); set by vitest() per run. */
export const RUN_ERRORS_VAR = "CINATRA_REQUIRED_ONLY_RUN_ERRORS";

/** How long a test file is open before the reporter names it (see THE OPEN FILES). */
const OPEN_FILES_AFTER_MS = 180_000;
const OPEN_FILES_AFTER_VAR = "CINATRA_REQUIRED_ONLY_OPEN_FILES_AFTER_MS";

/**
 * THE RUNNER'S OWN ERRORS. vitest 4.1.10's JSON reporter writes no unhandled
 * error (JsonReporter.onTestRunEnd(testModules) takes none:
 * dist/chunks/index.UpGiHP7g.js:3538), but the reporter API hands every
 * reporter the run's unhandled errors as the second argument of
 * onTestRunEnd(testModules, unhandledErrors, reason)
 * (dist/chunks/reporters.d.DtoKVV2s.d.ts:1061). This module is also that
 * reporter: every nested run names it (--reporter=<this file>), and it writes
 * `{ unhandledErrors, messages, declaredToFail }` to the file RUN_ERRORS_VAR
 * names. A run with an unhandled error is a run error (runError, rule 1),
 * whatever its rows say. `declaredToFail`: the test files (absolute paths) that
 * hold a test declared with `.fails`, by the runner's own mark
 * (TestCase.options.fails, dist/chunks/reporters.d.DtoKVV2s.d.ts:339); the
 * JSON report carries no such mark (see A TEST DECLARED TO FAIL).
 *
 * THE OPEN FILES (cinatra#8270). The time limit of the step that runs the tests
 * ends a silent run without a word from vitest, and no hook runs then. So the
 * reporter names, while the run goes on, each test file that has been open for
 * OPEN_FILES_AFTER_MS, and then every minute: the names stand in the log when the
 * limit hits. A file that only takes long is named too.
 */
export default class RunErrorsReporter {
  open = new Map();

  // Each file has its own timer, so its first report comes exactly that long after it was opened.
  onTestModuleQueued(testModule) {
    const file = testModule.moduleId;
    const after = Number(process.env[OPEN_FILES_AFTER_VAR]) || OPEN_FILES_AFTER_MS;
    const since = Date.now();
    this.onTestModuleEnd(testModule);
    const report = () => {
      process.stdout.write(`[open test files] still running:\n  ${relative(process.cwd(), file)} (open for ${Math.round((Date.now() - since) / 1000)} s)\n`);
      this.open.set(file, setTimeout(report, Math.min(after, 60_000)).unref());
    };
    this.open.set(file, setTimeout(report, after).unref());
  }

  onTestModuleEnd(testModule) {
    clearTimeout(this.open.get(testModule.moduleId));
    this.open.delete(testModule.moduleId);
  }

  onTestRunEnd(testModules, unhandledErrors = []) {
    for (const timer of this.open.values()) clearTimeout(timer);
    const out = process.env[RUN_ERRORS_VAR];
    if (!out) return;
    const errors = [...unhandledErrors];
    const declaredToFail = [...(testModules ?? [])].filter((m) => [...m.children.allTests()].some((t) => t.options?.fails === true)).map((m) => m.moduleId);
    writeFileSync(out, JSON.stringify({ unhandledErrors: errors.length, messages: errors.map((e) => String(e?.message ?? e).split("\n")[0]), declaredToFail }));
  }
}

/**
 * One nested vitest run: the default and JSON reporters and the run-errors
 * reporter (THE RUNNER'S OWN ERRORS). `unhandled` is the number of the run's
 * unhandled errors, null when no record was written; `requireRecord` makes a
 * missing record a run error (runError).
 */
function vitest(cwd, argv, out, env, { requireRecord = false } = {}) {
  const record = `${out}.run-errors.json`;
  const r = spawnSync("pnpm", ["exec", ...argv, "--reporter=default", "--reporter=json", `--reporter=${fileURLToPath(import.meta.url)}`, `--outputFile.json=${out}`], { cwd, stdio: "inherit", env: { ...env, [RUN_ERRORS_VAR]: record } });
  let report = null;
  try {
    report = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    // no report: vitest died before writing it
  }
  let unhandled = null;
  let unhandledMessages = [];
  let declaredToFail = [];
  try {
    const doc = JSON.parse(readFileSync(record, "utf8"));
    if (Number.isInteger(doc?.unhandledErrors)) ({ unhandledErrors: unhandled, messages: unhandledMessages = [] } = doc);
    if (Array.isArray(doc?.declaredToFail)) declaredToFail = doc.declaredToFail.filter((f) => typeof f === "string");
  } catch {
    // no record: the run-errors reporter did not run (a stand-in for vitest, or a run that died)
  }
  // What spawnSync really gave: an exit status, or the signal that ended the run, or the error that kept it from starting.
  return { status: r.status, signal: r.signal ?? null, error: r.error ?? null, report, unhandled, unhandledMessages, requireRecord, declaredToFail };
}

const snippet = (files, issue = DEFAULT_ISSUE) => files.map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(issue)},`);

/** A `--shard` value `<i>/<n>` as `{ index, count }`; throws on anything else. */
export function parseShard(value) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(value));
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`--shard takes <i>/<n> with 1 <= i <= n, not ${JSON.stringify(value)}`);
  return { index: Number(m[1]), count: Number(m[2]) };
}

/** --run: plain suites shard pass 1, groups shard whole members. */
export function runSuite({ root = REPO_ROOT, env = process.env, suite: name = "root", shard = null } = {}) {
  const suite = suiteOf(name);
  if (suite.group && shard) {
    if (!suite.parts) throw new Error(`--shard is not taken by the suite "${name}"`);
    if (shard.count !== suite.parts) throw new Error(`${name} requires --shard <i>/${suite.parts}, got ${shard.index}/${shard.count}`);
  }
  const check = runCheck({ root, env, suite: name });
  if (!check.ok) return check;
  // Pass 1 enforces assertions in every suite; only the unit suites' lists take records (see A TEST THAT ASSERTS NOTHING HERE).
  const recordable = TEST_RECORD_SUITES.includes(name);
  const tests = recordable ? check.tests : NO_RECORDS;
  if (!suite.group) {
    const r = runPasses({ root, suite, files: check.files, shard, proven: check.proven, everywhere: check.everywhere, tests, recordable });
    return { ok: r.ok, lines: [...check.lines, ...r.lines] };
  }
  let ok = true;
  const lines = [];
  const members = Object.keys(check.members);
  const selected = shard ? shareOf(members, shard) : members.sort();
  if (shard) console.log(`${suite.tag} shard ${shard.index}/${shard.count} takes ${selected.length} of ${members.length}: ${selected.join(", ")}`);
  for (const member of selected) {
    const one = packageSuite(suite, member, check.envs?.[member]);
    const r = runPasses({ root, suite: one, files: check.members[member], shard: null, proven: check.proven, everywhere: rowsOfMember(check.everywhere, one), tests: testsOfMember(tests, one), recordable });
    ok = ok && r.ok;
    lines.push(...r.lines);
  }
  return { ok, lines: [...check.lines, ...lines] };
}

/** Both passes of one suite (one folder) over its listed `files`. */
function runPasses({ root, suite, files, shard, proven = new Set(), everywhere = {}, tests = NO_RECORDS, recordable = true }) {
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

  const part = shard ? ` shard ${shard.index}/${shard.count}` : "";
  const shardArgs = shard ? [`--shard=${shard.index}/${shard.count}`] : [];
  // Every pass names the same readers report, the signal (THE SIGNAL).
  const readers = join(dir, "readers.txt");
  const ranFiles = new Set();
  const env = passEnv(suite, process.env, readers);
  // A single test file that its own list names leaves nothing for pass 1: pass 2 runs it.
  const passOne = !(suite.only && listed.length);
  if (!passOne) lines.push(`${tag} pass 1: the file is listed; it runs in pass 2 only.`);
  else console.log(`${tag} pass 1${part}: \`${base.join(" ")}${shardArgs.length ? ` ${shardArgs[0]}` : ""}\` in ${suite.dir} without the ${both}`);
  // Pass 1 enforces assertions in every suite (A TEST THAT ASSERTS NOTHING HERE).
  const enforcing = true;
  const first = passOne ? vitest(cwd, [...base, ...shardArgs, ...local.flatMap((f) => ["--exclude", literalGlob(f)]), ...(enforcing ? ENFORCING_ARGS : [])], join(dir, "pass1.json"), env, { requireRecord: enforcing }) : null;
  if (first?.report) for (const f of reportRows(first.report, root).keys()) ranFiles.add(f);
  // Every file of pass 1 must pass: a strict run (rule 2). A single test file's run may report only that file.
  const firstError = passOne ? runError(first, { strict: true, root, ...(suite.only ? { asked: [suite.only] } : { excluded: [...listed, ...named] }) }) : null;
  if (firstError) {
    ok = false;
    lines.push(`${tag} FAIL — pass 1: ${firstError.message}.`);
  }
  // A run that breaks rule 1 is not judged file by file.
  const firstStatuses = !passOne || (firstError && firstError.rule <= 1) ? null : fileStatuses(first.report, root, { enforcing });
  // A single test file that its run does not report did not run, so it did not pass.
  const notRun = Boolean(firstStatuses && suite.only && !firstStatuses.has(suite.only));
  if (notRun) {
    ok = false;
    lines.push(`${tag} FAIL — pass 1: the file ${suite.only} is not in the run's report (not run).`);
  }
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
        // The root integration files list takes no `skippedInBothTrees`: one way only.
        `${tag} RECORD each of them in ${list}, ${suite.only ? "the one way this list takes" : "one of two ways"}:`,
        `${tag}   A file that needs an optional extension goes in \`files\` with the issue that moves its proof into the extension, and in \`fullySkipped\`.`,
        ...(suite.only ? [] : [`${tag}   A file that never runs in this job, with or without the extensions (an env flag or live service the job does not set, a manual proof, a describe.skip), goes in \`skippedInBothTrees\` with the reason, not an issue.`]),
        ...snippet(skipped),
      );
    }
  } else if (passOne && !firstError && !notRun) {
    lines.push(`${tag} pass 1${part} OK — ${firstStatuses.size} test file(s) ran and pass with only the required extensions, ${both} excluded.`);
  }

  if (shard && shard.index !== 1) {
    lines.push(`${tag} pass 2 (the ${both}, alone) runs in shard 1, not in${part}.`);
  } else if (listed.length || named.length) {
    console.log(`${tag} pass 2: the ${both}, alone; each listed file must still fail, each file skipped in both trees must still be fully skipped`);
    // The rows expected to fail run apart from the rows expected to be skipped (the record table's required-only column).
    const expected = (f) => RECORDS[recordOf(f, { proven, bothTrees: everywhere })].requiredOnly;
    const runs = runsByExpectation([...listed, ...named], expected);
    const wrong = [];
    let runsOk = true;
    for (const [i, run] of runs.entries()) {
      const kind = run.strict ? "the files that must be fully skipped" : "the files that must still fail";
      // A single test file's command already names its one file.
      const second = vitest(cwd, [...base, ...(suite.only ? [] : run.files.map((f) => suitePath(suite, f)))], join(dir, `pass2-${i + 1}.json`), env);
      if (second.report) for (const f of reportRows(second.report, root).keys()) ranFiles.add(f);
      const error = runError(second, { strict: run.strict, root, asked: run.files });
      if (error) {
        runsOk = false;
        lines.push(`${tag} FAIL — pass 2, ${kind} (${run.files.length}): ${error.message}.`);
      }
      if (error && error.rule <= 1) continue; // rules 0 and 1: no file of the run is judged
      const inRun = new Set(run.files);
      const bothTrees = Object.fromEntries(Object.entries(everywhere).filter(([f]) => inRun.has(f)));
      wrong.push(...judgeRecords({ listed: listed.filter((f) => inRun.has(f)), proven, bothTrees }, fileStatuses(second.report, root)));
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
      lines.push(`${tag} pass 2 OK — every listed file still fails without the optional extensions (${listed.length - skippedListed}), or is fully skipped as \`fullySkipped\` names it (${skippedListed}); every file skipped in both trees is still fully skipped (${named.length}); in ${runs.length} run(s), each agreeing with its files.`);
    }
    ok = ok && runsOk;
  }
  if (passOne) {
    const r = judgeTestsOfFirstPass({ root, suite, firstStatuses, firstReport: first?.report, tests, recordable, part });
    ok = ok && r.ok;
    lines.push(...r.lines);
    const again = declaredToFailAgain({ root, suite, cwd, base, dir, env, firstStatuses, first, part });
    ok = ok && again.ok;
    lines.push(...again.lines);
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

/** What pass 1 tells the author of each wrong test (`<record>:<status>`). */
const TESTS_WRONG = {
  "unlisted:asserts nothing":
    "test(s) ran and asserted nothing with only the required extensions present (vitest's no-assertion error under --expect.requireAssertions). RECORD each by file and full test name in one of two kinds of",
  "returnsEarlyHere:asserts": "test(s) in `returnsEarlyHere` ran in pass 1 and did not assert nothing (they assert now, or no test of that name ran); REMOVE them from `returnsEarlyHere` in",
  "countsNothingAnywhere:asserts": "test(s) in `countsNothingAnywhere` ran in pass 1 and did not assert nothing (they assert now, or no test of that name ran); REMOVE them from `countsNothingAnywhere` in",
};
export const testsMessage = (record, status) => TESTS_WRONG[`${record}:${status}`];
/** What pass 1 of an integration suite tells the author of a test that asserts nothing (THE INTEGRATION LISTS TAKE NO RECORDS). */
export const NOT_RECORDABLE =
  "test(s) ran and asserted nothing with only the required extensions present (vitest's no-assertion error under --expect.requireAssertions); an integration list takes no records (no job with a database proves one in the full tree): make each test assert. The list is";
/** The records of a suite whose list takes none. */
export const NO_RECORDS = Object.freeze({ returnsEarlyHere: Object.freeze({}), countsNothingAnywhere: Object.freeze({}) });
/** How to record a test that asserts nothing, and how each record is proven. */
export const RECORD_HOW = [
  "`returnsEarlyHere` with the issue that moves its proof into the extension, when the test asserts with the extensions present (it returns early here): the full-tree proof runs it by name with --expect.requireAssertions and requires it to pass there;",
  "`countsNothingAnywhere` with a reason phrase (not an issue), when it asserts nothing with the extensions present too (its own throwing helper, node:assert, a type check): the full-tree proof requires the same no-assertion failure there.",
];

/**
 * A TEST DECLARED TO FAIL (see the header): the files pass 1 judged passed
 * that hold a test declared with `.fails` (the run-errors reporter's
 * `declaredToFail`) run again with pass 1's command WITHOUT ENFORCING_ARGS,
 * in pass 1's environment, and each must pass there (fileStatus). Returns
 * `{ ok, lines }`.
 */
function declaredToFailAgain({ root, suite, cwd, base, dir, env, firstStatuses, first, part }) {
  const { tag, list } = suite;
  if (!firstStatuses || !first) return { ok: true, lines: [] };
  const declared = new Set(recordedReaders((first.declaredToFail ?? []).join("\n"), root));
  const files = [...firstStatuses].filter(([f, st]) => st === "passed" && declared.has(f)).map(([f]) => f).sort();
  if (!files.length) return { ok: true, lines: [] };
  console.log(`${tag} pass 1${part}, again without ${REQUIRE_ASSERTIONS}: the ${files.length} passing file(s) that hold a test declared with \`.fails\``);
  const run = vitest(cwd, [...base, ...(suite.only ? [] : files.map((f) => suitePath(suite, f)))], join(dir, "pass1-fails.json"), env);
  const error = runError(run, { strict: true, root, asked: files });
  if (error) return { ok: false, lines: [`${tag} FAIL — pass 1, again without ${REQUIRE_ASSERTIONS} (the files with a test declared with \`.fails\`): ${error.message}.`] };
  const statuses = fileStatuses(run.report, root);
  const failed = files.filter((f) => statuses.get(f) !== "passed");
  if (!failed.length) return { ok: true, lines: [`${tag} pass 1${part}, again without ${REQUIRE_ASSERTIONS}: OK — ${files.length} file(s) with a test declared with \`.fails\` pass there.`] };
  return {
    ok: false,
    lines: [
      `${tag} FAIL — pass 1, again without ${REQUIRE_ASSERTIONS}: ${failed.length} file(s) with a test declared with \`.fails\` fail with only the required extensions present (a test declared to fail whose body ran to its end).`,
      `${tag} Fix them, or ADD them to ${list} with the issue that moves the proof into the extension:`,
      ...snippet(failed),
    ],
  };
}

/**
 * The tests of pass 1 in a unit suite (see A TEST THAT ASSERTS NOTHING HERE):
 * pass 1 ran with ENFORCING_ARGS; over the files it judged passed (fileStatus
 * with `enforcing`), every test whose testStatus is "asserts nothing" must
 * stand in a record, and every recorded test of those files must be one.
 * Returns `{ ok, lines }`.
 */
function judgeTestsOfFirstPass({ root, suite, firstStatuses, firstReport, tests, recordable, part }) {
  const { tag, list } = suite;
  const lines = [];
  if (!firstStatuses) return { ok: false, lines };
  const judged = new Set([...firstStatuses].filter(([, st]) => st === "passed").map(([f]) => f));
  const { found, unnamed } = noAssertionTests(firstReport, root, judged);
  let ok = true;
  if (unnamed.length) {
    ok = false;
    lines.push(`${tag} FAIL — pass 1: ${unnamed.length} test(s) asserted nothing and cannot be named: another test of the file has the same full name (or the name is empty); give each test of the file its own name:`, ...unnamed.map((t) => `  - ${testKey(t)}`));
  }
  const wrong = judgeRecords({ listed: [], tests, found, ran: judged }, new Map());
  const groups = new Map();
  for (const w of wrong) {
    const key = `${w.record}:${w.status}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(w);
  }
  for (const [key, ws] of groups) {
    ok = false;
    const [record] = key.split(":");
    if (record === "unlisted" && !recordable) {
      lines.push(`${tag} FAIL — pass 1: ${ws.length} ${NOT_RECORDABLE} ${list}:`, ...ws.map((w) => `  - ${testKey(w)}`));
    } else if (record === "unlisted") {
      lines.push(`${tag} FAIL — pass 1: ${ws.length} ${testsMessage("unlisted", "asserts nothing")} ${list}:`, ...RECORD_HOW.map((h) => `${tag}   ${h}`));
      const byFile = new Map();
      for (const w of ws) byFile.set(w.file, [...(byFile.get(w.file) ?? []), w.test]);
      for (const [file, names] of byFile) lines.push(`    ${JSON.stringify(file)}: { ${names.map((n) => `${JSON.stringify(n)}: "cinatra#<issue>" or "<reason>"`).join(", ")} },`);
    } else {
      lines.push(`${tag} FAIL — pass 1: ${ws.length} ${testsMessage(record, "asserts")} ${list}:`, ...ws.map((w) => `  - ${testKey(w)}`));
    }
  }
  if (ok) lines.push(`${tag} pass 1${part} tests OK — ${judged.size} passing test file(s) ran with ${REQUIRE_ASSERTIONS}; ${found.length} test(s) asserted nothing${recordable ? ", each recorded by name" : ""}.`);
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
const FULL_TREE_WRONG = { "skippedInBothTrees:ran": RUNS_WITH_EXTENSIONS, "fullySkipped:skipped": SKIPPED_WITH_EXTENSIONS };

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
 * integration list takes neither field; the root integration files list takes
 * `fullySkipped`, whose full-tree column is not proven here: see the header). Returns `{ rows, failures }`; a
 * failure is `{ suite, file, record, status, message }`.
 */
/** The suites whose lists the full-tree proof covers: every suite but the root integration ones, whose files need a database. */
export const FULL_TREE_SUITES = Object.freeze(Object.keys(SUITES).filter((name) => !["scripts", "tests"].includes(SUITES[name].key)));

export function proveSkippedInFullTree({ root = REPO_ROOT, env = process.env } = {}) {
  const rows = [];
  const failures = [];
  for (const name of FULL_TREE_SUITES) {
    const suite = suiteOf(name);
    if (!existsSync(join(root, suite.list))) continue;
    const text = readFileSync(join(root, suite.list), "utf8");
    const members = suite.group ? parseGroupList(text, suite.key) : { [suite.dir]: parseList(text) };
    const proven = parseFullySkipped(text, Object.values(members).flatMap((f) => Object.keys(f)));
    const bothTrees = parseSkippedInBothTrees(text, Object.values(members).flatMap((f) => Object.keys(f)), suite.group ? suite.key : null);
    for (const member of Object.keys(members).sort()) {
      const one = suite.group ? packageSuite(suite, member) : suite;
      const named = [...Object.keys(rowsOfMember(bothTrees, one)), ...Object.keys(members[member]).filter((f) => proven.has(f))].sort();
      if (!named.length) continue;
      const dir = mkdtempSync(join(tmpdir(), "required-only-full-"));
      const rowsFrom = rows.length;
      const failuresFrom = failures.length;
      // The rows that must be skipped run apart from the rows that must run (the record table's full-tree column).
      const runs = runsByExpectation(named, (f) => RECORDS[recordOf(f, { proven, bothTrees })].fullTree);
      for (const [i, run] of runs.entries()) {
        const r = vitest(join(root, one.dir), [...suiteArgv(root, one), ...run.files.map((f) => suitePath(one, f))], join(dir, `full-${i + 1}.json`), fullTreeEnv(env));
        const error = runError(r, { strict: run.strict, root, asked: run.files });
        // Rule 1: no file of the run is judged; rules 2 and 3: the run fails, each file of it with the run's verdict.
        const byFile = error ? new Map() : reportRows(r.report, root);
        for (const file of run.files) {
          rows.push(file);
          const record = recordOf(file, { proven, bothTrees });
          if (error) {
            failures.push({ suite: one.name, file, record, status: "run error", message: error.message });
            continue;
          }
          const status = byFile.has(file) ? fullTreeStatus(byFile.get(file)) : "unjudged";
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

/** A `-t` pattern that matches exactly the given full test names (each escaped). */
export const exactNamePattern = (names) => `^(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
/** The verdict on a test proof run that ran a test it was not asked for. */
export const NOT_ASKED_TEST = "the run reported a test it was not asked for";
/** What each wrong cell of the test proof is (`<record>:<status>`). */
const TEST_PROOF_WRONG = {
  "returnsEarlyHere:asserts nothing": "it asserts nothing with the extensions present as well: it belongs in `countsNothingAnywhere` with a reason, not in `returnsEarlyHere`",
  "returnsEarlyHere:skipped": "it did not run with the extensions present (skipped or todo), so it proves nothing there either: fix the test, it cannot stand in `returnsEarlyHere`",
  "returnsEarlyHere:failed": "it fails with the extensions present (read the vitest output above)",
  "countsNothingAnywhere:passed": "it asserts with the extensions present: it was misrecorded, it belongs in `returnsEarlyHere` with the issue that moves its proof into the extension",
  "countsNothingAnywhere:skipped": "it did not run with the extensions present (skipped or todo), so the proof cannot show it asserts nothing there",
  "countsNothingAnywhere:failed": "it fails with the extensions present for another reason than asserting nothing (read the vitest output above)",
  "*:not found": "no test of that full name is in the file any more (renamed or removed): REMOVE the record",
  "*:ambiguous": "more than one test of the file has that full name: it cannot be proven by name",
  "*:unjudged": "the run did not report the file (read the vitest output above)",
};
const testProofMessage = (record, status) => TEST_PROOF_WRONG[`${record}:${status}`] ?? TEST_PROOF_WRONG[`*:${status}`];

/**
 * The full-tree column of the two test records (see A TEST THAT ASSERTS
 * NOTHING HERE): per recorded file of the unit suites' lists, one vitest run
 * of its `returnsEarlyHere` tests and one of its `countsNothingAnywhere` tests
 * (runsByExpectation), each with the suite's own command in its folder, the
 * file alone, REQUIRE_ASSERTIONS and `-t` exactNamePattern, in fullTreeEnv.
 * A run that does not agree with its file (runError), that reports an error
 * outside the file's tests, or that ran a test it was not asked for fails each
 * of its tests with status "run error"; otherwise each test's testStatus must
 * be the one RECORDS requires. Returns `{ rows, failures }`: rows
 * `{ suite, file, test }`, a failure `{ suite, file, test, record, status, message }`.
 */
export function proveTestRecordsInFullTree({ root = REPO_ROOT, env = process.env } = {}) {
  const rows = [];
  const failures = [];
  for (const name of TEST_RECORD_SUITES) {
    const suite = suiteOf(name);
    if (!existsSync(join(root, suite.list))) continue;
    const text = readFileSync(join(root, suite.list), "utf8");
    const members = suite.group ? parseGroupList(text, suite.key) : { [suite.dir]: parseList(text) };
    const tests = parseTestRecords(text, { suiteName: name });
    const recorded = [...new Set(TEST_RECORD_KINDS.flatMap((k) => Object.keys(tests[k])))].sort();
    for (const file of recorded) {
      const member = suite.group ? Object.keys(members).find((m) => file.startsWith(`${m}/`)) : suite.dir;
      const one = suite.group ? (member ? packageSuite(suite, member) : null) : suite;
      const asked = TEST_RECORD_KINDS.flatMap((k) => Object.keys(tests[k][file] ?? {}).map((test) => ({ file, test, record: k })));
      const fail = (t, status, message) => failures.push({ suite: one?.name ?? name, file, test: t.test, record: t.record, status, message });
      for (const t of asked) rows.push({ suite: one?.name ?? name, file, test: t.test });
      if (!one || suitePath(one, file) === null) {
        for (const t of asked) fail(t, "run error", `the file is outside the suite's folders`);
        continue;
      }
      const dir = mkdtempSync(join(tmpdir(), "required-only-tests-"));
      const runs = runsByExpectation(asked.map((t) => t.test), (test) => RECORDS[recordOf(file, { tests, test })].fullTree);
      for (const [i, run] of runs.entries()) {
        const names = run.files; // runsByExpectation groups any keys; here the full test names
        const inRun = asked.filter((t) => names.includes(t.test));
        const r = vitest(join(root, one.dir), [...suiteArgv(root, one), suitePath(one, file), ...ENFORCING_ARGS, "-t", exactNamePattern(names)], join(dir, `tests-${i + 1}.json`), fullTreeEnv(env), { requireRecord: true });
        let error = runError(r, { strict: run.strict, root, asked: [file] });
        const row = error ? null : reportRows(r.report, root).get(file);
        const all = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
        if (!error && row?.message) error = { message: `${RUNNER_ERROR}: the file failed outside its tests (${firstLine(row.message)})` };
        const extra = all.filter((t) => (t?.status === "passed" || t?.status === "failed") && !names.includes(String(t?.fullName ?? "")));
        if (!error && extra.length) error = { message: `${NOT_ASKED_TEST}: ${extra.map((t) => JSON.stringify(String(t.fullName))).join(", ")}` };
        for (const t of inRun) {
          if (error) {
            fail(t, "run error", error.message);
            continue;
          }
          const same = all.filter((u) => String(u?.fullName ?? "") === t.test);
          const status = !row ? "unjudged" : same.length === 0 ? "not found" : same.length > 1 ? "ambiguous" : testStatus(same[0]);
          if (status !== RECORDS[t.record].fullTree) fail(t, status, testProofMessage(t.record, status));
        }
      }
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
 * The files of `signalReaders` and `machinery` that neither the root suite nor
 * a root integration tier runs, by their own file lists (suiteFiles: `vitest
 * list --filesOnly` with their commands): "listed, but no required-only suite
 * runs it".
 */
export function listedReadersNotRun(root = REPO_ROOT) {
  const { readers, machinery } = parseReadersList(readFileSync(join(root, READERS_LIST_REL), "utf8"));
  const without = (files, suite) => {
    const runs = new Set(suiteFiles(root, suite));
    return files.filter((f) => !runs.has(f));
  };
  let left = without([...Object.keys(readers), ...Object.keys(machinery)], suiteOf("root"));
  // The tiers of the root integration list, one after the other, only while a file is left.
  const tiers = suiteOf("root-integration");
  if (left.length && existsSync(join(root, tiers.list))) {
    for (const member of Object.keys(parseGroupList(readFileSync(join(root, tiers.list), "utf8"), tiers.key))) {
      if (!left.length) break;
      left = without(left, packageSuite(tiers, member));
    }
  }
  return left.sort();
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
