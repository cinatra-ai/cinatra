// THE gates-pnpm PATH FILTER MATCHES THE FILES THE FIVE BORDER CHECKS IMPORT
// (cinatra#5431).
//
// `gates-pnpm` is skipped when the `pnpm_suites` filter of the `changes` job
// matches no changed file, and the merge-readiness inventory accepts that skip.
// This suite proves two things and nothing more:
//
//   (a) the parsed filter contains the globs scripts/ci/**, scripts/extensions/**
//       and .github/actions/**;
//   (b) the five border scripts of the two border steps (a FIXED list, each
//       asserted to be run by `node <script>` in the `run:` text of a step of
//       the job `gates-pnpm` in the parsed workflow) reach, through their static relative
//       `import ... from` / `export ... from` specifiers, transitively, only
//       repository files that a glob of the filter matches.
//
// NEXT STAGE / NOT PROVEN BY THIS TEST:
//   - the script the clone action runs (scripts/ci/sync-dev-extensions.mjs):
//     covered by the scripts/ci/** glob, not derived;
//   - files a script names by a literal path, or reads from a walked root
//     (src/, packages/, extensions/, root and config JSON);
//   - the other steps of the job (the package-filtered vitest files,
//     vitest.config.ts) and the local actions the job uses;
//   - dynamic imports, `require` calls and imports nested below the top level
//     of a module (only top-level import/export declarations are read, with the
//     TypeScript parser).
// Glob matching is a small converter (`**`, `*`, `?`; dot files included, as the
// action runs picomatch with dot: true); the filter uses no other syntax. A file
// matches when ANY glob matches (the action's default predicate-quantifier `some`);
// the step's quantifier (absent or `some`) and the absence of a negated glob are
// asserted below, and `with.filters` must parse to a mapping with a `pnpm_suites`
// list of strings (flow, JSON and block style all do).
// NOT MODELLED: a setting that changes which files the action compares (`base`,
// `ref`, `working-directory`, `initial-fetch-depth`), step and job conditions,
// and the actual execution of the commands.
// The readers take the workflow text or document, so a table test feeds them rewritten workflows.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is a root devDependency; it is loaded here and not by a static import, as
// extension-suite-gate.test.mjs does, so that this file loads on a tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));
const ts = (await import("typescript")).default;
const WORKFLOW = yamlModule.parse(readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8"));

const BORDER_SCRIPTS = [
  "scripts/audit/application-border-gate.mjs",
  "scripts/audit/connector-artifact-road-gate.mjs",
  "scripts/audit/host-display-floor-gate.mjs",
  "scripts/extensions/conformance-gate.mjs",
  "scripts/ci/core-extension-border-gate.mjs",
];
const ADDED_GLOBS = ["scripts/ci/**", "scripts/extensions/**", ".github/actions/**"];

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i += 1;
      if (glob[i + 1] === "/") {
        i += 1;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** The paths-filter step of the `changes` job of a parsed workflow. */
function filterStep(doc) {
  const step = (doc.jobs?.changes?.steps ?? []).find((st) => String(st.uses ?? "").startsWith("dorny/paths-filter@"));
  if (!step) throw new Error("the changes job has no dorny/paths-filter step");
  return step;
}

/** The globs of the `pnpm_suites` filter: `with.filters` parsed as YAML (flow, JSON or block style). */
function filterGlobs(doc) {
  const filters = typeof filterStep(doc).with?.filters === "string" ? yamlModule.parse(filterStep(doc).with.filters) : filterStep(doc).with?.filters;
  const globs = filters?.pnpm_suites;
  if (typeof filters !== "object" || filters === null || !Array.isArray(globs) || !globs.every((g) => typeof g === "string")) {
    throw new Error("cannot read the filter: with.filters is not a mapping with a pnpm_suites list of strings");
  }
  return globs;
}

/** The `predicate-quantifier` of the paths-filter step (undefined when absent). */
function quantifierOf(doc) {
  return filterStep(doc).with?.["predicate-quantifier"];
}

/** The `run:` texts of the steps of the job gates-pnpm, line continuations joined. */
function gatesPnpmRuns(doc) {
  const steps = doc.jobs?.["gates-pnpm"]?.steps;
  if (!Array.isArray(steps)) throw new Error("the job gates-pnpm is not in the workflow");
  return steps.map((st) => String(st.run ?? "").replace(/\\\r?\n/g, " "));
}

/** The border scripts that no step of gates-pnpm runs as `node <script>` (alone, after `&&`, `;`, `|` or on its own line). */
function missingBorderScripts(doc) {
  const runs = gatesPnpmRuns(doc);
  // Tokens, not a pattern built from the path: `node` followed by the script, split at blanks, `;`, `&`, `|` and parentheses.
  const tokens = runs.flatMap((run) =>
    run
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .map((l) => l.split(/[\s;&|()]+/)),
  );
  return BORDER_SCRIPTS.filter((script) => !tokens.some((line) => line.some((t, i) => t === "node" && line[i + 1] === script)));
}

/** The relative specifiers of the top-level import and export-from declarations of one file. */
function relativeSpecifiers(text, rel) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, rel.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const out = [];
  for (const st of sf.statements) {
    if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      if (spec.startsWith("./") || spec.startsWith("../")) out.push(spec);
    }
  }
  return out;
}

