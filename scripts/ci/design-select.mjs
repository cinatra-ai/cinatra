#!/usr/bin/env node
// THE DESIGN SUITE SELECTOR.
//
// The ruling this encodes: the design Playwright suite must check only the
// specific design spec of what was implemented, and must not run at all on a
// change that implements or changes no UI.
//
// Both halves are decided HERE, in front of Playwright, from the diff:
//
//   * NO UI            -> print "no UI change in <n> files — skipped" and exit
//                         0 WITHOUT starting Playwright.
//   * DRAWS NOTHING    -> a test file or fixture, the generated SERVER map of
//                         the extensions, and an extension lock whose moved pins
//                         cross only pack files that draw nothing are set aside
//                         before anything else is judged (cinatra#3748).
//   * A NARROW CHANGE  -> run only the spec families whose own static graph
//                         (the spec file, the design-fixture route pages it
//                         drives, and everything those import, transitively)
//                         contains a changed file.
//   * A GLOBAL CHANGE  -> run every family, exactly as the suite runs today.
//
// Every changed file is one of three kinds (cinatra#6443):
//
//   * a file that draws nothing: a script under `scripts/`, a test, a CI
//     helper file under `.github/`, the unit-test configuration, a known
//     repository metadata file, or documentation outside the source trees;
//   * source the import graph reads: a code or data file under `src/` or
//     `packages/<name>/src/`, judged by the graph (a workspace package file
//     that a family reaches runs every family; one that no family reaches
//     runs nothing);
//   * any other file: a kind this selector does not know, which runs every
//     family, as does an empty change list.
//
// The scripts the comparison job itself runs (to build, seed and boot what it
// compares) and every module they import run every family as well.
//
// The suite's own Playwright configuration and the global setup files it
// names run before every family in that one job: a file reached from them and
// by no family runs every family; a file a family reaches keeps its
// attribution (`setupRoots`).
//
// A script the app starts by path rather than imports (a child process the
// drawn app spawns) is an edge of the walk too, in the two written forms
// `scriptPaths` reads. That edge only ever ADDS: the selection is the union of
// the selection without it and the selection with it.
//
// Every design sample page is a root of the reach, named by a family's route
// literal or not, and so are the entries Next loads by name for every page
// (proxy, middleware, instrumentation, the app's not-found, error and loading
// files). A file reached only from those runs every family; a file a family
// reaches keeps its attribution.
//
// A file that a family's graph reaches is never read as drawing nothing.
//
// A FALSE NEGATIVE — a family the diff really touches, not run — is the only
// unacceptable error, so every uncertainty widens to the whole suite:
//
//   * the branch is main, the event is a push / dispatch / merge group,
//   * the diff base does not resolve (a fetch-depth misconfiguration) or git
//     fails at all,
//   * a pull request run whose event payload names no head, or whose checkout
//     is not the merge of exactly that head (the range paragraph below),
//   * an in-repo import inside a family's graph does not resolve (then the
//     graph is not trustworthy and NOTHING is judged against it, not even a
//     documentation-only diff),
//   * a shared primitive, a workspace-package source file a family reaches, a
//     stylesheet, a token/theme file, a dependency, an app layout, a pinned conformance
//     manifest, the suite config, the generated extension manifest, this
//     selector, the suite it is proved by, or the workflow that runs the suite
//     changed,
//   * DESIGN_SELECT=all is set (the documented override).
//
// The base-resolution road is the one the sibling design-pin gates already
// take (DESIGN_PIN_DRIFT_DIFF_BASE there, DESIGN_SELECT_DIFF_BASE here): verify
// the base resolves in THIS checkout, fetch it once if the checkout is shallow,
// and never diff against nothing.
//
// The range is the change's OWN (cinatra#3667). A pull request run checks out
// the merge ref, whose first parent is the tip of main when that merge was made,
// while the base it is handed was frozen when the event fired: once main moves,
// the range up to HEAD carries main's changes as if they were the pull request's.
// So a pull request run takes its head from the event payload, requires HEAD to
// be the merge of exactly that head, and diffs merge-base(base, head)..head. A
// merge queue run keeps HEAD: the group head is a real commit on its base.
//
// What this selector does NOT do: it never touches a pin gate. The pin
// freshness / drift / testid / ratchet gates are separate steps and separate
// jobs; narrowing the Playwright invocation cannot bypass one of them.
//
// Dependency-free (node builtins, plus the suite's own dependency-free worker
// rule in tests/e2e/config/design-workers.mjs) so a pure-node job runs it
// without an install. Its IO and its git are injectable so the unit suite can
// exercise the graph walk over a virtual repo.
//
// Usage:
//   node scripts/ci/design-select.mjs             # print the plan (dry run)
//   node scripts/ci/design-select.mjs --run       # run Playwright on the plan
//   node scripts/ci/design-select.mjs --out f.json
//   node scripts/ci/design-select.mjs --changed src/app/x.tsx   # dry run only
//   node scripts/ci/design-select.mjs --run --plan f.json [--shard i/n]  # run a published plan
//   DESIGN_SELECT=all node scripts/ci/design-select.mjs --run
//
// The workflow boundary (cinatra#3268): a cheap job in front of the suite takes
// the decision ONCE (`--out design-select.json`, bound to the event's frozen
// pull_request.base.sha) and publishes it. Both shards run `--plan` on
// that same file, so the install, the build and the boot are paid only when the
// published mode is not "none". `--plan` never re-decides, and a plan it cannot
// trust is a hard failure rather than a silent skip.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { workersSummary } from "../../tests/e2e/config/design-workers.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const DESIGN_SUITE_DIR = "tests/e2e/design";
const DESIGN_CONFIG = "tests/e2e/config/design.config.ts";
const FIXTURE_ROUTE_ROOT = "/design-fixtures";
const API_ROUTE_ROOT = "/api";
const ROUTE_LITERAL_PREFIXES = [FIXTURE_ROUTE_ROOT, API_ROUTE_ROOT];
const ROUTE_LEAF_NAMES = ["page", "route"];
const ROUTE_LEAF_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"];
const APP_DIR = "src/app";
const ROUTE_SUBTREE_DEPTH = 3;
// The workflow that runs this suite, and the suites that prove this selector.
// Both are widening classes (see WIDENING_RULES) rather than plain source
// files: they govern the selection instead of being selected by it.
const SUITE_WORKFLOW = ".github/workflows/design-visual-verify.yml";
const SELECTOR_TEST = /^scripts\/ci\/__tests__\/design-select[A-Za-z0-9-]*\.test\.mjs$/;
// What the comparison job runs besides the selector, its config and its pins:
// every script the workflow, its clone action and the package's build and
// postinstall commands name (design-select-file-kinds.test.mjs reads those
// files and fails when one names a script missing here).
export const COMPARISON_TOOLING = [
  "scripts/next-build.mjs",
  "scripts/vendor-anthropic-skills.mjs",
  "scripts/apply-public-schema.mjs",
  "scripts/ci/sync-dev-extensions.mjs",
  "scripts/ci/design-build-cache.sh",
  "scripts/ci/design-build-host-lock.sh",
  "scripts/ci/hosted-build-memory-cap.sh",
  "scripts/design/check-conformance-ratchet.mjs",
  "scripts/design/check-conformance-testids.mjs",
];
const COMPARISON_ACTION = ".github/actions/clone-extensions/";
// The data file scripts/apply-public-schema.mjs reads at run time to provision
// the comparison's database.
const COMPARISON_DATA = "tests/e2e/rbac/fixtures/public-schema.sql";

// Aliases are READ from tsconfig.json, never assumed. "@/" is src/, but the
// workspace aliases matter too: packages/*/src modules import "@/..." back
// into src/, so a fixture that reaches src/lib/x.ts only through a workspace
// package would otherwise be invisible and a change to that helper would be
// classed "no UI". A tsconfig that cannot be read or parsed makes the graph
// untrustworthy (the caller widens); it never silently degrades to "@/" only.
const FALLBACK_ALIASES = { prefixes: [["@/", "src/"]], exact: new Map(), failed: null };
const TSCONFIG = "tsconfig.json";

/**
 * Comments and trailing commas out of a JSONC document. A CHARACTER scan, not a
 * regex: tsconfig carries end-of-line comments after a value, and a regex that
 * ignores string context would corrupt a path containing "//".
 */
export function stripJsonc(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
      out += source.slice(index, Math.min(end + 1, source.length));
      index = end + 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      out += " ";
      continue;
    }
    out += char;
    index += 1;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** tsconfig "paths" as {prefixes:[[from,to]], exact:Map, failed:string|null}. */
