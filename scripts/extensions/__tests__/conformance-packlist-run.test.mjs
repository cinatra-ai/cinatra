// The packlist reading of the shared manifest rules (cinatra#6387): the child
// process that lists what a package ships gets only the variables the rules
// name, ends at a time limit, is not configured by a package-manager
// configuration file in the package folder, and is not started for a rule
// whose finding the caller drops. The package manager is a made-up script on
// PATH inside each test's temp folder, so no real package manager is needed;
// one case also runs the real one when it is installed.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { EXTENSION_KINDS } from "../../../packages/extensions/src/canonical-types";
import { runConformanceGate } from "../conformance-gate.mjs";
import { PRIVATE_ORG_REPO_SLUGS, checkDeclaredLogo, checkManifest, loadLiveRules, resolvePacklist } from "../lib/conformance-rules.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ORIGINAL_PATH = process.env.PATH;
const temps = [];

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.CINATRA_PACKLIST_TEST_MARKER;
});
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** A made-up package folder holding `files` (path -> text). */
function pkgFolder(files) {
  const dir = tempDir("packlist-pkg-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// The made-up `npm`: a fixed text. It reads what to print and how long to wait
// from `fake-npm.json` beside it (the run's environment carries no value of the
// test) and appends what it received to `runs.jsonl` beside it.
const FAKE_NPM = [
  "#!/usr/bin/env node",
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const config = JSON.parse(fs.readFileSync(path.join(__dirname, "fake-npm.json"), "utf8"));',
  'fs.appendFileSync(path.join(__dirname, "runs.jsonl"), JSON.stringify({ env: process.env, args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");',
  "setTimeout(() => process.stdout.write(config.report), config.sleepMs);",
  "",
].join("\n");

/**
 * Put a made-up `npm` first on PATH. Each run appends what it received (its
 * environment, its arguments, its folder) to the returned record file, then
 * waits `sleepMs` and prints a dry-run report that lists `ships`.
 */
function fakeNpm({ ships = [], sleepMs = 0, output } = {}) {
  const bin = tempDir("packlist-bin-");
  const record = join(bin, "runs.jsonl");
  const report = output ?? JSON.stringify([{ files: ships.map((path) => ({ path })) }]);
  writeFileSync(join(bin, "fake-npm.json"), JSON.stringify({ report, sleepMs }));
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  process.env.PATH = `${bin}${delimiter}${ORIGINAL_PATH}`;
  return { runs: () => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

const NAMED_VARIABLES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "npm_config_cache",
  "npm_config_userconfig",
  "npm_config_globalconfig",
  "npm_config_update_notifier",
  "npm_config_audit",
  "npm_config_fund",
  "npm_config_offline",
];

describe("the packlist run's environment (cinatra#6387)", () => {
  it("receives only the named variables; a variable of the calling process does not arrive", () => {
    process.env.CINATRA_PACKLIST_TEST_MARKER = "from-the-calling-process";
    const npm = fakeNpm({ ships: ["package.json", "index.js"] });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }), "index.js": "" });

    expect(resolvePacklist(dir)).toEqual({ files: ["package.json", "index.js"], error: null });

    const [run] = npm.runs();
    expect(run.env.CINATRA_PACKLIST_TEST_MARKER).toBeUndefined();
    // Node itself may add nothing but these; every key is a named one.
    const unnamed = Object.keys(run.env).filter((k) => !NAMED_VARIABLES.includes(k));
    expect(unnamed).toEqual([]);
    expect(run.env.HOME).not.toBe(process.env.HOME);
    expect(run.env.TMPDIR).toBe(run.env.HOME);
    expect(run.env.npm_config_update_notifier).toBe("false");
    expect(run.env.npm_config_offline).toBe("true");
    // User and global configuration: two files inside the throwaway home, which do not exist.
    expect(dirname(run.env.npm_config_userconfig)).toBe(run.env.HOME);
    expect(dirname(run.env.npm_config_globalconfig)).toBe(run.env.HOME);
    expect(run.env.npm_config_userconfig).not.toBe(run.env.npm_config_globalconfig);
    // The throwaway home is removed after the run.
    expect(existsSync(run.env.HOME)).toBe(false);
  });
});

