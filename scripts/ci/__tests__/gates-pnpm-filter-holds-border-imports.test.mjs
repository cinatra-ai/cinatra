// EVERY FILE A SCRIPT OF THE gates-pnpm JOB IMPORTS IS MATCHED BY THE
// pnpm_suites FILTER (cinatra#5431, second Done-when line).
//
// What the test reads:
//   - the pnpm_suites patterns, read as gates-pnpm-filter-holds-border-helper-paths
//     reads them (the step `id: filter` of the `changes` job, parsed with `yaml`);
//   - a SUPERSET of the scripts the `gates-pnpm` job runs, taken from the text of its
//     `run:` blocks without reading them as shell: every maximal run of path characters
//     (`A-Z a-z 0-9 _ @ . / -`) that, with a leading `./` removed, is a repository file
//     with a code extension (.mjs .cjs .js .ts .mts .cts .tsx .jsx). Quotes, redirections,
//     options, `echo` and comments do not matter: a path that is only mentioned is taken
//     too. Every root package.json script whose name occurs in that text as a whole word
//     is taken as possibly run, and its body is read the same way (a visited set of names
//     ends a cycle). Word rule: no path character (`A-Z a-z 0-9 _ @ . / : -`) touches the
//     name on either side, so `>/dev/null` does not name a script `dev`; the same rule
//     finds the words `node`, `pnpm` and `npx` below. Being a superset, the set can
//     only ask for MORE filter coverage than the job needs, never less;
//   - FAILS CLOSED, naming the step: a line of a `run:` (or of a package-script body it
//     reaches) that holds the word `node`, `pnpm` or `npx` together with `$`, a backtick
//     or `<(` (a command built from a variable or a substitution); a working directory
//     (step, else job `defaults.run`, else workflow `defaults.run`) that does not
//     normalise to `.`; a shell whose first word's basename is not `bash` or `sh`;
//   - the import graph of each script, read with the TypeScript parser (no comments):
//     import and export-from declarations, `import x = require()`, `import()` and
//     `require()` with a string literal or a template without substitutions. Relative
//     and tsconfig-alias specifiers resolve through resolveSpecifier of
//     scripts/ci/design-select.mjs; `node:` and package specifiers are leaves.
//     FAILS CLOSED: an in-repo specifier that does not resolve, and a reached file
//     that is neither code nor .json;
//   - a file is matched through globToRegExp of scripts/audit/ci-pinned-tests-exist.mjs,
//     which models picomatch's `**/`, `**`, `*`, `?` and `{a,b}` (the filter action uses
//     picomatch with `dot: true`); a pattern it refuses fails the test by name.
//
// Stated limits (not proven here):
//   - the wiring from the filter step to the job: the step `id: filter`, the
//     `changes` output and the `if:` of `gates-pnpm` that reads it;
//   - steps of a `uses:` action, and the lifecycle scripts of the install step;
//   - a `cd` (or `pushd`) inside a `run:`, and a script path assembled from parts;
//   - files a script reads at run time (a ledger, a lock, a tree walk);
//   - an `import()` or `require()` of a computed specifier (one exists: a gate loads a
//     copy of a file from the base commit, outside the tree); type-only `import("x")`
//     types; package.json `imports` (`#x`) specifiers.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { globToRegExp } from "../../audit/ci-pinned-tests-exist.mjs";
import { aliasesFor, resolveSpecifier } from "../design-select.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is a root devDependency, loaded as in
// gates-pnpm-filter-holds-border-helper-paths.test.mjs.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));

