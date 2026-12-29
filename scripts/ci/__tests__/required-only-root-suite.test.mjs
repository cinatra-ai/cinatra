// The required-only root suite list (cinatra#5058): the list of core test files
// that cannot pass without the optional extensions only shrinks, names files
// that exist, and the two-pass verdicts print the files to add or remove.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { dropContentAtBase } from "../../audit/__tests__/floor-base-fixture.mjs";
// The module is loaded inside each test.
let newRows, judgeRecords, parseFullySkipped, SKIP_RULE, TEST_RECORD_RULE, fileStatus, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv;
const load = async () => {
  ({ newRows, judgeRecords, parseFullySkipped, SKIP_RULE, TEST_RECORD_RULE, fileStatus, LIST_REL, REPO_ROOT, SCRIPT_REL, SUITES, fileStatuses, groupGrowth, parseGroupList, judgeFirstPass, literalGlob, loadsOptional, packageSuite, packagesGrowth, parseList, parsePackagesList, parseShard, runCheck, runSuite, suiteArgv, suiteOf, suitePath, testArgv } =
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
// The paths of LIST_REL and SCRIPT_REL, for a table that is read before the module is loaded.
const [LIST, SCRIPT] = ["scripts/ci/required-only-root-suite.list.json", "scripts/ci/required-only-root-suite.mjs"];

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

  it.each([
    ["the list and the script cannot be read", true, [LIST, SCRIPT], LIST],
    ["the list cannot be read and there is no script", false, [LIST], LIST],
    ["the script cannot be read", true, [SCRIPT], SCRIPT],
  ])("fails a base where %s", async (_label, withScript, unreadable, named) => {
    await load();
    expect([LIST, SCRIPT]).toEqual([LIST_REL, SCRIPT_REL]);
    const root = repo([], { withList: false });
    write(root, LIST, listDoc(["src/a.test.ts"]));
    if (withScript) write(root, SCRIPT, "// fixture script\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base with the list");
    for (const path of unreadable) dropContentAtBase(root, path, "HEAD");
    const r = runCheck({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain(`${named} cannot be read on the base "HEAD"`);
  });

  it("fails a test record that grew when the script on the base cannot be read", async () => {
    await load();
    const { checkTestRecordsBase } = await import("../required-only-root-suite.mjs");
    const root = repo([]);
    write(root, SCRIPT_REL, "// fixture script\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base with the script");
    dropContentAtBase(root, SCRIPT_REL, "HEAD");
    const tests = { returnsEarlyHere: { "src/a.test.ts": { early: "cinatra#4853" } } };
    const r = checkTestRecordsBase({ root, env: ENV, suite: suiteOf(), tests, guard: { status: "held" } });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain(`${SCRIPT_REL} cannot be read on the base "HEAD"`);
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

// The root integration test files run one by one (cinatra#5528): the list check.
const RF_LIST = "scripts/ci/required-only-root-integration-files.list.json";
const RF_A = "src/lib/__tests__/integration/a.integration.test.ts";
const RF_B = "src/lib/__tests__/integration/b.test.ts";
/** A root integration files list: `members` as `{ file: [listed files] }`; `env` defaults to the database gate per member. */
const rfDoc = (members, env, extra = {}) =>
  JSON.stringify({
    note: "test",
    ...extra,
    tests: Object.fromEntries(Object.entries(members).map(([k, fs]) => [k, Object.fromEntries(fs.map((f) => [f, "cinatra#4853"]))])),
    env: env ?? Object.fromEntries(Object.keys(members).map((k) => [k, { CINATRA_DB_INTEGRATION_TESTS: "1" }])),
  });

describe("the root integration test files run one by one (cinatra#5528)", () => {
  // Every test first asserts the suite exists, so on a script without it the test fails by assertion.
  const ready = async () => {
    await load();
    expect(Object.keys(SUITES)).toContain("root-integration-files");
  };
  /** A repository whose base holds both files, this script naming the list, and optionally the list. */
  function rfRepo(baseMembers, { script = `// reads ${RF_LIST}\n` } = {}) {
    const root = repo([]);
    for (const f of [RF_A, RF_B]) write(root, f, "export {};\n");
    write(root, SCRIPT_REL, `${script}// ${SKIP_RULE} (a base that has the fully-skipped rule)\n`);
    if (baseMembers) write(root, RF_LIST, rfDoc(baseMembers));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base rf");
    return root;
  }
  const check = (root, env = {}) => runCheck({ root, env, suite: "root-integration-files" });

  it("is a group of root test files, each run as `vitest run <file>` at the repository root", async () => {
    await ready();
    const g = suiteOf("root-integration-files");
    expect(g).toMatchObject({ list: RF_LIST, group: true, key: "tests" });
    const one = packageSuite(g, RF_A, { SUPABASE_SCHEMA: "own" });
    expect(one).toMatchObject({ list: RF_LIST, dir: ".", only: RF_A, env: { SUPABASE_SCHEMA: "own" } });
    expect(suiteArgv("/no/such/root", one)).toEqual(["vitest", "run", RF_A]);
    for (const bad of ["tests/a.test.ts", "src/a.ts", "src/../a.test.ts", "src/./a.test.ts", "/src/a.test.ts"]) {
      expect(() => parseGroupList(JSON.stringify({ tests: { [bad]: {} } }), "tests"), bad).toThrow(/src\/<path>\.test/);
    }
  });

  it("--check refuses a member without an `env` entry, an `env` entry for a non-member, a non-literal value and either name of the signal", async () => {
    await ready();
    const root = rfRepo({ [RF_A]: [], [RF_B]: [] });
    const cases = [
      [{ [RF_A]: {} }, /has no `env` entry/],
      [{ [RF_A]: {}, [RF_B]: {}, "src/c.test.ts": {} }, /names src\/c\.test\.ts, which is not a member/],
      [{ [RF_A]: { CINATRA_DB_INTEGRATION_TESTS: 1 }, [RF_B]: {} }, /has CINATRA_DB_INTEGRATION_TESTS, not a plain NAME: "literal" pair/],
      [{ [RF_A]: { SUPABASE_SCHEMA: "${{ env.X }}" }, [RF_B]: {} }, /has SUPABASE_SCHEMA, not a plain NAME/],
      [{ [RF_A]: { lower: "1" }, [RF_B]: {} }, /has lower, not a plain NAME/],
      [{ [RF_A]: { CINATRA_REQUIRED_ONLY_SUITE: "0" }, [RF_B]: {} }, /has CINATRA_REQUIRED_ONLY_SUITE, not a plain NAME/],
      [{ [RF_A]: { CINATRA_REQUIRED_ONLY_READERS: "/tmp/r.txt" }, [RF_B]: {} }, /has CINATRA_REQUIRED_ONLY_READERS, not a plain NAME/],
    ];
    for (const [env, re] of cases) {
      write(root, RF_LIST, rfDoc({ [RF_A]: [], [RF_B]: [] }, env));
      const r = check(root);
      expect(r.ok, JSON.stringify(env)).toBe(false);
      expect(r.lines.join("\n"), JSON.stringify(env)).toMatch(re);
    }
    write(root, RF_LIST, JSON.stringify({ note: "t", tests: { [RF_A]: {} } }));
    expect(check(root).lines.join("\n")).toMatch(/the list has no `env` object/);
  });

  it("--check fails a member not on disk and a listed file that is not the member itself; it takes no `skippedInBothTrees`", async () => {
    await ready();
    const root = rfRepo({ [RF_A]: [], [RF_B]: [] });
    write(root, RF_LIST, rfDoc({ [RF_A]: [RF_B], [RF_B]: [], "src/gone.test.ts": [] }));
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/the file src\/gone\.test\.ts is not on disk; REMOVE it from/);
    expect(r.lines.join("\n")).toMatch(/1 listed file\(s\) are outside src\/lib\/__tests__\/integration\/a\.integration\.test\.ts[^\n]*\n {2}- src\/lib\/__tests__\/integration\/b\.test\.ts/);
    write(root, RF_LIST, rfDoc({ [RF_A]: [RF_A], [RF_B]: [] }, null, { skippedInBothTrees: { [RF_B]: "manual" } }));
    expect(check(root).lines.join("\n")).toMatch(/`skippedInBothTrees` is not taken/);
    write(root, RF_LIST, rfDoc({ [RF_A]: [RF_A], [RF_B]: [] }, null, { fullySkipped: [RF_A] }));
    const ok = check(root);
    expect(ok.ok, ok.lines.join("\n")).toBe(true);
    expect(ok.envs).toEqual({ [RF_A]: { CINATRA_DB_INTEGRATION_TESTS: "1" }, [RF_B]: { CINATRA_DB_INTEGRATION_TESTS: "1" } });
  });

  it("a base whose script does not name the list is its introducing change; a file added to a member the base lists fails, and so does a member that left", async () => {
    await ready();
    const intro = rfRepo(null, { script: "// the script before the root integration files\n" });
    write(intro, RF_LIST, rfDoc({ [RF_A]: [RF_A] }));
    const r = check(intro, ENV);
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
    const root = rfRepo({ [RF_A]: [], [RF_B]: [] });
    write(root, RF_LIST, rfDoc({ [RF_A]: [RF_A], [RF_B]: [] }));
    const grew = check(root, ENV);
    expect(grew.ok).toBe(false);
    expect(grew.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/lib\/__tests__\/integration\/a\.integration\.test\.ts/);
    write(root, RF_LIST, rfDoc({ [RF_A]: [] }));
    expect(check(root, ENV).lines.join("\n")).toMatch(/b\.test\.ts \(the file left the run\)/);
  });

  it("the committed list is readable, every member is on disk, and each runs with the database gate its full-tree step sets", async () => {
    await ready();
    const r = check(REPO_ROOT);
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(Object.keys(r.members)).toHaveLength(11);
    for (const m of Object.keys(r.members)) expect(r.envs[m].CINATRA_DB_INTEGRATION_TESTS, m).toBe("1");
    expect(Object.values(r.envs).filter((e) => e.SUPABASE_SCHEMA === "cinatra_exec_run_seam")).toHaveLength(1);
    // The blog-pipeline test skips every case without the optional blog-post-artifact folder (review one of 5555).
    const blog = "src/lib/__tests__/integration/blog-pipeline-install-record-heal.integration.test.ts";
    expect(r.members[blog]).toEqual({ [blog]: "cinatra#4853" });
    expect([...r.proven]).toEqual([blog]);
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
      unlisted: { requiredOnly: "passed", fullTree: null },
      files: { requiredOnly: "failed", fullTree: null },
      fullySkipped: { requiredOnly: "skipped", fullTree: "ran" },
      skippedInBothTrees: { requiredOnly: "skipped", fullTree: "skipped" },
      returnsEarlyHere: { requiredOnly: "asserts nothing", fullTree: "passed" },
      countsNothingAnywhere: { requiredOnly: "asserts nothing", fullTree: "asserts nothing" },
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
    // its `kill` ends the stand-in by that signal after the report is written.
    const STATUSES = "REQUIRED_ONLY_TEST_STATUSES";
    const RUN = "REQUIRED_ONLY_TEST_RUN";
    // When set, the stand-in appends each run's files and these variables to that file
    // (the readers report, the signal, as "named" when it names a file).
    const SEEN = "REQUIRED_ONLY_TEST_SEEN";
    const SEEN_VARS = ["CINATRA_DB_INTEGRATION_TESTS", "SUPABASE_SCHEMA", "JOB_ONLY", "CINATRA_REQUIRED_ONLY_SUITE"];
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
      "const over = run && files.includes(run.when) ? run : {};",
      'if (over.extra) testResults.push({ name: path.join(process.cwd(), over.extra), status: "passed", assertionResults: [{ status: "passed" }] });',
      "const report = { success: over.success ?? failedRows === 0, numFailedTestSuites: over.numFailedTestSuites ?? failedRows, numFailedTests: failedTests, testResults };",
      "fs.writeFileSync(out, JSON.stringify(report));",
      // It stands in for the run-errors reporter too (pass 1 of a unit suite requires its record): no unhandled error.
      'if (process.env.CINATRA_REQUIRED_ONLY_RUN_ERRORS) fs.writeFileSync(process.env.CINATRA_REQUIRED_ONLY_RUN_ERRORS, JSON.stringify({ unhandledErrors: 0, messages: [] }));',
      `if (process.env.${SEEN}) fs.appendFileSync(process.env.${SEEN}, JSON.stringify({ files, env: { ...Object.fromEntries(${JSON.stringify(SEEN_VARS)}.map((k) => [k, process.env[k]])), ...(process.env.CINATRA_REQUIRED_ONLY_READERS ? { CINATRA_REQUIRED_ONLY_READERS: "named" } : {}) } }) + "\\n");`,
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
      expect(proveSkippedInFullTree({ root, env: { ...process.env, CINATRA_REQUIRED_ONLY_SUITE: "1", CINATRA_REQUIRED_ONLY_READERS: join(root, "readers.txt") } })).toEqual({ rows: ["src/b.test.ts"], failures: [] });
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

    // The root integration files list (cinatra#5528): each member runs alone, with its own variables.
    describe("the root integration files, one by one", () => {
      const C = "src/lib/__tests__/integration/c.test.ts";
      const rfRun = (members, statuses, { env = null, extra = {}, over = null, job = {}, shard = null } = {}) => {
        const root = setup(doc([], null), statuses, null, over);
        write(root, RF_LIST, rfDoc(members, env, extra));
        const seen = join(root, "seen.ndjson");
        const keep = Object.fromEntries([SEEN, ...Object.keys(job)].map((k) => [k, process.env[k]]));
        Object.assign(process.env, { [SEEN]: seen }, job);
        try {
          const r = runSuite({ root, env: {}, suite: "root-integration-files", shard });
          const runs = existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
          return { ...r, text: r.lines.join("\n"), runs };
        } finally {
          for (const [k, v] of Object.entries(keep)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }
      };
      const readyRf = async () => {
        await ready();
        expect(Object.keys(SUITES)).toContain("root-integration-files");
      };

      it("each member runs alone, with its `env` merged over the job's and the signal kept; a member that passes needs no record", async () => {
        await readyRf();
        const env = { [RF_A]: { CINATRA_DB_INTEGRATION_TESTS: "1", SUPABASE_SCHEMA: "own" }, [RF_B]: { CINATRA_DB_INTEGRATION_TESTS: "1" } };
        const r = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "pass", [RF_B]: "pass", [C]: "pass" }, { env, job: { SUPABASE_SCHEMA: "cinatra", JOB_ONLY: "j" } });
        expect(r.ok, r.text).toBe(true);
        expect(r.runs).toEqual([
          { files: [RF_A], env: { CINATRA_DB_INTEGRATION_TESTS: "1", SUPABASE_SCHEMA: "own", JOB_ONLY: "j", CINATRA_REQUIRED_ONLY_READERS: "named" } },
          { files: [RF_B], env: { CINATRA_DB_INTEGRATION_TESTS: "1", SUPABASE_SCHEMA: "cinatra", JOB_ONLY: "j", CINATRA_REQUIRED_ONLY_READERS: "named" } },
        ]);
        expect(r.text).toMatch(/a\.integration\.test\.ts\] pass 1 OK — 1 test file\(s\) ran/);
      });

      it("under --shard, each part runs only its own members of the list", async () => {
        await readyRf();
        for (const [index, member] of [[1, RF_A], [2, RF_B]]) {
          const r = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "pass", [RF_B]: "pass", [C]: "pass" }, { shard: { index, count: 2 } });
          expect(r.ok, r.text).toBe(true);
          expect(r.runs.flatMap((run) => run.files)).toEqual([member]);
        }
      });

      it("a failing member that is not listed is reported with the row to add", async () => {
        await readyRf();
        const r = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "fail", [RF_B]: "pass" });
        expect(r.ok).toBe(false);
        expect(r.text).toMatch(/a\.integration\.test\.ts\] FAIL — pass 1 \(vitest exit 1\): 1 file\(s\) fail with only the required extensions present\.[\s\S]*"src\/lib\/__tests__\/integration\/a\.integration\.test\.ts": "cinatra#4853",/);
      });

      it("a member listed in `files` has no pass 1 and must still fail in pass 2; one that passes there must leave the list", async () => {
        await readyRf();
        const failing = rfRun({ [RF_A]: [RF_A], [RF_B]: [] }, { [RF_A]: "fail", [RF_B]: "pass" });
        expect(failing.ok, failing.text).toBe(true);
        expect(failing.text).toMatch(/a\.integration\.test\.ts\] pass 1: the file is listed; it runs in pass 2 only\./);
        expect(failing.runs.map((x) => x.files)).toEqual([[RF_A], [RF_B]]);
        const passing = rfRun({ [RF_A]: [RF_A], [RF_B]: [] }, { [RF_A]: "pass", [RF_B]: "pass" });
        expect(passing.ok).toBe(false);
        expect(passing.text).toMatch(/1 listed file\(s\) PASS without the optional extensions; REMOVE them from[^\n]*\n {2}- src\/lib\/__tests__\/integration\/a\.integration\.test\.ts \(passed\)/);
      });

      it("a fully skipped member is recorded in `files` and `fullySkipped` only: unlisted, it is told the one way this list takes", async () => {
        await readyRf();
        const unlisted = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "skip", [RF_B]: "pass" });
        expect(unlisted.ok).toBe(false);
        expect(unlisted.text).toMatch(/RECORD each of them in [^\n]*, the one way this list takes:/);
        expect(unlisted.text).not.toMatch(/skippedInBothTrees/);
        const listed = rfRun({ [RF_A]: [RF_A], [RF_B]: [] }, { [RF_A]: "skip", [RF_B]: "pass" }, { extra: { fullySkipped: [RF_A] } });
        expect(listed.ok, listed.text).toBe(true);
        expect(listed.text).toMatch(/or is fully skipped as `fullySkipped` names it \(1\)/);
      });

      it("a member's run goes through runError: a run killed by a signal, or one that reports another file, is refused", async () => {
        await readyRf();
        const killed = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "pass", [RF_B]: "pass" }, { over: { when: RF_A, kill: "SIGKILL" } });
        expect(killed.ok).toBe(false);
        expect(killed.text).toMatch(/a\.integration\.test\.ts\] FAIL — pass 1: the test run did not end by itself: signal SIGKILL\./);
        const extra = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "pass", [RF_B]: "pass", [C]: "pass" }, { over: { when: RF_A, extra: C } });
        expect(extra.ok).toBe(false);
        expect(extra.text).toMatch(/a\.integration\.test\.ts\] FAIL — pass 1: the run reported a file it was not asked for: src\/lib\/__tests__\/integration\/c\.test\.ts\./);
      });

      it("a member's run whose file failed but which exits 0 is refused, listed (pass 2) or not (pass 1), and its file is not judged", async () => {
        await readyRf();
        const listed = rfRun({ [RF_A]: [RF_A], [RF_B]: [] }, { [RF_A]: "fail", [RF_B]: "pass" }, { over: { when: RF_A, exit: 0 } });
        expect(listed.ok).toBe(false);
        expect(listed.text).toMatch(/a\.integration\.test\.ts\] FAIL — pass 2, the files that must still fail \(1\): the test runner exited 0 although a file failed/);
        const unlisted = rfRun({ [RF_A]: [], [RF_B]: [] }, { [RF_A]: "fail", [RF_B]: "pass" }, { over: { when: RF_A, exit: 0 } });
        expect(unlisted.ok).toBe(false);
        expect(unlisted.text).toMatch(/a\.integration\.test\.ts\] FAIL — pass 1: the test runner exited 0 although a file failed/);
        expect(unlisted.text).not.toMatch(/fail with only the required extensions present/);
      });

      it("the full-tree proof leaves this list alone: its `fullySkipped` rows are not proven there (stated limit)", async () => {
        await readyFull();
        expect(Object.keys(SUITES)).toContain("root-integration-files");
        const root = setup(doc([], null), { [RF_A]: "ext", [RF_B]: "pass" });
        write(root, RF_LIST, rfDoc({ [RF_A]: [RF_A], [RF_B]: [] }, null, { fullySkipped: [RF_A] }));
        write(root, "extensions/x/package.json", "{}\n");
        expect(proveSkippedInFullTree({ root, env: process.env })).toEqual({ rows: [], failures: [] });
      });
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

      // The exit agrees with the rows both ways (review one of 5555).
      it("a run of rows expected to fail whose file failed but which exits 0 is refused, in pass 2 and in the full-tree proof", async () => {
        await readyFull();
        const { EXITED_ZERO } = await import("../required-only-root-suite.mjs");
        expect(EXITED_ZERO).toBe("the test runner exited 0 although a file failed");
        const r = pass2({ when: "src/a.test.ts", exit: 0 });
        expect(r.ok, r.lines.join("\n")).toBe(false);
        expect(r.lines.join("\n")).toMatch(/pass 2, the files that must still fail \(1\): the test runner exited 0 although a file failed: 1 of its 1 file\(s\) failed/);
        expect(full({ when: "src/x.test.ts", exit: 0 }, { ...STATUSES_OF, "src/x.test.ts": "fail" })).toEqual({
          rows: ["src/b.test.ts", "src/x.test.ts"],
          failures: [runFailure("src/x.test.ts", "fullySkipped", /^the test runner exited 0 although a file failed: 1 of its 1 file\(s\) failed$/)],
        });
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
    });
  });
});