describe("the packlist run's time limit (cinatra#6387)", () => {
  it(
    "a run past the limit ends, and the logo rule falls back to the files list",
    () => {
      fakeNpm({ ships: ["package.json"], sleepMs: 6_000 });
      const pkg = { name: "made-up", version: "1.0.0", files: ["assets"], cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
      const dir = pkgFolder({ "package.json": JSON.stringify(pkg), "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>' });

      const started = Date.now();
      const result = resolvePacklist(dir, { timeoutMs: 300 });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(result.files).toBeNull();

      // The made-up run would have listed only package.json (the logo not
      // shipped); the fallback reads the files list, which ships it.
      const packlist = () => result;
      expect(checkDeclaredLogo(dir, pkg, { packlist })).toEqual([]);
      const outside = { ...pkg, files: ["src"] };
      expect(checkDeclaredLogo(dir, outside, { packlist }).map((f) => [f.rule, /was unavailable/.test(f.detail)])).toEqual([["manifest.logo-out-of-scope", true]]);
    },
    30_000,
  );

  it("output that does not parse is a failure like any other", () => {
    fakeNpm({ output: "not a report" });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }) });
    expect(resolvePacklist(dir).files).toBeNull();
  });
});

describe("a run that ends well and gives no list of files", () => {
  it.each([
    ["an empty report", "[]"],
    ["a report without a list", "[{}]"],
    ["a report that is no list", "{}"],
    ["an empty list", '[{"files":[]}]'],
    ["a list that is none", '[{"files":"package.json"}]'],
    ["a file without a path", '[{"files":[{"path":"package.json"},{}]}]'],
    ["a file with an empty path", '[{"files":[{"path":"package.json"},{"path":""}]}]'],
  ])("%s fails the package", (_, output) => {
    fakeNpm({ output });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }) });
    const { files, error } = resolvePacklist(dir);
    expect(files).toBeNull();
    expect(error).toMatch(/no valid list of files/);
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(blocking.map((f) => f.rule)).toContain("packlist.pack-dry-run-failed");
  });
});

describe("the published files that the name rules read", () => {
  const UNREADABLE = "hygiene.published-file-unreadable";
  const run = (ships, prepare = () => {}) => {
    const npm = fakeNpm({ ships: ["package.json", ...ships] });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", files: ["NOTICE", "LEGAL"] }), LEGAL: `${PRIVATE_ORG_REPO_SLUGS[0]}\n` });
    prepare(dir);
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    return { npm, found: blocking.filter((f) => f.rule.startsWith("hygiene.")).map(({ rule, file }) => ({ rule, file })) };
  };
  const inLegal = { rule: "hygiene.private-repo-reference", file: "LEGAL" };

  it("a listed file that is gone fails the package, and the others are read", () => {
    expect(run(["NOTICE", "LEGAL"]).found).toEqual([{ rule: UNREADABLE, file: "NOTICE" }, inLegal]);
  });

  it.skipIf(process.getuid?.() === 0)("a listed file that cannot be read fails the package", () => {
    const { found } = run(["NOTICE", "LEGAL"], (dir) => {
      writeFileSync(join(dir, "NOTICE"), "text");
      chmodSync(join(dir, "NOTICE"), 0o000);
    });
    expect(found).toEqual([{ rule: UNREADABLE, file: "NOTICE" }, inLegal]);
  });

  it("a link in the list is not read and no failure", () => {
    expect(run(["NOTICE"], (dir) => symlinkSync("gone", join(dir, "NOTICE"))).found).toEqual([]);
  });

  it("asks the package manager once in a run", () => {
    expect(run(["LEGAL"]).npm.runs()).toHaveLength(1);
  });

  // red-first-pin: once in a run for an agent with a logo
  it("asks the package manager once in a run for an agent with a logo", () => {
    const files = { ...OF_EACH_KIND.agent, "assets/logo.svg": LOGO };
    const npm = fakeNpm({ ships: ["package.json", ...Object.keys(files)] });
    runConformanceGate({ packageDir: packageOfKind("agent", files), sdkRoot: REPO_ROOT });
    expect(npm.runs()).toHaveLength(1);
  });
});

