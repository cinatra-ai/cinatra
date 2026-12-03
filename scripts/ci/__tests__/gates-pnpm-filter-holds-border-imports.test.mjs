// EVERY FILE A BORDER CHECK IMPORTS IS MATCHED BY THE pnpm_suites FILTER OF ITS
// JOB (cinatra#5431, second Done-when line).
//
// What the test reads:
//   - the pnpm_suites patterns, read as gates-pnpm-filter-holds-border-helper-paths
//     reads them (the step `id: filter` of the `changes` job, parsed with `yaml`);
//   - the border check scripts, as DATA: the list BORDER_CHECKS below. No shell text is
//     read. Two assertions tie the list to the workflow: each listed path is an existing
//     file, and each occurs as a substring of the job's `run` strings (as the YAML parser
//     returns them, joined);
//   - the import graph of each script, read with the TypeScript parser (no comments):
//     import and export-from declarations, `import x = require()`, `import()` and
//     `require()` with a string literal or a template without substitutions. Resolution
//     is Node's for the forms used: a relative specifier with an extension names exactly
//     that file (it must exist); `node:` and bare package specifiers are leaves. Any
//     other form (a relative specifier without an extension, an absolute path, `@/`,
//     `#`) FAILS CLOSED as an unread import form, naming the file and the specifier;
//     so does a reached file that is neither code nor .json;
//   - a file is matched through globToRegExp of scripts/audit/ci-pinned-tests-exist.mjs
//     (the filter action uses picomatch with `dot: true`). Pattern rule: a pattern is
//     passed to the converter if it uses what the converter implements (literal text,
//     `*`, `?`, `**` as a whole path segment, flat `{a,b}`); a `**` inside a segment
//     (`scripts/**.mjs`: picomatch keeps it in the segment, the converter does not) and
//     a form the converter refuses (`!`, `[ ]`, `( )`, nested, single-item or wildcard
//     braces) FAIL the test, naming the pattern.
//
// Stated limits (not proven here):
//   - a border check that the job runs and this list does not name is not seen by this
//     test: the list is kept in step by hand;
//   - the wiring from the filter step to the job: the step `id: filter`, the
//     `changes` output and the `if:` of `gates-pnpm` that reads it;
//   - files a script reads at run time (a ledger, a lock, a tree walk);
//   - an `import()` or `require()` of a computed specifier (one exists: a gate loads a
//     copy of a file from the base commit, outside the tree); type-only `import("x")`
//     types; literal loads through an alias of `require` or through `createRequire`;
//   - a bare package specifier that resolves into the workspace through node_modules,
//     and a path reached through a symbolic link.
//
// Next stage: deriving the list from the workflow; the unit test steps of the job; a
// shell script that runs a border check.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { globToRegExp } from "../../audit/ci-pinned-tests-exist.mjs";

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
const JOB_RUN_TEXT = (workflow.jobs?.["gates-pnpm"]?.steps ?? []).map((s) => String(s.run ?? "")).join("\n");

// The border checks of this repository are these scripts; a border check added to the
// job must be added here.
const BORDER_CHECKS = [
  "scripts/audit/application-border-gate.mjs",
  "scripts/audit/connector-artifact-road-gate.mjs",
  "scripts/audit/host-display-floor-gate.mjs",
  "scripts/extensions/conformance-gate.mjs",
  "scripts/ci/core-extension-border-gate.mjs",
];

const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

const isRepoFile = (rel) => {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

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

/**
 * Node's resolution for the forms the border checks use: {kind: "file", file} for a
 * relative specifier with an extension, {kind: "leaf"} for `node:` and bare packages,
 * {kind: "unread", why} for anything else.
 */
function resolveImport(specifier, fromFile, exists) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const file = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
    if (posix.extname(file) === "") return { kind: "unread", why: "unread import form (no extension)" };
    return exists(file) ? { kind: "file", file } : { kind: "unread", why: "does not exist" };
  }
  if (specifier.startsWith("/") || specifier.startsWith("@/") || specifier.startsWith("#") || specifier === "") {
    return { kind: "unread", why: "unread import form" };
  }
  return { kind: "leaf" };
}

const repoFiles = {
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
function walkImports(scripts, files = repoFiles) {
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
      const target = resolveImport(specifier, file, files.exists);
      if (target.kind === "file") queue.push(target.file);
      else if (target.kind === "unread") unread.push(`${file}: "${specifier}" ${target.why}`);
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
    if (!globstarsAreSegments(p)) return true;
    try {
      globToRegExp(p);
      return false;
    } catch {
      return true;
    }
  });

const WALK = walkImports(BORDER_CHECKS);

describe("every file a border check of gates-pnpm imports is matched by pnpm_suites (cinatra#5431)", () => {
  it("reads the filter patterns, each in a form the test models", () => {
    expect(PATTERNS.length).toBeGreaterThan(0);
    expect(unmodelledPatterns(PATTERNS)).toEqual([]);
  });

  it("lists border checks that exist and that the job's run text names", () => {
    expect(BORDER_CHECKS.filter((p) => !isRepoFile(p))).toEqual([]);
    expect(BORDER_CHECKS.filter((p) => !JOB_RUN_TEXT.includes(p))).toEqual([]);
  });

  it("reads every reached file", () => {
    for (const script of BORDER_CHECKS) expect(WALK.reached).toContain(script);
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

  it("matches as picomatch does for `**/` and `?`", () => {
    expect(matches("config/build-config.manifest.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a/b.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a.txt", ["config/**/*.json"])).toBe(false);
    expect(matches("scripts/a1.mjs", ["scripts/a?.mjs"])).toBe(true);
    expect(matches("scripts/a/.mjs", ["scripts/a?.mjs"])).toBe(false);
    expect(matches("scripts/a12.mjs", ["scripts/a?.mjs"])).toBe(false);
  });

  it("refuses a pattern form it does not model, naming the pattern", () => {
    const forms = ["scripts/**", "scripts/**/*.mjs", "**/b", "**", "a?.mjs", "a.{ts,mjs}", "scripts/**.mjs", "a**b", "!a/**"];
    expect(unmodelledPatterns(forms)).toEqual(["scripts/**.mjs", "a**b", "!a/**"]);
  });

  it("resolves a relative specifier with an extension to exactly that file, and fails closed on other forms", () => {
    const sources = {
      "root.mjs": [
        'import "./x.mjs";',
        'import "./helper.js";',
        'import "node:fs";',
        'import "typescript";',
        'import "./no-extension";',
        'import "./missing.mjs";',
        'import "@/lib/x";',
      ].join("\n"),
      "x.mjs": "",
      "helper.js": "",
      "helper.ts": "",
      "no-extension.mjs": "",
    };
    // A file system: `./x.mjs` and `x.mjs` are the same file.
    const at = (rel) => posix.normalize(rel);
    const files = { read: (rel) => sources[at(rel)] ?? null, exists: (rel) => Object.hasOwn(sources, at(rel)) };
    expect(walkImports(["root.mjs"], files)).toEqual({
      reached: ["helper.js", "root.mjs", "x.mjs"],
      unread: [
        'root.mjs: "./no-extension" unread import form (no extension)',
        'root.mjs: "./missing.mjs" does not exist',
        'root.mjs: "@/lib/x" unread import form',
      ],
    });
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
