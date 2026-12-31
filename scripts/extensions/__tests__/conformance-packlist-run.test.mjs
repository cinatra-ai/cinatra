// The packlist reading of the shared manifest rules (cinatra#6387): the child
// process that lists what a package ships gets only the variables the rules
// name, ends at a time limit, is not configured by a package-manager
// configuration file in the package folder, and is not started for a rule
// whose finding the caller drops. The package manager is a made-up script on
// PATH inside each test's temp folder, so no real package manager is needed;
// a few cases also run the real one when it is installed.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { PRIVATE_ORG_REPO_SLUGS, checkDeclaredLogo, checkManifest, loadLiveRules, resolvePacklist } from "../lib/conformance-rules.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ORIGINAL_PATH = process.env.PATH;
const temps = [];

/** The version of the real npm, asked for in a folder of no package; null when there is none. */
const NPM_VERSION = (() => {
  try {
    return execFileSync("npm", ["--version", "--location=global"], { cwd: tmpdir(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).trim();
  } catch {
    return null;
  }
})();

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

/** What the read answers for a package that declares `prepare`: the list with npm 11 or newer, else the refusal of the version. */
const listWithPrepare = (files) =>
  Number.parseInt(NPM_VERSION, 10) >= 11 ? { files, error: null } : { files: null, error: `the list of this package needs npm 11 or newer, not ${NPM_VERSION}` };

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
  'const home = process.argv.find((a) => a.startsWith("--pack-destination="))?.slice("--pack-destination=".length);',
  'if (process.argv[2] === "--version") return void console.log(config.version);',
  "setTimeout(() => {",
  "  for (const [name, text] of Object.entries(config.archives ?? {})) fs.writeFileSync(path.join(home, name), text);",
  "  if (config.archives) return;",
  '  const stage = path.join(home, "stage");',
  "  for (const rel of config.ships) {",
  '    const to = path.join(stage, "package", rel);',
  "    fs.mkdirSync(path.dirname(to), { recursive: true });",
  '    fs.writeFileSync(to, fs.existsSync(rel) ? fs.readFileSync(rel) : "");',
  "  }",
  '  require("node:child_process").execFileSync("tar", ["-czf", path.join(home, "made-up-1.0.0.tgz"), "-C", stage, "package"]);',
  "}, config.sleepMs);",
  "",
].join("\n");

/**
 * Put a made-up `npm` first on PATH. Each run appends what it received (its
 * environment, its arguments, its folder) to the returned record file, then
 * waits `sleepMs` and writes an archive that holds `ships`, or the files `archives` (name -> text) in its place.
 */
function fakeNpm({ ships = [], sleepMs = 0, archives, version = "11.0.0" } = {}) {
  const bin = tempDir("packlist-bin-");
  const record = join(bin, "runs.jsonl");
  writeFileSync(join(bin, "fake-npm.json"), JSON.stringify({ ships, archives, sleepMs, version }));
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
  "COREPACK_ENABLE_PROJECT_SPEC",
];

describe("the packlist run's environment (cinatra#6387)", () => {
  it("receives only the named variables; a variable of the calling process does not arrive", () => {
    process.env.CINATRA_PACKLIST_TEST_MARKER = "from-the-calling-process";
    const npm = fakeNpm({ ships: ["package.json", "index.js"] });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }), "index.js": "" });

    expect(resolvePacklist(dir)).toEqual({ files: ["index.js", "package.json"], error: null });

    const [run] = npm.runs();
    expect(run.env.CINATRA_PACKLIST_TEST_MARKER).toBeUndefined();
    // Node itself may add nothing but these; every key is a named one.
    const unnamed = Object.keys(run.env).filter((k) => !NAMED_VARIABLES.includes(k));
    expect(unnamed).toEqual([]);
    expect(run.env.HOME).not.toBe(process.env.HOME);
    expect(run.env.TMPDIR).toBe(run.env.HOME);
    expect(run.env.npm_config_update_notifier).toBe("false");
    expect(run.env.npm_config_offline).toBe("true");
    expect(run.env.COREPACK_ENABLE_PROJECT_SPEC).toBe("0");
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
      expect(result).toEqual({ files: null, error: expect.stringContaining("ETIMEDOUT") });

      // The made-up run would have listed only package.json (the logo not
      // shipped); the fallback reads the files list, which ships it.
      expect(checkDeclaredLogo(dir, pkg, { packed: result })).toEqual([]);
      const outside = { ...pkg, files: ["src"] };
      expect(checkDeclaredLogo(dir, outside, { packed: result }).map((f) => [f.rule, /was unavailable/.test(f.detail)])).toEqual([["manifest.logo-out-of-scope", true]]);
    },
    30_000,
  );

});