export function parseAliases(source) {
  if (source == null) return { ...FALLBACK_ALIASES, failed: `${TSCONFIG} could not be read` };
  let paths;
  try {
    paths = JSON.parse(stripJsonc(source))?.compilerOptions?.paths ?? {};
  } catch (error) {
    return { ...FALLBACK_ALIASES, failed: `${TSCONFIG} could not be parsed (${error.message})` };
  }
  const prefixes = [];
  const exact = new Map();
  for (const [key, targets] of Object.entries(paths)) {
    const target = Array.isArray(targets) ? targets[0] : targets;
    if (typeof target !== "string") continue;
    const clean = target.replace(/^\.\//, "");
    if (key.endsWith("/*") && clean.endsWith("/*")) prefixes.push([key.slice(0, -1), clean.slice(0, -1)]);
    else if (!key.includes("*")) exact.set(key, clean);
  }
  if (!prefixes.some(([from]) => from === "@/")) prefixes.push(["@/", "src/"]);
  // Longest prefix first, so "@cinatra-ai/x/" beats a shorter overlapping one.
  prefixes.sort((a, b) => b[0].length - a[0].length);
  return { prefixes, exact, failed: null };
}

const aliasCache = new WeakMap();
export function aliasesFor(io) {
  if (!aliasCache.has(io)) aliasCache.set(io, parseAliases(io.read(TSCONFIG)));
  return aliasCache.get(io);
}

// THE WORKSPACE PACKAGES (cinatra#6443). An import of a workspace package that
// tsconfig does not name ("@cinatra-ai/agents/lifecycle-card-runtime") is
// resolved by the build through the package's own package.json, so the graph
// resolves it there too: through the `exports` map when the package has one,
// else through `main` and the package directory. Treating it as external hid
// every module behind it from every family.
//
// A conditional export loads a different file under each condition (`import`,
// `require`, `node`, `browser`, `react-server`, ...), and the graph does not
// know which condition an edge runs under. So it follows EVERY target any
// condition or fallback can load: nested conditions and array fallbacks
// included, only `types` left out (a declaration file never executes). A form
// it does not understand (a null, a number, a map mixing subpaths and
// conditions, a condition object naming only `types`) is unresolved, and an
// unresolved import selects every family.
const WORKSPACE_DIR = "packages";

/** The workspace packages: {byName: Map(name -> {dir, manifest}), failed: string|null}. */
export function readWorkspacePackages(io) {
  const byName = new Map();
  for (const entry of io.list?.(WORKSPACE_DIR) ?? []) {
    if (!entry.directory) continue;
    const file = `${WORKSPACE_DIR}/${entry.name}/package.json`;
    const source = io.read(file);
    if (source == null) continue;
    let manifest;
    try {
      manifest = JSON.parse(source);
    } catch (error) {
      return { byName, failed: `${file} could not be parsed (${error.message})` };
    }
    if (typeof manifest?.name === "string") byName.set(manifest.name, { dir: `${WORKSPACE_DIR}/${entry.name}`, manifest });
  }
  return { byName, failed: null };
}

const workspaceCache = new WeakMap();
export function workspacePackagesFor(io) {
  if (!workspaceCache.has(io)) workspaceCache.set(io, readWorkspacePackages(io));
  return workspaceCache.get(io);
}

/**
 * EVERY target string one `exports` value can load: a string, a list of
 * fallbacks or a condition object (nested), `types` left out. Null for a form
 * this reader does not understand, or one that loads nothing.
 */
export function exportTargets(value) {
  if (typeof value === "string") return [value];
  const parts = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object"
      ? Object.entries(value)
          .filter(([key]) => key !== "types")
          .map(([, inner]) => inner)
      : null;
  if (parts === null || parts.length === 0) return null;
  const targets = [];
  for (const part of parts) {
    const inner = exportTargets(part);
    if (inner === null) return null;
    targets.push(...inner);
  }
  return targets;
}

/** The repo-relative bases a workspace package import can load, or null when it does not export it. */
function workspaceBases(pkg, subpath) {
  const { dir, manifest } = pkg;
  const { exports } = manifest;
  let targets;
  if (exports !== undefined) {
    let map = exports;
    if (typeof exports === "string" || Array.isArray(exports)) map = { ".": exports };
    else if (exports !== null && typeof exports === "object") {
      const dotted = Object.keys(exports).filter((key) => key.startsWith("."));
      if (dotted.length === 0) map = { ".": exports };
      else if (dotted.length !== Object.keys(exports).length) return null;
    } else return null;
    targets = Object.hasOwn(map, subpath) ? exportTargets(map[subpath]) : null;
  } else {
    targets = [subpath === "." ? (typeof manifest.main === "string" ? manifest.main : "index") : subpath];
  }
  if (targets === null) return null;
  return [...new Set(targets)].map((target) => `${dir}/${target.replace(/^\.\//, "")}`);
}

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".css",
  ".svg",
];

/**
 * One widening rule: an id, the sentence the selector prints, and the predicate
 * that decides whether the rule applies to a changed path.
 *
 * @typedef {{id: string, why: string, applies: (path: string) => boolean}} WideningRule
 */

/**
 * A changed file in any of these classes cannot be attributed to a subset of
 * families, so it runs the whole suite. Each rule carries the sentence the
 * selector prints, because a widening decision the reader cannot check is a
 * decision the reader cannot trust.
 *
 * @type {WideningRule[]}
 */
export const WIDENING_RULES = [
  {
    id: "shared-primitive",
    why: "a shared primitive under src/components/ can render on any surface",
    applies: (p) => p.startsWith("src/components/"),
  },
  {
    id: "workspace-package",
    // Only a file a family's graph reaches (cinatra#6443): the selection passes
    // `reached`, and a workspace package file no family reaches is judged as
    // source the graph reads, like any other module outside every graph.
    why: "a workspace package under packages/*/src/ that a design family reaches can render on any surface",
    applies: (p) => /^packages\/[^/]+\/src\//.test(p),
  },
  {
    id: "global-style",
    why: "a stylesheet can restyle any surface",
    applies: (p) => p.endsWith(".css"),
  },
  {
    id: "app-layout",
    why: "an app layout wraps every route it encloses",
    applies: (p) => /^src\/app\/(?:.*\/)?layout\.tsx$/.test(p),
  },
  {
    id: "dependency",
    why: "a dependency change can change how anything renders",
    applies: (p) => p === "package.json" || p === "pnpm-lock.yaml" || p === "pnpm-workspace.yaml",
  },
  {
    id: "generated-extension-manifest",
    why: "the generated extension manifest changes what the app mounts",
    applies: (p) =>
      p.startsWith("src/lib/generated/") ||
      p === "cinatra-dev-extensions.lock.json" ||
      p === "cinatra-required-extensions.lock.json",
  },
  {
    id: "design-pin",
    why: "a pinned conformance manifest, allowlist or contract governs every surface",
    applies: (p) =>
      p.startsWith(`${DESIGN_SUITE_DIR}/conformance/manifests/`) ||
      p === `${DESIGN_SUITE_DIR}/conformance/allowlist.json` ||
      p === `${DESIGN_SUITE_DIR}/conformance/testid-contract.json` ||
      p === `${DESIGN_SUITE_DIR}/conformance/surface-readiness.json` ||
      p === `${DESIGN_SUITE_DIR}/conformance-pins.json` ||
      p === `${DESIGN_SUITE_DIR}/conformance-predecessors.json`,
  },
  {
    id: "suite-config",
    why: "the suite or build configuration changes how every family runs",
    applies: (p) =>
      p.startsWith("tests/e2e/config/") ||
      p === "tsconfig.json" ||
      p === "components.json" ||
      /^(?:next|tailwind|postcss|playwright)\.config\.[cm]?[jt]s$/.test(p),
  },
  {
    id: "comparison-tooling",
    // The scripts the comparison job runs to build, seed and boot what it
    // compares (cinatra#6443). A change to one must be proved by the whole
    // suite, never skipped by it; a module they import widens through the
    // `tooling` reach the walk returns.
    why: "the comparison job runs this file to build, seed or boot what it compares",
    applies: (p) => COMPARISON_TOOLING.includes(p) || p === COMPARISON_DATA || p.startsWith(COMPARISON_ACTION),
  },
  {
    id: "selector",
    why: "the selection logic itself changed, so it must not narrow its own proof",
    applies: (p) => p === "scripts/ci/design-select.mjs",
  },
  {
    id: "selector-test",
    // The tests are what the selection is GUARANTEED to do. A change to them
    // changes that guarantee, and a run narrowed by the very logic under test
    // would prove the guarantee against a handful of families at most.
    why: "the selector's own unit suite defines what the selection may skip",
    applies: (p) => SELECTOR_TEST.test(p),
  },
  {
    id: "suite-workflow",
    // The workflow is the gate: it decides whether the suite runs at all, on
    // what boot, and which families the expensive job receives. It must not
    // certify its own selection with a narrowed run.
    why: "this workflow decides whether the suite runs at all and on what boot",
    applies: (p) => p === SUITE_WORKFLOW,
  },
];

/**
 * Widening reason for a changed path, or null.
 *
 * @param {string} path
 * @param {{reached?: ((path: string) => boolean) | null}} [context] the graph's
 *   reach; when given, a workspace package file no family reaches does not widen
 * @returns {WideningRule | null}
 */
export function wideningRuleFor(path, { reached = null } = {}) {
  return (
    WIDENING_RULES.find(
      (rule) => rule.applies(path) && !(rule.id === "workspace-package" && reached && !reached(path)),
    ) ?? null
  );
}

/**
 * Paths that COUNT AS UI even when no family's graph reaches them. A file the
 * graph reaches is UI by construction; this list only decides the "is there any
 * UI in this diff at all" question for files outside every graph.
 */
export function isUiPath(path, { reached = null } = {}) {
  if (wideningRuleFor(path, { reached })) return true;
  if (path.startsWith(`${APP_DIR}/`)) return true;
  if (path.startsWith(`${DESIGN_SUITE_DIR}/`)) return true;
  return false;
}

const defaultIo = {
  read: (rel) => {
    try {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    } catch {
      return null;
    }
  },
  exists: (rel) => existsSync(join(REPO_ROOT, rel)),
  list: (rel) => {
    try {
      return readdirSync(join(REPO_ROOT, rel), { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        directory: entry.isDirectory(),
      }));
    } catch {
      return [];
    }
  },
};

const defaultGit = (args) =>
  execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Comments out. A block comment that SHOWS an import (this repo has several,
 * e.g. a comment explaining a literal `import("...")` emission site) is not an
 * edge. The stripper is a regex, not a lexer, so it can also eat a real line
 * that merely CONTAINS a comment marker inside a string — which is why the
 * scan below reads the original source too and only ever uses the stripped
 * text to decide whether an UNRESOLVED specifier came from code or from prose.
 */
export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, "");
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /^[ \t]*import\s+["']([^"']+)["']/gm,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

const scanSpecifiers = (text) => {
  const found = new Set();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of text.matchAll(pattern)) found.add(match[1]);
  }
  return found;
};