// The committed `skippedInBothTrees` and `fullySkipped` rows (cinatra#5058). The first test runs in
// every tree. The second is the full-tree half of each row's claim: it runs
// each row's file the way its suite runs it, with the extensions present: every
// test of a `skippedInBothTrees` row must be skipped, and a `fullySkipped` row
// must run a test. In the required-only tree it skips itself
// (pass 2 proves the other half there), so this file is never fully skipped.
describe("the committed rows skipped in both trees, and those skipped only without the extensions", () => {
  let parseSkippedInBothTrees, proveSkippedInFullTree, requiredOnlyTree, RECORDS, FULL_TREE_SUITES;
  const ready = async () => {
    await load();
    ({ parseSkippedInBothTrees, proveSkippedInFullTree, requiredOnlyTree, RECORDS, FULL_TREE_SUITES } = await import("../required-only-root-suite.mjs"));
    expect(typeof proveSkippedInFullTree).toBe("function");
    expect(RECORDS?.fullySkipped?.fullTree).toBe("ran");
    // The suites the proof covers, from the script itself: not the root integration ones.
    expect(FULL_TREE_SUITES).toEqual(["root", "agents", "packages", "agents-integration"]);
  };
  // Every `fullySkipped` row of the lists the full-tree proof covers.
  const fullySkippedRows = () =>
    FULL_TREE_SUITES.map((name) => suiteOf(name)).flatMap((s) => JSON.parse(readFileSync(join(REPO_ROOT, s.list), "utf8")).fullySkipped ?? []);
  // Every `skippedInBothTrees` row of the lists the full-tree proof covers.
  const rowsOf = () =>
    FULL_TREE_SUITES.map((name) => suiteOf(name))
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
    if (requiredOnlyTree()) ctx.skip();
    const { rows, failures } = proveSkippedInFullTree({ root: REPO_ROOT, env: process.env });
    expect(rows.length).toBe(rowsOf().length + fullySkippedRows().length);
    expect(failures, failures.map((f) => `${f.file} (${f.suite}, ${f.record}, ${f.status}): ${f.message}`).join("\n")).toEqual([]);
  }, 600_000);
});

