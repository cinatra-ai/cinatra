// EVERY FILE A BORDER CHECK IMPORTS IS MATCHED BY THE pnpm_suites FILTER OF ITS
// JOB (cinatra#5431, second Done-when line).
//
// Scope: the border checks of the job `gates-pnpm`, i.e. the steps whose `name` holds
// the word `border` (any case). The other steps of the job are not read (Next stage).
//
// What the test reads:
//   - the pnpm_suites patterns, read as gates-pnpm-filter-holds-border-helper-paths
//     reads them (the step `id: filter` of the `changes` job, parsed with `yaml`);
//   - in the `run:` text of the border steps only, a script is a repository file path
//     that stands directly after the word `node` and spaces or tabs (optionally with a
//     leading `./`, optionally in single or double quotes): one fixed pattern, no
//     tokeniser, no package scripts. A word is not touched by a path character
//     (`A-Z a-z 0-9 _ @ . / : -`) on either side. `echo node <path>` is taken too: the
//     one over-inclusion, harmless because it can only ask for MORE filter coverage;
//   - FAILS CLOSED, naming the step and the line: a word `node` in a border step that is
//     not followed by such an existing file (an option first, a variable, a missing
//     file); a line of a border step that starts a `pnpm` or `npx` command (at the start
//     of the line or after `&&`, `;`, `|`): an unread form in a border step; a working
//     directory (step, else job `defaults.run`, else workflow `defaults.run`) that does
//     not normalise to `.`; a shell whose first word's basename is not `bash` or `sh`.
//     A `$` elsewhere on a line does not matter. At least one step must carry the name
//     and the set of scripts must not be empty;
//   - comment rule: before a line is read, it is cut at the first `#` that stands at the
//     start of the line or directly after a space or tab (where the shell starts a
//     comment in unquoted text); only the kept part is read. If the kept part holds an
//     odd number of `"` or of `'` (an open quote at the cut), the line FAILS as "a # inside
//     quotes in a border step";
//   - the import graph of each script, read with the TypeScript parser (no comments):
//     import and export-from declarations, `import x = require()`, `import()` and
//     `require()` with a string literal or a template without substitutions. Relative
//     and tsconfig-alias specifiers resolve through resolveSpecifier of
//     scripts/ci/design-select.mjs; `node:` and package specifiers are leaves.
//     FAILS CLOSED: an in-repo specifier that does not resolve, and a reached file
//     that is neither code nor .json;
//   - a file is matched through globToRegExp of scripts/audit/ci-pinned-tests-exist.mjs
//     (the filter action uses picomatch with `dot: true`). Pattern rule: the test reads
//     only the forms that converter models as picomatch does (its own tests show `**` as
//     a whole segment, `*` and flat `{a,b}`): every `**` must be bounded on both sides by
//     `/` or an end of the pattern (`a/**`, `**/b`, `a/**/b`, `**`). A pattern with a `**`
//     inside a segment (`scripts/**.mjs`), a `?`, or a trailing `/`, and a pattern the
//     converter refuses (`!`, `[ ]`, `( )`, nested or single-item braces), FAILS the test by
//     name as a form this test does not model.
//
// Stated limits (not proven here):
//   - the wiring from the filter step to the job: the step `id: filter`, the
//     `changes` output and the `if:` of `gates-pnpm` that reads it;
//   - a border check run in a step whose name does not carry the word `border`;
//   - a `cd` (or `pushd`) inside a `run:`; steps of a `uses:` action;
//   - the comment rule counts quotes and does not parse them: with one kind of quote
//     nested in the other before a quoted `#` (`echo "'" ' # x'`), both counts are even
//     and the rest of that line is not read; an apostrophe inside double quotes
//     (`echo "it's" # x`) makes the count odd and fails closed;
//   - files a script reads at run time (a ledger, a lock, a tree walk);
//   - an `import()` or `require()` of a computed specifier (one exists: a gate loads a
//     copy of a file from the base commit, outside the tree); type-only `import("x")`
//     types; package.json `imports` (`#x`) specifiers.
//
// Next stage: the unit test steps of the same job (package-scoped paths, configs and
// test files that vitest discovers at run time, the run-time alias targets of the root
// vitest config); other runners in a border step (`npm`, `yarn`, `bun`, `tsx`); literal
// loads through an alias of `require` or through `createRequire`.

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