/** Prose that only LOOKS like a specifier: an ellipsis, a gloss, a placeholder. */
const isPlaceholder = (specifier) =>
  /\.{3}/.test(specifier) || /\s/.test(specifier) || specifier.includes("<");

/**
 * Every import/require/dynamic-import specifier in a source file, each marked
 * with whether it was still there after the comments came out. Nothing the
 * original source contains is ever dropped (a missed edge is the unacceptable
 * error); the mark only decides whether an unresolvable one poisons the graph.
 */
export function importSpecifiers(source) {
  const inCode = scanSpecifiers(stripComments(source));
  // The union: the raw scan keeps an import the regex stripper would have eaten,
  // and the stripped scan keeps one the raw scan cannot see because a comment
  // sits inside the statement (`import { X } from /* why */ "@/lib/x"`).
  return [...new Set([...scanSpecifiers(source), ...inCode])].map((specifier) => ({
    specifier,
    inCode: inCode.has(specifier),
  }));
}

// SCRIPTS STARTED BY PATH (cinatra#6443). The app can run a repository script
// as a child process instead of importing it: `spawn(process.execPath,
// ["scripts/seed.mjs"])`, `path.join(process.cwd(), "scripts",
// "preview-capture", "isolated-render.mjs")`. A script run that way runs
// inside what the comparison draws, so it is an edge of the walk like an
// import. Read from the code with the comments out, in two forms:
//
//   * a string literal whose whole text is a path under `scripts/` with a
//     script extension, led by nothing, by "./" or by one template
//     placeholder (on one line or several) and a slash: "scripts/seed.mjs",
//     "./scripts/x.mjs", `${root}/scripts/x.mjs`;
//   * a join(...) or resolve(...) call (path.join, path.resolve) with a
//     "scripts" argument followed only by string literals (any quote, a
//     template without a placeholder) whose joined path ends in a script
//     extension.
//
// Such a call that goes on after "scripts" with anything else (a variable, a
// template with a placeholder), or that does not close, cannot be read fully:
// it is an unresolved edge and the selection runs every family.
//
// The path is read from the repository root (the app runs from it). A path
// that names no file is no edge: nothing at that path can run. Stated limits:
// a script file name with a space or a leading dot, a path under another
// folder than scripts/, and a path built from a variable in another form are
// not read.
const SCRIPT_FILE = /^scripts\/(?:[A-Za-z0-9_@-][A-Za-z0-9_.@-]*\/)*[A-Za-z0-9_@-][A-Za-z0-9_.@-]*\.(?:mjs|cjs|js|ts|sh)$/;
const SCRIPT_LITERAL = /["'`](?:\.\/|\$\{[^}]*\}\/)?(scripts\/[^"'`\s]+)["'`]/g;
const JOIN_CALL = /\b(?:join|resolve)\s*\(/g;
const PLAIN_LITERAL = /^(?:"([^"\n]*)"|'([^'\n]*)'|`([^`$]*)`)$/;

/** The top-level arguments of the call whose "(" ends at `open`, or null when the call does not close. */
function callArguments(code, open) {
  const args = [];
  let depth = 0;
  let current = "";
  for (let index = open; index < code.length; index += 1) {
    const char = code[index];
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < code.length && code[end] !== char) end += code[end] === "\\" ? 2 : 1;
      current += code.slice(index, end + 1);
      index = end;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) {
        args.push(current.trim());
        return args;
      }
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  return null;
}

/**
 * What a source file starts by path: {paths, unreadable}. `paths` are the
 * repository scripts in the two forms above; `unreadable` the path.join or
 * path.resolve calls with a "scripts" segment that cannot be read fully.
 */
export function scriptPathReading(source) {
  const code = stripComments(source);
  const found = new Set();
  const unreadable = [];
  for (const match of code.matchAll(SCRIPT_LITERAL)) found.add(match[1]);
  for (const match of code.matchAll(JOIN_CALL)) {
    const args = callArguments(code, match.index + match[0].length);
    const literal = (argument) => {
      const read = PLAIN_LITERAL.exec(argument ?? "");
      return read ? (read[1] ?? read[2] ?? read[3]) : null;
    };
    const at = args?.findIndex((argument) => literal(argument) === "scripts") ?? -1;
    if (args === null) {
      if (/["'`]scripts["'`]/.test(code.slice(match.index, match.index + 200))) {
        unreadable.push(code.slice(match.index, match.index + 80));
      }
      continue;
    }
    if (at === -1) continue;
    const segments = args.slice(at + 1).filter((argument) => argument !== "").map(literal);
    if (segments.some((segment) => segment === null)) {
      unreadable.push(`${match[0]}${args.join(", ")})`);
      continue;
    }
    found.add(["scripts", ...segments].join("/"));
  }
  return { paths: [...found].filter((path) => SCRIPT_FILE.test(path)), unreadable };
}

/** The repository scripts a source file starts by path, in the two forms above. */
export function scriptPaths(source) {
  return scriptPathReading(source).paths;
}

/**
 * Route literals a family drives by URL rather than by import: the fixture
 * routes themselves and the API routes those pages and drivers call (the
 * conformance harness seeds over one). Query and fragment stripped.
 */
export function routeLiterals(source) {
  const found = new Set();
  for (const match of source.matchAll(/["'`](\/[A-Za-z0-9._\-[\]/]*)/g)) {
    const route = match[1].split("?")[0].split("#")[0].replace(/\/+$/, "");
    if (ROUTE_LITERAL_PREFIXES.some((prefix) => route === prefix || route.startsWith(`${prefix}/`))) {
      found.add(route);
    }
  }
  return [...found];
}

const joinRelative = (fromFile, specifier) => {
  const parts = dirname(fromFile).split("/").filter(Boolean);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
};

const resolveCandidate = (base, io) => {
  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = `${base}${ext}`;
    if (candidate.endsWith("/")) continue;
    if (io.exists(candidate) && io.read(candidate) !== null) return candidate;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (ext === "") continue;
    const candidate = `${base}/index${ext}`;
    if (io.exists(candidate)) return candidate;
  }
  return null;
};

/**
 * Resolve one import specifier to a repo-relative file.
 * Returns {kind:"file"|"external"|"unresolved"}. An unresolved IN-REPO import
 * (relative or "@/") is never silently dropped — it fails the whole selection
 * open to the full suite.
 */
export function resolveSpecifier(
  specifier,
  fromFile,
  { io, aliases = aliasesFor(io), workspaces = workspacePackagesFor(io) },
) {
  const clean = specifier.split("?")[0];
  if (clean === "") return { kind: "external" };
  let base = null;
  let bases = null;
  if (clean.startsWith(".")) base = joinRelative(fromFile, clean);
  else if (aliases.exact.has(clean)) base = aliases.exact.get(clean);
  else {
    const alias = aliases.prefixes.find(([prefix]) => clean.startsWith(prefix));
    if (alias) base = `${alias[1]}${clean.slice(alias[0].length)}`;
  }
  if (base === null) {
    // A workspace package tsconfig does not name: resolved as the build does.
    const scoped = /^(@[^/]+\/[^/]+)(\/.+)?$/.exec(clean);
    const pkg = scoped ? workspaces.byName.get(scoped[1]) : undefined;
    if (pkg) {
      bases = workspaceBases(pkg, scoped[2] ? `.${scoped[2]}` : ".");
      if (bases === null) return { kind: "unresolved" };
    }
  }
  if (bases === null) {
    if (base === null) return { kind: "external" };
    bases = [base];
  }
  // Every target must resolve: one that does not is an edge gone nowhere known.
  const files = bases.map((candidate) => resolveCandidate(candidate, io));
  if (files.some((file) => file === null)) return { kind: "unresolved" };
  return { kind: "file", file: files[0], files };
}

/** The route page (and the layouts above it) a /design-fixtures route renders. */
const leavesIn = (dir, io, names = ROUTE_LEAF_NAMES) => {
  const files = [];
  for (const name of names) {
    for (const ext of ROUTE_LEAF_EXTENSIONS) {
      if (io.exists(`${dir}/${name}${ext}`)) files.push(`${dir}/${name}${ext}`);
    }
  }
  return files;
};

// The entries Next loads by name for every page, which nothing imports.
const APP_WIDE_ENTRIES = [
  "src/proxy",
  "src/middleware",
  "src/instrumentation",
  "src/instrumentation.node",
  "src/instrumentation.edge",
  `${APP_DIR}/not-found`,
  `${APP_DIR}/global-error`,
  `${APP_DIR}/error`,
  `${APP_DIR}/loading`,
  `${APP_DIR}/template`,
];

/** Every source file below a directory, at any depth; tests and test fixtures left out. */
const sourceFilesBelow = (dir, io) => {
  const files = [];
  for (const entry of io.list?.(dir) ?? []) {
    const path = `${dir}/${entry.name}`;
    if (TEST_OR_FIXTURE.test(entry.directory ? `${path}/` : path)) continue;
    if (entry.directory) files.push(...sourceFilesBelow(path, io));
    else if (ROUTE_LEAF_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) files.push(path);
  }
  return files;
};

// THE SUITE'S OWN SETUP (cinatra#6443). Before any family runs, Playwright
// loads the suite's configuration (DESIGN_CONFIG) and the global setup files
// it names by path (`repoPath("tests/e2e/design/seed-setup.ts")`), in the one
// job that compares every family. The configuration is read by a character
// scan (`stringLiterals`) that knows strings, template strings with their
// placeholders, line and block comments and regular expression literals, so a
// glob such as "**/*.spec.ts" is never read as a comment and a comment is
// never read as code. A root is a WHOLE string literal (a quoted string, or a
// template string without a placeholder) whose text is a repository path
// under src/, tests/, scripts/ or packages/ with a code extension, naming a
// file that exists. A configuration the scan cannot read to its end (an
// unclosed string, comment, template or regular expression) selects every
// family. Stated limits: a setup path built in another form (from a variable,
// or by suitePath with segments) and a path spelled with an escape sequence
// are not read; the test on THIS repository's configuration names the setup
// files it must find.
const SETUP_PATH = /^(?:src|tests|scripts|packages)\/[^\s"'`$\\]+\.(?:[cm]?[jt]s|[jt]sx)$/;
// The characters after which a "/" starts a regular expression, not a division.
const REGEX_AFTER = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|in|of|void|delete|throw|new|else|do|yield|await)$/;

/**
 * The whole string literals of a source file: {literals, complete}. `complete`
 * is false when the scan ends inside a string, a comment, a template string or
 * a regular expression literal. A literal keeps its text as written (escape
 * sequences not decoded).
 */
export function stringLiterals(source) {
  const literals = [];
  const incomplete = () => ({ literals, complete: false });
  // One entry per open template placeholder: the depth of "{" in its code.
  const placeholders = [];
  const length = source.length;
  // The rest of a template string from `start`: its text, and whether it ends
  // with "`" (closed) or with "${" (a placeholder opens). Null if unclosed.
  const templateFrom = (start) => {
    let text = "";
    for (let at = start; at < length; at += 1) {
      const char = source[at];
      if (char === "\\") {
        text += source.slice(at, at + 2);
        at += 1;
      } else if (char === "`") return { end: at + 1, text, closed: true };
      else if (char === "$" && source[at + 1] === "{") return { end: at + 2, text, closed: false };
      else text += char;
    }
    return null;
  };
  let previous = "";
  let index = 0;
  while (index < length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? length : end;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end === -1) return incomplete();
      index = end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      let text = "";
      let at = index + 1;
      while (at < length && source[at] !== char) {
        if (source[at] === "\n") return incomplete();
        if (source[at] === "\\") {
          text += source.slice(at, at + 2);
          at += 2;
        } else {
          text += source[at];
          at += 1;
        }
      }
      if (at >= length) return incomplete();
      literals.push(text);
      index = at + 1;
      previous = char;
      continue;
    }
    const closesPlaceholder = char === "}" && placeholders.length > 0 && placeholders.at(-1) === 0;
    if (char === "`" || closesPlaceholder) {
      if (closesPlaceholder) placeholders.pop();
      const template = templateFrom(index + 1);
      if (template === null) return incomplete();
      // Only a template with no placeholder at all is a whole literal.
      if (template.closed && char === "`") literals.push(template.text);
      if (!template.closed) placeholders.push(0);
      index = template.end;
      previous = "`";
      continue;
    }
    if (char === "/" && (previous === "" || REGEX_AFTER.has(previous) || REGEX_AFTER_WORD.test(source.slice(0, index).trimEnd()))) {
      let at = index + 1;
      let inClass = false;
      while (at < length) {
        const inner = source[at];
        if (inner === "\n") return incomplete();
        if (inner === "\\") at += 2;
        else {
          if (inner === "[") inClass = true;
          else if (inner === "]") inClass = false;
          else if (inner === "/" && !inClass) break;
          at += 1;
        }
      }
      if (at >= length) return incomplete();
      index = at + 1;
      while (index < length && /[a-z]/i.test(source[index])) index += 1;
      previous = ")";
      continue;
    }
    if (placeholders.length > 0 && char === "{") placeholders[placeholders.length - 1] += 1;
    if (placeholders.length > 0 && char === "}") placeholders[placeholders.length - 1] -= 1;
    previous = char;
    index += 1;
  }
  return { literals, complete: placeholders.length === 0 };
}

/**
 * The setup reach's roots, {roots, unreadable}: the suite's configuration and
 * the setup files it names by a whole path literal; `unreadable` is a reason
 * when the configuration cannot be read to its end (the selection then runs
 * every family).
 */
export function setupReading(io = defaultIo) {
  const source = io.read(DESIGN_CONFIG);
  if (source == null) return { roots: [], unreadable: null };
  const { literals, complete } = stringLiterals(source);
  if (!complete) return { roots: [DESIGN_CONFIG], unreadable: "the suite configuration could not be read to its end" };
  const named = literals.filter((text) => SETUP_PATH.test(text) && text !== DESIGN_CONFIG && io.exists(text));
  return { roots: [DESIGN_CONFIG, ...new Set(named)], unreadable: null };
}

/** The roots of the setup reach: the suite's configuration and the setup files it names by a path literal. */
export function setupRoots(io = defaultIo) {
  return setupReading(io).roots;
}

/** The roots of the sample reach: every file under the sample routes, the layouts above them, the app-wide entries. */
export function sampleRoots(io = defaultIo) {
  const entries = APP_WIDE_ENTRIES.flatMap((base) =>
    ROUTE_LEAF_EXTENSIONS.map((ext) => `${base}${ext}`).filter((file) => io.exists(file)),
  );
  return [...sourceFilesBelow(`${APP_DIR}${FIXTURE_ROUTE_ROOT}`, io), ...routeFiles(FIXTURE_ROUTE_ROOT, io), ...entries];
}

/** Every route/page implementation below a directory, dynamic segments included. */
const leavesBelow = (dir, io, depth = 0) => {
  const files = [];
  for (const entry of io.list?.(dir) ?? []) {
    if (!entry.directory) continue;
    const child = `${dir}/${entry.name}`;
    files.push(...leavesIn(child, io));
    if (depth < ROUTE_SUBTREE_DEPTH) files.push(...leavesBelow(child, io, depth + 1));
  }
  return files;
};

export function routeFiles(route, io) {
  const segments = route.split("/").filter(Boolean);
  const files = [];
  // Depth 0 is src/app itself: the ROOT layout wraps every route, and the modules
  // it imports (the providers, the theme) render on every fixture page.
  for (let depth = 0; depth <= segments.length; depth += 1) {
    const dir = [APP_DIR, ...segments.slice(0, depth)].join("/");
    for (const ext of ROUTE_LEAF_EXTENSIONS) {
      if (io.exists(`${dir}/layout${ext}`)) files.push(`${dir}/layout${ext}`);
    }
  }
  const dir = [APP_DIR, ...segments].join("/");
  // page.* for a rendered route, route.* for an endpoint a family calls — every
  // extension the app router accepts, not a hand-picked three.
  const exact = leavesIn(dir, io);
  files.push(...exact);
  // A URL built from a template truncates to its literal prefix (`/api/things/
  // ${id}` -> "/api/things"), so the implementation sits BELOW this directory in
  // a dynamic segment. When the prefix itself has no leaf, take every leaf
  // beneath it — over-selection is the safe direction, silence is not.
  // Only below a route that is already specific: enumerating a ROOT ("/api",
  // "/design-fixtures") would put every page in every family and narrow nothing.
  // A root literal is handled instead by routeCovers on the changed file itself,
  // and by the fixture-route fallback that widens for an unimported fixture file.
  if (exact.length === 0 && segments.length >= 2) files.push(...leavesBelow(dir, io));
  return files;
}

/**
 * One family per spec file: the set of repo files that family can render.
 * Seeded with the spec file, grown through its imports and through the
 * /design-fixtures route pages named anywhere in the growing set (a spec
 * navigates by URL, not by import, so the route literal IS the edge).
 */
export function buildFamilies({ specFiles, io = defaultIo }) {
  const families = new Map();
  const familyRoutes = new Map();
  const unresolved = [];
  const aliases = aliasesFor(io);
  if (aliases.failed) unresolved.push({ from: TSCONFIG, specifier: aliases.failed });
  const workspaces = workspacePackagesFor(io);
  if (workspaces.failed) unresolved.push({ from: WORKSPACE_DIR, specifier: workspaces.failed });
  // One walk: the files `seeds` reach by import and, when `routes` is given, by
  // the route literals they name. Then, from that reach, the scripts its files
  // start by path and everything those reach (`followScripts`).
  const grow = (queue, seen, routes, followScripts) => {
    while (queue.length > 0) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const source = io.read(file);
      if (source == null) continue;
      for (const { specifier, inCode } of importSpecifiers(source)) {
        const resolved = resolveSpecifier(specifier, file, { io, aliases, workspaces });
        if (resolved.kind === "file") queue.push(...resolved.files);
        else if (resolved.kind === "unresolved" && inCode && !isPlaceholder(specifier)) {
          unresolved.push({ from: file, specifier });
        }
      }
      if (followScripts) queue.push(...scriptsStartedBy(file, source));
      if (!routes) continue;
      for (const route of routeLiterals(source)) {
        routes.add(route);
        for (const routeFile of routeFiles(route, io)) queue.push(routeFile);
      }
    }
    return seen;
  };
  const scriptsStartedBy = (file, source) => {
    const { paths, unreadable } = scriptPathReading(source);
    for (const run of unreadable) {
      unresolved.push({ from: file, specifier: `a script path it cannot read fully (${run.replace(/\s+/g, " ")})` });
    }
    return paths.filter((script) => io.exists(script));
  };
  // The reach without the script edge is kept beside the reach with it, so
  // the selection can take the union of both: the edge only ever adds.
  const walk = (seeds, routes = null, baseRoutes = null) => {
    const base = grow([...seeds], new Set(), baseRoutes, false);
    if (routes && baseRoutes) for (const route of baseRoutes) routes.add(route);
    const started = [];
    for (const file of base) {
      const source = io.read(file);
      if (source != null) started.push(...scriptsStartedBy(file, source));
    }
    return { base, all: grow(started, new Set(base), routes, true) };
  };
  const baseFamilies = new Map();
  const baseRoutes = new Map();
  for (const spec of specFiles) {
    const routes = new Set();
    const before = new Set();
    const reach = walk([spec], routes, before);
    families.set(spec, reach.all);
    familyRoutes.set(spec, routes);
    baseFamilies.set(spec, reach.base);
    baseRoutes.set(spec, before);
  }
  // What the comparison job itself runs, and every module that reaches by
  // import (cinatra#6443): a node process, so imports only, no route literals.
  const tooling = walk(COMPARISON_TOOLING);
  // EVERY design sample page is a root, whether or not a family's route literal
  // names it (the review of #6445): a family can open a page by a path it builds
  // at run time (`${HARNESS_PATH}/upload`), which no literal shows. So every file
  // under the sample routes, the layouts above them, and the entries Next loads
  // by name for every page are walked too; a changed file reached only from
  // these runs every family, because it cannot be attributed to one.
  const samples = walk(sampleRoots(io), new Set(), new Set());
  // The suite's configuration and global setups, run before every family: by
  // import and by the route literals they call, like a sample page.
  const setupRead = setupReading(io);
  if (setupRead.unreadable) unresolved.push({ from: DESIGN_CONFIG, specifier: setupRead.unreadable });
  const setup = walk(setupRead.roots, new Set(), new Set());
  return {
    families,
    routes: familyRoutes,
    unresolved,
    tooling: tooling.all,
    samples: samples.all,
    setup: setup.all,
    // The same reach without the script edge (the selection's other half).
    base: {
      families: baseFamilies,
      routes: baseRoutes,
      tooling: tooling.base,
      samples: samples.base,
      setup: setup.base,
    },
  };
}

