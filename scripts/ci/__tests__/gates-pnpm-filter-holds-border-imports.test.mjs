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
//   - the ES module import graph of each script, read with the TypeScript parser (no
//     comments): import declarations, export-from declarations and `import()` with a
//     string literal or a template without substitutions. Specifier classes, in order:
//     one that starts with `.` is relative; a relative one whose last segment has a dot
//     after its first character names exactly that file, which must exist; any other
//     relative form (`.`, `..`, no extension, a directory) FAILS CLOSED as an unread
//     import form; `node:` and bare package specifiers are leaves; an absolute path,
//     `@/` and `#` FAIL CLOSED as an unread import form (each naming file and specifier);
//   - FAILS CLOSED as "a CommonJS load in a reached file", naming the file: any
//     identifier `require` or `createRequire` anywhere in the file (a call, `module.require`,
//     `const r = require`), an `import x = require()` declaration, a default or namespace
//     import of `module` or `node:module`, and a `.cjs` or `.cts` file. The walk does not
//     follow CommonJS loads; it refuses them. One exception, read by hand: a file named in
//     COMMONJS_READ_BY_HAND whose only CommonJS form is identifiers, and whose count of
//     them equals the recorded one, passes; a listed file whose count differs, that holds
//     none any more or that is no longer reached FAILS by name (changed or stale). A
//     reached file that is neither code nor .json fails closed too;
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
//   - an `import()` of a computed specifier (one exists: a gate loads a copy of a file
//     from the base commit, outside the tree); type-only `import("x")` types; a CommonJS
//     load the syntax does not name (`globalThis["req" + "uire"]`, `module["require"]`);
//     inside a file read by hand, a change that keeps the number of references but
//     changes what is loaded is not seen;
//   - a bare package specifier that resolves into the workspace through node_modules,
//     and a path reached through a symbolic link.
//
// Next stage: deriving the list from the workflow; the unit test steps of the job; a
// shell script that runs a border check; resolving CommonJS loads instead of refusing them.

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

const COMMONJS_NAMES = new Set(["require", "createRequire"]);
const MODULE_PACKAGES = new Set(["module", "node:module"]);

/**
 * {specifiers, computed, commonJs} of one source text, read with the TypeScript parser:
 * the ES module specifiers, the computed `import()` sites, and whether the file holds a
 * CommonJS load (the rule in the header).
 */
function specifiersOf(source, fileName) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const computed = [];
  // `references`: the lines of the identifiers `require` / `createRequire`; `otherLoad`:
  // any other CommonJS form (never read by hand).
  const references = [];
  let otherLoad = /\.c[jt]s$/.test(fileName);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const visit = (node) => {
    if (ts.isIdentifier(node) && COMMONJS_NAMES.has(node.text)) references.push(lineOf(node));
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) otherLoad = true;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      specifiers.push(literalText(node.moduleSpecifier));
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      const whole = clause && (clause.name || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)));
      if (whole && MODULE_PACKAGES.has(literalText(node.moduleSpecifier))) otherLoad = true;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const text = literalText(node.arguments[0]);
      if (text === null) computed.push(`${fileName}:${lineOf(node)}`);
      else specifiers.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specifiers: specifiers.filter((s) => s !== null), computed, references, otherLoad };
}

/**
 * Node's resolution for the forms the border checks use: {kind: "file", file} for a
 * relative specifier with an extension, {kind: "leaf"} for `node:` and bare packages,
 * {kind: "unread", why} for anything else.
 */
