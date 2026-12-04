// A suite that reads the required-only signal is recorded at run time
// (cinatra#5525). requiredOnlyTree() appends the test file the test runner is
// running (vitest's expect.getState().testPath) to a report
// the required-only run names; the run compares it with `signalReaders` of
// required-only-signal-readers.list.json. A check of the code (the TypeScript
// parser) keeps every other reader on that road: no tracked test file holds a
// name of the script's REQUIRED_ONLY_NAMES as an identifier or as a whole
// string value, except the files of `signalReaders` and `machinery`, which the
// run proves. This file holds the names only inside longer fixture texts; it
// sets the signal through the script's suiteEnv().
import { execFileSync } from "node:child_process";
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
async function suiteRepo(tests, signalReaders, machinery = undefined, namesOnly = undefined) {
  const { LIST_REL, REPO_ROOT, SCRIPT_REL } = await mod();
  const root = mkdtempSync(join(tmpdir(), "required-only-readers-"));
  dirs.push(root);
  write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run" } }));
  // The repository's own setting (pnpm-workspace.yaml): pnpm 11 runs no implicit install before the nested `pnpm exec`.
  write(root, "pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  write(root, LIST_REL, JSON.stringify({ note: "test", files: {} }));
  write(root, READERS_LIST, JSON.stringify({ note: "test", signalReaders, ...(machinery ? { machinery } : {}), ...(namesOnly ? { namesOnly } : {}) }));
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
    expect(requiredOnlyTree(suiteEnv({}))).toBe(true); // no report: nothing recorded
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

  it("the list takes no `textExceptions`: the text check's only exceptions are the run-proven files", async () => {
    const { parseReadersList } = await mod();
    const listed = { "src/a.test.mjs": "cinatra#5323" };
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed }))).not.toThrow();
    expect(parseReadersList(JSON.stringify({ signalReaders: listed, machinery: { "src/b.test.mjs": "its proof skips itself" } }))).toEqual({ readers: listed, machinery: { "src/b.test.mjs": "its proof skips itself" }, namesOnly: {} });
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed, textExceptions: [] }))).toThrow(/`textExceptions`/);
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed, textExceptions: ["src/c.test.mjs"] }))).toThrow(/stands in `signalReaders`, `machinery` or `namesOnly`/);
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

  it("a signal name counts in code: an identifier or a whole string value; a comment, a regular expression or a longer fixture text does not", async () => {
    const { holdsSignalName, unlistedSignalNameHolders, REQUIRED_ONLY_NAMES } = await mod();
    expect(typeof holdsSignalName).toBe("function");
    expect(typeof unlistedSignalNameHolders).toBe("function");
    for (const code of [
      'const on = process.env.CINATRA_REQUIRED_ONLY_SUITE === "1";',
      'const on = process.env["CINATRA_REQUIRED_ONLY_SUITE"] === "1";',
      'const on = env.CINATRA_REQUIRED_ONLY_SUITE;',
      'const on = getenv("CINATRA_REQUIRED_ONLY_SUITE");',
      'const env = { CINATRA_REQUIRED_ONLY_SUITE: "1" };',
      'const names = [`CINATRA_REQUIRED_ONLY_SUITE`];',
      'import { REQUIRED_ONLY_VAR } from "../required-only-root-suite.mjs";',
    ]) expect(holdsSignalName("src/a.test.mjs", code), code).toBe(true);
    for (const code of [
      '// reads process.env.CINATRA_REQUIRED_ONLY_SUITE\nconst x = 1;',
      '/* REQUIRED_ONLY_VAR */ const x = 1;',
      'const re = /CINATRA_REQUIRED_ONLY_SUITE=1/;',
      'const SOURCE = "skip: process.env.CINATRA_REQUIRED_ONLY_SUITE";',
      'const SOURCE = `skip: process.env.CINATRA_REQUIRED_ONLY_SUITE === "${one}"`;',
      'const message = "set CINATRA_REQUIRED_ONLY_SUITE to 1";',
    ]) expect(holdsSignalName("src/a.test.mjs", code), code).toBe(false);
    // Through a made-up repository: the holders that the list does not name fail by name.
    const root = mkdtempSync(join(tmpdir(), "required-only-readers-"));
    dirs.push(root);
    write(root, "src/comment.test.mjs", "// process.env.CINATRA_REQUIRED_ONLY_SUITE\nexport {};\n");
    write(root, "src/regex.test.mjs", "export const re = /CINATRA_REQUIRED_ONLY_SUITE/;\n");
    write(root, "src/fixture.test.mjs", 'export const SOURCE = "skip: process.env.CINATRA_REQUIRED_ONLY_SUITE";\n');
    write(root, "src/dot.test.mjs", "export const on = process.env.CINATRA_REQUIRED_ONLY_SUITE;\n");
    write(root, "src/element.test.mjs", 'export const on = process.env["CINATRA_REQUIRED_ONLY_SUITE"];\n');
    write(root, "src/argument.test.mjs", `export const on = getenv(${JSON.stringify(REQUIRED_ONLY_NAMES[0])});\n`);
    write(root, READERS_LIST, JSON.stringify({ note: "test", signalReaders: { "src/dot.test.mjs": "cinatra#5323" } }));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    expect(unlistedSignalNameHolders(root)).toEqual(["src/argument.test.mjs", "src/element.test.mjs"]);
  });

  it("no tracked test file holds a name of REQUIRED_ONLY_NAMES in code, except the files of `signalReaders` and `machinery`, each a file the root suite runs", async () => {
    const { REPO_ROOT, REQUIRED_ONLY_NAMES, listedReadersNotRun, unlistedSignalNameHolders, signalNameHolders } = await mod();
    expect(Array.isArray(REQUIRED_ONLY_NAMES) && REQUIRED_ONLY_NAMES.length).toBe(2);
    expect(typeof unlistedSignalNameHolders).toBe("function");
    expect(existsSync(join(REPO_ROOT, READERS_LIST)), READERS_LIST).toBe(true);
    expect(listedReadersNotRun(REPO_ROOT), "listed, but no required-only suite runs it").toEqual([]);
    expect(signalNameHolders(REPO_ROOT).length).toBeGreaterThan(0);
    expect(unlistedSignalNameHolders(REPO_ROOT)).toEqual([]);
  }, RUN);
});