const README = "# Made up\n\nThis package stores a short report.\n\n## Capabilities\n\n- Store a report.\n";
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"></svg>';
/** The files, beside package.json, of a package of each kind whose content some rule reads. */
const OF_EACH_KIND = {
  connector: {
    "README.md": README,
    "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
    "src/index.ts": 'export * from "./register";\n',
    "src/register.ts": "export function register(ctx) { ctx.logger; }\n",
  },
  agent: {
    "README.md": README,
    "cinatra/oas.json": '{ "component_type": "Flow" }',
    "cinatra/config.json": "{}",
    "src/index.ts": "export const made = 1;\n",
  },
  artifact: { "README.md": README, "src/index.ts": "export const made = 1;\n", "assets/logo.svg": LOGO },
  workflow: { "README.md": README, "src/index.ts": "export const made = 1;\n" },
  skill: { "README.md": README, "skills/made-up/SKILL.md": "---\nname: made-up\ndescription: Writes a report.\n---\n\n# Made up\n" },
};
/** A package of `kind` with `files`; it declares its logo when it has one. */
const packageOfKind = (kind, files) =>
  pkgFolder({
    "package.json": JSON.stringify({
      name: `@example-org/made-up-${kind}`, version: "1.0.0", license: "MIT", files: ["src", "cinatra", "skills", "assets"],
      cinatra: { apiVersion: "cinatra.ai/v1", kind, ...(kind === "connector" ? { serverEntry: "./src/index" } : {}), ...("assets/logo.svg" in files ? { logo: "./assets/logo.svg" } : {}) },
    }),
    ...files,
  });

it("the packages of these tests are of every kind", () => {
  expect(Object.keys(OF_EACH_KIND).sort()).toEqual([...EXTENSION_KINDS].sort());
});

describe.skipIf(process.getuid?.() === 0)("a file that cannot be read, for every rule that reads its content", () => {
  const UNREADABLE = "hygiene.published-file-unreadable";
  const FILES = Object.entries(OF_EACH_KIND).flatMap(([kind, files]) => Object.keys(files).map((rel) => [kind, rel]));
  /** What the check refuses and what it hints at, for the package as it is and with `rel` unreadable. */
  const bothRuns = (kind, rel, npm) => {
    const found = (prepare) => {
      fakeNpm(npm);
      const dir = packageOfKind(kind, OF_EACH_KIND[kind]);
      prepare(dir);
      const { infra, blocking, advisory } = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
      expect(infra).toBe(false);
      return [...blocking, ...advisory].map((f) => [f.rule, f.file, f.severity ?? "refused"]);
    };
    return { before: found(() => {}), after: found((dir) => chmodSync(join(dir, rel), 0o000)) };
  };
  const sorted = (found) => found.map(String).sort();

  it.each(FILES)("%s: a listed %s is the one new finding, and the other rules still run", (kind, rel) => {
    const { before, after } = bothRuns(kind, rel, { ships: ["package.json", ...Object.keys(OF_EACH_KIND[kind])] });
    expect(sorted(after)).toEqual(sorted([...before.filter(([, file]) => file !== rel), [UNREADABLE, rel, "refused"]]));
  });

  it.each(FILES)("%s: without npm's list %s is reported beside the missing list", (kind, rel) => {
    const { before, after } = bothRuns(kind, rel, { output: "no report" });
    expect(before.map(([rule]) => rule)).toContain("packlist.pack-dry-run-failed");
    expect(sorted(after)).toEqual(sorted([...before.filter(([, file]) => file !== rel), [UNREADABLE, rel, "refused"]]));
  });

  it("a package.json that cannot be read ends the check, never a pass", () => {
    fakeNpm({ ships: ["package.json", ...Object.keys(OF_EACH_KIND.artifact)] });
    const dir = packageOfKind("artifact", OF_EACH_KIND.artifact);
    chmodSync(join(dir, "package.json"), 0o000);
    expect(runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT })).toEqual({ infra: true, message: `unreadable/missing package.json under ${dir}` });
  });

  it("an unpublished file that a rule cannot read ends the check with its name, never a pass", () => {
    fakeNpm({ ships: ["package.json", ...Object.keys(OF_EACH_KIND.artifact)] });
    const dir = packageOfKind("artifact", { ...OF_EACH_KIND.artifact, "src/draft.ts": "" });
    chmodSync(join(dir, "src/draft.ts"), 0o000);
    expect(runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT })).toEqual({ infra: true, message: "the check cannot read src/draft.ts (EACCES); it fails closed" });
  });
});