function resolveImport(specifier, fromFile, exists) {
  if (specifier.startsWith(".")) {
    const last = specifier.split("/").pop();
    if (last === ".." || last.indexOf(".", 1) < 1) return { kind: "unread", why: "unread import form" };
    const file = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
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

// A reached file that holds a CommonJS load was read by hand; it stands here with what it
// loads and how many references to `require`/`createRequire` it holds; a changed count
// fails, so a new load is read again.
const COMMONJS_READ_BY_HAND = {
  "scripts/extensions/lib/conformance-rules.mjs": {
    loads: "the package `typescript`, through createRequire(import.meta.url): where the workflows install the parser",
    references: 2,
  },
  "packages/extensions/check/src/conformance-rules.mjs": {
    // The third reference loads nothing: it is the `require` condition of an `exports` map.
    loads: "the package `typescript`, through createRequire(import.meta.url)(PARSER_PACKAGE)",
    references: 3,
  },
};

/** Every repository file the scripts reach (scripts included), and what could not be read. */
function walkImports(scripts, files = repoFiles, readByHand = COMMONJS_READ_BY_HAND) {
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
    // A computed import() is a stated limit (header): not followed.
    const { specifiers, references, otherLoad } = specifiersOf(files.read(file) ?? "", file);
    const byHand = Object.hasOwn(readByHand, file) ? readByHand[file] : null;
    if (otherLoad || (references.length > 0 && byHand === null)) {
      unread.push(`${file}: a CommonJS load in a reached file`);
    } else if (byHand !== null && references.length === 0) {
      unread.push(`${file}: read by hand but holds no CommonJS load any more (stale)`);
    } else if (byHand !== null && references.length !== byHand.references) {
      unread.push(`${file}: read by hand with ${byHand.references} references, now ${references.length} (changed)`);
    }
    for (const specifier of specifiers) {
      const target = resolveImport(specifier, file, files.exists);
      if (target.kind === "file") queue.push(target.file);
      else if (target.kind === "unread") unread.push(`${file}: "${specifier}" ${target.why}`);
    }
  }
  for (const file of Object.keys(readByHand)) {
    if (!reached.has(file)) unread.push(`${file}: read by hand but no longer reached (stale)`);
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

  // A file system over a map: `./x.mjs` and `x.mjs` are the same file.
  const filesOf = (sources) => {
    const at = (rel) => posix.normalize(rel);
    return { read: (rel) => sources[at(rel)] ?? null, exists: (rel) => Object.hasOwn(sources, at(rel)) };
  };

  it("resolves a relative specifier with an extension to exactly that file, and fails closed on other forms", () => {
    const sources = {
      "dir/root.mjs": [
        'import "./x.mjs";',
        'import "./helper.js";',
        'import "node:fs";',
        'import "typescript";',
        'import "./no-extension";',
        'import "./missing.mjs";',
        'import "@/lib/x";',
        'import ".";',
        'import "..";',
        'import "./sub";',
      ].join("\n"),
      "dir/x.mjs": "",
      "dir/helper.js": "",
      "dir/helper.ts": "",
      "dir/no-extension.mjs": "",
      "dir/sub/index.mjs": "",
      "index.js": "",
    };
    expect(walkImports(["dir/root.mjs"], filesOf(sources), {})).toEqual({
      reached: ["dir/helper.js", "dir/root.mjs", "dir/x.mjs"],
      unread: [
        'dir/root.mjs: "./no-extension" unread import form',
        'dir/root.mjs: "./missing.mjs" does not exist',
        'dir/root.mjs: "@/lib/x" unread import form',
        'dir/root.mjs: "." unread import form',
        'dir/root.mjs: ".." unread import form',
        'dir/root.mjs: "./sub" unread import form',
      ],
    });
  });

  it("fails closed on a CommonJS load in a reached file", () => {
    const loads = [
      'require("./x.js");',
      'module.require("./x.js");',
      'import { createRequire } from "node:module";',
      "const r = require;",
      'import x = require("./x.js");',
      'import * as m from "node:module";',
    ];
    for (const source of loads) {
      const unread = walkImports(["a.mjs"], filesOf({ "a.mjs": source, "x.js": "" }), {}).unread;
      expect(unread).toEqual(["a.mjs: a CommonJS load in a reached file"]);
    }
    const cjs = walkImports(["a.cjs"], filesOf({ "a.cjs": "" }), {}).unread;
    expect(cjs).toEqual(["a.cjs: a CommonJS load in a reached file"]);
  });

  it("passes a file read by hand only with the recorded count, and names a stale or changed entry", () => {
    const recorded = { "a.mjs": { loads: "the package `p`", references: 2 } };
    const twice = 'import { createRequire } from "node:module";\nconst p = createRequire(import.meta.url)("p");';
    const walk = (sources, readByHand = recorded) => walkImports(["a.mjs"], filesOf(sources), readByHand).unread;
    expect(walk({ "a.mjs": twice }, {})).toEqual(["a.mjs: a CommonJS load in a reached file"]);
    expect(walk({ "a.mjs": twice })).toEqual([]);
    expect(walk({ "a.mjs": `${twice}\nconst q = require;` })).toEqual([
      "a.mjs: read by hand with 2 references, now 3 (changed)",
    ]);
    expect(walk({ "a.mjs": 'import "node:fs";' })).toEqual([
      "a.mjs: read by hand but holds no CommonJS load any more (stale)",
    ]);
    expect(walkImports(["b.mjs"], filesOf({ "b.mjs": "" }), recorded).unread).toEqual([
      "a.mjs: read by hand but no longer reached (stale)",
    ]);
  });

  it("follows ES module specifiers only: a comment is not followed, a template literal is", () => {
    const source = [
      '// import a from "./in-a-line-comment.mjs";',
      '/* import("./in-a-block-comment.mjs") */',
      'import b from "./b.mjs";',
      "export * from './c.mjs';",
      "await import(`./d.mjs`);",
      "await import(name);",
    ].join("\n");
    const { specifiers, computed, references } = specifiersOf(source, "x.mjs");
    expect(specifiers).toEqual(["./b.mjs", "./c.mjs", "./d.mjs"]);
    expect(computed).toEqual(["x.mjs:6"]);
    expect(references).toEqual([]);
  });
});
