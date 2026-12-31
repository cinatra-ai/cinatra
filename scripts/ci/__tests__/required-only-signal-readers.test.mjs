// A suite that reads the required-only signal is recorded at run time
// (cinatra#5525). requiredOnlyTree() appends the test file the test runner is
// running (vitest's expect.getState().testPath) to a report
// the required-only run names; the run compares it with `signalReaders` of
// required-only-signal-readers.list.json, and each listed file must be one the
// root suite or a root integration tier runs. The readers report is the signal: a required-only run never
// sets the public name, so a test that reads it directly sees the full tree
// (cinatra#5618). This file sets the signal through the script's suiteEnv().
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const mod = () => import("../required-only-root-suite.mjs");
const READERS_LIST = "scripts/ci/required-only-signal-readers.list.json";
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const text = (r) => r.lines.join("\n");
const RUN = 120_000;

/** A made-up repository with a root suite whose test files import this script; vitest comes from this repository. */
async function suiteRepo(tests, signalReaders, machinery = undefined) {
  const { LIST_REL, REPO_ROOT, SCRIPT_REL } = await mod();
  const root = mkdtempSync(join(tmpdir(), "required-only-readers-"));
  dirs.push(root);
  write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run" } }));
  // The repository's own setting (pnpm-workspace.yaml): pnpm 11 runs no implicit install before the nested `pnpm exec`.
  write(root, "pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  write(root, LIST_REL, JSON.stringify({ note: "test", files: {} }));
  write(root, READERS_LIST, JSON.stringify({ note: "test", signalReaders, ...(machinery ? { machinery } : {}) }));
  const script = JSON.stringify(pathToFileURL(join(REPO_ROOT, SCRIPT_REL)).href);
  for (const [rel, body] of Object.entries(tests)) write(root, rel, `import { expect, it } from "vitest";\nimport { requiredOnlyTree } from ${script};\n${body}\n`);
  return root;
}
// A reader (it reads the signal at module level, as the real readers do) and a file that does not read the signal.
const READER = 'const ON = requiredOnlyTree();\nit.runIf(ON)("drops its example-org case", () => expect(ON).toBe(true));';
const NONE = 'it("reads nothing", () => expect(typeof requiredOnlyTree).toBe("function"));';

describe("a suite that reads the required-only signal (cinatra#5525)", () => {
  it("a reader that is not in `signalReaders` fails the run, by the file the test runner runs", async () => {
    const { runSuite } = await mod();
    const root = await suiteRepo({ "src/named.test.mjs": READER, "src/unnamed.test.mjs": READER, "src/none.test.mjs": NONE }, {});
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/2 test file\(s\) read the required-only signal and are not in `signalReaders`[\s\S]*"src\/named\.test\.mjs"[\s\S]*"src\/unnamed\.test\.mjs"/);
    expect(text(r)).not.toMatch(/none\.test\.mjs/);
    // Without the list, a reader still fails the run: an absent list is not an empty one.
    const bare = await suiteRepo({ "src/named.test.mjs": READER }, {});
    rmSync(join(bare, READERS_LIST));
    const gone = runSuite({ root: bare, env: {} });
    expect(gone.ok, text(gone)).toBe(false);
    expect(text(gone)).toMatch(/signal readers list [^\n]* is missing or not readable [^\n]* while 1 file\(s\) read the signal/);
  }, RUN);

  it("a listed reader is accepted; a listed file that ran and did not read the signal fails as stale", async () => {
    const { runSuite } = await mod();
    const ok = runSuite({ root: await suiteRepo({ "src/named.test.mjs": READER, "src/none.test.mjs": NONE }, { "src/named.test.mjs": "cinatra#5323" }), env: {} });
    expect(ok.ok, text(ok)).toBe(true);
    expect(text(ok)).toMatch(/signal readers OK — 1 file\(s\)/);
    const stale = runSuite({ root: await suiteRepo({ "src/named.test.mjs": READER, "src/none.test.mjs": NONE }, { "src/named.test.mjs": "cinatra#5323", "src/none.test.mjs": "cinatra#5323" }), env: {} });
    expect(stale.ok, text(stale)).toBe(false);
    expect(text(stale)).toMatch(/1 file\(s\) in `signalReaders` or `machinery` ran and did not read the signal; REMOVE[\s\S]*- src\/none\.test\.mjs/);
    // A test of the required-only machinery itself stands in `machinery`, with a reason and no issue.
    const machine = runSuite({ root: await suiteRepo({ "src/named.test.mjs": READER, "src/none.test.mjs": NONE }, {}, { "src/named.test.mjs": "its proof skips itself in the required-only run" }), env: {} });
    expect(machine.ok, text(machine)).toBe(true);
    expect(text(machine)).toMatch(/signal readers OK — 1 file\(s\)[^\n]*`machinery`/);
  }, RUN);

  it("`machinery` takes a reason phrase, never an issue, and no file of `signalReaders`; the full-tree proof's runs carry no readers report", async () => {
    const { parseReadersList, fullTreeEnv, suiteEnv } = await mod();
    expect(typeof parseReadersList).toBe("function");
    expect(typeof fullTreeEnv).toBe("function");
    const doc = (machinery, signalReaders = {}) => JSON.stringify({ signalReaders, machinery });
    expect(parseReadersList(doc({ "src/a.test.mjs": "its proof skips itself" })).machinery).toEqual({ "src/a.test.mjs": "its proof skips itself" });
    expect(() => parseReadersList(doc({ "src/a.test.mjs": "cinatra#5323" }))).toThrow(/a reason phrase, not an issue/);
    expect(() => parseReadersList(doc({ "src/a.test.mjs": "its proof" }, { "src/a.test.mjs": "cinatra#5323" }))).toThrow(/both `signalReaders` and `machinery`/);
    const env = fullTreeEnv(suiteEnv({ PATH: "/x" }, "/tmp/readers.txt"));
    expect(env).toEqual({ PATH: "/x" });
  });

  it("records the file the test runner runs (expect.getState().testPath), else an unknown caller; never without a report", async () => {
    const { requiredOnlyTree, runningTestFile, recordedReaders, suiteEnv, READERS_VAR, UNKNOWN_CALLER, REPO_ROOT } = await mod();
    expect(READERS_VAR).toBe("CINATRA_REQUIRED_ONLY_READERS");
    // The test runner gives this file: an upgrade that removes the reading fails here, not silently.
    expect(runningTestFile()).toBe(fileURLToPath(import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "required-only-readers-"));
    dirs.push(dir);
    const report = join(dir, "readers.txt");
    expect(requiredOnlyTree(suiteEnv({}, report))).toBe(true); // inside vitest: this file
    expect(requiredOnlyTree({})).toBe(false); // no report: no signal, nothing recorded
    // Without the global expect vitest sets (outside a vitest worker), the reading gives an unknown caller.
    const key = Symbol.for("expect-global");
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    let outside;
    try {
      Object.defineProperty(globalThis, key, { value: undefined, writable: true, configurable: true });
      outside = [runningTestFile(), requiredOnlyTree(suiteEnv({}, report))];
    } finally {
      Object.defineProperty(globalThis, key, saved);
    }
    expect(outside).toEqual([null, true]);
    expect(readFileSync(report, "utf8").split("\n").filter(Boolean)).toEqual([fileURLToPath(import.meta.url), UNKNOWN_CALLER]);
    expect(recordedReaders(readFileSync(report, "utf8"), REPO_ROOT)).toEqual(new Set(["scripts/ci/__tests__/required-only-signal-readers.test.mjs", UNKNOWN_CALLER]));
  });

  it("--check refuses a readers list with a file in both kinds", async () => {
    const { parseReadersList, runCheck } = await mod();
    expect(typeof parseReadersList).toBe("function");
    const root = await suiteRepo({ "src/named.test.mjs": READER }, { "src/named.test.mjs": "cinatra#5323" }, { "src/named.test.mjs": "its proof skips itself" });
    const check = runCheck({ root, env: {} });
    expect(check.ok, text(check)).toBe(false);
    expect(text(check)).toMatch(/signal readers list [^\n]* is not readable \([^\n]*stands in both `signalReaders` and `machinery`/);
  });

  it("a listed file that the root configuration excludes is named: listed, but no required-only suite runs it", async () => {
    const { listedReadersNotRun } = await mod();
    expect(typeof listedReadersNotRun).toBe("function");
    const root = await suiteRepo({ "src/named.test.mjs": READER }, { "src/named.test.mjs": "cinatra#5323", "src/node/direct.test.mjs": "cinatra#5323" }, { "src/missing.test.mjs": "its proof skips itself" });
    write(root, "vitest.config.mjs", 'export default { test: { include: ["src/**/*.test.mjs"], exclude: ["src/node/**"] } };\n');
    // A node:test file the configuration excludes, which reads the signal directly. Its specifier is
    // assembled here, so this file holds no import of node:test that would choose a runner by its text.
    const runner = ["node", "test"].join(":");
    write(root, "src/node/direct.test.mjs", `import { test } from "${runner}";\ntest("drops its example-org case", { skip: process.env.CINATRA_REQUIRED_ONLY_SUITE === "1" }, () => {});\n`);
    expect(listedReadersNotRun(root)).toEqual(["src/missing.test.mjs", "src/node/direct.test.mjs"]);
  }, RUN);

  it("a listed file that a root integration tier runs is accepted; one that no tier runs is still named", async () => {
    const { SUITES, listedReadersNotRun } = await mod();
    const root = await suiteRepo({ "src/named.test.mjs": READER }, { "src/named.test.mjs": "cinatra#5323", "src/tier/in.test.mjs": "cinatra#5323", "src/tier/out.test.mjs": "cinatra#5323" });
    write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run", "test:first": "vitest run --config first.config.mjs", "test:second": "vitest run --config second.config.mjs" } }));
    write(root, "vitest.config.mjs", 'export default { test: { include: ["src/**/*.test.mjs"], exclude: ["src/tier/**"] } };\n');
    write(root, "first.config.mjs", 'export default { test: { include: ["src/tier/other.test.mjs"] } };\n');
    write(root, "second.config.mjs", 'export default { test: { include: ["src/tier/in.test.mjs"] } };\n');
    for (const name of ["in", "out", "other"]) write(root, `src/tier/${name}.test.mjs`, "");
    write(root, SUITES["root-integration"].list, JSON.stringify({ note: "test", scripts: { "test:first": {}, "test:second": {} } }));
    expect(listedReadersNotRun(root)).toEqual(["src/tier/out.test.mjs"]);
  }, RUN);

  it("the committed list exists, and each of its files is one the root suite or a root integration tier runs, so the run judges every entry", async () => {
    const { REPO_ROOT, listedReadersNotRun } = await mod();
    expect(typeof listedReadersNotRun).toBe("function");
    expect(existsSync(join(REPO_ROOT, READERS_LIST)), READERS_LIST).toBe(true);
    expect(listedReadersNotRun(REPO_ROOT), "listed, but no required-only suite runs it").toEqual([]);
  }, RUN);
});

// The signal reaches a test only through requiredOnlyTree() (cinatra#5618): a
// required-only run sets the readers report, which is the signal, and never the
// public name, so a test that reads the public name directly sees the full tree.
const EXT_URL = 'new URL("../extensions/example-org/absent-agent/package.json", import.meta.url)';
const NEEDS_EXT = "reads the example-org extension";
/** A test file that drops its extension case on `skip`, and a second test that asserts, so the file is never fully skipped. */
const dropsOn = (skip) =>
  [
    'import { existsSync } from "node:fs";',
    `it.skipIf(${skip})(${JSON.stringify(NEEDS_EXT)}, () => expect(existsSync(${EXT_URL})).toBe(true));`,
    'it("asserts", () => expect(1).toBe(1));',
  ].join("\n");
const DIRECT = dropsOn('process.env.CINATRA_REQUIRED_ONLY_SUITE === "1"');
const THROUGH_READER = dropsOn("requiredOnlyTree()");
const FAILS_PASS_ONE = /pass 1 \(vitest exit 1\): 1 file\(s\) fail with only the required extensions present[\s\S]*"src\/direct\.test\.mjs"/;

describe("the signal reaches a test only through the recorded reader (cinatra#5618)", () => {
  it("a test that reads the public name directly sees the full tree, runs its case, and fails pass 1", async () => {
    const { runSuite } = await mod();
    const r = runSuite({ root: await suiteRepo({ "src/direct.test.mjs": DIRECT }, {}), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(FAILS_PASS_ONE);
  }, RUN);

  it("an inherited public name is removed: the direct reader still fails pass 1", async () => {
    const { runSuite, REQUIRED_ONLY_VAR } = await mod();
    const root = await suiteRepo({ "src/direct.test.mjs": DIRECT }, {});
    const saved = process.env[REQUIRED_ONLY_VAR];
    let r;
    try {
      process.env[REQUIRED_ONLY_VAR] = "1";
      r = runSuite({ root, env: {} });
    } finally {
      if (saved === undefined) delete process.env[REQUIRED_ONLY_VAR];
      else process.env[REQUIRED_ONLY_VAR] = saved;
    }
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(FAILS_PASS_ONE);
  }, RUN);

  it("the same test through the reader skips its case, is recorded, and must stand on the list", async () => {
    const { runSuite } = await mod();
    const bare = runSuite({ root: await suiteRepo({ "src/reader.test.mjs": THROUGH_READER }, {}), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toMatch(/pass 1 OK/);
    expect(text(bare)).toMatch(/1 test file\(s\) read the required-only signal and are not in `signalReaders`[\s\S]*"src\/reader\.test\.mjs"/);
    const listed = runSuite({ root: await suiteRepo({ "src/reader.test.mjs": THROUGH_READER }, { "src/reader.test.mjs": "cinatra#5323" }), env: {} });
    expect(listed.ok, text(listed)).toBe(true);
    expect(text(listed)).toMatch(/signal readers OK — 1 file\(s\)/);
  }, RUN);

  it("in the full-tree proof the reader answers false, even when called from inside a required-only run", async () => {
    const { proveTestRecordsInFullTree, LIST_REL, READERS_VAR, REQUIRED_ONLY_VAR } = await mod();
    const name = "asserts only in the full tree";
    // It holds both words of pass 3's scope (existsSync, extensions); it returns early whenever the reader is true.
    const body = `// existsSync extensions\nit(${JSON.stringify(name)}, () => {\n  if (requiredOnlyTree()) return;\n  expect(requiredOnlyTree()).toBe(false);\n});`;
    const root = await suiteRepo({ "src/proof.test.mjs": body }, {});
    write(root, LIST_REL, JSON.stringify({ note: "test", files: {}, returnsEarlyHere: { "src/proof.test.mjs": { [name]: "cinatra#5323" } } }));
    const outer = join(root, "outer-readers.txt");
    const env = { ...process.env, [READERS_VAR]: outer, [REQUIRED_ONLY_VAR]: "1" };
    expect(proveTestRecordsInFullTree({ root, env })).toEqual({ rows: [{ suite: "root", file: "src/proof.test.mjs", test: name }], failures: [] });
    expect(existsSync(outer)).toBe(false);
  }, RUN);
});

