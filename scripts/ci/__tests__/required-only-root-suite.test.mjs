// The required-only root suite list (cinatra#5058): the list of core test files
// that cannot pass without the optional extensions only shrinks, names files
// that exist, and the two-pass verdicts print the files to add or remove.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The module is loaded inside each test.
let judgeFullySkipped, parseFullySkipped, EARLY_RETURNS_LIST, checkEarlyReturns, extensionEarlyReturns, SKIP_RULE, fileStatus, JOB_MEMBER, jobVitestFiles, workflowTiers, memberRuns, READERS_LIST, checkReaders, readsSignal, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv;
const load = async () => {
  ({ judgeFullySkipped, parseFullySkipped, EARLY_RETURNS_LIST, checkEarlyReturns, extensionEarlyReturns, SKIP_RULE, fileStatus, JOB_MEMBER, jobVitestFiles, workflowTiers, memberRuns, READERS_LIST, checkReaders, readsSignal, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv } =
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
  // The root suite's --check also reads the signal's readers and the early returns (none here).
  if (READERS_LIST) write(root, READERS_LIST, listDoc([]));
  if (EARLY_RETURNS_LIST) write(root, EARLY_RETURNS_LIST, listDoc([]));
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
      if (tier.startsWith("job:")) continue; // read from its workflow job (its own tests below)
      const argv = testArgv(REPO_ROOT, packageSuite(suiteOf("root-integration"), tier));
      expect(argv[2], tier).toBe("--config");
      expect(argv[3].startsWith("vitest/integration/") && argv[3].endsWith(".config.ts"), tier).toBe(true);
    }
  });
});

describe("the packages/a2a and packages/dashboards integration suites (cinatra#5058)", () => {
  const SUITE_DIRS = { "a2a-integration": "packages/a2a", "dashboards-integration": "packages/dashboards" };
  const COMMAND = ["vitest", "run", "--config", "vitest.integration.config.ts", "--no-coverage", "--no-file-parallelism"];
  // Every test first asserts the suites exist, so on a script without them the test fails by assertion.
  const ready = async () => {
    await load();
    expect(Object.keys(SUITES)).toEqual(expect.arrayContaining(Object.keys(SUITE_DIRS)));
  };

  it.each(Object.entries(SUITE_DIRS))("%s reads its own list and runs the package's integration config, one file at a time, in %s", async (name, dir) => {
    await ready();
    const s = suiteOf(name);
    expect(s).toMatchObject({ list: `scripts/ci/required-only-${name}-suite.list.json`, dir });
    expect(s.group).toBeUndefined();
    expect(suiteArgv(REPO_ROOT, s)).toEqual(COMMAND);
    expect(suitePath(s, `${dir}/src/__tests__/a.integration.test.ts`)).toBe("src/__tests__/a.integration.test.ts");
    expect(suitePath(s, "src/lib/__tests__/a.integration.test.ts")).toBeNull();
  });

  it("a base whose script does not name the list is its introducing change; growth against a base that has it fails", async () => {
    await ready();
    const LIST = SUITES["dashboards-integration"].list;
    const T = "packages/dashboards/src/__tests__/a.integration.test.ts";
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, SCRIPT_REL, "// the script before the dashboards integration suite\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 7");
    write(root, LIST, listDoc([]));
    const intro = runCheck({ root, env: ENV, suite: "dashboards-integration" });
    expect(intro.ok, intro.lines.join("\n")).toBe(true);
    expect(intro.lines.join("\n")).toMatch(/introducing change/);
    write(root, SCRIPT_REL, `// reads ${LIST} ${SKIP_RULE}\n`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 8");
    write(root, LIST, listDoc([T]));
    const grew = runCheck({ root, env: ENV, suite: "dashboards-integration" });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/dashboards\/src\/__tests__\/a\.integration\.test\.ts/);
  });

  it.each(Object.entries(SUITE_DIRS))("the committed %s list is readable and every listed file is an integration test of %s", async (name, dir) => {
    await ready();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: name });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    for (const f of Object.keys(r.files)) expect(f.startsWith(`${dir}/`) && f.endsWith(".integration.test.ts"), f).toBe(true);
  });
});