describe("the required-only signal (cinatra#5323, cinatra#5618)", () => {
  // The names this block reads, loaded inside each test as the others are.
  let REQUIRED_ONLY_VAR, READERS_VAR, requiredOnlyTree, suiteEnv;
  const loadSignal = async () => {
    await load();
    ({ REQUIRED_ONLY_VAR, READERS_VAR, requiredOnlyTree, suiteEnv } = await import("../required-only-root-suite.mjs"));
  };
  const report = () => {
    const d = mkdtempSync(join(tmpdir(), "required-only-signal-"));
    return join(d, "readers.txt");
  };
  // Each test first asserts the helper exists, so on a script without it the test fails by assertion.
  it("is true only when the readers report is named, never for the public name alone", async () => {
    await loadSignal();
    expect(typeof requiredOnlyTree).toBe("function");
    expect(requiredOnlyTree({})).toBe(false);
    expect(requiredOnlyTree({ [REQUIRED_ONLY_VAR]: "1" })).toBe(false);
    expect(requiredOnlyTree({ [READERS_VAR]: "" })).toBe(false);
    expect(requiredOnlyTree({ [READERS_VAR]: report() })).toBe(true);
  });

  it("the environment of the passes names the report, drops an inherited public name and keeps the rest", async () => {
    await loadSignal();
    expect(typeof suiteEnv).toBe("function");
    const r = report();
    const env = suiteEnv({ PATH: "/x", [REQUIRED_ONLY_VAR]: "1" }, r);
    expect(env).toEqual({ PATH: "/x", [READERS_VAR]: r });
    expect(requiredOnlyTree(env)).toBe(true);
    expect(() => suiteEnv({ PATH: "/x" })).toThrow(/needs the readers report/);
  });
});

// The full-tree proof's environment (cinatra#5058): the running job's without
// the signal and without what vitest sets on its own workers; the worker cap of
// scripts/audit/vitest-worker-cap.mjs passes through to the nested runs.
describe("the environment of the full-tree proof", () => {
  let REQUIRED_ONLY_VAR, READERS_VAR, requiredOnlyTree, fullTreeEnv, CAP_NAME, CAP_VALUE;
  const ready = async () => {
    await load();
    ({ REQUIRED_ONLY_VAR, READERS_VAR, requiredOnlyTree, fullTreeEnv } = await import("../required-only-root-suite.mjs"));
    ({ ENV_NAME: CAP_NAME, EXPECTED_VALUE: CAP_VALUE } = await import("../../audit/vitest-worker-cap.mjs"));
    expect(typeof fullTreeEnv).toBe("function");
    expect(CAP_NAME).toBe("VITEST_MAX_WORKERS");
  };

  it("keeps the worker cap and PATH and drops the signal and a worker's identity", async () => {
    await ready();
    const env = fullTreeEnv({ PATH: "/x", [REQUIRED_ONLY_VAR]: "1", [READERS_VAR]: "/tmp/readers.txt", VITEST_WORKER_ID: "2", [CAP_NAME]: CAP_VALUE });
    expect(env).toEqual({ PATH: "/x", [CAP_NAME]: CAP_VALUE });
    // In the full tree the reader answers false (cinatra#5618).
    expect(requiredOnlyTree(env)).toBe(false);
  });

  it("keeps every variable the worker-cap gate names as carrying the cap", async () => {
    await ready();
    // vitest-worker-cap.mjs exports the one cap name (ENV_NAME) and its CI value (EXPECTED_VALUE).
    for (const name of [CAP_NAME]) expect(fullTreeEnv({ [name]: CAP_VALUE }), name).toEqual({ [name]: CAP_VALUE });
  });
});

