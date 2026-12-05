// A core test that asserts nothing in the required-only tree is recorded by
// name and proven in the full tree (cinatra#5525). These tests drive the
// script's real entry points (runSuite, runCheck, proveTestRecordsInFullTree)
// on made-up repositories whose test files run under vitest itself: pass 1
// runs with --expect.requireAssertions, every test that asserts nothing must
// stand in `returnsEarlyHere` or `countsNothingAnywhere` by file and full test
// name (cinatra#5618: every file pass 1 runs, none selected by its text), and the test proof runs each recorded test by name with
// the made-up extension present.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const mod = () => import("../required-only-root-suite.mjs");
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (root, ...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
const text = (r) => r.lines.join("\n");
const RUN = 180_000;

const EXT = "extensions/example-org/absent-agent/package.json";
const EARLY_NAME = "where it is on disk reads the example-org extension";
// A test that returns early when a made-up extension's folder is absent, and one that asserts.
const EARLY = [
  'import { existsSync } from "node:fs";',
  'import { describe, expect, it } from "vitest";',
  `const present = () => existsSync(new URL("../${EXT}", import.meta.url));`,
  'describe("where it is on disk", () => {',
  '  it("reads the example-org extension", () => {',
  "    if (!present()) return;",
  "    expect(present()).toBe(true);",
  "  });",
  "});",
  'it("asserts", () => expect(1).toBe(1));',
  "",
].join("\n");
// The same test, skipped with the extension present, while the other test of the file passes there.
const SKIP_IF = EARLY.replace('  it("reads', '  it.skipIf(present())("reads');
// A test that asserts through its own throwing helper, without `expect`, in both trees.
const HELPER_NAME = "checks one plus one with its own helper";
const HELPER = ['import { it } from "vitest";', "const check = (ok, what) => { if (!ok) throw new Error(what); };", `it("${HELPER_NAME}", () => check(1 + 1 === 2, "the sum"));`, ""].join("\n");

/** A made-up repository with a root suite (`vitest run`) and its list; vitest comes from this repository. */
async function suiteRepo(tests, list = {}) {
  const { LIST_REL, REPO_ROOT } = await mod();
  const root = mkdtempSync(join(tmpdir(), "required-only-tests-"));
  dirs.push(root);
  write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run" } }));
  // The repository's own setting (pnpm-workspace.yaml): pnpm 11 runs no implicit install before the nested `pnpm exec`.
  write(root, "pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n");
  write(root, ".gitignore", "node_modules\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  for (const [rel, body] of Object.entries(tests)) write(root, rel, body);
  write(root, LIST_REL, JSON.stringify({ note: "test", files: {}, ...list }));
  write(root, "scripts/ci/required-only-signal-readers.list.json", JSON.stringify({ note: "test", signalReaders: {} }));
  return root;
}
/** The same repository with the made-up extension present: the full tree. */
const withExtension = (root) => {
  write(root, EXT, "{}\n");
  return root;
};

let ready;
const load = async () => {
  ready = await mod();
  expect(ready.REQUIRE_ASSERTIONS).toBe("--expect.requireAssertions");
  expect(typeof ready.proveTestRecordsInFullTree).toBe("function");
  return ready;
};

describe("a test that returns early in the required-only tree (cinatra#5525)", () => {
  it("unrecorded, it fails the run by file and full test name; recorded in `returnsEarlyHere`, the run passes and the proof passes in the full tree", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const bare = runSuite({ root: await suiteRepo({ "src/early.test.mjs": EARLY }), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toMatch(/pass 1 OK/);
    expect(text(bare)).toContain(`"src/early.test.mjs": { ${JSON.stringify(EARLY_NAME)}:`);
    expect(text(bare)).not.toMatch(/"asserts":/);

    const list = { returnsEarlyHere: { "src/early.test.mjs": { [EARLY_NAME]: "cinatra#4853" } } };
    const root = await suiteRepo({ "src/early.test.mjs": EARLY }, list);
    const recorded = runSuite({ root, env: {} });
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toMatch(/pass 1 tests OK — 1 passing test file\(s\) ran with --expect\.requireAssertions; 1 test\(s\) asserted nothing, each recorded by name/);
    expect(proveTestRecordsInFullTree({ root: withExtension(root), env: process.env })).toEqual({ rows: [{ suite: "root", file: "src/early.test.mjs", test: EARLY_NAME }], failures: [] });
  }, RUN);

  it("recorded in `returnsEarlyHere` and skipped in the full tree while another test of its file passes there, the proof fails it by name", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const root = await suiteRepo({ "src/early.test.mjs": SKIP_IF }, { returnsEarlyHere: { "src/early.test.mjs": { [EARLY_NAME]: "cinatra#4853" } } });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(true);
    const proof = proveTestRecordsInFullTree({ root: withExtension(root), env: process.env });
    expect(proof.failures).toEqual([expect.objectContaining({ file: "src/early.test.mjs", test: EARLY_NAME, record: "returnsEarlyHere", status: "skipped" })]);
    expect(proof.failures[0].message).toMatch(/did not run with the extensions present/);
  }, RUN);

  it("recorded in `countsNothingAnywhere` while it asserts in the full tree, the proof says it was misrecorded", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const root = await suiteRepo({ "src/early.test.mjs": EARLY }, { countsNothingAnywhere: { "src/early.test.mjs": { [EARLY_NAME]: "asserts by other means" } } });
    expect(runSuite({ root, env: {} }).ok).toBe(true);
    const proof = proveTestRecordsInFullTree({ root: withExtension(root), env: process.env });
    expect(proof.failures).toEqual([expect.objectContaining({ test: EARLY_NAME, record: "countsNothingAnywhere", status: "passed" })]);
    expect(proof.failures[0].message).toMatch(/misrecorded, it belongs in `returnsEarlyHere`/);
  }, RUN);
});

describe("every file pass 1 runs is judged, none selected by its text (cinatra#5618)", () => {
  // A loop over the made-up extensions on disk that runs zero times without them, in a file that holds no `existsSync`.
  const LOOP_NAME = "every example-org extension folder has a name";
  const LOOP = [
    'import { readdirSync } from "node:fs";',
    'import { expect, it } from "vitest";',
    'const found = () => { try { return readdirSync(new URL("../extensions/example-org/", import.meta.url)); } catch { return []; } };',
    `it(${JSON.stringify(LOOP_NAME)}, () => { for (const name of found()) expect(name).toBeTruthy(); });`,
    'it("asserts", () => expect(1).toBe(1));',
    "",
  ].join("\n");
  const LOOP_LIST = { returnsEarlyHere: { "src/loop.test.mjs": { [LOOP_NAME]: "cinatra#4853" } } };

  it("a loop that runs zero times and asserts nothing fails the run unless recorded, with one line to paste per file", async () => {
    const { runSuite } = await load();
    expect(LOOP).not.toMatch(/existsSync/);
    const bare = runSuite({ root: await suiteRepo({ "src/loop.test.mjs": LOOP }), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toMatch(/pass 1 OK/);
    expect(text(bare)).toContain(`    "src/loop.test.mjs": { ${JSON.stringify(LOOP_NAME)}: "cinatra#<issue>" or "<reason>" },`);
    expect(text(bare)).not.toMatch(/"asserts":/);
  }, RUN);

  it("recorded in `returnsEarlyHere`, the run passes; the full-tree proof passes where the loop asserts and fails where it still runs zero times", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const root = await suiteRepo({ "src/loop.test.mjs": LOOP }, LOOP_LIST);
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/pass 1 tests OK — 1 passing test file\(s\) ran with --expect\.requireAssertions; 1 test\(s\) asserted nothing/);
    const empty = proveTestRecordsInFullTree({ root, env: process.env });
    expect(empty.failures).toEqual([expect.objectContaining({ file: "src/loop.test.mjs", test: LOOP_NAME, record: "returnsEarlyHere", status: "asserts nothing" })]);
    expect(proveTestRecordsInFullTree({ root: withExtension(root), env: process.env })).toEqual({ rows: [{ suite: "root", file: "src/loop.test.mjs", test: LOOP_NAME }], failures: [] });
  }, RUN);

  it("a real failure beside a recorded no-assertion test in one file is still a failure of pass 1", async () => {
    const { runSuite } = await load();
    const both = LOOP.replace('it("asserts", () => expect(1).toBe(1));', 'it("fails for real", () => expect(1).toBe(2));');
    const r = runSuite({ root: await suiteRepo({ "src/loop.test.mjs": both }, LOOP_LIST), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 \(vitest exit 1\): 1 file\(s\) fail with only the required extensions present[\s\S]*"src\/loop\.test\.mjs"/);
  }, RUN);

  it("the installed vitest marks a test that made no assertion with exactly NO_ASSERTION_MESSAGE, its only failure message", async () => {
    const { NO_ASSERTION_MESSAGE, ENFORCING_ARGS, testStatus } = await load();
    const root = await suiteRepo({ "src/loop.test.mjs": LOOP });
    const out = join(root, "report.json");
    try {
      execFileSync(join(root, "node_modules/.bin/vitest"), ["run", ...ENFORCING_ARGS, "--reporter=json", `--outputFile.json=${out}`], { cwd: root, stdio: "ignore", env: { ...process.env, CINATRA_REQUIRED_ONLY_READERS: "" } });
    } catch {
      // exit 1: the test failed, as it must
    }
    const t = JSON.parse(readFileSync(out, "utf8")).testResults[0].assertionResults.find((a) => a.fullName === LOOP_NAME);
    expect(t.status).toBe("failed");
    expect(t.failureMessages.length).toBe(1);
    expect(t.failureMessages[0].split("\n")[0]).toBe(`Error: ${NO_ASSERTION_MESSAGE}`);
    expect(testStatus(t)).toBe("asserts nothing");
  }, RUN);
});

describe("a test file that asserts only through node:assert (cinatra#5618)", () => {
  const NODE_NAME = "adds one and one with node:assert";
  const NODE = ['import assert from "node:assert/strict";', 'import { it } from "vitest";', `it(${JSON.stringify(NODE_NAME)}, () => assert.equal(1 + 1, 2));`, ""].join("\n");

  it("unrecorded it fails the run; recorded in `countsNothingAnywhere` the run passes and the proof confirms it in the full tree", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const bare = runSuite({ root: await suiteRepo({ "src/node.test.mjs": NODE }), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toContain(`    "src/node.test.mjs": { ${JSON.stringify(NODE_NAME)}:`);
    const root = await suiteRepo({ "src/node.test.mjs": NODE }, { countsNothingAnywhere: { "src/node.test.mjs": { [NODE_NAME]: "asserts through node:assert" } } });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(proveTestRecordsInFullTree({ root: withExtension(root), env: process.env })).toEqual({ rows: [{ suite: "root", file: "src/node.test.mjs", test: NODE_NAME }], failures: [] });
  }, RUN);
});

describe("a test that asserts nothing in both trees (cinatra#5525)", () => {
  it("unrecorded, it fails the run with a message that names both kinds and how each is proven", async () => {
    const { runSuite, RECORD_HOW } = await load();
    const r = runSuite({ root: await suiteRepo({ "src/helper.test.mjs": HELPER }), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(RECORD_HOW.join("\n")).toMatch(/`returnsEarlyHere` with the issue[\s\S]*runs it by name[\s\S]*`countsNothingAnywhere` with a reason phrase[\s\S]*same no-assertion failure there/);
    for (const how of RECORD_HOW) expect(text(r)).toContain(how);
    expect(text(r)).toContain(`"src/helper.test.mjs": { ${JSON.stringify(HELPER_NAME)}:`);
  }, RUN);

  it("recorded in `countsNothingAnywhere`, the run passes and the proof confirms the same failure in the full tree; recorded in `returnsEarlyHere`, the proof fails it", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const nothing = await suiteRepo({ "src/helper.test.mjs": HELPER }, { countsNothingAnywhere: { "src/helper.test.mjs": { [HELPER_NAME]: "asserts through its own throwing helper" } } });
    const r = runSuite({ root: nothing, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(proveTestRecordsInFullTree({ root: withExtension(nothing), env: process.env })).toEqual({ rows: [{ suite: "root", file: "src/helper.test.mjs", test: HELPER_NAME }], failures: [] });

    const early = await suiteRepo({ "src/helper.test.mjs": HELPER }, { returnsEarlyHere: { "src/helper.test.mjs": { [HELPER_NAME]: "cinatra#4853" } } });
    expect(runSuite({ root: early, env: {} }).ok).toBe(true);
    const proof = proveTestRecordsInFullTree({ root: withExtension(early), env: process.env });
    expect(proof.failures).toEqual([expect.objectContaining({ test: HELPER_NAME, record: "returnsEarlyHere", status: "asserts nothing" })]);
    expect(proof.failures[0].message).toMatch(/belongs in `countsNothingAnywhere`/);
  }, RUN);
});

describe("a stale record, a nested run that does not agree, and the base guard (cinatra#5525)", () => {
  it("a recorded test that asserts in pass 1, or that is not in its file, fails the run as stale; the proof fails the missing one as not found", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const list = { returnsEarlyHere: { "src/early.test.mjs": { [EARLY_NAME]: "cinatra#4853", asserts: "cinatra#4853", "no such test": "cinatra#4853" } } };
    const root = await suiteRepo({ "src/early.test.mjs": EARLY }, list);
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/2 test\(s\) in `returnsEarlyHere` ran in pass 1 and did not assert nothing[\s\S]*- src\/early\.test\.mjs > "asserts"\n {2}- src\/early\.test\.mjs > "no such test"/);
    const proof = proveTestRecordsInFullTree({ root: withExtension(root), env: process.env });
    expect(proof.failures).toEqual([expect.objectContaining({ test: "no such test", status: "not found" })]);
  }, RUN);

  it("a test proof run that is killed, or that reports a test it was not asked for, is a run error for each asked test", async () => {
    const { proveTestRecordsInFullTree, DID_NOT_END, NOT_ASKED_TEST } = await load();
    const list = { countsNothingAnywhere: { "src/helper.test.mjs": { [HELPER_NAME]: "asserts through its own throwing helper" } } };
    const killed = await suiteRepo({ "src/helper.test.mjs": HELPER }, list);
    write(killed, "bin/pnpm", "#!/bin/sh\nkill -9 $$\n");
    execFileSync("chmod", ["755", join(killed, "bin/pnpm")]);
    const dead = proveTestRecordsInFullTree({ root: killed, env: { ...process.env, PATH: `${join(killed, "bin")}:${process.env.PATH}` } });
    expect(dead.failures).toEqual([expect.objectContaining({ test: HELPER_NAME, status: "run error" })]);
    expect(dead.failures[0].message).toContain(`${DID_NOT_END}: signal SIGKILL`);

    // A stand-in for vitest whose report holds the asked test and one more.
    const other = await suiteRepo({ "src/helper.test.mjs": HELPER }, list);
    const fake = [
      "#!/usr/bin/env node",
      // The made-up package is an ES module scope: no `require` there.
      'const fs = process.getBuiltinModule("node:fs"), path = process.getBuiltinModule("node:path");',
      'const out = process.argv.find((a) => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      'const failed = { status: "failed", fullName: process.env.ASKED, failureMessages: ["Error: expected any number of assertion, but got none\\n    at x"] };',
      'const testResults = [{ name: path.join(process.cwd(), "src/helper.test.mjs"), status: "failed", message: "", assertionResults: [failed, { status: "passed", fullName: "another", failureMessages: [] }] }];',
      "fs.writeFileSync(out, JSON.stringify({ success: false, numFailedTestSuites: 1, numFailedTests: 1, testResults }));",
      // It stands in for the run-errors reporter too: no unhandled error.
      'fs.writeFileSync(process.env.CINATRA_REQUIRED_ONLY_RUN_ERRORS, JSON.stringify({ unhandledErrors: 0, messages: [] }));',
      "process.exit(1);",
    ].join("\n");
    write(other, "bin/pnpm", `${fake}\n`);
    execFileSync("chmod", ["755", join(other, "bin/pnpm")]);
    const extra = proveTestRecordsInFullTree({ root: other, env: { ...process.env, ASKED: HELPER_NAME, PATH: `${join(other, "bin")}:${process.env.PATH}` } });
    expect(extra.failures).toEqual([expect.objectContaining({ test: HELPER_NAME, status: "run error", message: `${NOT_ASKED_TEST}: "another"` })]);
  }, RUN);

  it("the base guard refuses a test added to `returnsEarlyHere` against a base that records tests by name, and takes a shrink", async () => {
    const { runCheck, LIST_REL, SCRIPT_REL, REPO_ROOT, TEST_RECORD_RULE } = await load();
    const root = await suiteRepo({ "src/early.test.mjs": EARLY, "src/b.test.mjs": EARLY }, { returnsEarlyHere: { "src/b.test.mjs": { [EARLY_NAME]: "cinatra#4853" } } });
    write(root, SCRIPT_REL, readFileSync(join(REPO_ROOT, SCRIPT_REL), "utf8"));
    expect(readFileSync(join(root, SCRIPT_REL), "utf8")).toContain(TEST_RECORD_RULE);
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "config", "user.name", "t");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    const env = { REQUIRED_ONLY_LIST_BASE: "HEAD" };
    write(root, LIST_REL, JSON.stringify({ note: "test", files: {}, returnsEarlyHere: { "src/b.test.mjs": { [EARLY_NAME]: "cinatra#4853" }, "src/early.test.mjs": { [EARLY_NAME]: "cinatra#4853" } } }));
    const grown = runCheck({ root, env });
    expect(grown.ok, text(grown)).toBe(false);
    expect(text(grown)).toMatch(/GREW[\s\S]*\+ src\/early\.test\.mjs > "where it is on disk reads the example-org extension"[\s\S]*`returnsEarlyHere` only shrinks/);
    write(root, LIST_REL, JSON.stringify({ note: "test", files: {} }));
    expect(runCheck({ root, env }).ok).toBe(true);
  });

  it("--check refuses a record of a listed file, a test in both kinds, an issue as a reason, and the records in an integration list", async () => {
    const { parseTestRecords } = await load();
    const both = { returnsEarlyHere: { "src/a.test.mjs": { t: "cinatra#1" } }, countsNothingAnywhere: { "src/a.test.mjs": { t: "a reason" } } };
    expect(() => parseTestRecords(JSON.stringify(both))).toThrow(/stands in both/);
    expect(() => parseTestRecords(JSON.stringify({ returnsEarlyHere: { "src/a.test.mjs": { t: "cinatra#1" } } }), { notRun: ["src/a.test.mjs"] })).toThrow(/do not run in pass 1/);
    expect(() => parseTestRecords(JSON.stringify({ countsNothingAnywhere: { "src/a.test.mjs": { t: "cinatra#1" } } }))).toThrow(/empty or an issue/);
    expect(() => parseTestRecords(JSON.stringify({ returnsEarlyHere: { "src/a.test.mjs": { t: "soon" } } }))).toThrow(/not of the form repo#N/);
    for (const suiteName of ["agents-integration", "root-integration"]) {
      expect(() => parseTestRecords(JSON.stringify({ countsNothingAnywhere: { "src/a.test.mjs": { t: "a reason" } } }), { suiteName })).toThrow(/unit suites only/);
    }
  });
});

describe("a runner-level error in a run that expects failing tests (cinatra#5525)", () => {
  // A diagnostic hook that runs only when a test fails and leaves a rejected promise unhandled.
  const HOOK = 'onTestFailed(() => { Promise.reject(new Error("diagnostic hook")); });';
  const EARLY_HOOKED = EARLY.replace('import { describe, expect, it } from "vitest";', 'import { describe, expect, it, onTestFailed } from "vitest";').replace("    if (!present()) return;", `    ${HOOK}\n    if (!present()) return;`);
  const HELPER_HOOKED = HELPER.replace('import { it } from "vitest";', 'import { it, onTestFailed } from "vitest";').replace('() => check(1 + 1 === 2, "the sum"));', `() => { ${HOOK} check(1 + 1 === 2, "the sum"); });`);

  it("pass 1: a recorded early return whose failure hook leaves an unhandled rejection is a run error, not green; without the hook the run is accepted", async () => {
    const { runSuite, UNHANDLED } = await load();
    const list = { returnsEarlyHere: { "src/early.test.mjs": { [EARLY_NAME]: "cinatra#4853" } } };
    const r = runSuite({ root: await suiteRepo({ "src/early.test.mjs": EARLY_HOOKED }, list), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain(`pass 1: ${UNHANDLED}`);
    const clean = runSuite({ root: await suiteRepo({ "src/early.test.mjs": EARLY }, list), env: {} });
    expect(clean.ok, text(clean)).toBe(true);
  }, RUN);

  it("the test proof: a recorded test whose expected no-assertion failure comes with an unhandled rejection is a run error; without the hook it is confirmed", async () => {
    const { proveTestRecordsInFullTree, UNHANDLED } = await load();
    const list = { countsNothingAnywhere: { "src/helper.test.mjs": { [HELPER_NAME]: "asserts through its own throwing helper" } } };
    const proof = proveTestRecordsInFullTree({ root: withExtension(await suiteRepo({ "src/helper.test.mjs": HELPER_HOOKED }, list)), env: process.env });
    expect(proof.failures).toEqual([expect.objectContaining({ test: HELPER_NAME, status: "run error" })]);
    expect(proof.failures[0].message).toContain(UNHANDLED);
    const clean = proveTestRecordsInFullTree({ root: withExtension(await suiteRepo({ "src/helper.test.mjs": HELPER }, list)), env: process.env });
    expect(clean.failures).toEqual([]);
  }, RUN);
});

describe("a run that enforces assertions never stops early (cinatra#5525)", () => {
  // A suite whose config stops at the first failure.
  const BAIL = "export default { test: { bail: 1 } };\n";
  const HEAD = ['import { existsSync } from "node:fs";', 'import { expect, it } from "vitest";', `const present = () => existsSync(new URL("../${EXT}", import.meta.url));`];
  // A recorded test that asserts nothing in both trees, then a later test that returns early without the extension.
  const TWO = [...HEAD, 'it("a recorded helper check", () => { if (1 + 1 !== 2) throw new Error("the sum"); });', 'it("a later early return", () => { if (!present()) return; expect(present()).toBe(true); });', ""].join("\n");

  it("with `bail: 1` in the suite's config, a recorded no-assertion test does not hide a later unrecorded early return", async () => {
    const { runSuite } = await load();
    const list = { countsNothingAnywhere: { "src/two.test.mjs": { "a recorded helper check": "asserts through its own throwing check" } } };
    const r = runSuite({ root: await suiteRepo({ "src/two.test.mjs": TWO, "vitest.config.mjs": BAIL }, list), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain('"src/two.test.mjs": { "a later early return":');
  }, RUN);

  it("with `bail: 1`, several legitimate records are all seen; none is reported stale", async () => {
    const { runSuite } = await load();
    const list = { countsNothingAnywhere: { "src/two.test.mjs": { "a recorded helper check": "asserts through its own throwing check" } }, returnsEarlyHere: { "src/two.test.mjs": { "a later early return": "cinatra#4853" } } };
    const r = runSuite({ root: await suiteRepo({ "src/two.test.mjs": TWO, "vitest.config.mjs": BAIL }, list), env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/pass 1 tests OK — 1 passing test file\(s\) ran with --expect\.requireAssertions; 2 test\(s\) asserted nothing/);
  }, RUN);
});

describe("a test retried by its own option, and a test declared to fail (cinatra#5618)", () => {
  const RETRY_NAME = "adds one and one with node:assert, retried once";
  const RETRY = ['import assert from "node:assert/strict";', 'import { it } from "vitest";', `it(${JSON.stringify(RETRY_NAME)}, { retry: 1 }, () => assert.equal(1 + 1, 2));`, ""].join("\n");
  const FLAKY_NAME = "fails for real once, then asserts nothing";
  const FLAKY = ['import assert from "node:assert/strict";', 'import { it } from "vitest";', "let attempt = 0;", `it(${JSON.stringify(FLAKY_NAME)}, { retry: 1 }, () => { attempt += 1; if (attempt === 1) assert.equal(1, 2); });`, ""].join("\n");
  const EARLY_FAILS = "declared to fail, returns early";
  const MEANT_FAILS = "declared to fail, asserts and fails as intended";
  const FAILS = [
    'import { existsSync } from "node:fs";',
    'import { expect, it } from "vitest";',
    `const present = () => existsSync(new URL("../${EXT}", import.meta.url));`,
    `it.fails(${JSON.stringify(EARLY_FAILS)}, () => { if (!present()) return; expect(present()).toBe(false); });`,
    `it.fails(${JSON.stringify(MEANT_FAILS)}, () => expect(1).toBe(2));`,
    "",
  ].join("\n");
  /** The installed vitest's JSON report of one made-up file run with ENFORCING_ARGS, by full test name. */
  const rawRun = async (rel, body) => {
    const { ENFORCING_ARGS } = await load();
    const root = await suiteRepo({ [rel]: body });
    const out = join(root, "report.json");
    try {
      execFileSync(join(root, "node_modules/.bin/vitest"), ["run", ...ENFORCING_ARGS, "--reporter=json", `--outputFile.json=${out}`], { cwd: root, stdio: "ignore", env: { ...process.env, CINATRA_REQUIRED_ONLY_READERS: "" } });
    } catch {
      // a failing test exits 1
    }
    return Object.fromEntries(JSON.parse(readFileSync(out, "utf8")).testResults[0].assertionResults.map((a) => [a.fullName, a]));
  };

  it("a retried test carries one no-assertion message per attempt, and is still a test that asserts nothing", async () => {
    const { testStatus, NO_ASSERTION_MESSAGE } = await load();
    const t = (await rawRun("src/retry.test.mjs", RETRY))[RETRY_NAME];
    expect(t.status).toBe("failed");
    expect(t.failureMessages.map((m) => m.split("\n")[0])).toEqual([`Error: ${NO_ASSERTION_MESSAGE}`, `Error: ${NO_ASSERTION_MESSAGE}`]);
    expect(testStatus(t)).toBe("asserts nothing");
  }, RUN);

  it("recorded in `countsNothingAnywhere`, a retried node:assert test is accepted and proven; unrecorded, it is named", async () => {
    const { runSuite, proveTestRecordsInFullTree } = await load();
    const bare = runSuite({ root: await suiteRepo({ "src/retry.test.mjs": RETRY }), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toContain(`    "src/retry.test.mjs": { ${JSON.stringify(RETRY_NAME)}:`);
    const root = await suiteRepo({ "src/retry.test.mjs": RETRY }, { countsNothingAnywhere: { "src/retry.test.mjs": { [RETRY_NAME]: "asserts through node:assert" } } });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(proveTestRecordsInFullTree({ root: withExtension(root), env: process.env })).toEqual({ rows: [{ suite: "root", file: "src/retry.test.mjs", test: RETRY_NAME }], failures: [] });
  }, RUN);

  it("a retried test with a real failure among its attempts is a real failure of pass 1, even when recorded", async () => {
    const { runSuite } = await load();
    const list = { countsNothingAnywhere: { "src/flaky.test.mjs": { [FLAKY_NAME]: "asserts through node:assert" } } };
    const r = runSuite({ root: await suiteRepo({ "src/flaky.test.mjs": FLAKY }, list), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 \(vitest exit 1\): 1 file\(s\) fail with only the required extensions present[\s\S]*"src\/flaky\.test\.mjs"/);
  }, RUN);

  it("the runner reports a test declared to fail that returns early exactly as one that fails as intended under the switch", async () => {
    const raw = await rawRun("src/fails.test.mjs", FAILS);
    for (const name of [EARLY_FAILS, MEANT_FAILS]) {
      expect(raw[name].status, name).toBe("passed");
      expect(raw[name].failureMessages, name).toEqual([]);
    }
  }, RUN);

  it("a file whose test declared to fail returns early fails pass 1 when run again without the switch; one that fails as intended passes untouched", async () => {
    const { runSuite } = await load();
    const r = runSuite({ root: await suiteRepo({ "src/fails.test.mjs": FAILS }), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 OK/);
    expect(text(r)).toMatch(/FAIL — pass 1, again without --expect\.requireAssertions: 1 file\(s\) with a test declared with `\.fails` fail[\s\S]*"src\/fails\.test\.mjs"/);
    const meant = FAILS.replace(/^it\.fails\("declared to fail, returns early".*$/m, "");
    const ok = runSuite({ root: await suiteRepo({ "src/fails.test.mjs": meant }), env: {} });
    expect(ok.ok, text(ok)).toBe(true);
    expect(text(ok)).toMatch(/pass 1, again without --expect\.requireAssertions: OK — 1 file\(s\) with a test declared with `\.fails` pass there/);
  }, RUN);
});

describe("an integration suite takes part: a test that asserts nothing fails, and its list takes no records (cinatra#5618)", () => {
  // A made-up root integration tier: a root package script that runs its own vitest config; it needs no database.
  const TIER = "test:db-tier";
  const TIER_LIST = "scripts/ci/required-only-root-integration-suite.list.json";
  const LOOP_NAME = "every example-org extension folder has a name";
  const LOOP = [
    'import { readdirSync } from "node:fs";',
    'import { expect, it } from "vitest";',
    'const found = () => { try { return readdirSync(new URL("../../extensions/example-org/", import.meta.url)); } catch { return []; } };',
    `it(${JSON.stringify(LOOP_NAME)}, () => { for (const name of found()) expect(name).toBeTruthy(); });`,
    'it("asserts", () => expect(1).toBe(1));',
    "",
  ].join("\n");
  const tierRepo = async (body, extra = {}) => {
    const root = await suiteRepo({ "src/tier/loop.test.mjs": body, "vitest.tier.config.mjs": 'export default { test: { include: ["src/tier/**/*.test.mjs"] } };\n' });
    write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run", [TIER]: "vitest run --config vitest.tier.config.mjs" } }));
    write(root, TIER_LIST, JSON.stringify({ note: "test", scripts: { [TIER]: {} }, ...extra }));
    return root;
  };

  it("a test of an integration tier that asserts nothing fails the run by file and full test name, with no record to take", async () => {
    const { runSuite, NOT_RECORDABLE } = await load();
    const r = runSuite({ root: await tierRepo(LOOP), env: {}, suite: "root-integration" });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 OK/);
    expect(text(r)).toContain(`pass 1: 1 ${NOT_RECORDABLE} ${TIER_LIST}:\n  - src/tier/loop.test.mjs > ${JSON.stringify(LOOP_NAME)}`);
    expect(text(r)).not.toMatch(/RECORD each/);
    // The same tier whose test asserts passes.
    const fixed = runSuite({ root: await tierRepo(LOOP.replace("for (const name of found()) expect(name).toBeTruthy();", "expect(found()).toEqual([]);")), env: {}, suite: "root-integration" });
    expect(fixed.ok, text(fixed)).toBe(true);
    expect(text(fixed)).toMatch(/pass 1 tests OK — 1 passing test file\(s\) ran with --expect\.requireAssertions; 0 test\(s\) asserted nothing\./);
  }, RUN);

  it("--check refuses a record in an integration list: the job that proves records has no database", async () => {
    const { runCheck } = await load();
    const root = await tierRepo(LOOP, { countsNothingAnywhere: { "src/tier/loop.test.mjs": { [LOOP_NAME]: "a reason" } } });
    const check = runCheck({ root, env: {}, suite: "root-integration" });
    expect(check.ok, text(check)).toBe(false);
    expect(text(check)).toMatch(/records are taken in the unit suites only \(root, agents, packages\): the root unit job, which proves a record, has no database/);
  });
});

// The committed records. In the full tree each is proven by name; in the
// required-only tree this test skips itself (pass 1 proves the other half).
describe("the committed test records (cinatra#5525)", () => {
  it("in the full tree, run by name, every `returnsEarlyHere` test passes and every `countsNothingAnywhere` test asserts nothing", async (ctx) => {
    const { proveTestRecordsInFullTree, requiredOnlyTree, parseTestRecords, suiteOf, testsOf, TEST_RECORD_SUITES, REPO_ROOT } = await load();
    if (requiredOnlyTree()) ctx.skip();
    const recorded = TEST_RECORD_SUITES.flatMap((name) => {
      const records = parseTestRecords(readFileSync(join(REPO_ROOT, suiteOf(name).list), "utf8"), { suiteName: name });
      return [...testsOf(records.returnsEarlyHere), ...testsOf(records.countsNothingAnywhere)];
    });
    const { rows, failures } = proveTestRecordsInFullTree({ root: REPO_ROOT, env: process.env });
    expect(rows.length).toBe(recorded.length);
    expect(failures, failures.map((f) => `${f.file} > ${JSON.stringify(f.test)} (${f.suite}, ${f.record}, ${f.status}): ${f.message}`).join("\n")).toEqual([]);
  }, 1_800_000);
});