const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

const isRepoFile = (rel) => {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

// ---------------------------------------------------------------------------
// The border checks the job runs
// ---------------------------------------------------------------------------

const BORDER_STEP = /\bborder\b/i;
// The word `node` (no path character on either side).
const NODE_WORD = /(?<![A-Za-z0-9_@./:-])node(?![A-Za-z0-9_@./:-])/g;
// What must follow it: spaces or tabs, then a path, optionally `./`-led and quoted.
const NODE_SCRIPT = /^[ \t]+(['"]?)(?:\.\/)?([A-Za-z0-9_@./-]+)\1(?![A-Za-z0-9_@./:-])/;
// A line that starts a `pnpm` or `npx` command.
const PACKAGE_RUNNER = /(?:^|&&|;|\|)[ \t]*(?:pnpm|npx)(?![A-Za-z0-9_@./:-])/;
// Where a shell comment starts: a `#` at the start of the line or after a space or tab.
const COMMENT_START = /(?:^|(?<=[ \t]))#/;

const isRootDir = (dir) => dir === undefined || posix.normalize(String(dir)) === ".";
const isShell = (shell) =>
  shell === undefined || ["bash", "sh"].includes(posix.basename(String(shell).trim().split(/\s+/)[0]));

/** {steps, scripts, unread} for the steps named `border`; `defaults` is the merged `defaults.run`. */
function borderScriptsOf(steps, { defaults = {} } = {}) {
  const names = [];
  const scripts = new Set();
  const unread = [];
  for (const step of steps) {
    const name = String(step.name ?? "");
    if (!BORDER_STEP.test(name) || step.run === undefined) continue;
    names.push(name);
    const dir = step["working-directory"] ?? defaults["working-directory"];
    if (!isRootDir(dir)) unread.push(`${name}: a working directory other than the repository root (${dir})`);
    const shell = step.shell ?? defaults.shell;
    if (!isShell(shell)) unread.push(`${name}: a run in shell ${shell}`);
    for (const raw of String(step.run).split("\n")) {
      const cut = raw.search(COMMENT_START);
      const line = cut === -1 ? raw : raw.slice(0, cut);
      const count = (q) => line.split(q).length - 1;
      if (cut !== -1 && (count('"') % 2 === 1 || count("'") % 2 === 1)) {
        unread.push(`${name}: a # inside quotes in a border step: ${raw.trim()}`);
        continue;
      }
      if (PACKAGE_RUNNER.test(line)) unread.push(`${name}: an unread form in a border step: ${line.trim()}`);
      for (const word of line.matchAll(NODE_WORD)) {
        const script = NODE_SCRIPT.exec(line.slice(word.index + word[0].length));
        if (script && isRepoFile(script[2])) scripts.add(script[2]);
        else unread.push(`${name}: \`node\` not followed by a repository file: ${line.trim()}`);
      }
    }
  }
  return { steps: names, scripts: [...scripts].sort(), unread };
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

/** Whether every `**` of a pattern is a whole path segment. */
function globstarsAreSegments(pattern) {
  for (let at = pattern.indexOf("**"); at !== -1; at = pattern.indexOf("**", at + 2)) {
    const before = at === 0 ? "/" : pattern[at - 1];
    const after = at + 2 === pattern.length ? "/" : pattern[at + 2];
    if (before !== "/" || after !== "/") return false;
  }
  return true;
}

/** The patterns this test does not model as the filter action matches them (pattern rule). */
const unmodelledPatterns = (patterns) =>
  patterns.filter((p) => {
    if (!globstarsAreSegments(p) || p.includes("?") || p.endsWith("/")) return true;
    try {
      globToRegExp(p);
      return false;
    } catch {
      return true;
    }
  });

const DEFAULTS = { ...workflow.defaults?.run, ...JOB.defaults?.run };
const RUN = borderScriptsOf(JOB.steps ?? [], { defaults: DEFAULTS });
const WALK = walkImports(RUN.scripts);

describe("every file a border check of gates-pnpm imports is matched by pnpm_suites (cinatra#5431)", () => {
  it("reads the filter patterns, each in a form the test models", () => {
    expect(PATTERNS.length).toBeGreaterThan(0);
    expect(unmodelledPatterns(PATTERNS)).toEqual([]);
  });

  it("finds the border steps and their scripts, with nothing it cannot read", () => {
    expect(RUN.unread).toEqual([]);
    expect(RUN.steps.length).toBeGreaterThan(0);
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

  it("refuses a pattern form it does not model, naming the pattern", () => {
    const forms = ["scripts/**", "scripts/**/*.mjs", "**/b", "**", "scripts/**.mjs", "a**b", "a?.mjs", "a/", "!a/**"];
    expect(unmodelledPatterns(forms)).toEqual(["scripts/**.mjs", "a**b", "a?.mjs", "a/", "!a/**"]);
  });

  it("cuts shell comments before reading a border step, and fails closed on a # inside quotes", () => {
    const script = RUN.scripts[0];
    const read = (run) => borderScriptsOf([{ name: "A border check", run }]);
    expect(read("# node --version")).toEqual({ steps: ["A border check"], scripts: [], unread: [] });
    expect(read(`  # node ${script}`).scripts).toEqual([]);
    expect(read(`node ${script} # note`)).toEqual({ steps: ["A border check"], scripts: [script], unread: [] });
    expect(read(`echo "a # b"; node ${script}`).unread).toEqual([
      `A border check: a # inside quotes in a border step: echo "a # b"; node ${script}`,
    ]);
  });

  it("takes the path after `node` in a border step, and fails closed on a `node` it cannot read", () => {
    const script = RUN.scripts[0];
    const read = (run, name = "A border check") => borderScriptsOf([{ name, run }]);
    const taken = { steps: ["A border check"], scripts: [script], unread: [] };
    expect(read(`node "${script}"`)).toEqual(taken);
    expect(read(`node './${script}' || status=1`)).toEqual(taken);
    expect(read(`node ./${script} # costs $5`)).toEqual(taken);
    // The one over-inclusion: it can only ask for more filter coverage.
    expect(read(`echo node ${script}`)).toEqual(taken);
    expect(read(`node ${script}\necho next.config.ts`)).toEqual(taken);
    for (const bad of [`node --flag ${script}`, 'node "$GATE"', "node scripts/no-such-file.mjs", "pnpm exec x"]) {
      const { unread } = read(bad);
      expect(unread).toHaveLength(1);
      expect(unread[0]).toContain("A border check: ");
      expect(unread[0]).toContain(bad);
    }
    expect(read(`true && npx x`).unread).toHaveLength(1);
    expect(read("node --flag x", "Unit tests")).toEqual({ steps: [], scripts: [], unread: [] });
  });

  it("reports a file a root-level file imports without a leading `./`", () => {
    const sources = { "root.mjs": 'import "./x.mjs";', "x.mjs": "" };
    // A file system: `./x.mjs` and `x.mjs` are the same file.
    const at = (rel) => posix.normalize(rel);
    const files = { read: (rel) => sources[at(rel)] ?? null, exists: (rel) => Object.hasOwn(sources, at(rel)) };
    expect(walkImports(["root.mjs"], files)).toEqual({ reached: ["root.mjs", "x.mjs"], unread: [] });
  });

  it("fails closed on a working directory other than the root and on another shell", () => {
    const run = `node ${RUN.scripts[0]}`;
    const unread = (step, defaults = {}) => borderScriptsOf([{ name: "Border s", ...step }], { defaults }).unread;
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