/**
 * The app route a changed file lives on: src/app/api/things/[id]/route.ts is
 * "/api/things/[id]". Route groups "(x)" and parallel slots "@x" are not URL
 * segments and drop out.
 */
export function appRoutePath(path) {
  if (!path.startsWith(`${APP_DIR}/`)) return null;
  const parts = path.slice(APP_DIR.length + 1).split("/");
  parts.pop();
  const segments = parts.filter(
    (segment) => !(segment.startsWith("(") && segment.endsWith(")")) && !segment.startsWith("@"),
  );
  return `/${segments.join("/")}`;
}

/** Does a route literal a family drives cover the route a changed file is on? */
export function routeCovers(literal, route) {
  return route === literal || route.startsWith(`${literal}/`);
}

/**
 * The specs that own a suite file the import graph cannot see (a corpus, a
 * golden, an asset read at runtime): every spec under the NEAREST enclosing
 * directory that has one. Directories above the suite root are not "nearest" —
 * a file that lands there is nobody's, and the caller widens instead.
 */
export function specsUnderNearestDir(path, specs) {
  let dir = path.slice(0, path.lastIndexOf("/"));
  while (dir.length > DESIGN_SUITE_DIR.length) {
    const local = specs.filter((spec) => spec.startsWith(`${dir}/`));
    if (local.length > 0) return local;
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
  return [];
}

// Explicit, measured component exception. Both production importers are
// ordinary static imports; the pinned graph reaches its card fixture families.
// Never generalize this to src/components/** or a workspace package wholesale.
const GRAPH_COVERED_COMPONENTS = new Set([
  "src/components/extension-card-icon-image.tsx",
]);

// WHAT DRAWS NOTHING (cinatra#3748). This changes what the design suite runs:
// a changed path of one of these three kinds can change no page, so it is set
// aside before the rest of the diff is judged, and a diff made only of such
// paths runs no family. Every other path keeps today's reading.
//
//   * test-file: a path under `__tests__/`, a name ending `.test.ts`,
//     `.test.tsx` or `.test.mjs`, or a path under `__fixtures__/` — but never the
//     selection's own proofs (the selector, its suites, the workflow), never a
//     file of the design suite itself, and never a file a family's graph
//     reaches (a fixture that production source imports feeds a drawn module).
//   * generated-server-map: exactly the generated SERVER map of the extensions.
//     The client map and every other generated file keep today's reading.
//   * extension-lock: one of the two extension locks, only when the lock
//     evidence below reads every pin the change moves as crossing pack files
//     that all draw nothing. Any other answer keeps today's reading (all
//     families).
const GENERATED_SERVER_MAP = "src/lib/generated/extensions.server.ts";
const EXTENSION_LOCKS = new Set([
  "cinatra-dev-extensions.lock.json",
  "cinatra-required-extensions.lock.json",
]);
const TEST_OR_FIXTURE = /(?:^|\/)__tests__\/|\.test\.(?:ts|tsx|mjs)$|(?:^|\/)__fixtures__\//;
const OWN_PROOF_RULES = new Set(["selector", "selector-test", "suite-workflow"]);

/**
 * The rule under which a changed path draws nothing, or null.
 *
 * @param {string} path
 * @param {{inAnyFamily?: (path: string) => boolean, readLock?: (lock: string) => string | null}} [context]
 * @returns {"test-file" | "generated-server-map" | "extension-lock" | null}
 */
export function drawsNothingRule(path, { inAnyFamily = () => true, readLock = () => "no lock evidence" } = {}) {
  if (TEST_OR_FIXTURE.test(path)) {
    if (OWN_PROOF_RULES.has(wideningRuleFor(path)?.id)) return null;
    if (path.startsWith(`${DESIGN_SUITE_DIR}/`)) return null;
    if (inAnyFamily(path)) return null;
    return "test-file";
  }
  if (path === GENERATED_SERVER_MAP) return "generated-server-map";
  if (EXTENSION_LOCKS.has(path) && readLock(path) === null) return "extension-lock";
  return null;
}

// THE KIND OF A CHANGED FILE OUTSIDE EVERY GRAPH (cinatra#6443). Asked only of
// a file no family's graph reaches and no widening rule or suite path claims.
//
//   * "draws-nothing": a script under scripts/, a test, a CI helper file under
//     .github/, the unit-test configuration, a known repository metadata file,
//     or documentation outside the two source trees;
//   * "graph-read": a code or data file under src/ or packages/<name>/src/ —
//     the graph reads every such file a drawn file imports, so outside every
//     graph it is not drawn;
//   * null: a kind this selector does not know — the caller runs every family.
const GRAPH_READ_FILE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;
const SOURCE_TREE = /^(?:src|packages\/[^/]+\/src)\//;
const DRAWS_NOTHING_TREE = /^(?:scripts|docs|tests|vitest|\.github)\//;
const TEST_DIR = /(?:^|\/)(?:__tests__|tests)\//;
const TEST_NAME = /\.test\.[A-Za-z0-9]+$/;
const ROOT_METADATA = new Set([
  "LICENSE",
  "CODEOWNERS",
  ".gitignore",
  ".gitleaksignore",
  ".trufflehog-exclude",
  ".env.example",
  ".mcp.json",
  "Makefile",
  "knip.json",
  "renovate.json",
  "eslint.config.mjs",
  "vitest.config.ts",
  "vitest.placeholder-db-url.ts",
]);

/**
 * @param {string} path a changed file no family's graph reaches
 * @returns {"draws-nothing" | "graph-read" | null}
 */
export function fileKind(path) {
  if (SOURCE_TREE.test(path)) {
    if (TEST_DIR.test(path) || TEST_NAME.test(path)) return "draws-nothing";
    return GRAPH_READ_FILE.test(path) ? "graph-read" : null;
  }
  if (DRAWS_NOTHING_TREE.test(path) || ROOT_METADATA.has(path)) return "draws-nothing";
  if (TEST_DIR.test(path) || TEST_NAME.test(path) || path.endsWith(".md")) return "draws-nothing";
  return null;
}

// THE LOCK EVIDENCE: the approval gate's lock reading, rule for rule, over the
// pinned companion checkouts the `select` job already has (each pack at
// extensions/<scope>/<name>, detached at the head's pin). It reads with local
// git alone — never a fetch, never the network — and every doubt is a reason.
//
// The pack rule, its patterns copied verbatim from the gate's lock evidence.
const TEST_PATH = /(^|\/)__tests__\/|\.(test|spec|stories)\./;
const NON_UI_DIR = /^(\.github\/|ci\/|scripts\/|tests\/|src\/lib\/test-support\/)/;
const PACK_DRAWN_FILE = /\.(tsx|jsx|vue|svelte|css|scss|sass|less|html|hbs|mdx|svg)$/i;
const ASSET_EXT = /\.(png|jpe?g|webp|gif|avif|ico|woff2?|ttf|otf|mp4|webm)$/i;
const PACK_DRAWN_DIR =
  /(^|\/)(renderers|components|views|ui|styles|templates|assets|icons|images|fonts|screens|displays?|pages|app|public|static|locales|translations|tokens|themes)\//i;
const PACK_OWNER = "cinatra-ai";
const PACK_NAME = /^[A-Za-z0-9_.-]+$/;
const PIN_SHA = /^[0-9a-f]{40}$/;
const PLAIN_REPO = /^[^/\s]+\/[^/\s]+$/;
const COMPARE_BOUND = 300;
const SCOPED_PACKAGE = /^@([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/;

/** Is a pack file drawn, by the gate's pack rule? */
export function packDrawn(path) {
  if (TEST_PATH.test(path) || NON_UI_DIR.test(path)) return false;
  return PACK_DRAWN_FILE.test(path) || ASSET_EXT.test(path) || PACK_DRAWN_DIR.test(path);
}

/** A lock at one revision: {pins: Map(repo -> entry), document} or {error}. */
function lockAt(git, revision, lock) {
  let document;
  try {
    document = JSON.parse(git(["show", `${revision}:${lock}`]));
  } catch (error) {
    return { error: error.message.split("\n")[0] };
  }
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    return { error: "it is not a JSON object" };
  }
  if (!Array.isArray(document.packages)) return { error: "its packages are not a list" };
  const pins = new Map();
  for (const entry of document.packages) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: "a package is not an object" };
    }
    if (typeof entry.repo !== "string" || typeof entry.resolvedSha !== "string") {
      return { error: "a package names no repo or no resolvedSha" };
    }
    if (!PLAIN_REPO.test(entry.repo)) return { error: `a package names no plain repo (${entry.repo})` };
    if (pins.has(entry.repo)) return { error: `${entry.repo} is pinned twice` };
    pins.set(entry.repo, entry);
  }
  return { pins, document };
}