const workflow = yamlModule.parse(readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8"));
const filterStep = (workflow.jobs?.changes?.steps ?? []).find((s) => s.id === "filter");
const PATTERNS = yamlModule.parse(String(filterStep?.with?.filters ?? ""))?.pnpm_suites ?? [];
const JOB = workflow.jobs?.["gates-pnpm"] ?? {};
const PACKAGE_SCRIPTS = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts ?? {};

const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

const isRepoFile = (rel) => {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

// ---------------------------------------------------------------------------
// The scripts the job may run (a superset, read from text)
// ---------------------------------------------------------------------------

const PATH_RUN = /[A-Za-z0-9_@./-]+/g;
const WORD_CHAR = /[A-Za-z0-9_@./:-]/;
const BUILT = /[$`]|<\(/;

/** Whether `word` occurs in `text` with no word character directly before or after it. */
function hasWord(text, word) {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + word.length] ?? "";
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
  }
  return false;
}

/** The repository code files a text names. */
const pathsIn = (text) =>
  [...text.matchAll(PATH_RUN)].map((m) => m[0].replace(/^\.\//, "")).filter((p) => CODE.test(p) && isRepoFile(p));

/** The lines of a text that launch something built from a variable or a substitution. */
const builtLaunches = (text) =>
  text.split("\n").filter((line) => BUILT.test(line) && ["node", "pnpm", "npx"].some((w) => hasWord(line, w)));

const isRootDir = (dir) => dir === undefined || posix.normalize(String(dir)) === ".";
const isShell = (shell) =>
  shell === undefined || ["bash", "sh"].includes(posix.basename(String(shell).trim().split(/\s+/)[0]));

/**
 * {scripts, packageScripts, unread} for the given steps: the code files their `run:` texts
 * and the package scripts named there (followed by name, each once) mention.
 */
function scriptsOf(steps, { packageScripts = PACKAGE_SCRIPTS, defaults = {} } = {}) {
  const scripts = new Set();
  const used = new Set();
  const unread = [];
  for (const step of steps) {
    if (step.run === undefined) continue;
    const name = step.name ?? step.id ?? "(unnamed step)";
    const dir = step["working-directory"] ?? defaults["working-directory"];
    if (!isRootDir(dir)) unread.push(`${name}: a working directory other than the repository root (${dir})`);
    const shell = step.shell ?? defaults.shell;
    if (!isShell(shell)) unread.push(`${name}: a run in shell ${shell}`);
    const texts = [{ where: name, text: String(step.run) }];
    while (texts.length > 0) {
      const { where, text } = texts.shift();
      for (const line of builtLaunches(text)) unread.push(`${where}: a command built from a variable: ${line.trim()}`);
      for (const path of pathsIn(text)) scripts.add(path);
      for (const [script, body] of Object.entries(packageScripts)) {
        if (used.has(script) || !hasWord(text, script)) continue;
        used.add(script);
        texts.push({ where: `${where} -> package.json "${script}"`, text: String(body) });
      }
    }
  }
  return { scripts: [...scripts].sort(), packageScripts: [...used].sort(), unread };
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const literalText = (node) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

/** {specifiers, computed} of one source text, read with the TypeScript parser. */
function specifiersOf(source, fileName) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const computed = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      specifiers.push(literalText(node.moduleSpecifier));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifiers.push(literalText(node.moduleReference.expression));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const text = literalText(node.arguments[0]);
      if (text === null) computed.push(`${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      else specifiers.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specifiers: specifiers.filter((s) => s !== null), computed };
}

const io = {
  read: (rel) => {
    try {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    } catch {
      return null;
    }
  },
  exists: (rel) => isRepoFile(rel),
};

/** Every repository file the scripts reach (scripts included), and what could not be read. */
function walkImports(scripts, files = io) {
  const aliases = aliasesFor(files);
  const reached = new Set();
  const unread = [];
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.shift();
    if (reached.has(file)) continue;
    reached.add(file);
    if (file.endsWith(".json")) continue;
    if (!CODE.test(file)) {
      unread.push(`${file}: not a code or JSON file`);
      continue;
    }
    // A computed import() or require() is a stated limit (header): not followed.
    const { specifiers } = specifiersOf(files.read(file) ?? "", file);
    for (const specifier of specifiers) {
      const target = resolveSpecifier(specifier, file, { io: files, aliases });
      // resolveSpecifier keeps a leading `./` for an import from a root-level file.
      if (target.kind === "file") queue.push(posix.normalize(target.file));
      else if (target.kind === "unresolved") unread.push(`${file}: "${specifier}" does not resolve`);
    }
  }
  return { reached: [...reached].sort(), unread };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const matches = (file, patterns) => patterns.some((p) => globToRegExp(p).test(file));
const unmatchedBy = (patterns, files) => files.filter((file) => !matches(file, patterns));

const RUN = scriptsOf(JOB.steps ?? [], { defaults: { ...workflow.defaults?.run, ...JOB.defaults?.run } });
const WALK = walkImports(RUN.scripts);

describe("every file a gates-pnpm script imports is matched by pnpm_suites (cinatra#5431)", () => {
  it("reads the filter patterns, each in the syntax the matcher models", () => {
    expect(PATTERNS.length).toBeGreaterThan(0);
    const refused = PATTERNS.filter((p) => {
      try {
        globToRegExp(p);
        return false;
      } catch {
        return true;
      }
    });
    expect(refused).toEqual([]);
  });

  it("finds the scripts the job may run, with nothing it cannot see", () => {
    expect(RUN.unread).toEqual([]);
    expect(RUN.scripts.length).toBeGreaterThan(0);
  });

  it("reads every reached file", () => {
    for (const script of RUN.scripts) expect(WALK.reached).toContain(script);
    expect(WALK.unread).toEqual([]);
  });

  it("matches every reached file, each script included", () => {
    expect(unmatchedBy(PATTERNS, WALK.reached)).toEqual([]);
  });
});

describe("the readers and the assertion can fail (cinatra#5431)", () => {
  it("names a reached file once every pattern that matches it is removed (in memory)", () => {
    for (const file of WALK.reached) {
      const without = PATTERNS.filter((p) => !globToRegExp(p).test(file));
      expect(unmatchedBy(without, WALK.reached)).toContain(file);
    }
  });

  it("matches as picomatch does for `**/`", () => {
    expect(matches("config/build-config.manifest.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a/b.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a.txt", ["config/**/*.json"])).toBe(false);
  });

  it("takes every repository code path a run names, whatever surrounds it", () => {
    const script = RUN.scripts[0];
    const read = (run, packageScripts = {}) => scriptsOf([{ name: "s", run }], { packageScripts });
    for (const run of [`node "${script}"`, `>out node ${script}`, `node ./${script} 2>&1`, `echo ${script}`]) {
      expect(read(run)).toEqual({ scripts: [script], packageScripts: [], unread: [] });
    }
    expect(read("pnpm >/dev/null gate-x", { "gate-x": `node ${script}` })).toEqual({
      scripts: [script],
      packageScripts: ["gate-x"],
      unread: [],
    });
  });

  it("takes a package script only where no path character touches its name", () => {
    const script = RUN.scripts[0];
    const packageScripts = { dev: `node ${script}`, "route-graph": `node ${script}` };
    const read = (run) => scriptsOf([{ name: "s", run }], { packageScripts });
    expect(read("git rev-parse HEAD >/dev/null 2>&1").packageScripts).toEqual([]);
    expect(read("pnpm >/dev/null route-graph").packageScripts).toEqual(["route-graph"]);
  });

  it("reports a file a root-level file imports without a leading `./`", () => {
    const sources = { "root.mjs": 'import "./x.mjs";', "x.mjs": "" };
    // A file system: `./x.mjs` and `x.mjs` are the same file.
    const at = (rel) => posix.normalize(rel);
    const files = { read: (rel) => sources[at(rel)] ?? null, exists: (rel) => Object.hasOwn(sources, at(rel)) };
    expect(walkImports(["root.mjs"], files)).toEqual({ reached: ["root.mjs", "x.mjs"], unread: [] });
  });

  it("follows package scripts through other scripts, and a cycle of names ends", () => {
    const script = RUN.scripts[0];
    const chain = { "first-x": "pnpm second-x", "second-x": "pnpm run third-x", "third-x": `node ${script}` };
    expect(scriptsOf([{ name: "s", run: "pnpm first-x" }], { packageScripts: chain }).scripts).toEqual([script]);
    const cycle = { "loop-a": "pnpm loop-b", "loop-b": "pnpm loop-a" };
    expect(scriptsOf([{ name: "s", run: "pnpm loop-a" }], { packageScripts: cycle })).toEqual({
      scripts: [],
      packageScripts: ["loop-a", "loop-b"],
      unread: [],
    });
  });

  it("fails closed on a command built from a variable, a working directory and a shell", () => {
    const run = `node ${RUN.scripts[0]}`;
    const unread = (step, defaults = {}) => scriptsOf([{ name: "s", ...step }], { packageScripts: {}, defaults }).unread;
    expect(unread({ run: 'pnpm "$X"' })).toEqual(['s: a command built from a variable: pnpm "$X"']);
    expect(unread({ run, "working-directory": "./." })).toEqual([]);
    expect(unread({ run, "working-directory": "packages/x" })).toHaveLength(1);
    expect(unread({ run }, { "working-directory": "packages/x" })).toHaveLength(1);
    expect(unread({ run, shell: "/bin/bash -e {0}" })).toEqual([]);
    expect(unread({ run, shell: "pwsh" })).toHaveLength(1);
  });

  it("follows code specifiers only: a comment is not followed, a template literal is", () => {
    const source = [
      '// import a from "./in-a-line-comment.mjs";',
      '/* require("./in-a-block-comment.mjs") */',
      'import b from "./b.mjs";',
      "export * from './c.mjs';",
      "await import(`./d.mjs`);",
      'require("./e.cjs");',
      "await import(name);",
    ].join("\n");
    const { specifiers, computed } = specifiersOf(source, "x.mjs");
    expect(specifiers).toEqual(["./b.mjs", "./c.mjs", "./d.mjs", "./e.cjs"]);
    expect(computed).toEqual(["x.mjs:7"]);
  });
});