describe("every root integration test the full tree runs is a member (cinatra#5058)", () => {
  const RI_LIST = "scripts/ci/required-only-root-integration-suite.list.json";
  const JOB = "extension-lifecycle-db-tests";
  const workflowText = () => readFileSync(join(REPO_ROOT, ".github/workflows/build-image.yml"), "utf8");
  // Every test first asserts the job member exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(JOB_MEMBER).toBe(`job:${JOB}`);
    expect(typeof workflowTiers).toBe("function");
  };
  const jobDoc = (steps) => `jobs:\n  ${JOB}:\n    name: x\n    steps:\n${steps.join("\n")}\n  other:\n    steps:\n      - run: pnpm exec vitest run src/z.test.ts\n`;

  it("the committed list holds the job member and the first tier of test:lifecycle-c-w4, not its chain", async () => {
    await ready();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "root-integration" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(Object.keys(r.members)).toEqual(expect.arrayContaining([JOB_MEMBER, "test:lifecycle-c-w4-object-backed", "test:typed-promotion-real-writer"]));
    expect(Object.keys(r.members)).not.toContain("test:lifecycle-c-w4");
    const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
    expect(scripts["test:lifecycle-c-w4"]).toBe("pnpm test:lifecycle-c-w4-object-backed && pnpm test:typed-promotion-real-writer");
  });

  it("reads every file of the full-tree job with its step env, and runs each alone as that job does", async () => {
    await ready();
    const read = jobVitestFiles(workflowText());
    expect(read.refused).toEqual([]);
    const byFile = Object.fromEntries(read.files.map((x) => [x.file, x.env]));
    for (const f of [
      "src/lib/__tests__/integration/demote-optional-extension-anchors.test.ts",
      "src/lib/__tests__/integration/skill-injection-drop-ledger.integration.test.ts",
      "src/lib/objects/__tests__/memory-promotion-atomic-apply.integration.test.ts",
    ]) expect(byFile[f], f).toEqual({ CINATRA_DB_INTEGRATION_TESTS: "1" });
    expect(byFile["src/lib/execution/__tests__/run-seam-declared-environment.integration.test.ts"]).toEqual({ CINATRA_DB_INTEGRATION_TESTS: "1", SUPABASE_SCHEMA: "cinatra_exec_run_seam" });
    const runs = memberRuns(REPO_ROOT, suiteOf("root-integration"), JOB_MEMBER, {});
    expect(runs.map(([s]) => s.only)).toEqual(read.files.map((x) => x.file));
    for (const [s, files] of runs) {
      expect(suiteArgv(REPO_ROOT, s)).toEqual(["vitest", "run", s.only]);
      expect(s.env).toEqual(byFile[s.only]);
      expect(files).toEqual({});
    }
  });

  it("refuses a step of the job that runs vitest in a form it does not read", async () => {
    await ready();
    const step = (run, env = []) => [`      - name: s`, ...(env.length ? ["        env:", ...env.map((e) => `          ${e}`)] : []), `        run: ${run}`].join("\n");
    const ok = jobVitestFiles(jobDoc([step("pnpm exec vitest run src/a.test.ts", ["A: '1'"])]));
    expect(ok).toEqual({ files: [{ file: "src/a.test.ts", env: { A: "1" }, ifExists: false }], refused: [] });
    for (const bad of [
      step("pnpm exec vitest run src/a.test.ts src/b.test.ts"),
      step("pnpm exec vitest run src/a.test.ts --no-coverage"),
      step("pnpm exec vitest run src/lib"),
      step("pnpm exec vitest run src/a.test.ts", ["A: ${{ env.B }}"]),
      "      - name: s\n        run: |\n          pnpm exec vitest run src/a.test.ts",
    ]) expect(jobVitestFiles(jobDoc([bad])).refused, bad).toHaveLength(1);
    expect(jobVitestFiles("jobs:\n  other:\n    steps: []\n")).toBeNull();
  });

  it("the drift check refuses a tier a workflow runs that is no member, and a script that chains a tier with another command", async () => {
    await ready();
    const root = repo([]);
    write(root, "package.json", JSON.stringify({ scripts: {
      "test:demo": "vitest run --config vitest/integration/1.config.ts --no-coverage",
      "test:other": "vitest run --config vitest/integration/2.config.ts",
      "test:chained": "vitest run --config vitest/integration/3.config.ts && pnpm test:demo",
      "test:both": "pnpm test:demo && pnpm test:other",
    } }));
    write(root, ".github/workflows/w.yml", "jobs:\n  a:\n    steps:\n      - run: pnpm test:both\n      # run: pnpm test:never\n");
    write(root, SCRIPT_REL, `// reads ${RI_LIST} ${SKIP_RULE}\n`);
    write(root, RI_LIST, JSON.stringify({ note: "t", scripts: { "test:demo": {} } }));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 11");
    let r = runCheck({ root, env: ENV, suite: "root-integration" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/1 root integration tier\(s\) a workflow runs on the full tree are not members[\s\S]*- test:other/);
    write(root, ".github/workflows/w.yml", "jobs:\n  a:\n    steps:\n      - run: pnpm test:chained\n");
    r = runCheck({ root, env: ENV, suite: "root-integration" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/test:chained \(.*\) runs a vitest\/integration tier and another command/);
    write(root, ".github/workflows/w.yml", "jobs:\n  a:\n    steps:\n      - run: pnpm exec vitest run --config vitest/integration/1.config.ts\n");
    expect(runCheck({ root, env: ENV, suite: "root-integration" }).lines.join("\n")).toMatch(/runs a vitest\/integration config itself/);
    write(root, ".github/workflows/w.yml", "jobs:\n  a:\n    steps:\n      - run: pnpm test:demo\n");
    r = runCheck({ root, env: ENV, suite: "root-integration" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });

  it("on the real tree every tier a workflow runs is a member, and nothing runs twice", async () => {
    await ready();
    const { readdirSync } = await import("node:fs");
    const dir = join(REPO_ROOT, ".github/workflows");
    const wf = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(join(dir, f), "utf8")]);
    const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
    const drift = workflowTiers(wf, scripts);
    expect(drift.refused).toEqual([]);
    const members = Object.keys(runCheck({ root: REPO_ROOT, env: {}, suite: "root-integration" }).members);
    for (const t of drift.tiers) expect(members, t).toContain(t);
    // Each member tier runs its own config; no job file is in a member tier's config.
    const configs = members.filter((m) => m.startsWith("test:")).map((m) => scripts[m].split(" ")[3]);
    expect(new Set(configs).size).toBe(configs.length);
    const jobFiles = jobVitestFiles(workflowText()).files.map((x) => x.file);
    expect(new Set(jobFiles).size).toBe(jobFiles.length);
    for (const c of configs) {
      const text = readFileSync(join(REPO_ROOT, c), "utf8");
      for (const f of jobFiles) expect(text.includes(f), `${f} in ${c}`).toBe(false);
    }
  });
});

describe("the readers of the required-only signal (cinatra#5058)", () => {
  const RL = "scripts/ci/required-only-signal-readers.list.json";
  const READER = "scripts/audit/__tests__/a-reader.test.mjs";
  const THIRD = "src/lib/__tests__/third-reader.test.ts";
  const IMPORT = 'import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";\nexport const skip = requiredOnlyTree();\n';
  // Every test first asserts the reader check exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(typeof checkReaders).toBe("function");
    expect(READERS_LIST).toBe(RL);
  };
  /** A repository whose base holds READER (reading the signal), the readers list with `baseListed`, and this script naming the list. */
  function rRepo(baseListed = [READER]) {
    const root = repo([]);
    write(root, READER, IMPORT);
    write(root, SCRIPT_REL, `// reads ${RL}\n`);
    write(root, RL, listDoc(baseListed));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 9");
    return root;
  }

  it("passes the listed readers, and the root suite's --check carries the verdict", async () => {
    await ready();
    const root = rRepo();
    const r = checkReaders({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.readers).toEqual([READER]);
    const all = runCheck({ root, env: ENV });
    expect(all.lines.join("\n")).toMatch(/\[required-only-signal-readers\] OK — 1 reader/);
  });

  it("refuses a third reader with its path, in the root suite's --check too", async () => {
    await ready();
    const root = rRepo();
    write(root, THIRD, 'export const on = process.env["CINATRA_REQUIRED_ONLY_SUITE"] === "1";\n');
    const r = checkReaders({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/1 file\(s\) read the required-only signal[\s\S]*- src\/lib\/__tests__\/third-reader\.test\.ts/);
    expect(runCheck({ root, env: ENV }).ok).toBe(false);
    // Listing it is growth against the base.
    write(root, RL, listDoc([READER, THIRD]));
    const grew = checkReaders({ root, env: ENV });
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/lib\/__tests__\/third-reader\.test\.ts/);
  });

  it("fails a listed file that no longer reads the signal as stale", async () => {
    await ready();
    const root = rRepo();
    write(root, READER, "export const skip = false;\n");
    const r = checkReaders({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/no longer read the signal[\s\S]*- scripts\/audit\/__tests__\/a-reader\.test\.mjs/);
  });

  it("the introducing change seeds the list; an absent list fails", async () => {
    await ready();
    const root = repo([]);
    write(root, READER, IMPORT);
    write(root, SCRIPT_REL, "// the script before the readers list\n");
    rmSync(join(root, RL));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 10");
    expect(checkReaders({ root, env: ENV }).lines.join("\n")).toMatch(/missing/);
    write(root, RL, listDoc([READER]));
    const r = checkReaders({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("decides by parsing: a comment or a longer string is no reader; every read form is", async () => {
    await ready();
    const { createRequire } = await import("node:module");
    const ts = createRequire(import.meta.url)("typescript");
    const at = "scripts/audit/__tests__/x.test.mjs";
    const no = [
      "// skips when CINATRA_REQUIRED_ONLY_SUITE is 1 (see requiredOnlyTree)\nexport {};\n",
      "/* CINATRA_REQUIRED_ONLY_SUITE */ export const x = 'CINATRA_REQUIRED_ONLY_SUITE_X';\n",
      'import { LIST_REL } from "../../ci/required-only-root-suite.mjs";\nexport const x = LIST_REL;\n',
      'import { requiredOnlyTree } from "./required-only-root-suite.mjs";\nexport const x = requiredOnlyTree;\n',
      'const { SUITES } = await import("../../ci/required-only-root-suite.mjs");\nexport const x = SUITES;\n',
      'export const p = "scripts/ci/required-only-root-suite.mjs";\n',
    ];
    const yes = [
      IMPORT,
      'import { REQUIRED_ONLY_VAR as V } from "../../ci/required-only-root-suite.mjs";\nexport const x = V;\n',
      'import * as s from "../../ci/required-only-root-suite.mjs";\nexport const x = s.requiredOnlyTree();\n',
      'export { suiteEnv } from "../../ci/required-only-root-suite.mjs";\n',
      'let on;\n({ requiredOnlyTree: on } = await import("../../ci/required-only-root-suite.mjs"));\nexport { on };\n',
      'const m = await import("../../ci/required-only-root-suite.mjs");\nexport const x = m.requiredOnlyTree();\n',
      "export const x = process.env.CINATRA_REQUIRED_ONLY_SUITE;\n",
      "export const x = `CINATRA_REQUIRED_ONLY_SUITE`;\n",
      "const { CINATRA_REQUIRED_ONLY_SUITE: v } = process.env;\nexport { v };\n",
    ];
    for (const text of no) expect(readsSignal(at, text, ts), text).toBe(false);
    for (const text of yes) expect(readsSignal(at, text, ts), text).toBe(true);
  });

  it("refuses a CommonJS load of this script as a form it does not read, with its line", async () => {
    await ready();
    const root = rRepo();
    write(root, "scripts/audit/__tests__/c.test.cjs", 'const { requiredOnlyTree } = require("../../ci/required-only-root-suite.mjs");\nmodule.exports = requiredOnlyTree();\n');
    const r = checkReaders({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(false);
    expect(r.lines.join("\n")).toMatch(/in a form this check does not read[\s\S]*- scripts\/audit\/__tests__\/c\.test\.cjs \(line 1\)/);
  });

  it("the committed list names exactly the two readers on disk today, each with its issue", async () => {
    await ready();
    const r = checkReaders({ root: REPO_ROOT, env: {} });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.readers).toEqual(["scripts/audit/__tests__/connector-artifact-road-gate.test.mjs", "scripts/audit/__tests__/core-extension-instance-coupling-ban.test.mjs"]);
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
    expect(judgeSecondPass(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"], s)).toEqual({ passed: ["src/a.test.ts"], notRun: ["src/c.test.ts"] });
  });

  it("excludes a path with glob characters as itself", async () => {
    await load();
    expect(literalGlob("src/app/x/[id]/__tests__/a.test.ts")).toBe("src/app/x/\\[id\\]/__tests__/a.test.ts");
  });
});

describe("an early return on an absent extension (cinatra#5058)", () => {
  const EL = "scripts/ci/required-only-extension-early-returns.list.json";
  const F = "src/lib/__tests__/guarded.test.ts";
  const GUARDED = [
    'import { existsSync } from "node:fs";',
    'import path from "node:path";',
    'const DIR = path.join(process.cwd(), "extensions", "example-org", "x-connector");',
    'it("reads the tree", () => {',
    '  if (!existsSync(DIR)) return;',
    "  expect(1).toBe(1);",
    "});",
    "",
  ].join("\n");
  const ready = async () => {
    await load();
    expect(EARLY_RETURNS_LIST).toBe(EL);
    expect(typeof checkEarlyReturns).toBe("function");
  };
  /** A repository whose base holds F (guarded), this script naming the list, and the list with `baseListed`. */
  function eRepo(baseListed = [F]) {
    const root = repo([]);
    write(root, F, GUARDED);
    write(root, SCRIPT_REL, `// reads ${EL}\n`);
    write(root, EL, listDoc(baseListed));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 14");
    return root;
  }

  it("a listed file with the guard passes, and the root suite's --check carries the verdict", async () => {
    await ready();
    const root = eRepo();
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.findings).toEqual({ [F]: [5] });
    expect(runCheck({ root, env: ENV }).lines.join("\n")).toMatch(/\[required-only-extension-early-returns\] OK — 1 file/);
  });

  it("refuses a made-up test file with the guard that is not listed, with its path and line", async () => {
    await ready();
    const root = eRepo();
    const G = "packages/agents/src/__tests__/new.test.ts";
    write(root, G, ['import fs from "node:fs";', 'const HAS = fs.existsSync("extensions/example-org/y-agent/package.json");', 'const RUN = Boolean(process.env.X) && HAS;', 'beforeAll(() => {', '  if (!RUN) {', '    return;', '  }', '});', ''].join("\n"));
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/1 test file\(s\) return early[\s\S]*- packages\/agents\/src\/__tests__\/new\.test\.ts \(line 5\)/);
    expect(runCheck({ root, env: ENV }).ok).toBe(false);
  });

  it("a listed file that drops the guard is stale", async () => {
    await ready();
    const root = eRepo();
    write(root, F, GUARDED.replace("  if (!existsSync(DIR)) return;\n", ""));
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/no longer return early[\s\S]*- src\/lib\/__tests__\/guarded\.test\.ts/);
  });

  it("a database guard, a guard in a comment, a return with a value and a guard outside a test are no finding", async () => {
    await ready();
    const { createRequire } = await import("node:module");
    const ts = createRequire(import.meta.url)("typescript");
    const none = [
      'const HAS_DB = Boolean(process.env.SUPABASE_DB_URL);\nit("a", () => {\n  if (!HAS_DB) return;\n});\n',
      'import { existsSync } from "node:fs";\nit("a", () => {\n  // if (!existsSync("extensions/a")) return;\n  /* if (!existsSync("extensions/a")) return; */\n});\n',
      'import { existsSync } from "node:fs";\nit("a", () => {\n  if (!existsSync("extensions/a")) return undefined;\n});\n',
      'import { existsSync } from "node:fs";\nfunction helper() {\n  if (!existsSync("extensions/a")) return;\n}\nit("a", () => helper());\n',
      'import { existsSync } from "node:fs";\nit("a", () => {\n  if (!existsSync("src/extensions-like/a")) return;\n});\n',
    ];
    for (const text of none) expect(extensionEarlyReturns("src/x.test.ts", text, ts), text).toEqual([]);
    const some = 'import { existsSync } from "node:fs";\nit.each([1])("a %s", () => {\n  if (!existsSync(`extensions/${"a"}`)) return;\n});\n';
    expect(extensionEarlyReturns("src/x.test.ts", some, ts)).toEqual([3]);
  });

  it("a return when the extension is PRESENT is no finding", async () => {
    await ready();
    const root = eRepo([]);
    write(root, F, GUARDED.replace("if (!existsSync(DIR)) return;", "if (existsSync(DIR)) return;"));
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.findings).toEqual({});
  });

  it("a path whose extensions segment sits in a later part of a template or a + chain is read", async () => {
    await ready();
    const root = eRepo();
    const G = "src/lib/__tests__/template.test.ts";
    write(root, G, ['import { existsSync } from "node:fs";', "const root = process.cwd();", 'it("a", () => {', "  if (!existsSync(`${root}/extensions/example-org/z-agent/package.json`)) return;", "});", 'it("b", () => {', '  if (!existsSync(root + "/" + "extensions" + "/example-org")) return;', "});", ""].join("\n"));
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/- src\/lib\/__tests__\/template\.test\.ts \(line 4, 7\)/);
  });

  it("a guard whose polarity it cannot read fails as an unread form, with its line", async () => {
    await ready();
    const root = eRepo();
    const G = "src/lib/__tests__/unread.test.ts";
    write(root, G, ['import { existsSync } from "node:fs";', 'const HAS = existsSync("extensions/example-org/z-agent");', "const NOT = !existsSync(\"extensions/example-org/z-agent\");", 'it("a", () => {', "  if (HAS ? false : true) return;", "});", 'it("b", () => {', "  if (NOT) return;", "});", ""].join("\n"));
    const r = checkEarlyReturns({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/in a form this check does not read[\s\S]*- src\/lib\/__tests__\/unread\.test\.ts \(line 5, 8\)/);
  });

  it("the committed list names exactly the files with the guard today", async () => {
    await ready();
    const r = checkEarlyReturns({ root: REPO_ROOT, env: {} });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(Object.keys(r.findings)).toEqual(["packages/agents/src/__tests__/repair-findings-input-road-4424.test.ts", "src/lib/__tests__/integration/blog-pipeline-install-record-heal.integration.test.ts"]);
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

  it("a listed fully skipped file stays listed: pass 2 does not count it as passing, and it ran", async () => {
    await ready();
    const s = fileStatuses({ testResults: [row("src/s.test.ts", "passed", ["skipped"])] }, "/r");
    expect(judgeSecondPass(["src/s.test.ts"], s)).toEqual({ passed: [], notRun: [] });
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

  it("a list line names an issue, or the reason a file runs no test in this job", async () => {
    await ready();
    expect(parseList(JSON.stringify({ files: { "src/a.test.ts": "not run in this job: CINATRA_DB_INTEGRATION_TESTS is not set" } }))).toEqual({ "src/a.test.ts": "not run in this job: CINATRA_DB_INTEGRATION_TESTS is not set" });
    for (const bad of ["not run in this job:", "not run in this job: ", "skipped"]) expect(() => parseList(JSON.stringify({ files: { "src/a.test.ts": bad } })), bad).toThrow(/not run in this job/);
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
    expect(bare.lines.join("\n")).toMatch(/only rows named in the list's `fullySkipped` may be added[\s\S]*\+ src\/b\.test\.ts/);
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
    expect(typeof judgeFullySkipped).toBe("function");
    const s = fileStatuses({ testResults: [row("src/s.test.ts", "passed", ["skipped"]), row("src/f.test.ts", "failed", ["failed"]), row("src/p.test.ts", "passed", ["passed"])] }, "/r");
    expect(judgeFullySkipped(new Set(["src/s.test.ts", "src/f.test.ts", "src/p.test.ts"]), s)).toEqual(["src/f.test.ts", "src/p.test.ts"]);
    expect(() => parseFullySkipped(JSON.stringify({ files: {}, fullySkipped: ["src/x.test.ts"] }), [])).toThrow(/does not hold/);
    expect(parseFullySkipped(JSON.stringify({ files: { "src/s.test.ts": "cinatra#4853" } }), ["src/s.test.ts"])).toEqual(new Set());
  });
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
          "node --import tsx scripts/ci/apply-store-schema.mjs",
          "node scripts/ci/required-only-root-suite.mjs --check --suite root-integration",
          "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration",
          "node scripts/ci/required-only-root-suite.mjs --check --suite a2a-integration",
          "node scripts/ci/required-only-root-suite.mjs --run --suite a2a-integration",
          "node scripts/ci/required-only-root-suite.mjs --check --suite dashboards-integration",
          "node scripts/ci/required-only-root-suite.mjs --run --suite dashboards-integration",
        ]);
        expect(block).not.toContain("/tmp/");
      });

      it("runs the dashboards integration suite with its database gates on, so its files run and do not skip", () => {
        const block = job(RI);
        const step = block.split(/^      - /m).find((s) => s.includes("--run --suite dashboards-integration"));
        expect(step, "the step that runs the dashboards integration suite").toBeTypeOf("string");
        expect(step).toMatch(/^          DASH_DB_IT: "1"$/m);
        expect(step).toMatch(/^          TWIN_DB_IT: "1"$/m);
        // Only that step: the root tiers and the a2a suite run without them.
        expect(block.match(/DASH_DB_IT: "1"/g)).toHaveLength(1);
        expect(block.match(/TWIN_DB_IT: "1"/g)).toHaveLength(1);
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
