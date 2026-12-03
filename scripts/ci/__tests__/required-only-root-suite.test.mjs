// The required-only root suite list (cinatra#5058): the list of core test files
// that cannot pass without the optional extensions only shrinks, names files
// that exist, and the two-pass verdicts print the files to add or remove.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The module is loaded inside each test.
let newRows, judgeRecords, parseFullySkipped, SKIP_RULE, fileStatus, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv;
const load = async () => {
  ({ newRows, judgeRecords, parseFullySkipped, SKIP_RULE, fileStatus, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv } =
    await import("../required-only-root-suite.mjs"));
};

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const listDoc = (files) => JSON.stringify({ note: "test", files: Object.fromEntries(files.map((f) => [f, "cinatra#4853"])) });
const git = (root, ...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });

/** A repository whose committed base holds the list with `baseFiles`; the working tree may then change it. */
function repo(baseFiles, { withList = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "required-only-test-"));
  dirs.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  for (const f of ["src/a.test.ts", "src/b.test.ts"]) write(root, f, "export {};\n");
  if (withList) write(root, LIST_REL, listDoc(baseFiles));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}
const ENV = { REQUIRED_ONLY_LIST_BASE: "HEAD" };

describe("the list check", () => {
  it("passes a list that holds against the base", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    const r = runCheck({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });

  it("fails a list that grew against the base and names the added file", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    write(root, LIST_REL, listDoc(["src/a.test.ts", "src/b.test.ts"]));
    const r = runCheck({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/b\.test\.ts/);
  });

  it("passes a list that shrank", async () => {
    await load();
    const root = repo(["src/a.test.ts", "src/b.test.ts"]);
    write(root, LIST_REL, listDoc(["src/a.test.ts"]));
    expect(runCheck({ root, env: ENV }).ok).toBe(true);
  });

  it("fails a listed file that is gone and says to remove it", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    rmSync(join(root, "src/a.test.ts"));
    const r = runCheck({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/not on disk; REMOVE[\s\S]*- src\/a\.test\.ts/);
  });

  it("fails a missing list", async () => {
    await load();
    const root = repo([]);
    rmSync(join(root, LIST_REL));
    expect(runCheck({ root, env: ENV }).ok).toBe(false);
  });

  it("treats a base without the list and the script as the introducing change", async () => {
    await load();
    const root = repo([], { withList: false });
    write(root, LIST_REL, listDoc(["src/a.test.ts"]));
    const r = runCheck({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("refuses an entry without an issue or with a path outside the repository", async () => {
    await load();
    expect(() => parseList(JSON.stringify({ files: { "src/a.test.ts": "later" } }))).toThrow(/repo#N/);
    expect(() => parseList(JSON.stringify({ files: { "../a.test.ts": "cinatra#1" } }))).toThrow(/repository-relative/);
  });

  it("the committed list is readable and every listed file exists", async () => {
    await load();
    const r = runCheck({ root: REPO_ROOT, env: {} });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });
});

describe("the packages/agents suite", () => {
  const AGENTS_LIST = "scripts/ci/required-only-agents-suite.list.json";
  const T = "packages/agents/src/__tests__/a.test.ts";
  /** A repository whose base holds this script (with `scriptText`) and, optionally, the agents list. */
  function agentsRepo(scriptText, baseFiles) {
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, SCRIPT_REL, `${scriptText}// ${SKIP_RULE} (a base that has the fully-skipped rule)\n`);
    if (baseFiles) write(root, AGENTS_LIST, listDoc(baseFiles));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 2");
    return root;
  }

  it("reads its own list, in packages/agents", async () => {
    await load();
    expect(suiteOf("agents")).toMatchObject({ list: AGENTS_LIST, dir: "packages/agents", script: "test" });
    expect(() => suiteOf("other")).toThrow(/unknown suite/);
  });

  it("a base whose script does not name the agents list is its introducing change", async () => {
    await load();
    const root = agentsRepo("// the stage-1 script, without the second list\n");
    write(root, AGENTS_LIST, listDoc([T]));
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("a base whose script names the agents list but lacks the list fails closed", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`);
    write(root, AGENTS_LIST, listDoc([T]));
    expect(runCheck({ root, env: ENV, suite: "agents" }).ok).toBe(false);
  });

  it("fails an agents list that grew against the base", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`, []);
    write(root, AGENTS_LIST, listDoc([T]));
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/agents\/src\/__tests__\/a\.test\.ts/);
  });

  it("fails a listed file outside packages/agents", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`, ["src/a.test.ts"]);
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/outside packages\/agents\/[\s\S]*- src\/a\.test\.ts/);
  });

  it("runs the `test` script of packages/agents, on paths relative to that folder", async () => {
    await load();
    const s = suiteOf("agents");
    expect(testArgv(REPO_ROOT, s)).toEqual(["vitest", "run"]);
    expect(suitePath(s, T)).toBe("src/__tests__/a.test.ts");
    expect(suitePath(s, "src/a.test.ts")).toBe(null);
    expect(suitePath(suiteOf("root"), "src/a.test.ts")).toBe("src/a.test.ts");
  });

  it("the committed agents list is readable and every listed file is in packages/agents", async () => {
    await load();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "agents" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    for (const f of Object.keys(r.files)) expect(f.startsWith("packages/agents/"), f).toBe(true);
  });
});

describe("the workspace packages suite (cinatra#5310)", () => {
  const PKG_LIST = "scripts/ci/required-only-packages-suite.list.json";
  const P = "packages/demo";
  const T = "packages/demo/src/a.test.ts";
  const pkgDoc = (packages) => JSON.stringify({ note: "test", packages: Object.fromEntries(Object.entries(packages).map(([d, fs]) => [d, Object.fromEntries(fs.map((f) => [f, "cinatra#5310"]))])) });
  // Every test first asserts the suite exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(Object.keys(SUITES)).toContain("packages");
  };
  /** A repository whose base holds this script naming the packages list and, optionally, the list. */
  function pkgRepo(basePackages, { script = `// reads ${PKG_LIST}\n` } = {}) {
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, `${P}/package.json`, JSON.stringify({ scripts: { test: "vitest run" } }));
    write(root, SCRIPT_REL, `${script}// ${SKIP_RULE} (a base that has the fully-skipped rule)\n`);
    if (basePackages) write(root, PKG_LIST, pkgDoc(basePackages));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 3");
    return root;
  }

  it("is a group read from its own list, with the `test` script of each package", async () => {
    await ready();
    expect(suiteOf("packages")).toMatchObject({ list: PKG_LIST, group: true, script: "test" });
    expect(packageSuite(suiteOf("packages"), P)).toMatchObject({ list: PKG_LIST, dir: P, script: "test" });
  });

  it("refuses a list entry that is not a packages/<name> folder or has a file without an issue", async () => {
    await ready();
    expect(() => parsePackagesList(JSON.stringify({ files: {} }))).toThrow(/`packages` object/);
    for (const bad of ["src", "packages/a/b", "../packages/a", "packages/"]) expect(() => parsePackagesList(JSON.stringify({ packages: { [bad]: {} } })), bad).toThrow(/packages\/<name>/);
    expect(() => parsePackagesList(JSON.stringify({ packages: { [P]: { [T]: "later" } } }))).toThrow(/repo#N/);
  });

  it("the list grows by a file added to a listed package or by a listed package that left", async () => {
    await ready();
    expect(packagesGrowth({ [P]: {} }, { [P]: { [T]: "cinatra#1" } })).toEqual([T]);
    expect(packagesGrowth({ [P]: {} }, {})).toEqual([`${P} (the package left the run)`]);
    expect(packagesGrowth({ [P]: { [T]: "cinatra#1" } }, { [P]: {}, "packages/other": { "packages/other/a.test.ts": "cinatra#1" } })).toEqual([]);
  });

  it("a base whose script does not name the packages list is its introducing change", async () => {
    await ready();
    const root = pkgRepo(null, { script: "// the stage-2 script, without the packages list\n" });
    write(root, PKG_LIST, pkgDoc({ [P]: [] }));
    const r = runCheck({ root, env: ENV, suite: "packages" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("fails a file added to a package the base lists, and a package the base lists that left", async () => {
    await ready();
    const root = pkgRepo({ [P]: [] });
    write(root, PKG_LIST, pkgDoc({ [P]: [T] }));
    const grew = runCheck({ root, env: ENV, suite: "packages" });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/demo\/src\/a\.test\.ts/);
    write(root, PKG_LIST, pkgDoc({}));
    const left = runCheck({ root, env: ENV, suite: "packages" });
    expect(left.ok).toBe(false);
    expect(left.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/demo \(the package left the run\)/);
  });

  it("passes a new package with an empty list next to a listed one", async () => {
    await ready();
    const root = pkgRepo({ [P]: [] });
    write(root, "packages/other/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    write(root, PKG_LIST, pkgDoc({ [P]: [], "packages/other": [] }));
    const r = runCheck({ root, env: ENV, suite: "packages" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });

  it("fails a package without a plain `vitest run` script, a file outside its package and a file not on disk", async () => {
    await ready();
    const root = pkgRepo({ [P]: ["src/a.test.ts", "packages/demo/src/gone.test.ts"] });
    write(root, `${P}/package.json`, JSON.stringify({ scripts: { test: "vitest --watch" } }));
    const r = runCheck({ root, env: ENV, suite: "packages" });
    expect(r.ok).toBe(false);
    const text = r.lines.join("\n");
    expect(text).toMatch(/packages\/demo\] FAIL — packages\/demo\/package\.json "test" is not a plain/);
    expect(text).toMatch(/outside packages\/demo\/[\s\S]*- src\/a\.test\.ts/);
    expect(text).toMatch(/not on disk[\s\S]*- packages\/demo\/src\/gone\.test\.ts/);
  });

  it("runs a package whose script is a bare `vitest` as `vitest run`, and refuses other forms", async () => {
    await ready();
    const root = pkgRepo({ [P]: [] });
    const argvOf = (script) => {
      write(root, `${P}/package.json`, JSON.stringify({ scripts: { test: script } }));
      return testArgv(root, packageSuite(suiteOf("packages"), P));
    };
    expect(argvOf("vitest")).toEqual(["vitest", "run"]);
    expect(argvOf(" vitest ")).toEqual(["vitest", "run"]);
    expect(argvOf("vitest run --silent")).toEqual(["vitest", "run", "--silent"]);
    for (const bad of ["vitest --watch", "vitest watch", "vitest && rm x", "jest"]) expect(() => argvOf(bad), bad).toThrow(/not a plain/);
    write(root, PKG_LIST, pkgDoc({ [P]: [] }));
    write(root, `${P}/package.json`, JSON.stringify({ scripts: { test: "vitest" } }));
    expect(runCheck({ root, env: ENV, suite: "packages" }).ok).toBe(true);
  });

  it("takes no --shard", async () => {
    await ready();
    expect(() => runSuite({ root: REPO_ROOT, env: {}, suite: "packages", shard: { index: 1, count: 2 } })).toThrow(/--shard/);
  });

  it("the committed packages list is readable, and every package has a plain `vitest run` script", async () => {
    await ready();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "packages" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(Object.keys(r.packages).length).toBeGreaterThan(0);
    for (const dir of Object.keys(r.packages)) expect(testArgv(REPO_ROOT, packageSuite(suiteOf("packages"), dir)), dir).toEqual(["vitest", "run"]);
  });
});

describe("the packages/agents integration suite (cinatra#5058)", () => {
  const INT_LIST = "scripts/ci/required-only-agents-integration-suite.list.json";
  const T = "packages/agents/src/__tests__/a.integration.test.ts";
  // Every test first asserts the suite exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(Object.keys(SUITES)).toContain("agents-integration");
  };

  it("reads its own list, in packages/agents, with the `test:integration` script and its arguments", async () => {
    await ready();
    const s = suiteOf("agents-integration");
    expect(s).toMatchObject({ list: INT_LIST, dir: "packages/agents", script: "test:integration" });
    expect(testArgv(REPO_ROOT, s)).toEqual(["vitest", "run", "--config", "vitest.integration.config.ts"]);
    expect(suiteArgv(REPO_ROOT, s)).toEqual([...testArgv(REPO_ROOT, s), ...s.args]);
    expect(s.args.slice(0, 2)).toEqual(["--no-coverage", "--no-file-parallelism"]);
    expect(suitePath(s, T)).toBe("src/__tests__/a.integration.test.ts");
  });

  it("a suite without `args` runs its script alone", async () => {
    await ready();
    expect(suiteArgv(REPO_ROOT, suiteOf("agents"))).toEqual(["vitest", "run"]);
  });

  it("a base whose script does not name the integration list is its introducing change; growth against a base that has it fails", async () => {
    await ready();
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, SCRIPT_REL, "// the script before the integration suite\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 4");
    write(root, INT_LIST, listDoc([T]));
    const intro = runCheck({ root, env: ENV, suite: "agents-integration" });
    expect(intro.ok, intro.lines.join("\n")).toBe(true);
    expect(intro.lines.join("\n")).toMatch(/introducing change/);
    write(root, SCRIPT_REL, `// reads ${INT_LIST} ${SKIP_RULE}\n`);
    write(root, INT_LIST, listDoc([]));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 5");
    write(root, INT_LIST, listDoc([T]));
    const grew = runCheck({ root, env: ENV, suite: "agents-integration" });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/agents\/src\/__tests__\/a\.integration\.test\.ts/);
  });

  it("the committed integration list is readable and every listed file is an integration test of packages/agents", async () => {
    await ready();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "agents-integration" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    for (const f of Object.keys(r.files)) expect(f.startsWith("packages/agents/") && f.endsWith(".integration.test.ts"), f).toBe(true);
  });
});

describe("the root integration tiers (cinatra#5058)", () => {
  const RI_LIST = "scripts/ci/required-only-root-integration-suite.list.json";
  const T = "src/lib/__tests__/a.integration.test.ts";
  const riDoc = (scripts) => JSON.stringify({ note: "test", scripts: Object.fromEntries(Object.entries(scripts).map(([k, fs]) => [k, Object.fromEntries(fs.map((f) => [f, "cinatra#4853"]))])) });
  // Every test first asserts the suite exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(Object.keys(SUITES)).toContain("root-integration");
  };
  /** A repository whose base holds a root package.json with `scripts`, this script naming the list, and optionally the list. */
  function riRepo(baseScripts, { scripts = { "test:demo": "vitest run --config vitest/integration/1.config.ts --no-coverage" }, script = `// reads ${RI_LIST}\n` } = {}) {
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, "package.json", JSON.stringify({ scripts }));
    write(root, SCRIPT_REL, `${script}// ${SKIP_RULE} (a base that has the fully-skipped rule)\n`);
    if (baseScripts) write(root, RI_LIST, riDoc(baseScripts));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 6");
    return root;
  }

  it("is a group of root package scripts, each run at the repository root", async () => {
    await ready();
    const g = suiteOf("root-integration");
    expect(g).toMatchObject({ list: RI_LIST, group: true, key: "scripts" });
    expect(packageSuite(g, "test:demo")).toMatchObject({ list: RI_LIST, dir: ".", script: "test:demo" });
    expect(packageSuite(suiteOf("packages"), "packages/demo")).toMatchObject({ dir: "packages/demo", script: "test" });
  });

  it("refuses a member that is not a test:<name> script, and names a tier that left the run", async () => {
    await ready();
    expect(() => parseGroupList(JSON.stringify({ packages: {} }), "scripts")).toThrow(/`scripts` object/);
    for (const bad of ["build", "packages/a", "test:", "Test:a", "test:a b"]) expect(() => parseGroupList(JSON.stringify({ scripts: { [bad]: {} } }), "scripts"), bad).toThrow(/test:<name>/);
    expect(parseGroupList(riDoc({ "test:demo": [T] }), "scripts")).toEqual({ "test:demo": { [T]: "cinatra#4853" } });
    expect(groupGrowth({ "test:demo": {} }, {}, "tier")).toEqual(["test:demo (the tier left the run)"]);
  });

  it("a base whose script does not name the list is its introducing change; a file added to a tier the base lists fails", async () => {
    await ready();
    const intro = riRepo(null, { script: "// the script before the root integration tiers\n" });
    write(intro, RI_LIST, riDoc({ "test:demo": [] }));
    const r = runCheck({ root: intro, env: ENV, suite: "root-integration" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
    const root = riRepo({ "test:demo": [] });
    write(root, RI_LIST, riDoc({ "test:demo": [T] }));
    const grew = runCheck({ root, env: ENV, suite: "root-integration" });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/lib\/__tests__\/a\.integration\.test\.ts/);
    write(root, RI_LIST, riDoc({}));
    expect(runCheck({ root, env: ENV, suite: "root-integration" }).lines.join("\n")).toMatch(/test:demo \(the tier left the run\)/);
  });

  it("fails a tier whose script is not a plain `vitest run`", async () => {
    await ready();
    const root = riRepo({ "test:demo": [] }, { scripts: { "test:demo": "vitest run --config a.ts && pnpm test:other" } });
    const r = runCheck({ root, env: ENV, suite: "root-integration" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/test:demo\] FAIL — package\.json "test:demo" is not a plain/);
  });

  it("the committed list is readable, and every tier runs one vitest/integration config", async () => {
    await ready();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "root-integration" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(Object.keys(r.members).length).toBeGreaterThan(0);
    for (const tier of Object.keys(r.members)) {
      const argv = testArgv(REPO_ROOT, packageSuite(suiteOf("root-integration"), tier));
      expect(argv[2], tier).toBe("--config");
      expect(argv[3].startsWith("vitest/integration/") && argv[3].endsWith(".config.ts"), tier).toBe(true);
    }
  });
});

describe("the two passes", () => {
  // A row as vitest's JSON reporter writes it: the file's status and one test of the same status.
  const report = (root, rows) => ({ testResults: rows.map(([f, status]) => ({ name: join(root, f), status, assertionResults: [{ status }] })) });

  it("pass 1 names every file that did not pass", async () => {
    await load();
    const s = fileStatuses(report("/r", [["src/a.test.ts", "passed"], ["src/b.test.ts", "failed"]]), "/r");
    expect(judgeFirstPass(s)).toEqual(["src/b.test.ts"]);
  });

  it("pass 2 names a listed file that passes and a listed file that did not run", async () => {
    await load();
    const s = fileStatuses(report("/r", [["src/a.test.ts", "passed"], ["src/b.test.ts", "failed"]]), "/r");
    expect(typeof judgeRecords).toBe("function");
    expect(judgeRecords({ listed: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"] }, s)).toEqual([
      { file: "src/a.test.ts", record: "files", status: "passed" },
      { file: "src/c.test.ts", record: "files", status: "not run" },
    ]);
  });

  it("excludes a path with glob characters as itself", async () => {
    await load();
    expect(literalGlob("src/app/x/[id]/__tests__/a.test.ts")).toBe("src/app/x/\\[id\\]/__tests__/a.test.ts");
  });
});

describe("a fully skipped file did not pass (cinatra#5058)", () => {
  // Rows in the shape of this repository's vitest JSON reporter: testResults[].status
  // ("passed"/"failed") and testResults[].assertionResults[].status.
  const row = (f, status, tests) => ({ name: join("/r", f), status, assertionResults: tests.map((t) => ({ status: t })) });
  const ready = async () => {
    await load();
    expect(SKIP_RULE).toBe("FULLY_SKIPPED_DID_NOT_PASS");
  };

  it("a file whose every test was skipped is reported in pass 1, like a failing file", async () => {
    await ready();
    const s = fileStatuses({ testResults: [row("src/a.test.ts", "passed", ["passed"]), row("src/s.test.ts", "passed", ["skipped", "skipped"]), row("src/t.test.ts", "passed", ["todo", "pending"])] }, "/r");
    expect([...s]).toEqual([["src/a.test.ts", "passed"], ["src/s.test.ts", "skipped"], ["src/t.test.ts", "skipped"]]);
    expect(judgeFirstPass(s)).toEqual(["src/s.test.ts", "src/t.test.ts"]);
  });

  it("a listed fully skipped file that `fullySkipped` does not name is wrong in pass 2: it runs no test here", async () => {
    await ready();
    const s = fileStatuses({ testResults: [row("src/s.test.ts", "passed", ["skipped"])] }, "/r");
    expect(typeof judgeRecords).toBe("function");
    expect(judgeRecords({ listed: ["src/s.test.ts"] }, s)).toEqual([{ file: "src/s.test.ts", record: "files", status: "skipped" }]);
    expect(judgeRecords({ listed: ["src/s.test.ts"], proven: new Set(["src/s.test.ts"]) }, s)).toEqual([]);
  });

  it("a file in which one test passed and one was skipped passes (a partial skip is not seen)", async () => {
    await ready();
    expect(fileStatus(row("src/p.test.ts", "passed", ["passed", "skipped"]))).toBe("passed");
    expect(fileStatus(row("src/f.test.ts", "failed", ["passed", "failed"]))).toBe("failed");
  });

  it("a file without tests did not pass: vitest fails it itself, and a passed row without tests is read as one where no test ran", async () => {
    await ready();
    expect(fileStatus(row("src/e.test.ts", "failed", []))).toBe("failed");
    expect(fileStatus(row("src/e.test.ts", "passed", []))).toBe("skipped");
    expect(fileStatus({ name: "/r/src/e.test.ts", status: "passed" })).toBe("skipped");
  });

  it("a line of `files` names an issue only: a file skipped for another reason is not a border row", async () => {
    await ready();
    expect(() => parseList(JSON.stringify({ files: { "src/a.test.ts": "not run in this job: WAYFLOW_HEALTH_URL is not set" } }))).toThrow(/repo#N/);
    expect(parseList(JSON.stringify({ files: { "src/a.test.ts": "cinatra#4853" } }))).toEqual({ "src/a.test.ts": "cinatra#4853" });
  });

  it("the change that brings in the rule may grow a list against a base without it; after that the list only shrinks", async () => {
    await ready();
    const root = repo(["src/a.test.ts"]);
    write(root, SCRIPT_REL, `// reads ${LIST_REL}, before the rule\n`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 12");
    // An ordinary failing test added without proof is refused, even against a base without the rule.
    write(root, LIST_REL, listDoc(["src/a.test.ts", "src/b.test.ts"]));
    const bare = runCheck({ root, env: ENV });
    expect(bare.ok, bare.lines.join("\n")).toBe(false);
    expect(bare.lines.join("\n")).toMatch(/accepted only when the list's `fullySkipped` names it[\s\S]*\+ src\/b\.test\.ts/);
    // A row the list names as fully skipped is accepted; pass 2 then proves it.
    write(root, LIST_REL, JSON.stringify({ ...JSON.parse(listDoc(["src/a.test.ts", "src/b.test.ts"])), fullySkipped: ["src/b.test.ts"] }));
    const first = runCheck({ root, env: ENV });
    expect(first.ok, first.lines.join("\n")).toBe(true);
    expect(first.lines.join("\n")).toMatch(/brings in the rule[\s\S]*\+ src\/b\.test\.ts/);
    write(root, SCRIPT_REL, `// reads ${LIST_REL}; ${SKIP_RULE}\n`);
    write(root, LIST_REL, listDoc(["src/a.test.ts"]));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 13");
    write(root, LIST_REL, listDoc(["src/a.test.ts", "src/b.test.ts"]));
    const later = runCheck({ root, env: ENV });
    expect(later.ok).toBe(false);
    expect(later.lines.join("\n")).toMatch(/GREW/);
  });

  it("pass 2 proves `fullySkipped`: a named file it reports failing or passing is named; `fullySkipped` holds only listed files", async () => {
    await ready();
    expect(typeof judgeRecords).toBe("function");
    const s = fileStatuses({ testResults: [row("src/s.test.ts", "passed", ["skipped"]), row("src/f.test.ts", "failed", ["failed"]), row("src/p.test.ts", "passed", ["passed"])] }, "/r");
    const all = ["src/f.test.ts", "src/p.test.ts", "src/s.test.ts"];
    expect(judgeRecords({ listed: all, proven: new Set(all) }, s)).toEqual([
      { file: "src/f.test.ts", record: "fullySkipped", status: "failed" },
      { file: "src/p.test.ts", record: "fullySkipped", status: "passed" },
    ]);
    expect(() => parseFullySkipped(JSON.stringify({ files: {}, fullySkipped: ["src/x.test.ts"] }), [])).toThrow(/does not hold/);
    expect(parseFullySkipped(JSON.stringify({ files: { "src/s.test.ts": "cinatra#4853" } }), ["src/s.test.ts"])).toEqual(new Set());
  });

  it("names every row new against the base, whatever its shape, through one function", async () => {
    await ready();
    expect(typeof newRows).toBe("function");
    expect(newRows({ "src/a.test.ts": "x" }, { "src/a.test.ts": "x", "src/b.test.ts": "x" }, false)).toEqual(["src/b.test.ts"]);
    const base = { "test:a": { "src/a.test.ts": "x" } };
    const head = { "test:a": { "src/a.test.ts": "x", "src/b.test.ts": "x" }, "test:new": { "src/c.test.ts": "x" }, "test:empty": {} };
    expect(newRows(base, head, true)).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    // The shrink rule itself is unchanged: a member that joins may bring its files.
    expect(groupGrowth(base, head, "tier")).toEqual(["src/b.test.ts"]);
  });

  it("against a base without the rule, a file of a member that exists only at head needs `fullySkipped`", async () => {
    await ready();
    expect(typeof newRows).toBe("function");
    const PL = "scripts/ci/required-only-packages-suite.list.json";
    const root = repo([]);
    for (const p of ["packages/a", "packages/new"]) write(root, `${p}/package.json`, JSON.stringify({ scripts: { test: "vitest run" } }));
    write(root, "packages/new/src/c.test.ts", "export {};\n");
    write(root, SCRIPT_REL, `// reads ${PL}, before the rule\n`);
    write(root, PL, JSON.stringify({ note: "t", packages: { "packages/a": {} } }));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 15");
    const row = { "packages/new/src/c.test.ts": "cinatra#4853" };
    write(root, PL, JSON.stringify({ note: "t", packages: { "packages/a": {}, "packages/new": row } }));
    const bare = runCheck({ root, env: ENV, suite: "packages" });
    expect(bare.ok, bare.lines.join("\n")).toBe(false);
    expect(bare.lines.join("\n")).toMatch(/accepted only when the list's `fullySkipped` names it[\s\S]*\+ packages\/new\/src\/c\.test\.ts/);
    write(root, PL, JSON.stringify({ note: "t", fullySkipped: ["packages/new/src/c.test.ts"], packages: { "packages/a": {}, "packages/new": row } }));
    const proven = runCheck({ root, env: ENV, suite: "packages" });
    expect(proven.ok, proven.lines.join("\n")).toBe(true);
    expect(proven.lines.join("\n")).toMatch(/brings in the rule[\s\S]*\+ packages\/new\/src\/c\.test\.ts/);
  });

  it("the record table: each record's required status in each tree, and the full-tree status of a report row", async () => {
    await ready();
    const { RECORDS, fullTreeStatus } = await import("../required-only-root-suite.mjs");
    expect(RECORDS).toEqual({
      unlisted: { requiredOnly: "passed", pass3: "asserts", fullTree: null },
      files: { requiredOnly: "failed", pass3: null, fullTree: null },
      fullySkipped: { requiredOnly: "skipped", pass3: null, fullTree: "ran" },
      noAssertions: { requiredOnly: "passed", pass3: "asserts nothing", fullTree: "passed" },
      skippedInBothTrees: { requiredOnly: "skipped", pass3: null, fullTree: "skipped" },
    });
    expect(fullTreeStatus(row("src/a.test.ts", "passed", ["passed", "skipped"]))).toBe("ran");
    expect(fullTreeStatus(row("src/a.test.ts", "failed", ["failed"]))).toBe("ran");
    expect(fullTreeStatus(row("src/a.test.ts", "passed", ["skipped", "todo"]))).toBe("skipped");
    expect(fullTreeStatus(row("src/a.test.ts", "failed", []))).toBe("unjudged");
    expect(fullTreeStatus({ name: "/r/src/a.test.ts", status: "failed" })).toBe("unjudged");
  });

  it("the root integration list does not take `fullySkipped`: its rows could not be proven in the full tree", async () => {
    await ready();
    const RI = "scripts/ci/required-only-root-integration-suite.list.json";
    const root = repo([]);
    write(root, "package.json", JSON.stringify({ scripts: { "test:a": "vitest run --config vitest/integration/1.config.ts" } }));
    write(root, "src/lib/__tests__/c.integration.test.ts", "export {};\n");
    write(root, RI, JSON.stringify({ note: "t", fullySkipped: ["src/lib/__tests__/c.integration.test.ts"], scripts: { "test:a": { "src/lib/__tests__/c.integration.test.ts": "cinatra#4853" } } }));
    const r = runCheck({ root, env: {}, suite: "root-integration" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/`fullySkipped` is not taken by the root integration list/);
  });
});

describe("a file skipped in both trees (cinatra#5058)", () => {
  // The names this block reads, loaded inside each test as the others are.
  let parseSkippedInBothTrees;
  // Each test first asserts the helpers exist, so on a script without them the test fails by assertion.
  const ready = async () => {
    await load();
    ({ parseSkippedInBothTrees } = await import("../required-only-root-suite.mjs"));
    expect(typeof parseSkippedInBothTrees).toBe("function");
    expect(typeof judgeRecords).toBe("function");
  };
  const row = (f, status, tests) => ({ name: join("/r", f), status, assertionResults: tests.map((t) => ({ status: t })) });
  const doc = (files, everywhere, extra = {}) => JSON.stringify({ note: "test", ...extra, ...(everywhere ? { skippedInBothTrees: everywhere } : {}), files: Object.fromEntries(files.map((f) => [f, "cinatra#4853"])) });

  it("names each file with a reason, never an issue, and never a file that also stands in `files`", async () => {
    await ready();
    expect(parseSkippedInBothTrees(doc([], { "src/b.test.ts": "needs WAYFLOW_HEALTH_URL" }), [])).toEqual({ "src/b.test.ts": "needs WAYFLOW_HEALTH_URL" });
    expect(parseSkippedInBothTrees(doc([], null), [])).toEqual({});
    expect(() => parseSkippedInBothTrees(doc([], { "src/b.test.ts": " " }), [])).toThrow(/empty/);
    expect(() => parseSkippedInBothTrees(doc([], { "src/b.test.ts": "cinatra#4853" }), [])).toThrow(/not a border matter/);
    expect(() => parseSkippedInBothTrees(doc(["src/b.test.ts"], { "src/b.test.ts": "manual" }), ["src/b.test.ts"])).toThrow(/not both/);
    expect(() => parseSkippedInBothTrees(JSON.stringify({ files: {}, skippedInBothTrees: ["src/b.test.ts"] }), [])).toThrow(/not an object/);
    expect(() => parseSkippedInBothTrees(doc([], { "src/b.test.ts": "manual" }), [], "scripts")).toThrow(/root integration list/);
    // The packages list keys the field by package, as `packages`.
    const pkgList = (field) => JSON.stringify({ note: "t", skippedInBothTrees: field, packages: { "packages/p": {} } });
    expect(parseSkippedInBothTrees(pkgList({ "packages/p": { "packages/p/src/s.test.ts": "manual" } }), [], "packages")).toEqual({ "packages/p/src/s.test.ts": "manual" });
    expect(() => parseSkippedInBothTrees(pkgList({ "packages/q": { "packages/q/src/s.test.ts": "manual" } }), [], "packages")).toThrow(/does not hold/);
    expect(() => parseSkippedInBothTrees(pkgList({ "packages/p": { "packages/q/src/s.test.ts": "manual" } }), [], "packages")).toThrow(/outside packages\/p\//);
    expect(() => parseSkippedInBothTrees(pkgList({ "packages/p": { "packages/p/src/s.test.ts": "cinatra#4853" } }), [], "packages")).toThrow(/not a border matter/);
  });

  it("pass 2 proves it: a named file must still be fully skipped; one that ran a test, or did not run, is named", async () => {
    await ready();
    const s = fileStatuses({ testResults: [row("src/s.test.ts", "passed", ["skipped"]), row("src/p.test.ts", "passed", ["passed"]), row("src/f.test.ts", "failed", ["failed"])] }, "/r");
    const both = (files) => Object.fromEntries(files.map((f) => [f, "manual"]));
    expect(judgeRecords({ listed: [], bothTrees: both(["src/s.test.ts"]) }, s)).toEqual([]);
    expect(judgeRecords({ listed: [], bothTrees: both(["src/s.test.ts", "src/p.test.ts", "src/f.test.ts", "src/x.test.ts"]) }, s)).toEqual([
      { file: "src/f.test.ts", record: "skippedInBothTrees", status: "failed" },
      { file: "src/p.test.ts", record: "skippedInBothTrees", status: "passed" },
      { file: "src/x.test.ts", record: "skippedInBothTrees", status: "not run" },
    ]);
  });

  it("may grow at any time, against a base with or without the rule, and is counted apart from `files`; `files` still only shrinks", async () => {
    await ready();
    const root = repo(["src/a.test.ts"]);
    write(root, SCRIPT_REL, `// reads ${LIST_REL}, before the rule\n`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 16");
    write(root, LIST_REL, doc(["src/a.test.ts"], { "src/b.test.ts": "needs WAYFLOW_HEALTH_URL" }));
    const first = runCheck({ root, env: ENV });
    expect(first.ok, first.lines.join("\n")).toBe(true);
    expect(first.lines.join("\n")).toMatch(/1 listed file\(s\) and 1 skipped in both trees/);
    expect(Object.keys(first.files)).toEqual(["src/a.test.ts"]);
    expect(first.everywhere).toEqual({ "src/b.test.ts": "needs WAYFLOW_HEALTH_URL" });
    // A named file that is not on disk fails.
    write(root, LIST_REL, doc(["src/a.test.ts"], { "src/gone.test.ts": "manual" }));
    expect(runCheck({ root, env: ENV }).ok).toBe(false);
    // Against a base that HAS the rule, a new row is accepted too (pass 2 proves it on every run).
    write(root, SCRIPT_REL, `// reads ${LIST_REL}; ${SKIP_RULE}\n`);
    write(root, LIST_REL, doc(["src/a.test.ts"], {}));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 17");
    write(root, LIST_REL, doc(["src/a.test.ts"], { "src/b.test.ts": "needs WAYFLOW_HEALTH_URL" }));
    const later = runCheck({ root, env: ENV });
    expect(later.ok, later.lines.join("\n")).toBe(true);
    expect(later.lines.join("\n")).toMatch(/the list does not grow/);
    // `files` keeps its rule: a row added against that base fails.
    write(root, LIST_REL, doc(["src/a.test.ts", "src/b.test.ts"], {}));
    const grew = runCheck({ root, env: ENV });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/b\.test\.ts/);
  });

  describe("both passes, with a stand-in for vitest", () => {
    // A `pnpm` on PATH that answers `pnpm exec vitest run ...` with a JSON
    // report from STATUSES: pass 1 reports every file it does not exclude,
    // pass 2 the files it names. "pass", "fail" or "skip" per file; "load"
    // fails with no test (the file did not load); "ext" passes when a made-up
    // extension folder `extensions/x` is present and is skipped when it is
    // absent. The report carries vitest's run-level fields (success,
    // numFailedTestSuites, numFailedTests) and the exit follows the rows,
    // unless RUN names a file of the run: then its `exit`, `success` and
    // `numFailedTestSuites` replace those of that run, whatever its rows say;
    // its `extra` adds a passing row for a file the run was not asked for, and
    // its `kill` ends the stand-in by that signal after the report is written;
    // with `withArg` it applies only to a run whose arguments hold that word.
    const STATUSES = "REQUIRED_ONLY_TEST_STATUSES";
    const RUN = "REQUIRED_ONLY_TEST_RUN";
    const FAKE = [
      "#!/usr/bin/env node",
      'const fs = require("node:fs"), path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const out = args.find((a) => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      `const statuses = JSON.parse(process.env.${STATUSES});`,
      "const excluded = new Set(); const named = [];",
      'for (let i = 0; i < args.length; i++) { if (args[i] === "--exclude") excluded.add(args[++i]); else if (!args[i].startsWith("--") && !["exec", "vitest", "run"].includes(args[i])) named.push(args[i]); }',
      "const files = named.length ? named : Object.keys(statuses).filter((f) => !excluded.has(f));",
      'const map = { pass: ["passed", "passed"], fail: ["failed", "failed"], skip: ["passed", "skipped"], load: ["failed", null], ext: [process.cwd(), path.dirname(path.dirname(process.cwd()))].some((d) => fs.existsSync(path.join(d, "extensions", "x"))) ? ["passed", "passed"] : ["passed", "skipped"] };',
      "const testResults = files.map((f) => ({ name: path.join(process.cwd(), f), status: map[statuses[f]][0], assertionResults: map[statuses[f]][1] ? [{ status: map[statuses[f]][1] }] : [] }));",
      'const failedRows = testResults.filter((r) => r.status === "failed").length;',
      'const failedTests = testResults.flatMap((r) => r.assertionResults).filter((t) => t.status === "failed").length;',
      `const run = process.env.${RUN} ? JSON.parse(process.env.${RUN}) : null;`,
      // `withArg` (cinatra#5525): the override applies only to a run whose arguments hold it (pass 3's option).
    "const over = run && files.includes(run.when) && (!run.withArg || args.includes(run.withArg)) ? run : {};",
      'if (over.extra) testResults.push({ name: path.join(process.cwd(), over.extra), status: "passed", assertionResults: [{ status: "passed" }] });',
      "const report = { success: over.success ?? failedRows === 0, numFailedTestSuites: over.numFailedTestSuites ?? failedRows, numFailedTests: failedTests, testResults };",
      "fs.writeFileSync(out, JSON.stringify(report));",
      "if (over.kill) process.kill(process.pid, over.kill);",
      "process.exit(over.exit ?? (failedRows ? 1 : 0));",
    ].join("\n");
    let saved;
    afterEach(() => {
      for (const [k, v] of Object.entries(saved ?? {})) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      saved = undefined;
    });
    // `pkg`: the files live in that workspace package (its own `test` script)
    // and the list is the packages list; STATUSES keys are package-relative.
    const PKG_LIST = "scripts/ci/required-only-packages-suite.list.json";
    const setup = (list, statuses, pkg = null, runOverride = null) => {
      const root = mkdtempSync(join(tmpdir(), "required-only-run-"));
      dirs.push(root);
      write(root, "package.json", JSON.stringify({ scripts: { "test:root": "vitest run" } }));
      if (pkg) write(root, `${pkg}/package.json`, JSON.stringify({ scripts: { test: "vitest run" } }));
      for (const f of Object.keys(statuses)) write(root, pkg ? `${pkg}/${f}` : f, "export {};\n");
      write(root, pkg ? PKG_LIST : LIST_REL, list);
      write(root, "bin/pnpm", `${FAKE}\n`);
      execFileSync("chmod", ["755", join(root, "bin/pnpm")]);
      saved ??= { PATH: process.env.PATH, [STATUSES]: process.env[STATUSES], [RUN]: process.env[RUN] };
      process.env.PATH = `${join(root, "bin")}:${saved.PATH}`;
      process.env[STATUSES] = JSON.stringify(statuses);
      if (runOverride) process.env[RUN] = JSON.stringify(runOverride);
      else delete process.env[RUN];
      return root;
    };
    const run = (list, statuses, shard = null) => runSuite({ root: setup(list, statuses), env: {}, suite: "root", shard });

    // The full-tree half: the script's own proof, run here on a made-up tree.
    let proveSkippedInFullTree, RUNS_WITH_EXTENSIONS;
    const readyFull = async () => {
      await ready();
      ({ proveSkippedInFullTree, RUNS_WITH_EXTENSIONS } = await import("../required-only-root-suite.mjs"));
      expect(typeof proveSkippedInFullTree).toBe("function");
      expect(RUNS_WITH_EXTENSIONS).toMatch(/belongs in `files` with its issue and in `fullySkipped`/);
    };

    it("the full-tree proof passes a row whose file is skipped with the extensions present as well", async () => {
      await readyFull();
      const root = setup(doc(["src/a.test.ts"], { "src/b.test.ts": "manual" }), { "src/a.test.ts": "fail", "src/b.test.ts": "skip", "src/c.test.ts": "pass" });
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: { ...process.env, CINATRA_REQUIRED_ONLY_SUITE: "1" } })).toEqual({ rows: ["src/b.test.ts"], failures: [] });
    });

    it("the full-tree proof fails a row whose file runs when the extension is present: it is skipped only for an absent extension", async () => {
      await readyFull();
      const statuses = { "src/a.test.ts": "fail", "src/e.test.ts": "ext", "src/c.test.ts": "pass" };
      const list = doc(["src/a.test.ts"], { "src/e.test.ts": "needs the x extension" });
      // Without the extension the row looks skipped in both trees, and pass 2 accepts it.
      const pruned = run(list, statuses);
      expect(pruned.ok, pruned.lines.join("\n")).toBe(true);
      // In the full tree it runs.
      const root = setup(list, statuses);
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({ rows: ["src/e.test.ts"], failures: [{ suite: "root", file: "src/e.test.ts", record: "skippedInBothTrees", status: "ran", message: RUNS_WITH_EXTENSIONS }] });
    });

    // The cells of the record table that review two of 5538 found unchecked.
    let SKIPPED_WITH_EXTENSIONS, UNJUDGED;
    const readyTable = async () => {
      await readyFull();
      ({ SKIPPED_WITH_EXTENSIONS, UNJUDGED } = await import("../required-only-root-suite.mjs"));
      expect(SKIPPED_WITH_EXTENSIONS).toMatch(/belongs in `skippedInBothTrees` with the reason, not in `files`/);
      expect(UNJUDGED).toMatch(/could not be judged/);
    };

    it("`files` only, fully skipped in pass 2: the run fails and names both ways to record it", async () => {
      await readyTable();
      const r = run(doc(["src/a.test.ts", "src/s.test.ts"], null), { "src/a.test.ts": "fail", "src/s.test.ts": "skip", "src/c.test.ts": "pass" });
      expect(r.lines.join("\n")).toMatch(/1 listed file\(s\) run no test here: name each in `fullySkipped` too \(if it runs with the extensions present\) or move it to `skippedInBothTrees` \(if it is skipped there as well\)[\s\S]*- src\/s\.test\.ts \(skipped\)/);
      expect(r.ok).toBe(false);
    });

    it("`files` + `fullySkipped`: skipped in pass 2 and run in the full tree passes both columns", async () => {
      await readyTable();
      const list = doc(["src/a.test.ts", "src/x.test.ts"], null, { fullySkipped: ["src/x.test.ts"] });
      const statuses = { "src/a.test.ts": "fail", "src/x.test.ts": "ext", "src/c.test.ts": "pass" };
      const pruned = run(list, statuses);
      expect(pruned.ok, pruned.lines.join("\n")).toBe(true);
      const root = setup(list, statuses);
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({ rows: ["src/x.test.ts"], failures: [] });
    });

    it("`files` + `fullySkipped`: skipped in the full tree as well fails the full-tree proof: it belongs in `skippedInBothTrees`", async () => {
      await readyTable();
      const list = doc(["src/a.test.ts", "src/s.test.ts"], null, { fullySkipped: ["src/s.test.ts"] });
      const root = setup(list, { "src/a.test.ts": "fail", "src/s.test.ts": "skip", "src/c.test.ts": "pass" });
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({ rows: ["src/s.test.ts"], failures: [{ suite: "root", file: "src/s.test.ts", record: "fullySkipped", status: "skipped", message: SKIPPED_WITH_EXTENSIONS }] });
    });

    it("a file that does not load in the full tree cannot be judged: the proof fails for either record, never passes", async () => {
      await readyTable();
      const list = doc(["src/a.test.ts", "src/x.test.ts"], { "src/b.test.ts": "manual" }, { fullySkipped: ["src/x.test.ts"] });
      const root = setup(list, { "src/a.test.ts": "fail", "src/b.test.ts": "load", "src/x.test.ts": "load", "src/c.test.ts": "pass" });
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({
        rows: ["src/b.test.ts", "src/x.test.ts"],
        failures: [
          { suite: "root", file: "src/b.test.ts", record: "skippedInBothTrees", status: "unjudged", message: UNJUDGED },
          { suite: "root", file: "src/x.test.ts", record: "fullySkipped", status: "unjudged", message: UNJUDGED },
        ],
      });
    });

    // The packages list: `skippedInBothTrees` keyed by package, run in that package's folder.
    const P = "packages/p";
    const pkgDoc = (both) => JSON.stringify({ note: "t", ...(both ? { skippedInBothTrees: { [P]: both } } : {}), packages: { [P]: { [`${P}/src/a.test.ts`]: "cinatra#4853" } } });

    it("the packages list: a file skipped in both trees and named is accepted and proven in both trees, in its package's folder", async () => {
      await readyTable();
      const list = pkgDoc({ [`${P}/src/s.test.ts`]: "manual" });
      const statuses = { "src/a.test.ts": "fail", "src/s.test.ts": "skip", "src/c.test.ts": "pass" };
      const pruned = runSuite({ root: setup(list, statuses, P), env: {}, suite: "packages" });
      expect(pruned.lines.join("\n")).toMatch(/1 listed file\(s\) and 1 skipped in both trees/);
      expect(pruned.lines.join("\n")).toMatch(/every file skipped in both trees is still fully skipped \(1\)/);
      expect(pruned.ok, pruned.lines.join("\n")).toBe(true);
      const root = setup(list, statuses, P);
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({ rows: [`${P}/src/s.test.ts`], failures: [] });
    });

    it("the packages list: a file named in `skippedInBothTrees` that runs in the full tree fails the full-tree proof", async () => {
      await readyTable();
      const list = pkgDoc({ [`${P}/src/e.test.ts`]: "needs the x extension" });
      const statuses = { "src/a.test.ts": "fail", "src/e.test.ts": "ext", "src/c.test.ts": "pass" };
      const pruned = runSuite({ root: setup(list, statuses, P), env: {}, suite: "packages" });
      expect(pruned.ok, pruned.lines.join("\n")).toBe(true);
      const root = setup(list, statuses, P);
      write(root, "extensions/x/package.json", "{}\n");
      expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({
        rows: [`${P}/src/e.test.ts`],
        failures: [{ suite: `packages ${P}`, file: `${P}/src/e.test.ts`, record: "skippedInBothTrees", status: "ran", message: RUNS_WITH_EXTENSIONS }],
      });
    });

    it("the packages list: a fully skipped file that is not named is reported by pass 1 with both ways to record it", async () => {
      await readyTable();
      const r = runSuite({ root: setup(pkgDoc(null), { "src/a.test.ts": "fail", "src/s.test.ts": "skip", "src/c.test.ts": "pass" }, P), env: {}, suite: "packages" });
      expect(r.lines.join("\n")).toMatch(/1 file\(s\) ran no test[\s\S]*`skippedInBothTrees` with the reason[\s\S]*"packages\/p\/src\/s\.test\.ts"/);
      expect(r.ok).toBe(false);
    });

    it("a file skipped in both trees and named leaves pass 1 and is proven fully skipped in pass 2", async () => {
      await ready();
      const r = run(doc(["src/a.test.ts"], { "src/b.test.ts": "manual" }), { "src/a.test.ts": "fail", "src/b.test.ts": "skip", "src/c.test.ts": "pass" });
      expect(r.lines.join("\n")).toMatch(/pass 2 OK — every listed file still fails without the optional extensions \(1\), or is fully skipped as `fullySkipped` names it \(0\); every file skipped in both trees is still fully skipped \(1\)/);
      expect(r.ok, r.lines.join("\n")).toBe(true);
    });

    it("a file named in `skippedInBothTrees` that runs a test fails the run: it runs now", async () => {
      await ready();
      const r = run(doc(["src/a.test.ts"], { "src/b.test.ts": "manual" }), { "src/a.test.ts": "fail", "src/b.test.ts": "pass", "src/c.test.ts": "pass" });
      expect(r.lines.join("\n")).toMatch(/ran a test: it runs now[\s\S]*- src\/b\.test\.ts \(passed\)/);
      expect(r.ok).toBe(false);
    });

    it("a fully skipped file that is not named is reported by pass 1, with both records to choose from", async () => {
      await ready();
      const r = run(doc(["src/a.test.ts"], null), { "src/a.test.ts": "fail", "src/b.test.ts": "skip", "src/c.test.ts": "pass" });
      expect(r.lines.join("\n")).toMatch(/1 file\(s\) ran no test[\s\S]*`skippedInBothTrees` with the reason[\s\S]*"src\/b\.test\.ts"/);
      expect(r.ok).toBe(false);
    });

    it("under --shard, every shard leaves the named file out of pass 1, and shard 1 proves it", async () => {
      await ready();
      const list = doc(["src/a.test.ts"], { "src/b.test.ts": "manual" });
      const statuses = { "src/a.test.ts": "fail", "src/b.test.ts": "skip", "src/c.test.ts": "pass" };
      const two = run(list, statuses, { index: 2, count: 2 });
      expect(two.lines.join("\n")).toMatch(/pass 2 \(the 1 listed file\(s\) and the 1 skipped in both trees, alone\) runs in shard 1/);
      expect(two.ok, two.lines.join("\n")).toBe(true);
      const one = run(list, statuses, { index: 1, count: 2 });
      expect(one.lines.join("\n")).toMatch(/every file skipped in both trees is still fully skipped \(1\)/);
      expect(one.ok, one.lines.join("\n")).toBe(true);
    });

    // A run counts only when it agrees with its files (cinatra#5058, review two of 5543).
    describe("a run counts only when it agrees with its files", () => {
      const LIST = doc(["src/a.test.ts", "src/x.test.ts"], { "src/b.test.ts": "manual" }, { fullySkipped: ["src/x.test.ts"] });
      const STATUSES_OF = { "src/a.test.ts": "fail", "src/b.test.ts": "skip", "src/x.test.ts": "ext", "src/c.test.ts": "pass" };
      const pass2 = (over, statuses = STATUSES_OF) => runSuite({ root: setup(LIST, statuses, null, over), env: {}, suite: "root" });
      const full = (over, statuses = STATUSES_OF) => {
        const root = setup(LIST, statuses, null, over);
        write(root, "extensions/x/package.json", "{}\n");
        return proveSkippedInFullTree({ root, env: process.env });
      };
      const runFailure = (file, record, pattern) => ({ suite: "root", file, record, status: "run error", message: expect.stringMatching(pattern) });

      it("a skip-only run whose vitest exits 1 with every row skipped fails, in pass 2 and in the full-tree proof", async () => {
        await readyFull();
        const r = pass2({ when: "src/b.test.ts", exit: 1 });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must be fully skipped \(2\): the test runner reported an error outside the files' results: vitest exited 1 in a run whose files may only pass or be skipped/);
        expect(full({ when: "src/b.test.ts", exit: 1 })).toEqual({ rows: ["src/b.test.ts", "src/x.test.ts"], failures: [runFailure("src/b.test.ts", "skippedInBothTrees", /vitest exited 1 in a run whose files may only pass or be skipped/)] });
      });

      it("a skip-only run that exits 0 with `success: false` fails, in pass 2 and in the full-tree proof", async () => {
        await readyFull();
        const r = pass2({ when: "src/b.test.ts", success: false });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must be fully skipped \(2\): the test runner reported an error outside the files' results: the report says success=false/);
        expect(full({ when: "src/b.test.ts", success: false })).toEqual({ rows: ["src/b.test.ts", "src/x.test.ts"], failures: [runFailure("src/b.test.ts", "skippedInBothTrees", /success=false/)] });
      });

      it("a failed suite that no row explains is a runner-level error: the run fails, in pass 2 and in the full-tree proof", async () => {
        await readyFull();
        const r = pass2({ when: "src/b.test.ts", numFailedTestSuites: 1 });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/the test runner reported an error outside the files' results: the report says success=true, numFailedTestSuites=1, numFailedTests=0 while 0 of its 2 file\(s\) failed/);
        expect(full({ when: "src/b.test.ts", numFailedTestSuites: 1 })).toEqual({ rows: ["src/b.test.ts", "src/x.test.ts"], failures: [runFailure("src/b.test.ts", "skippedInBothTrees", /numFailedTestSuites=1/)] });
      });

      it("pass 1 that exits 0 with `success: false` fails", async () => {
        await readyFull();
        const r = pass2({ when: "src/c.test.ts", success: false });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 1: the test runner reported an error outside the files' results: the report says success=false/);
      });

      it("a run of rows expected to fail that exits 1 with a failed row is accepted; the rows run apart from the skipped ones", async () => {
        await readyFull();
        const r = pass2(null);
        expect(r.lines.join("\n")).toMatch(/pass 2 OK — [^\n]*in 2 run\(s\), each agreeing with its files/);
        expect(r.ok, r.lines.join("\n")).toBe(true);
        // In the full tree a `fullySkipped` row only has to run: a failing one is accepted with the run's exit 1.
        expect(full(null, { ...STATUSES_OF, "src/x.test.ts": "fail" })).toEqual({ rows: ["src/b.test.ts", "src/x.test.ts"], failures: [] });
      });

      it("a run of rows expected to fail or to run that exits 1 with NO failed row fails: the exit is unexplained", async () => {
        await readyFull();
        const r = pass2({ when: "src/a.test.ts", exit: 1 }, { ...STATUSES_OF, "src/a.test.ts": "pass" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must still fail \(1\): the test runner reported an error outside the files' results: vitest exited 1 and no file of the run failed, so the exit is unexplained/);
        expect(full({ when: "src/x.test.ts", exit: 1 })).toEqual({ rows: ["src/b.test.ts", "src/x.test.ts"], failures: [runFailure("src/x.test.ts", "fullySkipped", /exit is unexplained/)] });
      });

      // Rule 0 and the file set (review three of 5543).
      it("a `fullySkipped` full-tree run killed after it wrote a failed row is refused, not credited as run", async () => {
        await readyFull();
        const failures = full({ when: "src/x.test.ts", kill: "SIGKILL" }, { ...STATUSES_OF, "src/x.test.ts": "fail" }).failures;
        expect(failures).toEqual([runFailure("src/x.test.ts", "fullySkipped", /^the test run did not end by itself: signal SIGKILL$/)]);
      });

      it("a skip-only pass-2 run killed by a signal is refused as a run that did not end by itself", async () => {
        await readyFull();
        const r = pass2({ when: "src/b.test.ts", kill: "SIGKILL" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must be fully skipped \(2\): the test run did not end by itself: signal SIGKILL/);
      });

      it("a run that cannot be started (no `pnpm` on the run's PATH) is refused, for each of its files", async () => {
        await readyFull();
        const root = setup(LIST, STATUSES_OF);
        write(root, "extensions/x/package.json", "{}\n");
        expect(proveSkippedInFullTree({ root, env: { PATH: join(root, "no-such-bin") } }).failures).toEqual([
          runFailure("src/b.test.ts", "skippedInBothTrees", /^the test run did not end by itself: .*ENOENT/),
          runFailure("src/x.test.ts", "fullySkipped", /^the test run did not end by itself: .*ENOENT/),
        ]);
      });

      it("a report row for a file the run was not asked for fails the run, in pass 2 and in the full-tree proof", async () => {
        await readyFull();
        const r = pass2({ when: "src/b.test.ts", extra: "src/c.test.ts" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must be fully skipped \(2\): the run reported a file it was not asked for: src\/c\.test\.ts/);
        expect(full({ when: "src/b.test.ts", extra: "src/c.test.ts" }).failures).toEqual([runFailure("src/b.test.ts", "skippedInBothTrees", /not asked for: src\/c\.test\.ts$/)]);
      });

      it("pass 1 whose report holds a file it excluded fails", async () => {
        await readyFull();
        const r = pass2({ when: "src/c.test.ts", extra: "src/a.test.ts" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 1: the run reported a file it was not asked for: src\/a\.test\.ts/);
      });

      // Pass 3 (cinatra#5525) is a nested run like the others: rule 0 and the file-set rule hold for it.
      const pass3 = (override) => {
        const root = setup(doc([]), { "src/s.test.ts": "pass", "src/c.test.ts": "pass" }, null, { when: "src/s.test.ts", withArg: "--expect.requireAssertions", ...override });
        write(root, "src/s.test.ts", "// existsSync, extensions: a subject file of pass 3\nexport {};\n");
        return runSuite({ root, env: {}, suite: "root" });
      };

      it("a pass-3 run killed by a signal is refused as a run that did not end by itself", async () => {
        await readyFull();
        const r = pass3({ kill: "SIGKILL" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 1 OK/);
        expect(r.lines.join("\n")).toMatch(/pass 3, the subject files, which must assert \(1\): the test run did not end by itself: signal SIGKILL/);
      });

      it("a pass-3 report row for a file pass 3 was not asked for fails the run", async () => {
        await readyFull();
        const r = pass3({ extra: "src/c.test.ts" });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 3, the subject files, which must assert \(1\): the run reported a file it was not asked for: src\/c\.test\.ts/);
      });
    });
  });
});

// The committed `skippedInBothTrees` and `fullySkipped` rows (cinatra#5058). The first test runs in
// every tree. The second is the full-tree half of each row's claim: it runs
// each row's file the way its suite runs it, with the extensions present: every
// test of a `skippedInBothTrees` row must be skipped, a `fullySkipped` row
// must run a test, and a `noAssertions` row (cinatra#5525) must pass with
// --expect.requireAssertions. In the required-only tree it skips itself
// (pass 2 proves the other half there), so this file is never fully skipped.
describe("the committed rows skipped in both trees, and those skipped only without the extensions", () => {
  let parseSkippedInBothTrees, proveSkippedInFullTree, requiredOnlyTree, RECORDS;
  const ready = async () => {
    await load();
    ({ parseSkippedInBothTrees, proveSkippedInFullTree, requiredOnlyTree, RECORDS } = await import("../required-only-root-suite.mjs"));
    expect(typeof proveSkippedInFullTree).toBe("function");
    expect(RECORDS?.fullySkipped?.fullTree).toBe("ran");
  };
  // Every `fullySkipped` row of the plain lists and the packages list (the root integration list takes none).
  const fullySkippedRows = () =>
    Object.keys(SUITES)
      .map((name) => suiteOf(name))
      .filter((s) => s.key !== "scripts")
      .flatMap((s) => JSON.parse(readFileSync(join(REPO_ROOT, s.list), "utf8")).fullySkipped ?? []);
  const rowsOf = () =>
    Object.keys(SUITES)
      .map((name) => suiteOf(name))
      .filter((s) => s.key !== "scripts")
      .flatMap((s) => {
        const text = readFileSync(join(REPO_ROOT, s.list), "utf8");
        const listed = s.group ? Object.values(parseGroupList(text, s.key)).flatMap((f) => Object.keys(f)) : Object.keys(parseList(text));
        return Object.entries(parseSkippedInBothTrees(text, listed, s.group ? s.key : null)).map(([file, reason]) => ({ suite: s.name, file, reason }));
      });

  it("every row has a reason and its file is on disk, in its suite's folder", async () => {
    await ready();
    const rows = rowsOf();
    expect(rows.length).toBeGreaterThan(0);
    for (const { suite, file, reason } of rows) {
      expect(reason.trim(), file).not.toBe("");
      expect(existsSync(join(REPO_ROOT, file)), file).toBe(true);
      // A plain suite's folder, or (packages list) a package folder.
      expect(suiteOf(suite).group ? file.startsWith("packages/") : suitePath(suiteOf(suite), file) !== null, file).toBe(true);
    }
  });

  it("in the full tree, run the way its suite runs it, every row skipped in both trees is fully skipped and every `fullySkipped` row runs a test", async (ctx) => {
    await ready();
    if (requiredOnlyTree(process.env, import.meta.url)) ctx.skip();
    const { rows, failures } = proveSkippedInFullTree({ root: REPO_ROOT, env: process.env });
    // The `noAssertions` rows (cinatra#5525) run in the same proof, with --expect.requireAssertions.
    const noAssertionsRows = Object.keys(SUITES)
      .map((name) => suiteOf(name))
      .filter((s) => s.key !== "scripts")
      .flatMap((s) => JSON.parse(readFileSync(join(REPO_ROOT, s.list), "utf8")).noAssertions ?? []);
    expect(rows.length).toBe(rowsOf().length + fullySkippedRows().length + noAssertionsRows.length);
    expect(failures, failures.map((f) => `${f.file} (${f.suite}, ${f.record}, ${f.status}): ${f.message}`).join("\n")).toEqual([]);
  }, 600_000);
});

describe("the required-only signal (cinatra#5323)", () => {
  // The names this block reads, loaded inside each test as the others are.
  let REQUIRED_ONLY_VAR, requiredOnlyTree, suiteEnv;
  const loadSignal = async () => {
    await load();
    ({ REQUIRED_ONLY_VAR, requiredOnlyTree, suiteEnv } = await import("../required-only-root-suite.mjs"));
  };
  // Each test first asserts the helper exists, so on a script without it the test fails by assertion.
  it("is true only for the exact value the suite's run sets, never when it is absent", async () => {
    await loadSignal();
    expect(typeof requiredOnlyTree).toBe("function");
    expect(requiredOnlyTree({})).toBe(false);
    for (const v of ["", "0", "true", "yes", " 1", "1 "]) expect(requiredOnlyTree({ [REQUIRED_ONLY_VAR]: v }), JSON.stringify(v)).toBe(false);
    expect(requiredOnlyTree({ [REQUIRED_ONLY_VAR]: "1" })).toBe(true);
  });

  it("the environment of both passes carries it and keeps the rest", async () => {
    await loadSignal();
    expect(typeof suiteEnv).toBe("function");
    const env = suiteEnv({ PATH: "/x" });
    expect(env).toEqual({ PATH: "/x", [REQUIRED_ONLY_VAR]: "1" });
    expect(requiredOnlyTree(env)).toBe(true);
  });
});

// The full-tree proof's environment (cinatra#5058): the running job's without
// the signal and without what vitest sets on its own workers; the worker cap of
// scripts/audit/vitest-worker-cap.mjs passes through to the nested runs.
describe("the environment of the full-tree proof", () => {
  let REQUIRED_ONLY_VAR, READERS_VAR, fullTreeEnv, CAP_NAME, CAP_VALUE;
  const ready = async () => {
    await load();
    ({ REQUIRED_ONLY_VAR, READERS_VAR, fullTreeEnv } = await import("../required-only-root-suite.mjs"));
    ({ ENV_NAME: CAP_NAME, EXPECTED_VALUE: CAP_VALUE } = await import("../../audit/vitest-worker-cap.mjs"));
    expect(typeof fullTreeEnv).toBe("function");
    expect(CAP_NAME).toBe("VITEST_MAX_WORKERS");
  };

  it("keeps the worker cap and PATH and drops the signal and a worker's identity", async () => {
    await ready();
    // cinatra#5525: the readers report of a required-only run is dropped next to the signal.
    expect(READERS_VAR).toBe("CINATRA_REQUIRED_ONLY_READERS");
    const env = fullTreeEnv({ PATH: "/x", [REQUIRED_ONLY_VAR]: "1", [READERS_VAR]: "/tmp/readers.txt", VITEST_WORKER_ID: "2", [CAP_NAME]: CAP_VALUE });
    expect(env).toEqual({ PATH: "/x", [CAP_NAME]: CAP_VALUE });
  });

  it("keeps every variable the worker-cap gate names as carrying the cap", async () => {
    await ready();
    // vitest-worker-cap.mjs exports the one cap name (ENV_NAME) and its CI value (EXPECTED_VALUE).
    for (const name of [CAP_NAME]) expect(fullTreeEnv({ [name]: CAP_VALUE }), name).toEqual({ [name]: CAP_VALUE });
  });
});

describe("--shard", () => {
  it("takes <i>/<n> with 1 <= i <= n", async () => {
    await load();
    expect(parseShard("2/2")).toEqual({ index: 2, count: 2 });
    for (const bad of ["0/2", "3/2", "1", "1/0", "a/2", "1/2/3", "-1/2", ""]) expect(() => parseShard(bad), bad).toThrow(/--shard/);
  });
});

describe("the candidate reading", () => {
  const optional = ["@demo-scope/optional-pack"];
  it("counts an import, a relative extensions/ read and vi.importActual", async () => {
    await load();
    expect(await loadsOptional("a.test.ts", 'import { x } from "@demo-scope/optional-pack/sub";', optional)).toBe(true);
    expect(await loadsOptional("a.test.ts", 'readFileSync(join(process.cwd(), "extensions/demo-scope/optional-pack/src/a.ts"));', optional)).toBe(true);
    expect(await loadsOptional("a.test.ts", 'await vi.importActual("@demo-scope/optional-pack");', optional)).toBe(true);
  });
  it("does not count a label, a made-up absolute path, a type-only import or vi.mock", async () => {
    await load();
    const text = [
      'import type { T } from "@demo-scope/optional-pack";',
      'vi.mock("@demo-scope/optional-pack", () => ({}));',
      'const name = "@demo-scope/optional-pack";',
      'const p = "/app/extensions/demo-scope/optional-pack/src/index.ts";',
    ].join("\n");
    expect(await loadsOptional("a.test.ts", text, optional)).toBe(false);
  });
});

// Stage 3: each suite runs in its own job of build-image.yml, in parallel with
// "Presence-degraded build", in a tree pruned the same way.
describe("the workflow jobs", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/build-image.yml", import.meta.url), "utf8");
  const job = (id) => {
    const blocks = workflow.slice(workflow.indexOf("\njobs:\n") + 7).split(/^  (?=[a-z0-9_-]+:\s*$)/m);
    const block = blocks.find((b) => b.startsWith(`${id}:\n`));
    expect(block, `missing workflow job ${id}`).toBeTruthy();
    return block;
  };
  const header = (block, key) => block.match(new RegExp(`^    ${key}: (.+)$`, "m"))?.[1];
  const runs = (block) => [...block.matchAll(/^        run: (.+)$/gm)].map((m) => m[1]);
  const prune = [
    "node scripts/ci/prune-extensions-to-required.mjs --out /tmp/pruned-extensions.txt",
    "rm -rf extensions/cinatra-ai/media-feeds-connector",
    "pnpm install --frozen-lockfile",
    "node scripts/extensions/generate-extension-manifest.mjs",
  ];
  const build = job("presence-degraded-build");

  const ID = "presence-degraded-agents-suite";
  const SHARDS = ["presence-degraded-root-suite-1", "presence-degraded-root-suite-2"];
  const shardOf = (id) => runs(job(id)).find((r) => r.includes("--run"));
  const nameOf = (id) => header(job(id), "name");

  // The agents job then checks and runs the packages suite the same way (cinatra#5310).
  const packagesSteps = ["node scripts/ci/required-only-root-suite.mjs --check --suite packages", "node scripts/ci/required-only-root-suite.mjs --run --suite packages"];
  it.each([
    [SHARDS[0], "", " --shard 1/2", []],
    [SHARDS[1], "", " --shard 2/2", []],
    [ID, " --suite agents", "", packagesSteps],
  ])("%s prunes like the build job, then checks the list and runs both passes", (id, flag, shard, more) => {
    const block = job(id);
    for (const key of ["needs", "if", "runs-on"]) expect(header(block, key), key).toBe(header(build, key));
    expect(block).toMatch(/^          fetch-depth: 0$/m);
    expect(runs(block)).toEqual([...prune, `node scripts/ci/required-only-root-suite.mjs --check${flag}`, `node scripts/ci/required-only-root-suite.mjs --run${flag}${shard}`, ...more]);
    for (const line of prune) expect(runs(build), line).toContain(line);
  });

  it("the root suite runs in shards 1..n, each exactly once, with one command, one config and one list", () => {
    const shards = SHARDS.map((id) => /^(.*) --shard (\d+)\/(\d+)$/.exec(shardOf(id)));
    expect(shards.every(Boolean)).toBe(true);
    const counts = new Set(shards.map((m) => m[3]));
    expect([...counts]).toEqual([String(SHARDS.length)]);
    expect(shards.map((m) => Number(m[2]))).toEqual(SHARDS.map((_, i) => i + 1));
    expect(new Set(shards.map((m) => m[1])).size).toBe(1);
    // The two jobs differ only in their id, their name and their shard index.
    const norm = (id, i) => job(id).split(/^ {2}# /m)[0].replaceAll(`-${i}:`, "-N:").replaceAll(`shard ${i} of`, "shard N of").replaceAll(`--shard ${i}/`, "--shard N/").replaceAll(`--shard=${i}/`, "--shard=N/");
    expect(norm(SHARDS[0], 1)).toBe(norm(SHARDS[1], 2));
  });

  it("merge-readiness lists every shard and the fan-in under the names the workflow produces", () => {
    const contexts = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url), "utf8")).expected.map((e) => e.context);
    const fanIn = "Presence-degraded root unit suite (required-only universe)";
    expect(nameOf("presence-degraded-root-suite")).toBe(fanIn);
    for (const name of [fanIn, ...SHARDS.map(nameOf)]) expect(contexts, name).toContain(name);
    expect(contexts.filter((c) => c.startsWith("Presence-degraded root unit suite"))).toHaveLength(SHARDS.length + 1);
  });

  it("the fan-in needs both shards and fails unless both succeeded", () => {
    const block = job("presence-degraded-root-suite");
    expect(header(block, "needs")).toBe(`[detect, ${SHARDS.join(", ")}]`);
    expect(header(block, "if")).toContain("always()");
    for (const id of SHARDS) expect(block).toContain(`needs['${id}'].result`);
    expect(block).toMatch(/\*"=success"\) ;;/);
    expect(block).toContain('exit "$fail"');
  });

  it("the build job no longer runs the suites itself", () => {
    expect(runs(build).filter((r) => r.includes("required-only-root-suite.mjs"))).toEqual([]);
  });

  // The packages/agents integration suite (cinatra#5058): its own job, with the
  // services of "Agents integration — gated set" and the same pruned tree.
  describe("the agents integration job", () => {
    const INT = "presence-degraded-agents-integration-suite";
    const gated = () => job("agents-integration-db");
    // The `services:` mapping: its line and every deeper line after it.
    const services = (block) => {
      const lines = block.split("\n");
      const at = lines.indexOf("    services:");
      const end = lines.findIndex((l, i) => i > at && /^ {4}\S/.test(l));
      return at < 0 ? "" : lines.slice(at, end < 0 ? undefined : end).join("\n");
    };

    it("prunes like the build job (its record in its own $RUNNER_TEMP), provisions the store, then checks the list and runs both passes", async () => {
      await load();
      expect(Object.keys(SUITES)).toContain("agents-integration");
      const block = job(INT);
      for (const key of ["needs", "if"]) expect(header(block, key), key).toBe(header(build, key));
      expect(header(block, "runs-on")).toBe(header(gated(), "runs-on"));
      expect(block).toMatch(/^          fetch-depth: 0$/m);
      const ownPrune = ['node scripts/ci/prune-extensions-to-required.mjs --out "$RUNNER_TEMP/pruned-extensions.txt"', ...prune.slice(1)];
      expect(runs(block)).toEqual([
        "|", // the port export (its own test below)
        ...ownPrune,
        "node scripts/apply-public-schema.mjs",
        "node --import tsx scripts/ci/apply-store-schema.mjs",
        "node scripts/ci/required-only-root-suite.mjs --check --suite agents-integration",
        "node scripts/ci/required-only-root-suite.mjs --run --suite agents-integration",
      ]);
      for (const line of [...prune.slice(1), "node scripts/apply-public-schema.mjs", "node --import tsx scripts/ci/apply-store-schema.mjs"]) {
        expect([...runs(build), ...runs(gated())], line).toContain(line);
      }
      expect(block).not.toContain("/tmp/");
    });

    it("has the service containers of the gated integration job and exports their mapped ports the same way", () => {
      const block = job(INT);
      expect(services(block)).toMatch(/^    services:\n      postgres:\n/);
      expect(services(block)).toBe(services(gated()));
      const exportsOf = (b) => b.split("\n").filter((l) => l.trim().startsWith('echo "') && l.includes("job.services.")).map((l) => l.trim());
      expect(exportsOf(block)).toEqual(exportsOf(gated()));
      expect(exportsOf(block)).toHaveLength(3);
    });

    it("merge-readiness lists it under the name the workflow produces", () => {
      const contexts = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url), "utf8")).expected.map((e) => e.context);
      expect(contexts).toContain(nameOf(INT));
    });

    // The root integration tiers (cinatra#5058): their own job, with the same
    // services and the same pruned tree.
    describe("the root integration job", () => {
      const RI = "presence-degraded-root-integration-suites";

      it("prunes like the build job (its record in its own $RUNNER_TEMP), provisions the Better Auth tables, then checks the lists and runs both passes", async () => {
        await load();
        expect(Object.keys(SUITES)).toContain("root-integration");
        const block = job(RI);
        for (const key of ["needs", "if"]) expect(header(block, key), key).toBe(header(build, key));
        expect(header(block, "runs-on")).toBe(header(job(INT), "runs-on"));
        expect(block).toMatch(/^          fetch-depth: 0$/m);
        expect(runs(block)).toEqual([
          "|", // the port export (its own test below)
          'node scripts/ci/prune-extensions-to-required.mjs --out "$RUNNER_TEMP/pruned-extensions.txt"',
          ...prune.slice(1),
          "node scripts/apply-public-schema.mjs",
          "node scripts/ci/required-only-root-suite.mjs --check --suite root-integration",
          "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration",
        ]);
        expect(block).not.toContain("/tmp/");
      });

      it("has the service containers of the agents integration job, exports the database and Redis URLs, and runs one test file at a time", () => {
        const block = job(RI);
        expect(services(block)).toMatch(/^    services:\n      postgres:\n/);
        expect(services(block)).toBe(services(job(INT)));
        const exportsOf = (b) => b.split("\n").filter((l) => l.trim().startsWith('echo "') && l.includes("job.services.")).map((l) => l.trim().split("=")[0]);
        expect(exportsOf(block)).toEqual(['echo "SUPABASE_DB_URL', 'echo "REDIS_URL']);
        expect(block).toMatch(/^      VITEST_MAX_WORKERS: "1"$/m);
      });

      it("merge-readiness lists it under the name the workflow produces", () => {
        const contexts = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url), "utf8")).expected.map((e) => e.context);
        expect(contexts).toContain(nameOf(RI));
      });
    });
  });
});
