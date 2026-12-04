// A suite that reads the required-only signal is recorded at run time
// (cinatra#5525). requiredOnlyTree() appends the calling test file to a report
// the required-only run names; the run compares it with `signalReaders` of
// required-only-signal-readers.list.json. A plain text check keeps every other
// reader on that road: no tracked test file holds a name of the script's
// REQUIRED_ONLY_NAMES, except the files of `signalReaders` and `machinery`,
// which the run proves. This file spells neither name: it sets the signal
// through the script's suiteEnv().
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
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
// A reader that names itself, one that leaves it to the worker, and a file that does not read the signal.
const NAMED = 'const ON = requiredOnlyTree(process.env, import.meta.url);\nit.runIf(ON)("drops its example-org case", () => expect(ON).toBe(true));';
const UNNAMED = 'const ON = requiredOnlyTree();\nit.runIf(ON)("drops its example-org case", () => expect(ON).toBe(true));';
const NONE = 'it("reads nothing", () => expect(typeof requiredOnlyTree).toBe("function"));';

describe("a suite that reads the required-only signal (cinatra#5525)", () => {
  it("a reader that is not in `signalReaders` fails the run, by the file it names and by the file vitest runs", async () => {
    const { runSuite } = await mod();
    const root = await suiteRepo({ "src/named.test.mjs": NAMED, "src/unnamed.test.mjs": UNNAMED, "src/none.test.mjs": NONE }, {});
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/2 test file\(s\) read the required-only signal and are not in `signalReaders`[\s\S]*"src\/named\.test\.mjs"[\s\S]*"src\/unnamed\.test\.mjs"/);
    expect(text(r)).not.toMatch(/none\.test\.mjs/);
    // Without the list, a reader still fails the run: an absent list is not an empty one.
    const bare = await suiteRepo({ "src/named.test.mjs": NAMED }, {});
    rmSync(join(bare, READERS_LIST));
    const gone = runSuite({ root: bare, env: {} });
    expect(gone.ok, text(gone)).toBe(false);
    expect(text(gone)).toMatch(/signal readers list [^\n]* is missing or not readable [^\n]* while 1 file\(s\) read the signal/);
  }, RUN);

  it("a listed reader is accepted; a listed file that ran and did not read the signal fails as stale", async () => {
    const { runSuite } = await mod();
    const ok = runSuite({ root: await suiteRepo({ "src/named.test.mjs": NAMED, "src/none.test.mjs": NONE }, { "src/named.test.mjs": "cinatra#5323" }), env: {} });
    expect(ok.ok, text(ok)).toBe(true);
    expect(text(ok)).toMatch(/signal readers OK — 1 file\(s\)/);
    const stale = runSuite({ root: await suiteRepo({ "src/named.test.mjs": NAMED, "src/none.test.mjs": NONE }, { "src/named.test.mjs": "cinatra#5323", "src/none.test.mjs": "cinatra#5323" }), env: {} });
    expect(stale.ok, text(stale)).toBe(false);
    expect(text(stale)).toMatch(/1 file\(s\) in `signalReaders` or `machinery` ran and did not read the signal; REMOVE[\s\S]*- src\/none\.test\.mjs/);
    // A test of the required-only machinery itself stands in `machinery`, with a reason and no issue.
    const machine = runSuite({ root: await suiteRepo({ "src/named.test.mjs": NAMED, "src/none.test.mjs": NONE }, {}, { "src/named.test.mjs": "its proof skips itself in the required-only run" }), env: {} });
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

  it("records the caller it is given, else the running file, else an unknown caller; never without a report", async () => {
    const { requiredOnlyTree, recordedReaders, suiteEnv, READERS_VAR, UNKNOWN_CALLER } = await mod();
    expect(READERS_VAR).toBe("CINATRA_REQUIRED_ONLY_READERS");
    const dir = mkdtempSync(join(tmpdir(), "required-only-readers-"));
    dirs.push(dir);
    const report = join(dir, "readers.txt");
    const env = suiteEnv({}, report);
    expect(requiredOnlyTree(env, pathToFileURL(join(dir, "src/a.test.mjs")).href)).toBe(true);
    expect(requiredOnlyTree(env)).toBe(true); // inside vitest: this file
    expect(requiredOnlyTree(suiteEnv({}), "/elsewhere/b.test.mjs")).toBe(true); // no report: nothing recorded
    const recorded = recordedReaders(readFileSync(report, "utf8"), dir);
    expect(recorded.has("src/a.test.mjs")).toBe(true);
    expect([...recorded].some((f) => f.endsWith("required-only-signal-readers.test.mjs"))).toBe(true);
    expect(recorded.size).toBe(2);
    expect(recordedReaders(`${UNKNOWN_CALLER}\n`, dir)).toEqual(new Set([UNKNOWN_CALLER]));
  });

  it("the list takes no `textExceptions`: the text check's only exceptions are the run-proven files", async () => {
    const { parseReadersList } = await mod();
    const listed = { "src/a.test.mjs": "cinatra#5323" };
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed }))).not.toThrow();
    expect(parseReadersList(JSON.stringify({ signalReaders: listed, machinery: { "src/b.test.mjs": "its proof skips itself" } }))).toEqual({ readers: listed, machinery: { "src/b.test.mjs": "its proof skips itself" } });
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed, textExceptions: [] }))).toThrow(/`textExceptions`/);
    expect(() => parseReadersList(JSON.stringify({ signalReaders: listed, textExceptions: ["src/c.test.mjs"] }))).toThrow(/stands in `signalReaders` or `machinery`/);
  });

  it("no tracked test file holds a name of REQUIRED_ONLY_NAMES, except the files of `signalReaders` and `machinery`", async () => {
    const { REPO_ROOT, REQUIRED_ONLY_NAMES, parseReadersList } = await mod();
    expect(Array.isArray(REQUIRED_ONLY_NAMES) && REQUIRED_ONLY_NAMES.length).toBe(2);
    expect(existsSync(join(REPO_ROOT, READERS_LIST)), READERS_LIST).toBe(true);
    const { readers, machinery } = parseReadersList(readFileSync(join(REPO_ROOT, READERS_LIST), "utf8"));
    const proven = [...Object.keys(readers), ...Object.keys(machinery)];
    for (const f of proven) expect(existsSync(join(REPO_ROOT, f)), f).toBe(true);
    const words = new RegExp(`\\b(?:${REQUIRED_ONLY_NAMES.join("|")})\\b`);
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0");
    const tests = tracked.filter((f) => /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && /\.[cm]?[jt]sx?$/.test(f));
    expect(tests.length).toBeGreaterThan(1000);
    const hits = tests.filter((f) => !proven.includes(f) && existsSync(join(REPO_ROOT, f)) && words.test(readFileSync(join(REPO_ROOT, f), "utf8")));
    expect(hits).toEqual([]);
  });
});