describe("--shard", () => {
  it("splits a made-up list so that each member stands in exactly one part", async () => {
    await load();
    const { shareOf, judgeShares } = await import("../required-only-root-suite.mjs");
    const members = ["c", "a", "e", "b", "d"];
    const shares = [1, 2].map((index) => shareOf(members, { index, count: 2 }));
    expect(shares).toEqual([["a", "c", "e"], ["b", "d"]]);
    expect(judgeShares(members, shares)).toEqual({ ok: true, errors: [] });
    expect(judgeShares(members, [shares[0], ["b"]]).errors).toEqual(["d occurs 0 times"]);
    expect(judgeShares(members, [shares[0], ["a", "b", "d", "x"]]).errors).toEqual(["unknown member: x", "a occurs 2 times"]);
  });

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

  const plainGuard = "github.event_name != 'pull_request' && needs.detect.outputs.skip_runtime != 'true'";

  // Only formatting may vary. Equivalent reorderings and extra parentheses intentionally fail.
  function normalizeCondition(condition) {
    if (typeof condition !== "string") return null;
    return condition.trim()
      .replace(/^\$\{\{(.*)\}\}$/s, "$1")
      .replace(/'(?:''|[^'])*'|\s+/g, (part) => part.startsWith("'") ? part : "");
  }

  it.each([
    ["${{ " + plainGuard + " }}", true],
    [plainGuard, true],
    ["${{ github.event_name!='pull_request' && needs.detect.outputs.skip_runtime!='true' }}", true],
    ["github.event_name!='pull_request'&&needs.detect.outputs.skip_runtime!='true'", true],
    ["needs.detect.outputs.skip_runtime != 'true'", false],
    [plainGuard.replace("!=", "=="), false],
    [plainGuard.replace("pull_request", "push"), false],
    [plainGuard.replace("pull_request", "pull_request "), false],
    [false, false],
  ])("normalizes presence condition %s (matches=%s)", (condition, matches) => {
    expect(normalizeCondition(condition) === normalizeCondition(plainGuard)).toBe(matches);
  });

  it("excludes only pull_request from every presence-degraded job, including the gathering jobs", () => {
    const jobs = Object.entries(parseYaml(workflow).jobs).filter(([id]) => id.startsWith("presence-degraded-"));
    expect(jobs.length).toBeGreaterThan(0);
    for (const [id, job] of jobs) {
      const gather = Array.isArray(job.needs) && job.needs.some((need) => need.startsWith("presence-degraded-"));
      const expected = gather ? `always() && ${plainGuard}` : plainGuard;
      expect(normalizeCondition(job.if), `${id}: ${job.if}`).toBe(normalizeCondition(expected));
    }
  });

  // The packages suite (cinatra#5310) runs the same way in its own job (cinatra#3477).
  const PACKAGES = "presence-degraded-packages-suite";
  it.each([
    [SHARDS[0], "", " --shard 1/2"],
    [SHARDS[1], "", " --shard 2/2"],
    [`${ID}-1`, " --suite agents", " --shard 1/2"],
    [`${ID}-2`, " --suite agents", " --shard 2/2"],
    [PACKAGES, " --suite packages", ""],
  ])("%s prunes like the build job, then checks the list and runs both passes", (id, flag, shard) => {
    const block = job(id);
    for (const key of ["needs", "if", "runs-on"]) expect(header(block, key), key).toBe(header(build, key));
    expect(block).toMatch(/^          fetch-depth: 0$/m);
    expect(runs(block)).toEqual([...prune, `node scripts/ci/required-only-root-suite.mjs --check${flag}`, `node scripts/ci/required-only-root-suite.mjs --run${flag}${shard}`]);
    for (const line of prune) expect(runs(build), line).toContain(line);
  });

  it("merge-readiness lists the agents and the packages job under the names the workflow produces", () => {
    const contexts = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url), "utf8")).expected.map((e) => e.context);
    for (const id of [ID, PACKAGES]) expect(contexts, id).toContain(nameOf(id));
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
        "|", // the disposable registry (its own test below)
        "node scripts/ci/required-only-root-suite.mjs --check --suite agents-integration",
        "node scripts/ci/required-only-root-suite.mjs --run --suite agents-integration",
        "|", // the registry's cleanup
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

    // cinatra#5528: the registry preflight file runs here, so this job starts
    // the gated job's disposable registry with the same two steps, before the
    // suite runs and stopped after it, and makes a skip of that file fatal the
    // same way. Read from the parsed workflow (the `yaml` package), not by line.
    it("starts the gated job's registry before the suite and stops it after, and requires it in the job env", () => {
      const jobs = parseYaml(workflow).jobs;
      const [own, theirs] = [jobs[INT], jobs["agents-integration-db"]];
      expect(own.env?.CINATRA_TEST_VERDACCIO_REQUIRED).toBe("1");
      expect(own.env.CINATRA_TEST_VERDACCIO_REQUIRED).toBe(theirs.env?.CINATRA_TEST_VERDACCIO_REQUIRED);
      const at = (steps, pred) => steps.findIndex(pred);
      const named = (name) => (s) => typeof s.name === "string" && s.name.startsWith(name);
      const start = at(own.steps, named("Start a disposable Verdaccio"));
      const stop = at(own.steps, named("Stop the disposable Verdaccio"));
      const suite = at(own.steps, (s) => s.run === "node scripts/ci/required-only-root-suite.mjs --run --suite agents-integration");
      expect([start, suite, stop].every((i) => i >= 0), "the start, suite and stop steps").toBe(true);
      expect(start < suite && suite < stop, `start ${start}, suite ${suite}, stop ${stop}`).toBe(true);
      for (const name of ["Start a disposable Verdaccio", "Stop the disposable Verdaccio"]) {
        expect(own.steps.find(named(name)), name).toEqual(theirs.steps.find(named(name)));
      }
      expect(own.steps[stop].if).toBe("${{ always() }}");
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
          "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration --shard ${{ matrix.shard }}/2",
          "node --import tsx scripts/ci/apply-store-schema.mjs",
          "node scripts/ci/required-only-root-suite.mjs --check --suite root-integration-files",
          "node scripts/ci/required-only-root-suite.mjs --run --suite root-integration-files --shard ${{ matrix.shard }}/2",
        ]);
        expect(block).not.toContain("/tmp/");
      });

      it("provisions the run-seam store schema as the full-tree job does, before the root integration files run (cinatra#5528)", async () => {
        await load();
        expect(Object.keys(SUITES)).toContain("root-integration-files");
        const stepOf = (b, text) => b.split(/^      - /m).find((s) => s.includes(text));
        const own = stepOf(job(RI), "apply-store-schema.mjs");
        const full = stepOf(job("extension-lifecycle-db-tests"), "apply-store-schema.mjs");
        expect(own, "the store schema step").toBeTypeOf("string");
        const envOf = (s) => s.split("\n").filter((l) => /^ {10}[A-Z_]+: /.test(l)).map((l) => l.trim());
        expect(envOf(own)).toEqual(["SUPABASE_SCHEMA: cinatra_exec_run_seam"]);
        expect(envOf(own)).toEqual(envOf(full));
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
        expect(contexts).toContain(nameOf(`${RI}-verdict`));
      });
    });
  });
});

