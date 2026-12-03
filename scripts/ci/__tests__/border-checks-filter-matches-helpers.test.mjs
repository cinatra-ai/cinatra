// THE gates-pnpm PATH FILTER MATCHES THE FILES THE FIVE BORDER CHECKS IMPORT
// (cinatra#5431).
//
// `gates-pnpm` is skipped when the `pnpm_suites` filter of the `changes` job
// matches no changed file, and the merge-readiness inventory accepts that skip.
// This suite proves two things and nothing more:
//
//   (a) the parsed filter contains the globs scripts/ci/**, scripts/extensions/**
//       and .github/actions/**;
//   (b) the five border commands of the two border steps (a FIXED list, each
//       asserted to appear in the `run:` text of a step of the job `gates-pnpm`
//       in the parsed workflow) reach, through their static relative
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
// the step's quantifier, inline filters, negation and compare inputs are asserted below.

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

const BORDER_COMMANDS = [
  "node scripts/audit/application-border-gate.mjs",
  "node scripts/audit/connector-artifact-road-gate.mjs",
  "node scripts/audit/host-display-floor-gate.mjs",
  "node scripts/extensions/conformance-gate.mjs --list-against-base",
  "node scripts/ci/core-extension-border-gate.mjs",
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
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** The paths-filter step of the `changes` job. */
function filterStep() {
  const step = (WORKFLOW.jobs?.changes?.steps ?? []).find((s) => String(s.uses ?? "").startsWith("dorny/paths-filter@"));
  if (!step) throw new Error("the changes job has no dorny/paths-filter step");
  return step;
}

/** The globs of the `pnpm_suites` filter: `with.filters` of the paths-filter step of the `changes` job, parsed. */
function filterGlobs() {
  const step = filterStep();
  const filters = yamlModule.parse(step.with.filters);
  if (!Array.isArray(filters?.pnpm_suites)) throw new Error("the paths-filter step has no pnpm_suites list");
  return filters.pnpm_suites;
}

/** The `run:` texts of the steps of the job gates-pnpm. */
function gatesPnpmRuns() {
  const steps = WORKFLOW.jobs?.["gates-pnpm"]?.steps;
  if (!Array.isArray(steps)) throw new Error("the job gates-pnpm is not in the workflow");
  return steps.map((s) => String(s.run ?? ""));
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
    const globs = filterGlobs();
    for (const glob of ADDED_GLOBS) expect(globs, `the pnpm_suites filter must hold ${glob}`).toContain(glob);
  });

  it("(b) every file the five border commands import is matched by the filter", () => {
    const runs = gatesPnpmRuns();
    const entries = [];
    for (const command of BORDER_COMMANDS) {
      expect(
        runs.some((run) => run.includes(command)),
        `a step of gates-pnpm must run: ${command}`,
      ).toBe(true);
      entries.push(command.split(" ")[1]);
    }
    const globs = filterGlobs();
    const files = importReached(entries);
    expect(files.length).toBeGreaterThan(entries.length);
    expect(unmatched(files, globs), "files the border checks import that the pnpm_suites filter does not match").toEqual([]);
  });

  // The model of this suite is the action's default: a file matches the filter when it matches ANY glob
  // (predicate-quantifier `some`, the action's documented default), picomatch with dot: true, over inline
  // `filters` compared with the pull request's base. Each input that would change that is asserted, one test each.
  it("the paths-filter step keeps the default predicate-quantifier (some)", () => {
    const quantifier = filterStep().with?.["predicate-quantifier"];
    expect(quantifier === undefined || quantifier === "some", `predicate-quantifier must be absent or "some", not ${JSON.stringify(quantifier)}`).toBe(true);
  });

  it("the paths-filter step gives its filters inline, not as a file path", () => {
    const filters = filterStep().with?.filters;
    expect(typeof filters).toBe("string");
    expect(filters.includes("\n"), "the filters input must be inline YAML text, not a path").toBe(true);
    expect(Object.keys(yamlModule.parse(filters))).toContain("pnpm_suites");
  });

  it("the pnpm_suites filter holds no negated glob", () => {
    const negated = filterGlobs().filter((g) => g.trim().startsWith("!"));
    expect(negated, "a negated glob is not modelled by this suite").toEqual([]);
  });

  it("the paths-filter step sets no input that changes what is compared", () => {
    const changing = ["base", "ref", "working-directory", "initial-fetch-depth"].filter((k) => filterStep().with?.[k] !== undefined);
    expect(changing, "these inputs change the compared change set and are not modelled").toEqual([]);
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