// A test file that holds the signal's name in code and reads nothing (a type and
// a fixture property named after it) stands in `namesOnly`; the run proves the
// claim: such a file that reads the signal fails.
describe("a test file that only holds the signal's name (cinatra#5525)", () => {
  // The holder's text is built from the script's own name, so this file holds the name only inside longer strings.
  const holder = (name) => [`type Flags = { ${name}?: string };`, `const fixture: Flags = { ${name}: "example" };`, 'it("keeps its fixture", () => expect(Object.keys(fixture)).toHaveLength(1));'].join("\n");

  it("unlisted, the code check names it; listed in `namesOnly`, the code check and the run accept it", async () => {
    const { judgeReaders, holdsSignalName, unlistedSignalNameHolders, runSuite, REQUIRED_ONLY_NAMES } = await mod();
    expect(typeof judgeReaders).toBe("function");
    expect(typeof judgeReaders(new Set(), {}, new Set(), {}, {}).readsNamesOnly).toBe("object");
    const body = holder(REQUIRED_ONLY_NAMES[0]);
    expect(holdsSignalName("src/typed.test.ts", body)).toBe(true);
    const repo = (namesOnly) => {
      const root = mkdtempSync(join(tmpdir(), "required-only-readers-"));
      dirs.push(root);
      write(root, "src/typed.test.ts", body);
      write(root, READERS_LIST, JSON.stringify({ note: "test", signalReaders: {}, ...(namesOnly ? { namesOnly } : {}) }));
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "-A"], { cwd: root });
      return root;
    };
    expect(unlistedSignalNameHolders(repo())).toEqual(["src/typed.test.ts"]);
    expect(unlistedSignalNameHolders(repo({ "src/typed.test.ts": "a type and a fixture property named after the signal" }))).toEqual([]);
    const r = runSuite({ root: await suiteRepo({ "src/typed.test.ts": body }, {}, undefined, { "src/typed.test.ts": "a type and a fixture property named after the signal" }), env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/signal readers OK — 0 file\(s\)/);
  }, RUN);

  it("listed in `namesOnly` while it reads the signal, the run fails it: list it as a reader", async () => {
    const { judgeReaders, runSuite } = await mod();
    expect(typeof judgeReaders).toBe("function");
    expect(judgeReaders(new Set(["src/a.test.mjs"]), {}, new Set(["src/a.test.mjs"]), {}, { "src/a.test.mjs": "holds the name" })).toEqual({ unlisted: [], stale: [], readsNamesOnly: ["src/a.test.mjs"] });
    const r = runSuite({ root: await suiteRepo({ "src/named.test.mjs": READER }, {}, undefined, { "src/named.test.mjs": "holds the name only" }), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/1 file\(s\) are listed as holding the name only, but they read the signal: list them as readers[\s\S]*- src\/named\.test\.mjs/);
    expect(text(r)).not.toMatch(/not in `signalReaders` or `machinery`/);
  }, RUN);

  it("--check refuses a file in two kinds, and a `namesOnly` entry with an issue", async () => {
    const { parseReadersList, runCheck } = await mod();
    expect(typeof parseReadersList).toBe("function");
    expect(() => parseReadersList(JSON.stringify({ signalReaders: {}, machinery: { "src/a.test.mjs": "its proof" }, namesOnly: { "src/a.test.mjs": "holds the name" } }))).toThrow(/stands in `namesOnly` and in `signalReaders` or `machinery`/);
    expect(() => parseReadersList(JSON.stringify({ signalReaders: {}, namesOnly: { "src/a.test.mjs": "cinatra#5323" } }))).toThrow(/a reason phrase, not an issue/);
    const root = await suiteRepo({ "src/named.test.mjs": READER }, { "src/named.test.mjs": "cinatra#5323" }, undefined, { "src/named.test.mjs": "holds the name" });
    const check = runCheck({ root, env: {} });
    expect(check.ok, text(check)).toBe(false);
    expect(text(check)).toMatch(/signal readers list [^\n]* is not readable \([^\n]*stands in `namesOnly` and in `signalReaders` or `machinery`/);
  }, RUN);
});