/** The repository files reached from the entry scripts by relative import/export-from, the entries included. */
function importReached(entries, root = REPO_ROOT) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    if (!existsSync(join(root, rel))) throw new Error(`${rel} is imported but does not exist`);
    seen.add(rel);
    for (const spec of relativeSpecifiers(readFileSync(join(root, rel), "utf8"), rel)) {
      queue.push(posix.normalize(posix.join(posix.dirname(rel), spec)));
    }
  }
  return [...seen].sort();
}

function unmatched(files, globs) {
  const res = globs.map(globToRegExp);
  return files.filter((f) => !res.some((re) => re.test(f)));
}

describe("the gates-pnpm path filter and the border checks' helper files (cinatra#5431)", () => {
  it("(a) the filter holds the globs of the scripts, extensions scripts and local actions", () => {
    const globs = filterGlobs(WORKFLOW);
    for (const glob of ADDED_GLOBS) expect(globs, `the pnpm_suites filter must hold ${glob}`).toContain(glob);
  });

  it("(b) every file the five border scripts import is matched by the filter", () => {
    expect(missingBorderScripts(WORKFLOW), "a step of gates-pnpm must run each border script").toEqual([]);
    const globs = filterGlobs(WORKFLOW);
    const files = importReached(BORDER_SCRIPTS);
    expect(files.length).toBeGreaterThan(BORDER_SCRIPTS.length);
    expect(unmatched(files, globs), "files the border checks import that the pnpm_suites filter does not match").toEqual([]);
  });

  // The model of this suite is the action's default: a file matches the filter when it matches ANY glob
  // (predicate-quantifier `some`, the action's documented default), picomatch with dot: true.
  it("the paths-filter step keeps the default predicate-quantifier (some)", () => {
    const quantifier = quantifierOf(WORKFLOW);
    expect(quantifier === undefined || quantifier === "some", `predicate-quantifier must be absent or "some", not ${JSON.stringify(quantifier)}`).toBe(true);
  });

  it("the paths-filter step's filters parse to a pnpm_suites list (not a file path)", () => {
    expect(() => filterGlobs(WORKFLOW)).not.toThrow();
  });

  it("the pnpm_suites filter holds no negated glob", () => {
    const negated = filterGlobs(WORKFLOW).filter((g) => g.trim().startsWith("!"));
    expect(negated, "a negated glob is not modelled by this suite").toEqual([]);
  });

  describe("the readers accept the valid ways to write the same workflow", () => {
    const wf = (filters, withExtra = "", border = "          node scripts/audit/application-border-gate.mjs\n          node scripts/audit/connector-artifact-road-gate.mjs\n          node scripts/audit/host-display-floor-gate.mjs\n          node scripts/extensions/conformance-gate.mjs --list-against-base\n          node scripts/ci/core-extension-border-gate.mjs", sha = "ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d") =>
      [
        "jobs:",
        "  changes:",
        "    steps:",
        "      - id: filter",
        `        uses: dorny/paths-filter@${sha}`,
        "        with:",
        withExtra,
        `          filters: ${filters}`,
        "  gates-pnpm:",
        "    steps:",
        "      - name: x",
        "        run: |",
        border,
      ]
        .filter((l) => l !== "")
        .join("\n");
    const block = "|\n            pnpm_suites:\n              - 'a/**'  # a comment\n              - \"b/**\"\n              - c.json";
    const rows = [
      ["block style, quoting and a comment", wf(block)],
      ["flow style on one line", wf("\"{pnpm_suites: ['a/**', 'b/**', 'c.json']}\"")],
      ["JSON style on one line", wf('\'{"pnpm_suites": ["a/**", "b/**", "c.json"]}\'')],
      ["another action SHA", wf(block, "", undefined, "0000000000000000000000000000000000000000")],
      ["predicate-quantifier quoted some", wf(block, "          predicate-quantifier: 'some'")],
      ["working-directory and base set", wf(block, "          working-directory: .\n          base: main")],
      ["commands joined by &&", wf(block, "", BORDER_SCRIPTS.map((x) => `          node ${x} &&`).join("\n") + "\n          true")],
      ["commands with a line continuation", wf(block, "", BORDER_SCRIPTS.map((x) => `          node \\\n            ${x}`).join("\n"))],
    ];
    for (const [name, text] of rows) {
      it(name, () => {
        const doc = yamlModule.parse(text);
        expect(filterGlobs(doc)).toEqual(["a/**", "b/**", "c.json"]);
        const q = quantifierOf(doc);
        expect(q === undefined || q === "some").toBe(true);
        expect(missingBorderScripts(doc)).toEqual([]);
      });
    }

    it("the steps of gates-pnpm in another order, and the globs in another order", () => {
      const doc = yamlModule.parse(wf("|\n            pnpm_suites:\n              - c.json\n              - 'a/**'"));
      doc.jobs["gates-pnpm"].steps.unshift({ name: "first", run: "echo hi" });
      expect(missingBorderScripts(doc)).toEqual([]);
      expect(filterGlobs(doc)).toEqual(["c.json", "a/**"]);
    });

    it("still rejects the settings it models: every, a negated glob, a file path, a removed command", () => {
      expect(quantifierOf(yamlModule.parse(wf("|\n            pnpm_suites:\n              - a", "          predicate-quantifier: every")))).toBe("every");
      expect(filterGlobs(yamlModule.parse(wf("|\n            pnpm_suites:\n              - '!a'"))).some((g) => g.startsWith("!"))).toBe(true);
      expect(() => filterGlobs(yamlModule.parse(wf(".github/filters.yml")))).toThrow(/cannot read the filter/);
      expect(missingBorderScripts(yamlModule.parse(wf("|\n            pnpm_suites:\n              - a", "", "          echo node scripts/ci/core-extension-border-gate.mjs # no")))).toContain(
        "scripts/audit/application-border-gate.mjs",
      );
    });
  });

  it("reads the glob forms and the import forms it relies on", () => {
    expect(unmatched([".github/actions/x/action.yml", "a.json", ".mcp.json"], ["*.json", ".github/actions/**"])).toEqual([]);
    expect(unmatched(["config/x/y.json", "sub/a.json", "scripts/ciX/a.mjs"], ["config/**/*.json", "*.json", "scripts/ci/**"])).toEqual([
      "sub/a.json",
      "scripts/ciX/a.mjs",
    ]);
    const text = [
      'import a from "./a.mjs";',
      'import { b } from "../b.mjs"; // import c from "./comment.mjs"',
      'export * from "./c.mjs";',
      'import d from "pkg";',
      'const s = "import e from \\"./string.mjs\\"";',
      'async function f() { return import("./dynamic.mjs"); }',
    ].join("\n");
    expect(relativeSpecifiers(text, "x.mjs")).toEqual(["./a.mjs", "../b.mjs", "./c.mjs"]);
  });
});