describe("a package-manager configuration file in the package folder (cinatra#6387)", () => {
  it("does not change the run: same arguments and environment, global mode, the file left in place", () => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const plain = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }) });
    const withRc = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }), ".npmrc": "workspaces=true\n" });

    expect(resolvePacklist(plain).files).toEqual(["package.json"]);
    expect(resolvePacklist(withRc).files).toEqual(["package.json"]);

    const [a, b] = npm.runs();
    // npm reads no project configuration in global mode.
    expect(a.args).toEqual(["pack", "--dry-run", "--json", "--ignore-scripts", "--location=global"]);
    expect(b.args).toEqual(a.args);
    const shape = (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.split(env.HOME).join("<home>")]));
    expect(shape(b.env)).toEqual(shape(a.env));
    expect(b.cwd).not.toBe(a.cwd);
    expect(readFileSync(join(withRc, ".npmrc"), "utf8")).toBe("workspaces=true\n");
  });

  let realNpm = true;
  try {
    execFileSync("npm", ["--version"], { stdio: "ignore", timeout: 20_000 });
  } catch {
    realNpm = false;
  }
  it.skipIf(!realNpm)(
    "with the real package manager, a configuration file that would break the run is not read",
    () => {
      process.env.PATH = ORIGINAL_PATH;
      const dir = pkgFolder({
        "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", files: ["index.js"] }),
        "index.js": "",
        ".npmrc": "workspaces=true\n",
      });
      expect(resolvePacklist(dir).files?.sort()).toEqual(["index.js", "package.json"]);
    },
    60_000,
  );
});