/** JSON with every object's keys sorted, so key order never reads as a change. */
const canonical = (value) =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

const withoutPins = (document) =>
  canonical({ ...document, packages: document.packages.map((entry) => ({ ...entry, resolvedSha: "" })) });

/** `git diff --name-status -z` rows as lists of names (the old name too for a rename or copy). */
function nameStatusRows(output) {
  const fields = output.split("\0");
  const rows = [];
  let index = 0;
  while (index < fields.length && fields[index] !== "") {
    const status = fields[index];
    const count = /^[RC]/.test(status) ? 2 : 1;
    const names = fields.slice(index + 1, index + 1 + count);
    if (names.length !== count || names.some((name) => !name)) {
      throw new Error(`an unreadable name-status row after ${status}`);
    }
    rows.push(names);
    index += 1 + count;
  }
  return rows;
}

/**
 * The pack files a moved pin crosses, read in its companion checkout: from the
 * old pin to the new one, and — when the pin moved back or across — the changes
 * on both sides since their merge base, united. {rows} or {reason}.
 */
function packFilesBetween(git, entry, before, after) {
  const scoped = SCOPED_PACKAGE.exec(String(entry.packageName ?? ""));
  if (!scoped) return { reason: `the pin of ${entry.repo} names no extension checkout` };
  const checkout = `extensions/${scoped[1]}/${scoped[2]}`;
  try {
    // The checkout's own repository, not the application around it.
    if (git(["-C", checkout, "rev-parse", "--git-dir"]).trim() !== ".git") throw new Error("not a repository");
  } catch {
    return { reason: `the checkout ${checkout} is absent` };
  }
  for (const sha of [before, after]) {
    try {
      git(["-C", checkout, "cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      return { reason: `the pin ${short(sha)} of ${entry.repo} is absent from its checkout ${checkout}` };
    }
  }
  try {
    const base = git(["-C", checkout, "merge-base", before, after]).trim();
    if (!PIN_SHA.test(base)) return { reason: `the pins of ${entry.repo} have no merge base` };
    const diff = (end) => nameStatusRows(git(["-C", checkout, "diff", "--name-status", "-M", "-z", base, end]));
    const rows = new Map();
    for (const names of [...diff(after), ...(base === before ? [] : diff(before))]) {
      rows.set(names.join("\0"), names);
    }
    return { rows: [...rows.values()] };
  } catch (error) {
    return { reason: `git could not compare the pins of ${entry.repo} (${error.message.split("\n")[0]})` };
  }
}

/**
 * THE LOCK EVIDENCE for one extension lock over the change's range: null when
 * every pin the change moves crosses pack files that all draw nothing, else the
 * reason it does not — the approval gate's refusals, in the gate's order.
 *
 * @param {{lock: string, range: {base: string, head: string} | null, git?: (args: string[]) => string}} input
 * @returns {string | null}
 */
export function lockEvidence({ lock, range, git = defaultGit }) {
  if (!EXTENSION_LOCKS.has(lock)) return `${lock} is not an extension lock`;
  if (!range || !range.base || !range.head) {
    return "no range was handed to the selection, so the pins the change moves are unknown";
  }
  try {
    const status = git(["diff", "--name-status", "--no-renames", "-z", range.base, range.head, "--", lock])
      .split("\0")
      .filter(Boolean);
    if (status.length !== 2 || status[0] !== "M" || status[1] !== lock) {
      return `the lock is not modified in the range (${status[0] ?? "unchanged"})`;
    }
    // A local run also judges the working tree; a lock edited there is not the
    // lock the range shows, so it is a doubt.
    if (git(["status", "--porcelain", "--", lock]).trim() !== "") {
      return "the lock has uncommitted changes the range does not show";
    }
  } catch (error) {
    return `git could not read the lock's status (${error.message.split("\n")[0]})`;
  }
  const before = lockAt(git, range.base, lock);
  if (before.error) return `the lock cannot be read at the base (${before.error})`;
  const after = lockAt(git, range.head, lock);
  if (after.error) return `the lock cannot be read at the head (${after.error})`;
  const added = [...after.pins.keys()].find((repo) => !before.pins.has(repo));
  if (added) return `the lock adds the pin of ${added}`;
  const removed = [...before.pins.keys()].find((repo) => !after.pins.has(repo));
  if (removed) return `the lock removes the pin of ${removed}`;
  if (withoutPins(before.document) !== withoutPins(after.document)) {
    return "the lock changes more than the commits it pins";
  }
  for (const [repo, entry] of after.pins) {
    const old = before.pins.get(repo).resolvedSha;
    const now = entry.resolvedSha;
    if (old === now) continue;
    const [owner, name, ...rest] = repo.split("/");
    if (owner !== PACK_OWNER || rest.length > 0 || !PACK_NAME.test(name ?? "")) return `${repo} is an unknown pack`;
    if (!PIN_SHA.test(old) || !PIN_SHA.test(now)) return `the pin of ${repo} is unreadable`;
    const crossed = packFilesBetween(git, entry, old, now);
    if (crossed.reason) return crossed.reason;
    if (crossed.rows.length >= COMPARE_BOUND) {
      return `the compare of ${repo} from ${short(old)} to ${short(now)} is truncated (${crossed.rows.length} files)`;
    }
    const drawn = crossed.rows.flat().find(packDrawn);
    if (drawn !== undefined) return `the pin of ${repo} moves across ${drawn}, which the pack rule reads as drawn`;
  }
  return null;
}

const allResult = (families, summary) => ({
  mode: "all",
  specs: [...families.keys()],
  reasons: [],
  summary,
});

/**
 * The decision. `changedFiles` are repo-relative paths from the diff.
 * mode "all" | "subset" | "none"; "none" means Playwright must not start.
 *
 * With `base` (the reach without the script edge, from buildFamilies) it is
 * the union of the decision over that reach and the decision over the whole
 * reach, so the script edge can add families but never remove one.
 */
export function selectFamilies({ base = null, ...input }) {
  const now = selectOnce(input);
  if (!base) return now;
  const before = selectOnce({ ...input, ...base });
  if (now.mode === "all") return now;
  if (before.mode === "all") return before;
  if (before.mode === "none") return now;
  if (now.mode === "none") return before;
  const picked = new Map([...now.reasons, ...before.reasons].reverse().map((reason) => [reason.family, reason]));
  const reasons = [...input.families.keys()].filter((spec) => picked.has(spec)).map((spec) => picked.get(spec));
  if (reasons.length === now.reasons.length) return now;
  return {
    mode: "subset",
    specs: reasons.map((reason) => reason.family),
    reasons,
    summary: `design suite: ${reasons.length} of ${input.families.size} spec families selected`,
  };
}

function selectOnce({
  changedFiles,
  families,
  routes = new Map(),
  unresolved = [],
  lockReading = null,
  tooling = new Set(),
  samples = new Set(),
  setup = new Set(),
}) {
  // An unresolved in-repo import means the walk does not know where that edge
  // went — so it cannot know that ANY changed file is outside the graph, not
  // even a documentation-only one. An untrustworthy graph widens first and
  // asks no further questions.
  if (unresolved.length > 0) {
    const first = unresolved[0];
    return allResult(
      families,
      `design suite: running ALL families — the import "${first.specifier}" in ${first.from} ` +
        `could not be resolved, so the graph is not trustworthy`,
    );
  }

  const inAnyFamily = (path) => [...families.values()].some((files) => files.has(path));
  // Reached by a family, or only from a sample page, an app-wide entry or the
  // suite's own setup.
  const reachedAny = (path) => inAnyFamily(path) || samples.has(path) || setup.has(path);
  // The lock evidence is read once per lock; a reading that throws is a doubt.
  const lockAnswers = new Map();
  const readLock = (lock) => {
    if (!lockAnswers.has(lock)) {
      let answer;
      try {
        answer = typeof lockReading === "function" ? lockReading(lock) : "no lock evidence was handed to the selection";
      } catch (error) {
        answer = `the lock evidence failed (${error.message})`;
      }
      lockAnswers.set(lock, answer === null ? null : String(answer));
    }
    return lockAnswers.get(lock);
  };
  const quiet = new Map();
  const judged = [];
  for (const path of changedFiles) {
    const rule = drawsNothingRule(path, { inAnyFamily: reachedAny, readLock });
    if (rule) quiet.set(rule, (quiet.get(rule) ?? 0) + 1);
    else judged.push(path);
  }
  const quietCount = changedFiles.length - judged.length;
  const note =
    quietCount === 0
      ? ""
      : ` (${quietCount} read as drawing nothing: ${[...quiet].map(([rule, n]) => `${rule} ${n}`).join(", ")})`;
  const withNote = (result) => ({ ...result, summary: `${result.summary}${note}` });

  // An empty change list says nothing about what the change draws (cinatra#6443).
  if (changedFiles.length === 0) {
    return allResult(families, "design suite: running ALL families — the change lists no files");
  }
  const reached = reachedAny;
  const runByComparison = judged.find((path) => tooling.has(path));
  if (runByComparison !== undefined) {
    return withNote(
      allResult(
        families,
        `design suite: running ALL families — ${runByComparison}: a module the comparison job runs ` +
          "to build, seed or boot what it compares",
      ),
    );
  }
  // The suite's configuration or a global setup runs this file before every
  // family, and no family reaches it, so it cannot be attributed to one.
  const runBySetup = judged.find((path) => setup.has(path) && !inAnyFamily(path));
  if (runBySetup !== undefined) {
    return withNote(
      allResult(
        families,
        `design suite: running ALL families — ${runBySetup}: the suite's configuration or a global setup ` +
          "runs it before every family, and no family reaches it",
      ),
    );
  }
  const uiFiles = judged.filter((path) => isUiPath(path, { reached }) || reachedAny(path));
  // A file outside every graph and every rule whose kind this selector does not
  // know cannot be shown to draw nothing (cinatra#6443).
  const unknown = judged.find((path) => !uiFiles.includes(path) && fileKind(path) === null);
  if (unknown !== undefined) {
    return withNote(
      allResult(
        families,
        `design suite: running ALL families — ${unknown}: a file kind the selection does not know, ` +
          "so it cannot show that the change draws nothing",
      ),
    );
  }
  if (uiFiles.length === 0) {
    return withNote({
      mode: "none",
      specs: [],
      reasons: [],
      summary: `design suite: no UI change in ${changedFiles.length} files — skipped`,
    });
  }

  for (const path of uiFiles) {
    const rule = wideningRuleFor(path, { reached });
    const coveredComponent = GRAPH_COVERED_COMPONENTS.has(path) && inAnyFamily(path);
    if (rule && !coveredComponent) {
      const lockNote = EXTENSION_LOCKS.has(path) ? ` (the lock evidence: ${readLock(path)})` : "";
      return withNote(allResult(families, `design suite: running ALL families — ${path}: ${rule.why}${lockNote}`));
    }
  }

  const picked = new Map();
  const pick = (spec, because) => {
    if (!picked.has(spec)) picked.set(spec, because);
  };
  for (const path of uiFiles) {
    let matched = false;
    for (const [spec, files] of families) {
      if (files.has(path)) {
        pick(spec, path);
        matched = true;
      }
    }
    // NOT "continue" on a match: family A can reach this file by import while
    // family B reaches the same file only by URL. Both must be picked.
    // The graph walks IMPORTS; a family also reaches a route by URL, and a URL
    // built from a template (`/api/things/${id}`) truncates to its literal
    // prefix. So a changed app file whose own route sits under a route literal
    // a family drives belongs to that family, dynamic segment or not.
    const route = appRoutePath(path);
    if (route) {
      for (const [spec, driven] of routes) {
        if ([...driven].some((literal) => routeCovers(literal, route))) {
          pick(spec, path);
          matched = true;
        }
      }
    }
    if (matched) continue;
    if (samples.has(path)) {
      return withNote(
        allResult(
          families,
          `design suite: running ALL families — ${path} is reached only from a design sample page or an ` +
            "app-wide entry that no family's route literal names, so it cannot be attributed",
        ),
      );
    }
    // A file the graph cannot reach but that still belongs to the suite: a
    // corpus/golden/asset read at RUNTIME, not imported. Locality decides —
    // every spec at or below its own directory — and a file with no spec below
    // it, or a fixture-route asset, widens rather than disappears.
    if (path.startsWith(`${DESIGN_SUITE_DIR}/`)) {
      const local = specsUnderNearestDir(path, [...families.keys()]);
      if (local.length === 0) {
        return withNote(
          allResult(
            families,
            `design suite: running ALL families — ${path} is in the suite but no family imports it ` +
              `and no spec sits under its own directory`,
          ),
        );
      }
      for (const spec of local) pick(spec, path);
      continue;
    }
    if (path.startsWith(`${APP_DIR}/design-fixtures/`)) {
      return withNote(
        allResult(families, `design suite: running ALL families — ${path} is a fixture-route file no family imports`),
      );
    }
  }

  const reasons = [...families.keys()]
    .filter((spec) => picked.has(spec))
    .map((spec) => ({ family: spec, because: picked.get(spec) }));
  if (reasons.length === 0) {
    const noun = uiFiles.length === 1 ? "file" : "files";
    return withNote({
      mode: "none",
      specs: [],
      reasons: [],
      summary:
        `design suite: ${uiFiles.length} changed UI ${noun}, but no design family renders ` +
        `${uiFiles.length === 1 ? "it" : "any of them"} — skipped`,
    });
  }
  return withNote({
    mode: "subset",
    specs: reasons.map((reason) => reason.family),
    reasons,
    summary: `design suite: ${reasons.length} of ${families.size} spec families selected`,
  });
}

const MAIN_REFS = new Set(["main", "refs/heads/main"]);
const ALWAYS_ALL_EVENTS = new Set(["push", "workflow_dispatch", "schedule"]);
// The merge queue is NOT in that set (engineering#658 item 1). GitHub applies
// no `paths:` filter to a merge_group event, so the queue fires this suite on
// every candidate; widening to ALL there would pay the whole suite on a
// docs-only group. The candidate carries its own base and head, which is an
// honest diff — so it is used as one, and the widening stays only for the
// events that genuinely have no range (a push, a dispatch, a schedule).
const QUEUE_EVENT = "merge_group";
// A pull_request run's HEAD is the merge ref, not the change (cinatra#3667).
const PULL_REQUEST_EVENT = "pull_request";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const short = (rev) => (FULL_SHA.test(rev) ? rev.slice(0, 12) : rev);

/**
 * The pull request's head commit, as this run's event payload names it: {sha}
 * or {error}. An absent or unreadable payload, or one that names no full commit
 * id, is an error the caller widens on. The head is never guessed.
 */
function pullRequestHead({ env, readFile }) {
  const eventPath = (env.GITHUB_EVENT_PATH ?? "").trim();
  if (eventPath === "") {
    return { error: "the pull_request event payload is absent (GITHUB_EVENT_PATH is not set)" };
  }
  let payload;
  try {
    payload = JSON.parse(readFile(eventPath, "utf8"));
  } catch (error) {
    return { error: `the pull_request event payload could not be read (${error.message})` };
  }
  const sha = payload?.pull_request?.head?.sha;
  if (typeof sha !== "string" || !FULL_SHA.test(sha.toLowerCase())) {
    return { error: "the pull_request event payload names no pull_request.head.sha" };
  }
  return { sha: sha.toLowerCase() };
}

/**
 * The diff to classify. Returns {mode:"all", reason} whenever the diff cannot
 * be computed honestly, and {mode:"diff", files, reason, mergeBase, head}
 * otherwise (the range's two ends, which the lock evidence reads). A
 * pull_request run in CI reads the pull request's own range (its head from the
 * event payload); every other run reads HEAD against its merge base with the base.
 */
export function resolveChangedFiles({
  env = process.env,
  git = defaultGit,
  readFile = readFileSync,
} = {}) {
  if ((env.DESIGN_SELECT ?? "").trim() === "all") {
    return { mode: "all", files: [], reason: "DESIGN_SELECT=all (documented override)" };
  }
  // A refresh run rewrites baselines/goldens: it must see every family, or it
  // would leave the families it skipped stale.
  const refresh = ["RENDER_PARITY_UPDATE", "RENDER_PARITY_VISUAL"].find(
    (name) => (env[name] ?? "").trim() !== "",
  );
  if (refresh) {
    return { mode: "all", files: [], reason: `${refresh} is set (a golden refresh run)` };
  }
  const ref = env.GITHUB_REF_NAME ?? env.GITHUB_REF ?? "";
  if (MAIN_REFS.has(ref)) {
    return { mode: "all", files: [], reason: "the ref is main" };
  }
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (ALWAYS_ALL_EVENTS.has(event)) {
    return { mode: "all", files: [], reason: `the event is ${event}` };
  }

  const configured = (env.DESIGN_SELECT_DIFF_BASE ?? "").trim();
  if (event === QUEUE_EVENT && configured === "") {
    // A queue candidate whose group base was not handed in cannot be diffed
    // honestly, and a suite that stops running while reporting success is the
    // one unacceptable outcome — so it widens rather than skips.
    return {
      mode: "all",
      files: [],
      reason: `the event is ${QUEUE_EVENT} and no group base was recorded`,
    };
  }
  const baseBranch = (env.GITHUB_BASE_REF ?? "").trim() || "main";
  const base = configured || `origin/${baseBranch}`;

  const resolves = () => {
    try {
      git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };

  try {
    if (!resolves()) {
      try {
        git(["fetch", "--no-tags", "--depth=200", "origin", baseBranch]);
      } catch {
        /* a shallow-fetch failure is not fatal on its own — the recheck decides */
      }
      if (!resolves()) {
        return {
          mode: "all",
          files: [],
          reason: `the diff base ${base} does not resolve in this checkout`,
        };
      }
    }
    // The head of the range. A pull_request run in CI takes the head the event
    // payload names, and only when HEAD is the merge of exactly that head;
    // anything else it finds is a doubt, and a doubt widens.
    let head = "HEAD";
    if (env.CI && event === PULL_REQUEST_EVENT) {
      const own = pullRequestHead({ env, readFile });
      if (own.error) {
        return {
          mode: "all",
          files: [],
          reason: `${own.error}, so the pull request's own range is unknown`,
        };
      }
      const [checkout = "", ...parents] = git(["rev-list", "--parents", "-n", "1", "HEAD"])
        .trim()
        .split(/\s+/);
      if (parents.length !== 2) {
        const count = `${parents.length} parent${parents.length === 1 ? "" : "s"} visible`;
        return {
          mode: "all",
          files: [],
          reason:
            `the checkout ${short(checkout)} is not a two-parent merge commit (${count}), ` +
            `so the pull request head ${short(own.sha)} cannot be matched to it`,
        };
      }
      if (parents[1].toLowerCase() !== own.sha) {
        return {
          mode: "all",
          files: [],
          reason:
            `the checkout ${short(checkout)} merges ${short(parents[1])}, ` +
            `not the pull request head ${short(own.sha)} the event names`,
        };
      }
      head = own.sha;
    }
    const mergeBase = git(["merge-base", base, head]).trim();
    if (mergeBase === "") {
      return { mode: "all", files: [], reason: `no merge base with ${base}` };
    }
    // Both names of a renamed file: the old path is a change too (a family
    // that drew it no longer can), and the default diff lists only the new one.
    const files = new Set(
      git(["diff", "--name-only", "--no-renames", mergeBase, head])
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    );
    if (!env.CI) {
      // A local dry run should judge the working tree the developer actually
      // has, not only what is committed.
      for (const line of git(["status", "--porcelain"]).split("\n")) {
        const path = line.slice(3).trim();
        for (const name of path.split(" -> ")) if (name) files.add(name);
      }
    }
    const reason =
      head === "HEAD"
        ? `diff against ${base} (${mergeBase})`
        : `${short(mergeBase)}..${short(head)}, the pull request's own commits ` +
          `(merge base with ${short(base)})`;
    return { mode: "diff", files: [...files], reason, mergeBase, head };
  } catch (error) {
    return { mode: "all", files: [], reason: `git could not compute the diff (${error.message})` };
  }
}

/** Every spec file in the design suite, sorted — one family each. */
export function discoverSpecFiles({ io = defaultIo, root = DESIGN_SUITE_DIR } = {}) {
  const specs = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(join(REPO_ROOT, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name.startsWith("__")) continue;
        walk(rel);
      } else if (entry.name.endsWith(".spec.ts")) {
        specs.push(rel);
      }
    }
  };
  walk(root);
  void io;
  return specs;
}

/**
 * The Playwright invocation for a selection: the whole suite carries no file
 * filter (identical to the command this script replaced), a subset carries the
 * selected spec paths as positional filters.
 */
export function playwrightArgs(result, shard) {
  return ["test", "-c", DESIGN_CONFIG, ...(shard ? [`--shard=${shard}`] : []), ...(result.mode === "all" ? [] : result.specs)];
}

const PLAN_MODES = new Set(["all", "subset", "none"]);

/**
 * A PUBLISHED plan, read back by the job that runs Playwright.
 *
 * The selection is taken once, in a cheap job, against the event's frozen base
 * commit; the expensive job consumes THAT decision rather than taking a second
 * one. Which makes the plan file a contract, and every way it can arrive wrong
 * — absent, truncated, hand-edited, left over from another run — an error the
 * caller must FAIL on. The one outcome that must never come out of a damaged
 * plan is a silent "none": a skip that reports success is a suite that stopped
 * running and told nobody.
 *
 * @param {string} source
 * @param {{knownSpecs?: string[] | null}} [options]
 * @returns {{plan: object} | {error: string}}
 */
export function parsePlan(source, { knownSpecs = null } = {}) {
  if (typeof source !== "string" || source.trim() === "") {
    return { error: "the published selection plan is empty" };
  }
  let raw;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    return { error: `the published selection plan is not JSON (${error.message})` };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "the published selection plan is not an object" };
  }
  if (!PLAN_MODES.has(raw.mode)) {
    return {
      error: `the published selection plan carries no known mode (${JSON.stringify(raw.mode)})`,
    };
  }
  if (!Array.isArray(raw.specs) || raw.specs.some((spec) => typeof spec !== "string" || spec === "")) {
    return { error: "the published selection plan carries no spec list" };
  }
  if (raw.mode === "subset" && raw.specs.length === 0) {
    return { error: "the published selection plan selects a subset of no families" };
  }
  if (raw.mode === "none" && raw.specs.length > 0) {
    return { error: "the published selection plan skips the suite yet names families" };
  }
  if (knownSpecs) {
    const known = new Set(knownSpecs);
    const stranger = raw.specs.find((spec) => !known.has(spec));
    if (stranger) {
      return {
        error: `the published selection plan names ${stranger}, which is not a spec file of this suite`,
      };
    }
  }
  return {
    plan: {
      mode: raw.mode,
      specs: raw.specs,
      reasons: Array.isArray(raw.reasons) ? raw.reasons : [],
      summary: typeof raw.summary === "string" ? raw.summary : "",
    },
  };
}