describe("a listed test file that is renamed (cinatra#8167)", () => {
  const ISSUE = "cinatra#4853";
  /** The text of a test file; two texts of different words have no case in common. */
  const cases = (word, n = 20) => Array.from({ length: n }, (_, i) => `it("${word} ${i}", () => expect(${word}(${i})).toBe(${i}));\n`).join("");
  const RF = "src/lib/__tests__/integration";
  const rfDocOf = (names) => ({
    note: "t",
    tests: Object.fromEntries(names.map((f) => [f, { [f]: ISSUE }])),
    fullySkipped: [names[0]],
    env: Object.fromEntries(names.map((f) => [f, { A: "1", B: "2" }])),
    fullTree: Object.fromEntries(names.map((f) => [f, { workflow: "w.yml", step: "s" }])),
  });
  const plain = (names) => ({ note: "t", files: Object.fromEntries(names.map((f) => [f, ISSUE])), fullySkipped: [names[0]] });
  const under = (key, member) => (names) => ({ note: "t", [key]: { [member]: Object.fromEntries(names.map((f) => [f, ISSUE])) } });
  // Every list: two listed files, the new name of the first, and the list's text for given names.
  const LISTS = {
    root: { files: ["src/one.test.ts", "src/two.test.ts"], to: "src/deep/new.test.ts", doc: plain },
    agents: { files: ["packages/agents/src/one.test.ts", "packages/agents/src/two.test.ts"], to: "packages/agents/src/new.test.ts", doc: plain },
    "agents-integration": { files: ["packages/agents/src/one.integration.test.ts", "packages/agents/src/two.integration.test.ts"], to: "packages/agents/src/new.integration.test.ts", doc: plain },
    packages: { files: ["packages/demo/src/one.test.ts", "packages/demo/src/two.test.ts"], to: "packages/demo/src/new.test.ts", doc: under("packages", "packages/demo") },
    "root-integration": { files: ["src/one.integration.test.ts", "src/two.integration.test.ts"], to: "src/new.integration.test.ts", doc: under("scripts", "test:demo") },
    "root-integration-files": { files: [`${RF}/one.test.ts`, `${RF}/two.test.ts`], to: `${RF}/one.integration.test.ts`, doc: rfDocOf },
  };
  /** A repository whose base holds the list and its files; `extra` are more files of the base. */
  function start(suite, extra = {}) {
    const { files, doc } = LISTS[suite];
    const root = mkdtempSync(join(tmpdir(), "required-only-rename-"));
    dirs.push(root);
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "config", "user.name", "t");
    write(root, "package.json", JSON.stringify({ scripts: { "test:demo": "vitest run" } }));
    write(root, "packages/demo/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    write(root, SCRIPT_REL, `// ${suiteOf(suite).list} ${SKIP_RULE}\n`);
    write(root, files[0], cases("first"));
    write(root, files[1], cases("second"));
    for (const [f, text] of Object.entries(extra)) write(root, f, text);
    write(root, suiteOf(suite).list, JSON.stringify(doc(files)));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  }
  /** The run after `change` is committed: `{ ok, text, grown }`, `grown` the names it refuses as growth. */
  function after(suite, root, change, list, env = ENV_AT_BASE) {
    change(root);
    write(root, suiteOf(suite).list, JSON.stringify(list));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "change");
    const r = runCheck({ root, env, suite });
    return { ok: r.ok, text: r.lines.join("\n"), grown: r.lines.filter((l) => l.startsWith("  + ")).map((l) => l.slice(4)) };
  }
  const ENV_AT_BASE = { REQUIRED_ONLY_LIST_BASE: "HEAD~1" };
  const move = (from, to, text) => (root) => {
    rmSync(join(root, from));
    write(root, to, text);
  };
  /** What a refused new name is reported as: the old member that left, or the added row. */
  const refusedAs = (suite, from, to) => (suite === "root-integration-files" ? [`${from} (the file left the run)`] : [to]);

  it("the table names every list", async () => {
    await load();
    expect(Object.keys(LISTS).sort()).toEqual(Object.keys(SUITES).sort());
  });

  describe.each(Object.entries(LISTS))("in the list %s", (suite, { files: [one, two], to, doc }) => {
    it("passes with its entry carried over, as it was and with one case changed", async () => {
      await load();
      for (const text of [cases("first"), cases("first").replace("first 3", "first three")]) {
        const r = after(suite, start(suite), move(one, to, text), doc([to, two]));
        expect(r.ok, r.text).toBe(true);
        expect(r.text).toContain(`renamed with its entry: ${one} -> ${to}`);
      }
    });

    it("fails when the file under the new name is another one", async () => {
      await load();
      const r = after(suite, start(suite), move(one, to, cases("other")), doc([to, two]));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(refusedAs(suite, one, to));
      expect(r.text).toContain("passes only when git pairs the old and the new file as a rename");
    });

    it("fails when more than half of the file is gone under the new name, and passes with less", async () => {
      await load();
      const few = after(suite, start(suite), move(one, to, cases("first", 9)), doc([to, two]));
      expect(few.ok, few.text).toBe(false);
      expect(few.grown).toEqual(refusedAs(suite, one, to));
      // The stated limit: git still pairs the two files.
      const most = after(suite, start(suite), move(one, to, cases("first", 11)), doc([to, two]));
      expect(most.ok, most.text).toBe(true);
    });

    it("fails when its entry changes with the rename", async () => {
      await load();
      const changed = JSON.parse(JSON.stringify(doc([to, two])).replace(`"${to}":"${ISSUE}"`, `"${to}":"cinatra#1"`));
      expect(changed).not.toEqual(doc([to, two]));
      const r = after(suite, start(suite), move(one, to, cases("first")), changed);
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(refusedAs(suite, one, to));
    });

    it("fails when the old file stays and the entry names its copy", async () => {
      await load();
      const r = after(suite, start(suite), (root) => write(root, to, cases("first")), doc([to, two]));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(refusedAs(suite, one, to));
    });

    it("fails when the new file is the rename of a file that is not listed", async () => {
      await load();
      const [from, dir] = [`${to.replace(/[^/]*$/, "")}unlisted.test.ts`, start(suite, { [`${to.replace(/[^/]*$/, "")}unlisted.test.ts`]: cases("first", 19) })];
      const r = after(suite, dir, (root) => {
        rmSync(join(root, one));
        move(from, to, cases("first", 19))(root);
      }, doc([to, two]));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(refusedAs(suite, one, to));
    });

    it("fails on the old name alone, which is not on disk", async () => {
      await load();
      const r = after(suite, start(suite), move(one, to, cases("first")), doc([one, two]));
      expect(r.ok, r.text).toBe(false);
      expect(r.text).toMatch(/not on disk; REMOVE/);
    });

    it("compares with the base of a pull request", async () => {
      await load();
      const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
      for (const [text, ok] of [[cases("first"), true], [cases("other"), false]]) {
        const root = start(suite);
        git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
        const r = after(suite, root, move(one, to, text), doc([to, two]), env);
        expect(r.ok, r.text).toBe(ok);
      }
    });
  });

  const RFS = "root-integration-files";
  const [A, B] = LISTS[RFS].files;
  const NEW = LISTS[RFS].to;

  it("fails a member that is dropped, alone and beside a true rename", async () => {
    await load();
    const alone = after(RFS, start(RFS), (root) => rmSync(join(root, B)), rfDocOf([A]));
    expect(alone.ok, alone.text).toBe(false);
    expect(alone.grown).toEqual([`${B} (the file left the run)`]);
    const beside = after(RFS, start(RFS), (root) => {
      move(A, NEW, cases("first"))(root);
      rmSync(join(root, B));
    }, rfDocOf([NEW]));
    expect(beside.ok, beside.text).toBe(false);
    expect(beside.grown).toEqual([`${B} (the file left the run)`]);
    expect(beside.text).toContain(`renamed with its entry: ${A} -> ${NEW}`);
  });

  it("fails when anything else the list says of the file changes with the rename", async () => {
    await load();
    const edits = {
      "its mark in fullySkipped": (d) => { d.fullySkipped = []; },
      "a variable of its env": (d) => { d.env[NEW].A = "2"; },
      "one variable less": (d) => { delete d.env[NEW].B; },
      "its full-tree step": (d) => { d.fullTree[NEW].step = "other"; },
      "no full-tree step": (d) => { delete d.fullTree[NEW]; },
    };
    for (const [name, edit] of Object.entries(edits)) {
      const list = rfDocOf([NEW, B]);
      edit(list);
      const r = after(RFS, start(RFS), move(A, NEW, cases("first")), list);
      expect(r.ok, name).toBe(false);
      expect(r.grown, name).toEqual([`${A} (the file left the run)`]);
    }
  });

  it("reads a member that lists no file", async () => {
    await load();
    const bare = (names) => ({ ...rfDocOf(names), tests: Object.fromEntries(names.map((f) => [f, {}])), fullySkipped: [] });
    for (const [text, ok] of [[cases("first"), true], [cases("other"), false]]) {
      const root = start(RFS);
      write(root, suiteOf(RFS).list, JSON.stringify(bare([A, B])));
      git(root, "commit", "-q", "-a", "-m", "base 2");
      const r = after(RFS, root, move(A, NEW, text), bare([NEW, B]));
      expect(r.ok, r.text).toBe(ok);
      expect(r.grown).toEqual(ok ? [] : [`${A} (the file left the run)`]);
    }
  });

  it("passes two renames at once, and fails two whose entries are exchanged", async () => {
    await load();
    const [C, D] = [`${RF}/three.test.ts`, `${RF}/four.test.ts`];
    const both = (root) => {
      move(A, C, cases("first"))(root);
      move(B, D, cases("second"))(root);
    };
    const right = after(RFS, start(RFS), both, rfDocOf([C, D]));
    expect(right.ok, right.text).toBe(true);
    // The mark in `fullySkipped` belongs to the first file; here it stands on the second.
    const crossed = after(RFS, start(RFS), both, { ...rfDocOf([C, D]), fullySkipped: [D] });
    expect(crossed.ok, crossed.text).toBe(false);
    expect(crossed.grown).toEqual([A, B].map((f) => `${f} (the file left the run)`).sort());
  });

  it("does not take the order of the variables, or of the entries, for a change", async () => {
    await load();
    const list = rfDocOf([NEW, B]);
    list.env[NEW] = { B: "2", A: "1" };
    list.tests = Object.fromEntries(Object.entries(list.tests).reverse());
    const r = after(RFS, start(RFS), move(A, NEW, cases("first")), list);
    expect(r.ok, r.text).toBe(true);
  });

  it("reads a name with a space and a letter outside ASCII", async () => {
    await load();
    const [{ files: [one, two], doc }, to] = [LISTS.root, "src/neu \u00fc.test.ts"];
    const r = after("root", start("root"), move(one, to, cases("first")), doc([to, two]));
    expect(r.ok, r.text).toBe(true);
  });

  // `returnsEarlyHere` records tests by file and name; the unit suites' lists take it.
  describe.each(["root", "agents", "packages"])("in `returnsEarlyHere` of the list %s", (suite) => {
    const { files: [one, two], to, doc } = LISTS[suite];
    const NONE = "a reason";
    /** The list that records `rows`, with `none` in `countsNothingAnywhere`, and lists no file. */
    const records = (rows, none = {}) => ({ ...(suite === "packages" ? { packages: { "packages/demo": {} } } : { files: {} }), note: "t", returnsEarlyHere: rows, countsNothingAnywhere: none });
    const EARLY = { early: ISSUE, late: ISSUE };
    const other = { [two]: { other: ISSUE } };
    const grownBy = (file, ...tests) => tests.map((test) => `${file} > ${JSON.stringify(test)}`);
    function recordRepo(list = records({ [one]: EARLY, ...other }), extra = {}) {
      const root = start(suite, extra);
      write(root, SCRIPT_REL, `// ${suiteOf(suite).list} ${SKIP_RULE} ${TEST_RECORD_RULE}\n`);
      write(root, suiteOf(suite).list, JSON.stringify(list));
      git(root, "commit", "-q", "-a", "-m", "base 2");
      return root;
    }
    const RENAMED = `renamed with its entry: ${one} -> ${to}`;

    it("passes with its tests carried over, while git pairs the files", async () => {
      await load();
      for (const text of [cases("first"), cases("first").replace("first 3", "first three"), cases("first", 11)]) {
        const r = after(suite, recordRepo(), move(one, to, text), records({ ...other, [to]: { late: ISSUE, early: ISSUE } }));
        expect(r.ok, r.text).toBe(true);
        expect(r.text).toContain(RENAMED);
      }
    });

    it("fails another file under the new name, one with more than half gone, and a copy", async () => {
      await load();
      const list = records({ [to]: EARLY, ...other });
      for (const change of [move(one, to, cases("other")), move(one, to, cases("first", 9)), (root) => write(root, to, cases("first"))]) {
        const r = after(suite, recordRepo(), change, list);
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual(grownBy(to, "early", "late"));
        expect(r.text).not.toContain(RENAMED);
        expect(r.text).toContain("passes only when git pairs the old and the new file as a rename");
      }
    });

    it("fails the rename of a file that has no entry", async () => {
      await load();
      const from = `${to.replace(/[^/]*$/, "")}unlisted.test.ts`;
      const r = after(suite, recordRepo(undefined, { [from]: cases("third") }), move(from, to, cases("third")), records({ [one]: EARLY, ...other, [to]: { third: ISSUE } }));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(grownBy(to, "third"));
    });

    it("fails when what the list says of the file changes with the rename", async () => {
      await load();
      const changed = {
        "another issue": [{ early: "cinatra#1", late: ISSUE }, ["early", "late"]],
        "another test name": [{ earlier: ISSUE, late: ISSUE }, ["earlier", "late"]],
        "one test more": [{ ...EARLY, more: ISSUE }, ["early", "late", "more"]],
        "one test less": [{ early: ISSUE }, ["early"]],
      };
      for (const [name, [tests, grown]] of Object.entries(changed)) {
        const r = after(suite, recordRepo(), move(one, to, cases("first")), records({ [to]: tests, ...other }));
        expect(r.ok, name).toBe(false);
        expect(r.grown, name).toEqual(grownBy(to, ...grown));
      }
      // The same file's record in `countsNothingAnywhere` belongs to what the list says of it.
      const both = records({ [one]: EARLY, ...other }, { [one]: { none: NONE } });
      const kept = after(suite, recordRepo(both), move(one, to, cases("first")), records({ [to]: EARLY, ...other }, { [to]: { none: NONE } }));
      expect(kept.ok, kept.text).toBe(true);
      const lost = after(suite, recordRepo(both), move(one, to, cases("first")), records({ [to]: EARLY, ...other }));
      expect(lost.ok, lost.text).toBe(false);
      expect(lost.grown).toEqual(grownBy(to, "early", "late"));
    });

    it("fails a rename that takes all of the file's tests off the list, and passes when they leave without one", async () => {
      await load();
      const left = `${one} (its tests left the list with its rename to ${to}; take them off in a change of their own)`;
      // As the only file of the list, beside another one, and with the file's other record kept.
      for (const [base, head] of [
        [records({ [one]: EARLY }), records({})],
        [records({ [one]: EARLY }), records(undefined)],
        [records({ [one]: EARLY, ...other }), records(other)],
        [records({ [one]: EARLY, ...other }, { [one]: { none: NONE } }), records(other, { [to]: { none: NONE } })],
      ]) {
        const r = after(suite, recordRepo(base), move(one, to, cases("first")), head);
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([left]);
        expect(r.text).not.toContain(RENAMED);
        // The same list without the rename only got shorter.
        const kept = after(suite, recordRepo(base), () => {}, JSON.parse(JSON.stringify(head).replaceAll(to, one)));
        expect(kept.ok, kept.text).toBe(true);
        // So it did when the file is gone and git pairs it with no other.
        if (head.countsNothingAnywhere[to]) continue;
        const gone = after(suite, recordRepo(base), move(one, to, cases("other")), head);
        expect(gone.ok, gone.text).toBe(true);
      }
      // A file that has no entry is renamed freely, also beside a list that gets shorter.
      const from = `${to.replace(/[^/]*$/, "")}unlisted.test.ts`;
      const free = after(suite, recordRepo(undefined, { [from]: cases("third") }), move(from, to, cases("third")), records(other));
      expect(free.ok, free.text).toBe(true);
    });

    it("fails only the rename that takes its tests off the list, beside one that carries them", async () => {
      await load();
      const moved = two.replace("two.", "moved.");
      const r = after(suite, recordRepo(), (root) => {
        move(one, to, cases("first"))(root);
        move(two, moved, cases("second"))(root);
      }, records({ [moved]: { other: ISSUE } }));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual([`${one} (its tests left the list with its rename to ${to}; take them off in a change of their own)`]);
      expect(r.text).toContain(`renamed with its entry: ${two} -> ${moved}`);
    });

    it("leaves a file that stands only in `countsNothingAnywhere` free to be renamed", async () => {
      await load();
      const r = after(suite, recordRepo(records(other, { [one]: { none: NONE } })), move(one, to, cases("first")), records(other, { [to]: { none: NONE } }));
      expect(r.ok, r.text).toBe(true);
    });

    it("fails when git cannot read the renames", async () => {
      await load();
      const r = after(suite, recordRepo(), (root) => {
        move(one, to, cases("first").replace("first 3", "first three"))(root);
        dropContentAtBase(root, one, "HEAD");
      }, records(other));
      expect(r.ok, r.text).toBe(false);
      expect(r.text).toContain("git cannot read the renames");
    });

    it("fails a new test beside a true rename, and names only that test", async () => {
      await load();
      const r = after(suite, recordRepo(), move(one, to, cases("first")), records({ [to]: EARLY, [two]: { other: ISSUE, added: ISSUE } }));
      expect(r.ok, r.text).toBe(false);
      expect(r.grown).toEqual(grownBy(two, "added"));
      expect(r.text).toContain(RENAMED);
      expect(r.text).toContain("`returnsEarlyHere` only shrinks");
    });

    it("fails on the old name alone, which is not on disk", async () => {
      await load();
      const r = after(suite, recordRepo(), move(one, to, cases("first")), records({ [one]: EARLY, ...other }));
      expect(r.ok, r.text).toBe(false);
      expect(r.text).toMatch(/not on disk; REMOVE/);
      expect(r.grown).toEqual([]);
    });

    it("passes beside the rename of a file in `files`, and compares with the base of a pull request", async () => {
      await load();
      const [LISTED, MOVED] = [two, two.replace("two.", "moved.")];
      const mixed = (row, listed) => ({ ...doc([listed]), fullySkipped: undefined, returnsEarlyHere: { [row]: EARLY } });
      const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
      for (const [text, ok] of [[cases("first"), true], [cases("other"), false]]) {
        const root = recordRepo(mixed(one, LISTED));
        git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
        const r = after(suite, root, (at) => {
          move(one, to, text)(at);
          // The base is not the parent of the last commit.
          git(at, "add", "-A");
          git(at, "commit", "-q", "-m", "first");
          move(LISTED, MOVED, cases("second"))(at);
        }, mixed(to, MOVED), env);
        expect(r.ok, r.text).toBe(ok);
        expect(r.grown).toEqual(ok ? [] : grownBy(to, "early", "late"));
        expect(r.text).toContain(`renamed with its entry: ${LISTED} -> ${MOVED}`);
        // Each rename is printed once, and none that did not pass.
        expect(r.text.match(/renamed with its entry/g)).toHaveLength(ok ? 2 : 1);
      }
    });
  });

  it("fails a file that moves with its entry to another listed package", async () => {
    await load();
    const [from, to] = [LISTS.packages.files[0], "packages/other/src/one.test.ts"];
    const root = start("packages");
    write(root, "packages/other/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    const rows = (demo, other) => ({ note: "t", packages: { "packages/demo": demo, "packages/other": other } });
    write(root, suiteOf("packages").list, JSON.stringify(rows({ [from]: ISSUE }, {})));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 2");
    const r = after("packages", root, move(from, to, cases("first")), rows({}, { [to]: ISSUE }));
    expect(r.ok, r.text).toBe(false);
    expect(r.grown).toEqual([to]);
  });

  describe("a member that is renamed (cinatra#8221)", () => {
    const REASON = "a reason";
    /** A repository whose base holds `list` and the files `files` (path: text). */
    function base(suite, files, list) {
      const root = start(suite, files);
      write(root, SCRIPT_REL, `// ${suiteOf(suite).list} ${SKIP_RULE} ${TEST_RECORD_RULE}\n`);
      write(root, suiteOf(suite).list, JSON.stringify(list));
      git(root, "commit", "-q", "-a", "-m", "base 2");
      return root;
    }
    const moveAll = (pairs) => (root) => {
      for (const [from, to, text] of pairs) move(from, to, text)(root);
    };
    const edited = (list, edit) => {
      const copy = JSON.parse(JSON.stringify(list));
      edit(copy);
      return copy;
    };

    describe("a package folder", () => {
      const [OLD, NEXT] = ["packages/demo", "packages/fresh"];
      const PKG = JSON.stringify({ scripts: { test: "vitest run" } });
      const WORDS = { one: "first", two: "second", skip: "third", early: "fourth", never: "fifth", free: "sixth" };
      // Half of the files have another of the names a test file can have.
      const ENDS = { early: "test.tsx", never: "spec.ts", free: "test.mjs" };
      const fileOf = (dir, name) => `${dir}/src/${name}.${ENDS[name] ?? "test.ts"}`;
      const LEFT = `${OLD} (the package left the run)`;
      /** The list in which `dir` stands in every part a package can stand in. */
      const listOf = (dir) => ({
        note: "t",
        countsNothingAnywhere: { [fileOf(dir, "never")]: { none: REASON } },
        returnsEarlyHere: { [fileOf(dir, "early")]: { early: ISSUE, late: ISSUE } },
        skippedInBothTrees: { [dir]: { [fileOf(dir, "skip")]: REASON } },
        fullySkipped: [fileOf(dir, "one")],
        packages: { [dir]: { [fileOf(dir, "one")]: ISSUE, [fileOf(dir, "two")]: ISSUE }, "packages/stays": {} },
      });
      const bare = (...dirs) => ({ note: "t", packages: Object.fromEntries([...dirs, "packages/stays"].map((d) => [d, {}])) });
      const filesOf = (dir) => Object.fromEntries(Object.entries(WORDS).map(([name, word]) => [fileOf(dir, name), cases(word)]));
      const demo = (list = listOf(OLD), extra = {}) => base("packages", { "packages/stays/package.json": PKG, ...filesOf(OLD), ...extra }, list);
      /** The whole folder moves; `texts` are files whose text changes with it. */
      const folder = (texts = {}, to = NEXT) => moveAll([[`${OLD}/package.json`, `${to}/package.json`, PKG], ...Object.entries(WORDS).map(([name, word]) => [fileOf(OLD, name), fileOf(to, name), texts[name] ?? cases(word)])]);

      it("passes with its entries carried over, in every part of the list", async () => {
        await load();
        for (const change of [folder(), folder({ one: cases("first").replace("first 3", "first three") })]) {
          const r = after("packages", demo(), change, listOf(NEXT));
          expect(r.ok, r.text).toBe(true);
          expect(r.text).toContain(`renamed with its entry: ${OLD} -> ${NEXT}\n`);
        }
        const none = after("packages", demo(bare(OLD)), folder(), bare(NEXT));
        expect(none.ok, none.text).toBe(true);
      });

      it("passes when a listed file gets another name inside the folder that moves", async () => {
        await load();
        const to = fileOf(NEXT, "deep/uno");
        const list = JSON.parse(JSON.stringify(listOf(NEXT)).replaceAll(fileOf(NEXT, "one"), to));
        const r = after("packages", demo(), (root) => {
          folder()(root);
          move(fileOf(NEXT, "one"), to, cases("first"))(root);
        }, list);
        expect(r.ok, r.text).toBe(true);
      });

      it("fails when an entry is dropped, changed or added with the rename", async () => {
        await load();
        const f = (name) => fileOf(NEXT, name);
        const edits = {
          "a listed file dropped": (d) => { delete d.packages[NEXT][f("two")]; },
          "another issue": (d) => { d.packages[NEXT][f("two")] = "cinatra#1"; },
          "a listed file added": (d) => { d.packages[NEXT][f("free")] = ISSUE; },
          "its mark in fullySkipped dropped": (d) => { d.fullySkipped = []; },
          "a file skipped in both trees dropped": (d) => { delete d.skippedInBothTrees[NEXT]; },
          "a record in countsNothingAnywhere dropped": (d) => { delete d.countsNothingAnywhere; },
        };
        for (const [name, edit] of Object.entries(edits)) {
          const r = after("packages", demo(), folder(), edited(listOf(NEXT), edit));
          expect(r.ok, name).toBe(false);
          expect(r.grown, name).toContain(LEFT);
          expect(r.text, name).not.toContain(`${OLD} -> ${NEXT}\n`);
          expect(r.text, name).toContain("a renamed package folder passes only when");
        }
        for (const tests of [{ early: ISSUE }, undefined]) {
          const r = after("packages", demo(), folder(), edited(listOf(NEXT), (d) => { d.returnsEarlyHere = tests && { [f("early")]: tests }; }));
          expect(r.ok, r.text).toBe(false);
          expect(r.grown).toContain(LEFT);
        }
      });

      it("fails another package under the new name, though its manifest is the same", async () => {
        await load();
        const other = Object.fromEntries(Object.keys(WORDS).map((name) => [name, cases(`other${name}`)]));
        for (const listed of [listOf, bare]) {
          const r = after("packages", demo(listed(OLD)), folder(other), listed(NEXT));
          expect(r.ok, r.text).toBe(false);
          expect(r.grown).toContain(LEFT);
        }
      });

      it("reads half of the test files as the same package, and less as another one", async () => {
        await load();
        const other = (names) => Object.fromEntries(names.map((name) => [name, cases(`other${name}`)]));
        const half = after("packages", demo(bare(OLD)), folder(other(["one", "two", "skip"])), bare(NEXT));
        expect(half.ok, half.text).toBe(true);
        const less = after("packages", demo(bare(OLD)), folder(other(["one", "two", "skip", "early"])), bare(NEXT));
        expect(less.ok, less.text).toBe(false);
        expect(less.grown).toEqual([LEFT]);
      });

      it("counts test files only", async () => {
        await load();
        const code = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/code${i}.ts`, cases(`code${i}`)]));
        const at = (dir) => Object.fromEntries(Object.entries(code).map(([f, text]) => [`${dir}/${f}`, text]));
        const other = Object.fromEntries(Object.keys(WORDS).map((name) => [name, cases(`other${name}`)]));
        const r = after("packages", demo(bare(OLD), at(OLD)), (root) => {
          folder(other)(root);
          moveAll(Object.entries(code).map(([f, text]) => [`${OLD}/${f}`, `${NEXT}/${f}`, text]))(root);
        }, bare(NEXT));
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([LEFT]);
        // Test files that are no test files in the new folder.
        const helpers = after("packages", demo(bare(OLD)), moveAll([[`${OLD}/package.json`, `${NEXT}/package.json`, PKG],
          ...Object.entries(WORDS).map(([name, word]) => [fileOf(OLD, name), `${NEXT}/src/${name}.ts`, cases(word)])]), bare(NEXT));
        expect(helpers.ok, helpers.text).toBe(false);
        expect(helpers.grown).toEqual([LEFT]);
      });

      it("fails when a file of another package moves in with its entry, and passes when it brings none", async () => {
        await load();
        const [from, to] = ["packages/stays/src/guest.test.ts", `${NEXT}/src/guest.test.ts`];
        const records = {
          countsNothingAnywhere: (d, f) => { (d.countsNothingAnywhere ??= {})[f] = { none: REASON }; },
          returnsEarlyHere: (d, f) => { (d.returnsEarlyHere ??= {})[f] = { early: ISSUE }; },
          "a listed file with its mark in fullySkipped": (d, f) => {
            d.packages[f.split("/").slice(0, 2).join("/")][f] = ISSUE;
            (d.fullySkipped ??= []).push(f);
          },
        };
        const change = (root) => {
          folder()(root);
          move(from, to, cases("guest"))(root);
        };
        for (const list of [listOf, bare]) {
          for (const [name, record] of Object.entries(records)) {
            const r = after("packages", demo(edited(list(OLD), (d) => record(d, from)), { [from]: cases("guest") }), change, edited(list(NEXT), (d) => record(d, to)));
            expect(r.ok, name).toBe(false);
            expect(r.grown, name).toContain(LEFT);
            expect(r.text, name).not.toContain(`${OLD} -> ${NEXT}\n`);
          }
          const none = after("packages", demo(list(OLD), { [from]: cases("guest") }), change, list(NEXT));
          expect(none.ok, none.text).toBe(true);
        }
      });

      it("fails when a listed file is another one in the folder that moves", async () => {
        await load();
        for (const name of ["two", "skip", "early", "never"]) {
          const r = after("packages", demo(), folder({ [name]: cases("other") }), listOf(NEXT));
          expect(r.ok, name).toBe(false);
          expect(r.grown, name).toContain(LEFT);
        }
        // The file is gone and so is its entry: the entry leaves in a change of its own.
        const gone = after("packages", demo(), (root) => {
          folder()(root);
          rmSync(join(root, fileOf(NEXT, "never")));
        }, edited(listOf(NEXT), (d) => { delete d.countsNothingAnywhere; }));
        expect(gone.ok, gone.text).toBe(false);
        expect(gone.grown).toContain(LEFT);
      });

      it("fails when the old package stays, as a copy or with its manifest only", async () => {
        await load();
        const copy = (root) => { for (const [f, text] of Object.entries({ [`${NEXT}/package.json`]: PKG, ...filesOf(NEXT) })) write(root, f, text); };
        const manifest = (root) => { folder()(root); write(root, `${OLD}/package.json`, PKG); };
        for (const change of [copy, manifest]) {
          const r = after("packages", demo(bare(OLD)), change, bare(NEXT));
          expect(r.ok, r.text).toBe(false);
          expect(r.grown).toEqual([LEFT]);
        }
      });

      it("fails when the files move into a package of the base, listed or not", async () => {
        await load();
        const listed = after("packages", demo(bare(OLD)), folder({}, "packages/stays"), bare());
        expect(listed.ok, listed.text).toBe(false);
        expect(listed.grown).toEqual([LEFT]);
        const unlisted = after("packages", demo(bare(OLD), { [`${NEXT}/package.json`]: PKG }), folder(), bare(NEXT));
        expect(unlisted.ok, unlisted.text).toBe(false);
        expect(unlisted.grown).toEqual([LEFT]);
      });

      it("fails when the test files move to another package than the new one", async () => {
        await load();
        const r = after("packages", demo(bare(OLD)), (root) => {
          folder({}, "packages/stays")(root);
          write(root, `${NEXT}/package.json`, PKG);
          write(root, fileOf(NEXT, "own"), cases("own"));
        }, bare(NEXT));
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([LEFT]);
      });

      it("reads a folder by its whole name", async () => {
        await load();
        const LONG = "packages/demo-ui";
        const long = { [`${LONG}/package.json`]: PKG, [`${LONG}/src/a.test.ts`]: cases("long") };
        // Another package whose name starts with the old one stays, with its listed file.
        const row = (list) => edited(list, (d) => { d.packages[LONG] = { [`${LONG}/src/a.test.ts`]: ISSUE }; });
        const beside = after("packages", demo(row(listOf(OLD)), long), folder(), row(listOf(NEXT)));
        expect(beside.ok, beside.text).toBe(true);
        // The test files move to a package whose name starts with the new one.
        const r = after("packages", demo(bare(OLD)), (root) => {
          folder({}, `${NEXT}-ui`)(root);
          write(root, `${NEXT}/package.json`, PKG);
        }, bare(NEXT));
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([LEFT]);
        // A package that joins with a listed file, and whose name starts with the new one.
        const NEAR = `${NEXT}-ui`;
        const joins = after("packages", demo(), (root) => {
          folder()(root);
          write(root, `${NEAR}/package.json`, PKG);
          write(root, `${NEAR}/src/a.test.ts`, cases("near"));
        }, edited(listOf(NEXT), (d) => { d.packages[NEAR] = { [`${NEAR}/src/a.test.ts`]: ISSUE }; }));
        expect(joins.ok, joins.text).toBe(true);
      });

      it("finds the new name of each of two folders, also behind a package that joins", async () => {
        await load();
        const [MORE, LESS, JOINS] = ["packages/more", "packages/less", "packages/a-new-one"];
        const r = after("packages", demo(bare(OLD, MORE), { [`${MORE}/package.json`]: PKG, [`${MORE}/src/a.test.ts`]: cases("more") }), (root) => {
          folder()(root);
          moveAll([[`${MORE}/package.json`, `${LESS}/package.json`, PKG], [`${MORE}/src/a.test.ts`, `${LESS}/src/a.test.ts`, cases("more")]])(root);
          write(root, `${JOINS}/package.json`, PKG);
        }, bare(JOINS, LESS, NEXT));
        expect(r.ok, r.text).toBe(true);
        for (const line of [`${OLD} -> ${NEXT}`, `${MORE} -> ${LESS}`]) expect(r.text).toContain(`renamed with its entry: ${line}`);
      });

      it("finds both new folders when the files of one old folder are split over them, in every order", async () => {
        await load();
        const [SPLIT, WHOLE, X, Y] = ["packages/split", "packages/whole", "packages/x", "packages/y"];
        const words = ["wa", "wb"];
        const files = {
          [`${SPLIT}/package.json`]: PKG, [`${WHOLE}/package.json`]: PKG, [`${WHOLE}/src/c.test.ts`]: cases("wc"),
          ...Object.fromEntries(words.map((w) => [`${SPLIT}/src/${w}.test.ts`, cases(w)])),
        };
        const change = (root) => {
          for (const dir of [SPLIT, WHOLE]) rmSync(join(root, dir, "package.json"));
          for (const dir of [X, Y]) write(root, `${dir}/package.json`, PKG);
          moveAll([[`${SPLIT}/src/wa.test.ts`, `${X}/src/wa.test.ts`, cases("wa")], [`${SPLIT}/src/wb.test.ts`, `${Y}/src/wb.test.ts`, cases("wb")],
            [`${WHOLE}/src/c.test.ts`, `${X}/src/c.test.ts`, cases("wc")]])(root);
        };
        for (const olds of [[SPLIT, WHOLE], [WHOLE, SPLIT]]) {
          for (const news of [[X, Y], [Y, X]]) {
            const r = after("packages", demo(bare(...olds), files), change, bare(...news));
            expect(r.ok, r.text).toBe(true);
            for (const line of [`${SPLIT} -> ${Y}`, `${WHOLE} -> ${X}`]) expect(r.text).toContain(`renamed with its entry: ${line}`);
          }
        }
      });

      it("fails when the base cannot be read at the new folder", async () => {
        await load();
        const manifest = `${NEXT}/package.json`;
        const r = after("packages", demo(bare(OLD), { [manifest]: `${PKG}\n` }), (root) => {
          folder()(root); // writes the manifest with another text, so the old one stays unread
          dropContentAtBase(root, manifest, "HEAD");
        }, bare(NEXT));
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([LEFT]);
      });

      it("takes one new folder for one old folder only", async () => {
        await load();
        const second = "packages/second";
        const r = after("packages", demo(bare(OLD, second), { [`${second}/package.json`]: PKG, [`${second}/src/more.test.ts`]: cases("more") }), (root) => {
          folder()(root);
          rmSync(join(root, second, "package.json"));
          move(`${second}/src/more.test.ts`, `${NEXT}/src/more.test.ts`, cases("more"))(root);
        }, bare(NEXT));
        expect(r.ok, r.text).toBe(false);
        // Either could be the new one, so neither is taken, and the message names them.
        expect(r.grown).toEqual([LEFT, `${second} (the package left the run)`]);
        expect(r.text).toContain(`cannot tell which of ${OLD}, ${second} is ${NEXT} now`);
        expect(r.text).not.toContain("renamed with its entry");
      });

      it("fails a package that is dropped, and a file added to another one, beside a true rename", async () => {
        await load();
        const [MORE, added] = ["packages/more", "packages/more/src/a.test.ts"];
        const start2 = () => demo(bare(OLD, MORE), { [`${MORE}/package.json`]: PKG, [added]: cases("added") });
        const dropped = after("packages", start2(), folder(), bare(NEXT));
        expect(dropped.ok, dropped.text).toBe(false);
        expect(dropped.grown).toEqual([`${MORE} (the package left the run)`]);
        expect(dropped.text).toContain(`renamed with its entry: ${OLD} -> ${NEXT}`);
        const grew = after("packages", start2(), folder(), edited(bare(NEXT, MORE), (d) => { d.packages[MORE][added] = ISSUE; }));
        expect(grew.ok, grew.text).toBe(false);
        expect(grew.grown).toEqual([added]);
      });

      it("compares with the base of a pull request, not with the last commit", async () => {
        await load();
        const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
        for (const [list, ok] of [[listOf(NEXT), true], [edited(listOf(NEXT), (d) => { d.fullySkipped = []; }), false]]) {
          const root = demo();
          git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
          const r = after("packages", root, (at) => {
            folder()(at);
            git(at, "add", "-A");
            git(at, "commit", "-q", "-m", "first");
          }, list, env);
          expect(r.ok, r.text).toBe(ok);
        }
      });
    });

    describe("a script", () => {
      const [OLD, NEXT] = ["test:demo", "test:fresh"];
      const [ONE, TWO] = LISTS["root-integration"].files;
      const COMMAND = "vitest run --config vitest/integration/1.config.ts";
      const LEFT = `${OLD} (the tier left the run)`;
      const scripts = (map) => JSON.stringify({ scripts: map });
      const STAYS = { "test:stays": "vitest run --config vitest/integration/2.config.ts" };
      const listOf = (name, rows = { [ONE]: ISSUE, [TWO]: ISSUE }) => ({ note: "t", scripts: { [name]: rows, "test:stays": {} } });
      const demo = (list = listOf(OLD), more = {}) => base("root-integration", { "package.json": scripts({ [OLD]: COMMAND, ...STAYS, ...more }) }, list);
      const rename = (map = { [NEXT]: COMMAND }) => (root) => write(root, "package.json", scripts({ ...STAYS, ...map }));

      it("passes with its entries carried over, also beside the rename of a listed file", async () => {
        await load();
        for (const rows of [undefined, {}]) {
          const r = after("root-integration", demo(listOf(OLD, rows)), rename(), listOf(NEXT, rows));
          expect(r.ok, r.text).toBe(true);
          expect(r.text).toContain(`renamed with its entry: ${OLD} -> ${NEXT}\n`);
        }
        const to = LISTS["root-integration"].to;
        const both = after("root-integration", demo(), (root) => {
          rename()(root);
          move(ONE, to, cases("first"))(root);
        }, listOf(NEXT, { [to]: ISSUE, [TWO]: ISSUE }));
        expect(both.ok, both.text).toBe(true);
      });

      it("fails when an entry is dropped, changed or added with the rename", async () => {
        await load();
        const third = "src/three.integration.test.ts";
        for (const rows of [{ [ONE]: ISSUE }, {}, { [ONE]: ISSUE, [TWO]: "cinatra#1" }, { [ONE]: ISSUE, [TWO]: ISSUE, [third]: ISSUE }]) {
          const r = after("root-integration", demo(), (root) => {
            rename()(root);
            write(root, third, cases("third"));
          }, listOf(NEXT, rows));
          expect(r.ok, r.text).toBe(false);
          expect(r.grown).toEqual([LEFT]);
          expect(r.text).toContain("a renamed script passes only when");
        }
      });

      it("prints no rename of a file in a script that fails", async () => {
        await load();
        const to = LISTS["root-integration"].to;
        const r = after("root-integration", demo(), (root) => {
          rename()(root);
          move(ONE, to, cases("first"))(root);
        }, listOf(NEXT, { [to]: ISSUE }));
        expect(r.ok, r.text).toBe(false);
        expect(r.grown).toEqual([LEFT]);
        expect(r.text).not.toContain("renamed with its entry");
      });

      it("fails another command, an old script that stays, and a new name the base has", async () => {
        await load();
        const changes = [
          [{ [NEXT]: `${COMMAND} --no-coverage` }, {}],
          [{ [OLD]: COMMAND, [NEXT]: COMMAND }, {}],
          [{ [NEXT]: COMMAND }, { [NEXT]: COMMAND }],
        ];
        for (const [map, more] of changes) {
          const r = after("root-integration", demo(undefined, more), rename(map), listOf(NEXT));
          expect(r.ok, JSON.stringify(map)).toBe(false);
          expect(r.grown).toEqual([LEFT]);
        }
      });

      it("fails a script that is dropped, alone and beside a true rename", async () => {
        await load();
        const alone = after("root-integration", demo(), rename({}), { note: "t", scripts: { "test:stays": {} } });
        expect(alone.ok, alone.text).toBe(false);
        expect(alone.grown).toEqual([LEFT]);
        const beside = after("root-integration", demo(), (root) => write(root, "package.json", scripts({ [NEXT]: COMMAND })), { note: "t", scripts: { [NEXT]: { [ONE]: ISSUE, [TWO]: ISSUE } } });
        expect(beside.ok, beside.text).toBe(false);
        expect(beside.grown).toEqual(["test:stays (the tier left the run)"]);
        // Two scripts with one command do not become one.
        const twin = { note: "t", scripts: { [OLD]: {}, "test:twin": {}, "test:stays": {} } };
        const merged = after("root-integration", demo(twin, { "test:twin": COMMAND }), rename(), { note: "t", scripts: { [NEXT]: {}, "test:stays": {} } });
        expect(merged.ok, merged.text).toBe(false);
        expect(merged.grown).toEqual([LEFT, "test:twin (the tier left the run)"]);
        expect(merged.text).toContain(`cannot tell which of ${OLD}, test:twin is ${NEXT} now`);
        expect(merged.text).not.toContain("renamed with its entry");
      });

      it("tells two scripts with one command apart by their entries, in every order", async () => {
        await load();
        const [TWIN, OTHER] = ["test:twin", "test:other"];
        const lists = (rows) => ({ note: "t", scripts: Object.fromEntries([...rows, ["test:stays", {}]]) });
        const both = rename({ [NEXT]: COMMAND, [OTHER]: COMMAND });
        const [first, second] = [{ [ONE]: ISSUE }, { [TWO]: ISSUE }];
        const olds = [[OLD, first], [TWIN, second]];
        const news = [[NEXT, first], [OTHER, second]];
        for (const before of [olds, [...olds].reverse()]) {
          for (const now of [news, [...news].reverse()]) {
            const r = after("root-integration", demo(lists(before), { [TWIN]: COMMAND }), both, lists(now));
            expect(r.ok, r.text).toBe(true);
            for (const line of [`${OLD} -> ${NEXT}`, `${TWIN} -> ${OTHER}`]) expect(r.text).toContain(`renamed with its entry: ${line}`);
          }
        }
        // With the same entries either new name is right for either old one.
        const alike = after("root-integration", demo(lists([[OLD, {}], [TWIN, {}]]), { [TWIN]: COMMAND }), both, lists([[OTHER, {}], [NEXT, {}]]));
        expect(alike.ok, alike.text).toBe(true);
        // Two that compete for one new name leave the clear rename of a third one alone.
        const third = "vitest run --config vitest/integration/3.config.ts";
        const beside = after("root-integration", demo(lists([[OLD, {}], [TWIN, {}], ["test:third", second]]), { [TWIN]: COMMAND, "test:third": third }),
          rename({ [NEXT]: COMMAND, "test:clear": third }), lists([[NEXT, {}], ["test:clear", second]]));
        expect(beside.ok, beside.text).toBe(false);
        expect(beside.grown).toEqual([LEFT, `${TWIN} (the tier left the run)`]);
        expect(beside.text).toContain("renamed with its entry: test:third -> test:clear");
        expect(beside.text).toContain(`cannot tell which of ${OLD}, ${TWIN} is ${NEXT} now`);
        // One new name whose entries are those of one old script: only the other one left.
        const one = after("root-integration", demo(lists(olds), { [TWIN]: COMMAND }), rename(), lists([[NEXT, second]]));
        expect(one.ok, one.text).toBe(false);
        expect(one.grown).toEqual([LEFT]);
        expect(one.text).toContain(`renamed with its entry: ${TWIN} -> ${NEXT}`);
        expect(one.text).not.toContain("cannot tell which");
      });

      it("fails when the scripts of the base cannot be read", async () => {
        await load();
        const root = demo();
        const r = after("root-integration", root, (at) => {
          rename()(at);
          dropContentAtBase(at, "package.json", "HEAD");
        }, listOf(NEXT));
        expect(r.ok, r.text).toBe(false);
        expect(r.text).toContain("package.json cannot be read on the base");
      });
    });

    // A value is no name: it is compared as it stands, also when it equals the old file name.
    it.each([
      ["env", (d, v) => { d.env[Object.keys(d.tests)[0]].A = v; }],
      ["fullTree", (d, v) => { d.fullTree[Object.keys(d.tests)[0]].step = v; }],
    ])("compares a value in `%s` that equals the old file name as it stands", async (_, put) => {
      await load();
      const files = "root-integration-files";
      const [a, b] = LISTS[files].files;
      const to = LISTS[files].to;
      const root = () => base(files, {}, edited(rfDocOf([a, b]), (d) => put(d, a)));
      const kept = after(files, root(), move(a, to, cases("first")), edited(rfDocOf([to, b]), (d) => put(d, a)));
      expect(kept.ok, kept.text).toBe(true);
      const changed = after(files, root(), move(a, to, cases("first")), edited(rfDocOf([to, b]), (d) => put(d, to)));
      expect(changed.ok, changed.text).toBe(false);
      expect(changed.grown).toEqual([`${a} (the file left the run)`]);
    });

    it("compares the name of a test that equals the old file name as it stands", async () => {
      await load();
      const { files: [one], to } = LISTS.root;
      const list = (file, test) => ({ note: "t", files: {}, returnsEarlyHere: { [file]: { [test]: ISSUE } } });
      const kept = after("root", base("root", {}, list(one, one)), move(one, to, cases("first")), list(to, one));
      expect(kept.ok, kept.text).toBe(true);
      const changed = after("root", base("root", {}, list(one, one)), move(one, to, cases("first")), list(to, to));
      expect(changed.ok, changed.text).toBe(false);
      expect(changed.grown).toEqual([`${to} > ${JSON.stringify(to)}`]);
    });
  });

  // The test of record: this file runs in the root suite, also on a pull request, where the
  // lists are compared with its base before the merge queue runs the jobs that use them.
  it("every committed list holds against the base of this run", async () => {
    await load();
    for (const suite of Object.keys(SUITES)) {
      const r = runCheck({ root: REPO_ROOT, env: process.env, suite });
      expect(r.ok, r.lines.join("\n")).toBe(true);
    }
  });
});