describe("a package whose tree the dry run would load from outside its folder (cinatra#6387)", () => {
  const cases = {
    workspaces: { workspaces: ["../../**"] },
    bundleDependencies: { bundleDependencies: ["dep"], dependencies: { dep: "1.0.0" } },
    bundledDependencies: { bundledDependencies: true },
    "a files entry with ..": { files: ["lib", "../outside"] },
    "a files entry with a drive letter": { files: ["C:/outside"] },
    "a main path with ..": { main: "../outside/index.js" },
    "a bin path with ..": { bin: { tool: "../outside/tool.js" } },
  };
  for (const [name, fields] of Object.entries(cases)) {
    it(`${name}: the run is not started and the logo rule falls back to the files list`, () => {
      const npm = fakeNpm({ ships: ["package.json"] });
      const pkg = { name: "made-up", version: "1.0.0", files: ["assets"], ...fields, cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
      const dir = pkgFolder({ "package.json": JSON.stringify(pkg), "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>' });
      const result = resolvePacklist(dir);
      expect(result.files).toBeNull();
      expect(result.error).toMatch(/not started/);
      expect(npm.runs()).toEqual([]);
      const inScope = Array.isArray(pkg.files) && pkg.files.includes("assets");
      expect(checkDeclaredLogo(dir, pkg).map((f) => f.rule)).toEqual(inScope ? [] : ["manifest.logo-out-of-scope"]);
    });
  }

  it("a plain package with ordinary paths is run", () => {
    const npm = fakeNpm({ ships: ["package.json", "lib/index.js"] });
    // A leading "/" is npm's package root, not a path outside the folder.
    const pkg = { name: "made-up", version: "1.0.0", files: ["/lib", "./bin"], main: "./lib/index.js", bin: "/bin/tool.js" };
    const dir = pkgFolder({ "package.json": JSON.stringify(pkg), "lib/index.js": "" });
    expect(resolvePacklist(dir).files).toEqual(["package.json", "lib/index.js"]);
    expect(npm.runs()).toHaveLength(1);
  });
});

describe("the packlist is kept for one run only", () => {
  it("a later call reads the folder again", () => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const dir = pkgFolder({ "package.json": "{}" });
    resolvePacklist(dir);
    resolvePacklist(dir);
    expect(npm.runs()).toHaveLength(2);
  });
});

describe("checkManifest's unusedRules option (cinatra#6387)", () => {
  const rules = loadLiveRules(REPO_ROOT);
  const notAtInstall = new Set(["manifest.logo-out-of-scope", "manifest.agent-oas-unpublished", "manifest.agent-assistant-config-unpublished"]);

  const fixtures = {
    "a logo that ships": {
      pkg: { name: "made-up", version: "1.0.0", files: ["assets"], cinatra: { sdkAbiRange: "^2", kind: "skill", logo: "./assets/logo.svg" } },
      files: { "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
      ships: ["package.json", "assets/logo.svg"],
    },
    "a logo that does not ship": {
      pkg: { name: "made-up", version: "1.0.0", files: ["src"], cinatra: { sdkAbiRange: "^2", kind: "skill", logo: "./assets/logo.svg" } },
      files: { "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "src/index.js": "" },
      ships: ["package.json", "src/index.js"],
    },
    "an agent": {
      pkg: { name: "made-up", version: "1.0.0", files: ["cinatra"], cinatra: { sdkAbiRange: "^2", kind: "agent" } },
      files: { "cinatra/oas.json": "{}\n" },
      ships: ["package.json", "cinatra/oas.json"],
    },
    "a package with a files list": {
      pkg: { name: "made-up", version: "1.0.0", files: ["src"], cinatra: { sdkAbiRange: "^2", kind: "skill" } },
      files: { "src/index.js": "" },
      ships: ["package.json", "src/index.js"],
    },
    "a package without a files list": {
      pkg: { name: "made-up", version: "1.0.0", cinatra: { sdkAbiRange: "^2", kind: "skill" } },
      files: { "index.js": "" },
      ships: ["package.json", "index.js"],
    },
  };

  for (const [name, { pkg, files, ships }] of Object.entries(fixtures)) {
    it(`${name}: the same findings as without the option, less the unused rules`, () => {
      fakeNpm({ ships });
      const tree = { "package.json": JSON.stringify(pkg), ...files };
      const without = checkManifest(pkgFolder(tree), pkg, rules);
      const withOption = checkManifest(pkgFolder(tree), pkg, rules, { unusedRules: notAtInstall });
      expect(withOption).toEqual(without.filter((f) => !notAtInstall.has(f.rule)));
      expect(without.map((f) => f.rule)).toEqual(name === "a logo that does not ship" ? ["manifest.logo-out-of-scope"] : []);
    });
  }

  it("does not start the dry run for the logo when its rule is unused; an agent keeps it", () => {
    const npm = fakeNpm({ ships: ["package.json", "assets/logo.svg"] });
    const logo = fixtures["a logo that ships"];
    checkManifest(pkgFolder({ "package.json": JSON.stringify(logo.pkg), ...logo.files }), logo.pkg, rules, { unusedRules: notAtInstall });
    expect(npm.runs()).toEqual([]);

    const agent = fixtures["an agent"];
    checkManifest(pkgFolder({ "package.json": JSON.stringify(agent.pkg), ...agent.files }), agent.pkg, rules, { unusedRules: notAtInstall });
    expect(npm.runs()).toHaveLength(1);
  });
});