function runPlaywright(result, shard) {
  const args = playwrightArgs(result, shard);
  console.log(`  playwright ${args.join(" ")}`);
  const local = join(REPO_ROOT, "node_modules", ".bin", "playwright");
  const bin = existsSync(local) ? local : "playwright";
  const run = spawnSync(bin, args, { cwd: REPO_ROOT, stdio: "inherit", env: process.env });
  if (run.error) {
    console.error(`design suite: could not start playwright (${run.error.message})`);
    return 1;
  }
  return run.status ?? 1;
}

/**
 * The line under the suite summary that names the workers per family
 * (cinatra#3770): the functional-acceptance family runs with several workers,
 * every other family with one. The number comes from the same module the
 * Playwright configuration reads (tests/e2e/config/design-workers.mjs), and an
 * opt-in partition (CINATRA_DESIGN_PARTITION, read here the way the
 * configuration reads it) keeps one worker for every family. Null when the run
 * starts no family.
 *
 * @param {{mode: string, specs: string[]}} plan
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function workersLine(plan, env = process.env) {
  if (plan.mode === "none" || plan.specs.length === 0) return null;
  return workersSummary(plan.specs, { partitioned: Boolean(env.CINATRA_DESIGN_PARTITION) });
}

/** Run (or just show) the plan a previous job published. Never re-decides. */
function runPublishedPlan(planPath, shouldRun, env, shard) {
  let source;
  try {
    source = readFileSync(resolve(REPO_ROOT, planPath), "utf8");
  } catch (error) {
    console.error(
      `design suite: the published selection plan ${planPath} could not be read (${error.message})`,
    );
    return 1;
  }
  const { plan, error } = parsePlan(source, { knownSpecs: discoverSpecFiles() });
  if (error) {
    console.error(`design suite: ${error} — refusing to run from ${planPath}`);
    return 1;
  }
  console.log(plan.summary || `design suite: published plan ${plan.mode}`);
  console.log(`  plan: ${planPath} (${plan.mode}, ${plan.specs.length} families)`);
  const workers = workersLine(plan, env);
  if (workers) console.log(`  ${workers}`);
  for (const reason of plan.reasons) {
    if (reason && typeof reason === "object") console.log(`  ${reason.family}  <-  ${reason.because}`);
  }
  if (!shouldRun) return 0;
  if (plan.mode === "none") {
    console.log("  the published plan skips the suite — Playwright not started");
    return 0;
  }
  return runPlaywright(plan, shard);
}