describe("a run that ends well and gives no list of files (cinatra#7012)", () => {
  it.each([
    ["no archive", { archives: {} }, /wrote 0 archives/],
    ["two archives", { archives: { "a-1.0.0.tgz": "", "b-1.0.0.tgz": "" } }, /wrote 2 archives/],
    ["an archive that is none", { archives: { "made-up-1.0.0.tgz": "text" } }, /^Command failed: tar /],
    ["an archive without package.json", { ships: ["README.md"] }, /no package\.json/],
  ])("%s fails the package", (_, npm, message) => {
    fakeNpm(npm);
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }) });
    const { files, error } = resolvePacklist(dir);
    expect(files).toBeNull();
    expect(error).toMatch(message);
    expect(runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT }).blocking.map((f) => f.rule)).toContain("packlist.pack-dry-run-failed");
  });
});

describe("the published files that the name rules read, by the real package manager (cinatra#7012)", () => {
  const PRIVATE = `${PRIVATE_ORG_REPO_SLUGS[0]}\n`;
  /** What the check finds in a package with these files, each published when it stands in assets/. */
  const over = (files, prepare = () => {}) => {
    process.env.PATH = ORIGINAL_PATH;
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", files: ["assets", "linked"] }), ...files });
    prepare(dir);
    const { infra, blocking } = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(infra).toBe(false);
    const of = (family) => blocking.filter((f) => f.rule.startsWith(family)).map((f) => f.file);
    const { files: listed, error } = resolvePacklist(dir);
    return { listed, error, packlist: of("packlist."), named: of("hygiene.") };
  };
  const ID = ["0d1f2a3b", "1111", "4222", "8333", "444455556666"].join("-");
  const OTHER = ID.replace("0d", "2f");

  it("a name is listed as it is, whatever it looks like", () => {
    const names = [`${ID}.png`, `notes-${ID}.md`, `npm_${"a1B2".repeat(9)}.txt`, `${ID}/a.md`, `${OTHER}/a.md`, "a b.md", "gr\u00fc\u00dfe-\u65e5\u672c.md", `${"long-".repeat(30)}name.md`, "two\nlines.md"].map((name) => `assets/${name}`);
    const { listed, packlist, named } = over(Object.fromEntries(names.map((name) => [name, PRIVATE])));
    expect(listed).toEqual([...names, "package.json"].sort());
    expect(packlist).toEqual([]);
    expect(named.sort()).toEqual([...names].sort());
  }, 60_000);

  it("a masked name does not take in what npm leaves out, and a file beside a folder of that kind is no failure", () => {
    const left = `assets/${OTHER}.md`;
    const { listed, packlist, named } = over({ [`assets/${ID}/in/a.md`]: "text", [`assets/${OTHER}/in`]: "text", [`assets/${ID}.md`]: "text", [left]: PRIVATE, "assets/.npmignore": `${OTHER}.md\n` });
    expect(listed).toEqual([`assets/${ID}.md`, `assets/${ID}/in/a.md`, `assets/${OTHER}/in`, "package.json"]);
    expect({ packlist, named }).toEqual({ packlist: [], named: [] });
  }, 60_000);

  it("a link is not published and so not read, nor is a file below a linked folder", () => {
    const links = (dir) => {
      symlinkSync("../LEGAL", join(dir, "assets/NOTICE"));
      symlinkSync("gone", join(dir, "assets/dangling.md"));
      symlinkSync("texts", join(dir, "linked"));
      symlinkSync("../texts", join(dir, `assets/${ID}`));
    };
    expect(over({ LEGAL: PRIVATE, "texts/a.md": PRIVATE, "assets/plain.md": "text" }, links)).toEqual({ listed: ["assets/plain.md", "package.json"], error: null, packlist: [], named: [] });
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)("a published file that cannot be read fails the package", () => {
    expect(over({ "assets/a.md": "text" }, (dir) => chmodSync(join(dir, "assets/a.md"), 0o000))).toMatchObject({ listed: null, error: expect.stringMatching(/EACCES[^]*assets\/a\.md/), packlist: ["package.json"] });
  }, 60_000);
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
    for (const run of [a, b]) expect(run.args).toEqual(["pack", "--ignore-scripts", "--location=global", `--pack-destination=${run.env.HOME}`]);
    const shape = (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.split(env.HOME).join("<home>")]));
    expect(shape(b.env)).toEqual(shape(a.env));
    expect(b.cwd).not.toBe(a.cwd);
    expect(readFileSync(join(withRc, ".npmrc"), "utf8")).toBe("workspaces=true\n");
  });

  it("does not change either run for a package that declares prepare", () => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", scripts: { prepare: "exit 0" } }), ".npmrc": "workspaces=true\n" });
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    const [asked, packed] = npm.runs();
    expect(asked.args).toEqual(["--version", "--location=global"]);
    expect(packed.args).toEqual(["pack", "--ignore-scripts", "--location=global", `--pack-destination=${packed.env.HOME}`]);
    expect(asked.env).toEqual(packed.env);
  });

  it.skipIf(NPM_VERSION === null)(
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
    "a name with ..": { name: "@made-up/../../../out" },
    "a version with ..": { version: "1/../../out" },
    "a version that is no text": { version: ["1/../../out"] },
    "a bin path with ..": { bin: { tool: "../outside/tool.js" } },
  };
  for (const [name, fields] of Object.entries(cases)) {
    it(`${name}: the run is not started and the logo rule falls back to the files list`, () => {
      const npm = fakeNpm({ ships: ["package.json"] });
      const pkg = { name: "made-up", version: "1.0.0", files: ["assets"], ...fields, cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
      const dir = pkgFolder({ "package.json": JSON.stringify(pkg), "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>' });
      const result = resolvePacklist(dir);
      expect(result.files).toBeNull();
      const why = name in fields ? `declares ${name}` : /^a (?:name|version) /.test(name) ? "has no plain name and version" : "names a path outside its folder";
      expect(result.error).toContain(`the dry run is not started for a package that ${why}`);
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
    expect(resolvePacklist(dir).files).toEqual(["lib/index.js", "package.json"]);
    expect(npm.runs()).toHaveLength(1);
  });
});

describe("the list lives for one run of the check (cinatra#7012)", () => {
  const PRIVATE = `${PRIVATE_ORG_REPO_SLUGS[0]}\n`;
  const files = { "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", files: ["assets"], cinatra: { kind: "skill", logo: "./assets/logo.svg" } }), "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "assets/a.md": "text" };
  const over = (dir) => {
    const { infra, blocking } = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(infra).toBe(false);
    return blocking.map((f) => [f.rule, f.file]).filter(([rule]) => /^(hygiene|packlist)\.|logo/.test(rule));
  };

  it("a second run in the same process sees a file that came, one that went and a logo that is not published any more", () => {
    process.env.PATH = ORIGINAL_PATH;
    const dir = pkgFolder(files);
    expect(over(dir)).toEqual([]);
    writeFileSync(join(dir, "assets/new.md"), PRIVATE);
    expect(over(dir)).toEqual([["hygiene.private-repo-reference", "assets/new.md"]]);
    rmSync(join(dir, "assets/new.md"));
    rmSync(join(dir, "assets/a.md"));
    expect(over(dir)).toEqual([]);
    writeFileSync(join(dir, "assets/.npmignore"), "logo.svg\n");
    expect(over(dir).map(([rule]) => rule)).toEqual(["manifest.logo-out-of-scope"]);
  }, 60_000);

  it("npm runs once for each run of the check", () => {
    const npm = fakeNpm({ ships: ["package.json", "assets/logo.svg", "assets/a.md"] });
    const dir = pkgFolder(files);
    over(dir);
    expect(npm.runs()).toHaveLength(1);
    over(dir);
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

describe("the file list read runs no package script", () => {
  const mark = (name) => `echo made > made-${name}.txt`;
  const withScripts = (...names) =>
    pkgFolder({
      "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", scripts: Object.fromEntries(names.map((name) => [name, mark(name)])) }),
      "index.js": "",
    });

  it.skipIf(NPM_VERSION === null)("with the npm of this machine", () => {
    const plain = withScripts("prepack", "postpack");
    expect(resolvePacklist(plain)).toEqual({ files: ["index.js", "package.json"], error: null });
    const all = withScripts("prepare", "prepack", "postpack");
    expect(resolvePacklist(all)).toEqual(listWithPrepare(["index.js", "package.json"]));
    for (const dir of [plain, all]) expect(readdirSync(dir).sort()).toEqual(["index.js", "package.json"]);
  });

  it.each(["10.9.8", "9.0.0", "none"])("npm %s makes no list of a package that declares prepare", (version) => {
    const npm = fakeNpm({ ships: ["package.json"], version });
    expect(resolvePacklist(withScripts("prepare"))).toEqual({ files: null, error: `the list of this package needs npm 11 or newer, not ${version}` });
    expect(npm.runs().map((run) => run.args)).toEqual([["--version", "--location=global"]]);
    // Any other package is read as before, and npm is asked for nothing else.
    expect(resolvePacklist(withScripts("prepack")).files).toEqual(["package.json"]);
    expect(npm.runs().map((run) => run.args[0])).toEqual(["--version", "pack"]);
  });

  it.each(["11.0.0", "12.1.0"])("npm %s makes it", (version) => {
    const npm = fakeNpm({ ships: ["package.json"], version });
    const dir = withScripts("prepare");
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    // Both runs start in the package folder: a version manager can choose npm by the folder.
    expect(npm.runs().map((run) => [run.args[0], run.cwd])).toEqual([["--version", realpathSync(dir)], ["pack", realpathSync(dir)]]);
  });

  it("an empty prepare is declared too", () => {
    const npm = fakeNpm({ ships: ["package.json"], version: "10.9.8" });
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0", scripts: { prepare: "" } }) });
    expect(resolvePacklist(dir)).toEqual({ files: null, error: "the list of this package needs npm 11 or newer, not 10.9.8" });
    expect(npm.runs()).toHaveLength(1);
  });
});

describe("the programs of the file list read (cinatra#8725)", () => {
  /** A package that holds a program `npm` of its own, which leaves a mark. */
  const withOwnNpm = () => {
    const own = "#!/bin/sh\necho made > made.txt\nexit 1\n";
    const dir = pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }), npm: own, "node_modules/.bin/npm": own });
    for (const rel of ["npm", "node_modules/.bin/npm"]) chmodSync(join(dir, rel), 0o755);
    return dir;
  };
  /** A link `out` in the package to a folder outside that holds the same program. */
  const linkOut = (dir) => {
    const outside = tempDir("packlist-outside-");
    writeFileSync(join(outside, "npm"), `#!/bin/sh\necho made > "${join(dir, "made.txt")}"\nexit 1\n`);
    chmodSync(join(outside, "npm"), 0o755);
    symlinkSync(outside, join(dir, "out"));
    return join(dir, "out");
  };
  const entries = [
    ["node_modules/.bin", () => "node_modules/.bin"],
    [".", () => "."],
    ["(empty)", () => ""],
    ["the package folder", (dir) => dir],
    ["a folder in the package", (dir) => join(dir, "node_modules/.bin")],
    ["a link to a folder in the package", (dir) => {
      const link = join(tempDir("packlist-link-"), "bin");
      symlinkSync(join(dir, "node_modules/.bin"), link);
      return link;
    }],
    ["a link in the package to a folder outside", (dir) => linkOut(dir)],
    ["a link to a link in the package to a folder outside", (dir) => {
      const link = join(tempDir("packlist-link-"), "bin");
      symlinkSync(linkOut(dir), link);
      return link;
    }],
    ["a link in the package, by another name of the package folder", (dir) => {
      const link = join(tempDir("packlist-link-"), "p");
      linkOut(dir);
      symlinkSync(dir, link);
      return join(link, "out");
    }],
    ["a link to a folder whose name holds the separator of PATH", () => {
      const outside = tempDir("packlist-link-");
      mkdirSync(join(outside, `a${delimiter}node_modules/.bin`), { recursive: true });
      symlinkSync(join(outside, `a${delimiter}node_modules/.bin`), join(outside, "bin"));
      return join(outside, "bin");
    }],
    // This link names the folder of the program that reads it: the caller's here, the package's in the run.
    ...(existsSync("/proc/self/cwd")
      ? [
          ["a link in the package to the current folder", (dir) => {
            symlinkSync("/proc/self/cwd", join(dir, "here"));
            return join(dir, "here");
          }],
        ]
      : []),
  ];

  it.each(entries)("do not come from the package folder when PATH begins with %s", (_, entry) => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const dir = withOwnNpm();
    process.env.PATH = `${entry(dir)}${delimiter}${process.env.PATH}`;
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
    expect(npm.runs()).toHaveLength(1);
  });

  it.each(entries)("are not started when PATH holds only %s", (_, entry) => {
    const dir = withOwnNpm();
    process.env.PATH = entry(dir);
    expect(resolvePacklist(dir)).toEqual({ files: null, error: "PATH holds no folder outside the package, so npm is not run" });
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
  });

  it.skipIf(!existsSync("/proc/self/cwd"))("come from the caller's folder when PATH names the current folder by an absolute link", () => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const dir = withOwnNpm();
    process.env.PATH = `/proc/self/cwd${delimiter}${process.env.PATH}`;
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
    expect(npm.runs()[0].env.PATH.split(delimiter)[0]).toBe(process.cwd());
  });

  // npm starts node, and tar starts gzip, so these two are looked up in PATH as well.
  it.each(["npm", "node", "tar", "gzip"])("are those of the machine: %s", (program) => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const dir = withOwnNpm();
    writeFileSync(join(dir, "program"), `#!/bin/sh\necho made > "${join(dir, "made.txt")}"\nexit 1\n`);
    chmodSync(join(dir, "program"), 0o755);
    const outside = tempDir("packlist-outside-");
    symlinkSync(join(dir, "program"), join(outside, program));
    process.env.PATH = `${outside}${delimiter}${process.env.PATH}`;
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
    expect(npm.runs()).toHaveLength(1);
  });

  it("are started by their real path", () => {
    fakeNpm({ sleepMs: 30_000 });
    const real = process.env.PATH.split(delimiter)[0];
    const links = tempDir("packlist-link-");
    symlinkSync(join(real, "npm"), join(links, "npm"));
    process.env.PATH = `${links}${delimiter}${ORIGINAL_PATH}`;
    expect(resolvePacklist(withOwnNpm(), { timeoutMs: 300 })).toEqual({ files: null, error: `spawnSync ${realpathSync(join(real, "npm"))} ETIMEDOUT` });
  });

  it("keep their own name, by which a program with many names chooses what it does", () => {
    const links = tempDir("packlist-link-");
    symlinkSync("/bin/sh", join(links, "npm"));
    process.env.PATH = `${links}${delimiter}${ORIGINAL_PATH}`;
    // The shell finds no script `pack` and begins its message with the name it was started by.
    const { files, error } = resolvePacklist(pkgFolder({ "package.json": JSON.stringify({ name: "made-up", version: "1.0.0" }) }));
    expect(files).toBeNull();
    expect(error).toMatch(/^npm: .*pack/m);
  });

  it("are looked for past a folder and a file that is no program, and are named when there is none", () => {
    const npm = fakeNpm({ ships: ["package.json"] });
    const folder = tempDir("packlist-none-");
    mkdirSync(join(folder, "npm"));
    const file = tempDir("packlist-none-");
    writeFileSync(join(file, "npm"), "");
    process.env.PATH = [folder, file, process.env.PATH].join(delimiter);
    const dir = withOwnNpm();
    expect(resolvePacklist(dir)).toEqual({ files: ["package.json"], error: null });
    expect(npm.runs()).toHaveLength(1);
    process.env.PATH = [folder, file].join(delimiter);
    expect(resolvePacklist(dir)).toEqual({ files: null, error: "PATH holds no program npm outside the package" });
  });
});