function printPlan(result, diff, env) {
  console.log(result.summary);
  console.log(`  diff: ${diff.reason}`);
  const workers = workersLine(result, env);
  if (workers) console.log(`  ${workers}`);
  for (const reason of result.reasons) {
    console.log(`  ${reason.family}  <-  ${reason.because}`);
  }
  if (result.mode === "all") {
    console.log(`  ${result.specs.length} families will run`);
  }
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const shouldRun = argv.includes("--run");
  const shardIndex = argv.indexOf("--shard");
  const shard = shardIndex < 0 ? undefined : argv[shardIndex + 1];
  const [index, count] = (shard ?? "").split("/").map(Number);
  if (
    argv.some((arg) => arg.startsWith("--shard=")) ||
    shardIndex !== argv.lastIndexOf("--shard") ||
    (shardIndex >= 0 && (
      !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(shard) ||
      !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index > count
    ))
  ) {
    console.error("design suite: --shard needs i/n with 1 <= i <= n");
    return 1;
  }
  const outIndex = argv.indexOf("--out");
  const outPath = outIndex >= 0 ? argv[outIndex + 1] : null;
  // --plan CONSUMES a decision instead of taking one: the cheap job in front
  // of the suite already selected against the event's frozen base commit, and
  // a second selection here could only disagree with the first.
  const planIndex = argv.indexOf("--plan");
  const planPath = planIndex >= 0 ? argv[planIndex + 1] : null;
  // Branch on the FLAG, never on the value. `--run --plan` with the path lost
  // (an unset variable, a shell expansion that came back empty, a hand-typed
  // invocation) would otherwise fall through to an ordinary diff selection and
  // could answer "none" - a green expensive job that ran no test at all, which
  // is the one outcome this whole road exists to make impossible.
  if (planIndex >= 0) {
    if (typeof planPath !== "string" || planPath === "" || planPath.startsWith("--")) {
      console.error(
        "design suite: --plan needs the path of a published selection plan " +
          `(got ${planPath === undefined ? "nothing" : JSON.stringify(planPath)})`,
      );
      return 1;
    }
    if (argv.includes("--changed")) {
      console.error("design suite: --plan consumes a published decision; --changed invents one");
      return 1;
    }
    return runPublishedPlan(planPath, shouldRun, env, shard);
  }
  // A dry-run aid: classify a hypothetical change list instead of the real
  // diff, so the selection can be shown for a change that is not checked out.
  // Never honoured together with --run, which must judge the real diff.
  const changedIndex = argv.indexOf("--changed");
  const hypothetical =
    changedIndex >= 0 && !shouldRun
      ? (argv[changedIndex + 1] ?? "").split(",").map((p) => p.trim()).filter(Boolean)
      : null;

  const specFiles = discoverSpecFiles();
  const { families, routes, unresolved, tooling, samples, setup, base } = buildFamilies({ specFiles });
  const diff = hypothetical
    ? { mode: "diff", files: hypothetical, reason: `--changed ${hypothetical.join(" ")}` }
    : resolveChangedFiles({ env });
  // The lock evidence reads the real range only: the --changed aid has none, so
  // a lock it names keeps today's reading.
  const range = !hypothetical && diff.mode === "diff" ? { base: diff.mergeBase, head: diff.head } : null;
  const lockReading = (lock) => lockEvidence({ lock, range });
  const result =
    diff.mode === "all"
      ? allResult(families, `design suite: running ALL families — ${diff.reason}`)
      : selectFamilies({
          changedFiles: diff.files,
          families,
          routes,
          unresolved,
          lockReading,
          tooling,
          samples,
          setup,
          base,
        });

  printPlan(result, diff, env);

  if (outPath) {
    mkdirSync(dirname(resolve(REPO_ROOT, outPath)), { recursive: true });
    writeFileSync(
      resolve(REPO_ROOT, outPath),
      `${JSON.stringify({ ...result, diff: { mode: diff.mode, reason: diff.reason } }, null, 2)}\n`,
    );
  }

  if (!shouldRun) return 0;
  if (result.mode === "none") return 0;

  return runPlaywright(result, shard);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main();
