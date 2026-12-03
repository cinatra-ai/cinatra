// THE PATH FILTER OF gates-pnpm MATCHES THE FILES THE JOB RUNS AND READS
// (cinatra#5431).
//
// `gates-pnpm` is skipped when the `changes` job's `pnpm_suites` filter matches
// no changed file, and the merge-readiness inventory accepts that skip. So a
// file the job runs or reads, but the filter does not match, can change without
// the job running. This suite derives those files from the workflow, not from
// a hand list, by ONE rule applied to EVERY step of the job `gates-pnpm`:
//
//   (a) every `node <path>.mjs|.cjs|.js` and every `bash|sh <path>` command in
//       the step's `run:` text; every `pnpm [run] <script>` whose script in
//       the root package.json is itself a `node <path>` command; and every
//       src/, scripts/ or packages/ file path the run text names (the test
//       files of a vitest command);
//   (b) for `uses: ./.github/actions/<name>`: that action's `action.yml` and
//       the same (a) over every step of its own composite `runs.steps`,
//       recursively through the local actions it uses;
//   then, for each script found: its static relative imports, transitively,
//   and the `scripts/`, `config/` and `.github/` files its code names by a
//   string literal (comments stripped; named files are matched, not walked on).
// Every file reached must be matched by at least one glob of the filter. The
// workflow and the filter are read as parsed YAML: the steps of `gates-pnpm`
// and the `with.filters` of the paths-filter step of `changes`.
//
// What is NOT derived (stated limits; a real input can escape these):
//   - commands built from variables, matrix values or shell logic (a path in
//     `$VAR`, a `case` arm is read only when its text has the `node <path>`
//     form), and commands that are not `node`, `bash`, `sh` or `pnpm [run]`;
//   - `pnpm`/`npx` commands whose script text is not itself a `node <path>`
//     (a script that runs another tool, `pnpm exec <bin>`, `pnpm install`);
//   - dynamic imports with a computed specifier, `require` calls, and paths a
//     script builds at run time (`join(root, name)`), including the roots it
//     walks (src/, packages/, extensions/, root and config JSON): these are
//     covered by the filter's root globs, never proved by this walk;
//   - files a script reads that are named only in a comment or built from parts;
//   - actions from other repositories (`uses: owner/repo@sha`) and the
//     companion extension repositories the clone action fetches;
//   - configuration the tools read implicitly (tsconfig, vitest config, the
//     workspace install files): the filter names them, this test does not prove them.
// Globs are matched with a small converter (`**`, `*`, `?`, dot files included,
// as the action runs picomatch with dot: true); the filter uses no other syntax.
// BORDER_FILTER_TEST_WORKFLOW names another workflow file to read (the red
// run against the base branch's copy); it is unset in CI.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKFLOW_FILE = process.env.BORDER_FILTER_TEST_WORKFLOW ?? join(REPO_ROOT, ".github", "workflows", "gates.yml");
const WORKFLOW = readFileSync(WORKFLOW_FILE, "utf8");

// The `yaml` package is a root devDependency: it is loaded here and not by a static import, as
// extension-suite-gate.test.mjs does, so that this file loads on a tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));
const WORKFLOW_DOC = yamlModule.parse(WORKFLOW);
const PACKAGE_SCRIPTS = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts ?? {};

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

/** The globs of the `pnpm_suites` filter: the `with.filters` of the paths-filter step of the `changes` job, parsed. */
function filterGlobs(doc) {
  const step = (doc.jobs?.changes?.steps ?? []).find((s) => String(s.uses ?? "").startsWith("dorny/paths-filter@"));
  if (!step) throw new Error("the changes job has no dorny/paths-filter step");
  const filters = yamlModule.parse(step.with.filters);
  if (!Array.isArray(filters?.pnpm_suites)) throw new Error("the paths-filter step has no pnpm_suites list");
  return filters.pnpm_suites;
}

const NODE_RE = /\bnode\s+(?:\.\/)?([\w./-]+\.(?:mjs|cjs|js))\b/g;
const SHELL_RE = /\b(?:bash|sh)\s+(?:\.\/)?([\w./-]+)/g;
const PNPM_RE = /\bpnpm\s+(?:run\s+)?([\w:-]+)/g;
const PATH_ARG_RE = /(?:^|[\s'"=])((?:src|scripts|packages)\/[\w./-]+\.(?:mjs|cjs|js|ts|tsx))\b/g;

/** The files one `run:` text names: the scripts it runs (to be walked) and the other files it names. */
function runInputs(run) {
  const scripts = new Set();
  const named = new Set();
  const text = String(run ?? "");
  for (const m of text.matchAll(NODE_RE)) scripts.add(m[1]);
  for (const m of text.matchAll(SHELL_RE)) if (m[1].includes("/")) named.add(m[1]);
  for (const m of text.matchAll(PNPM_RE)) {
    const body = PACKAGE_SCRIPTS[m[1]];
    const n = typeof body === "string" ? /^node\s+(?:\.\/)?([\w./-]+\.(?:mjs|cjs|js))\b/.exec(body) : null;
    if (n) scripts.add(n[1]);
  }
  for (const m of text.matchAll(PATH_ARG_RE)) named.add(m[1]);
  return { scripts, named };
}

/** Everything one step runs or uses, through the local composite actions it uses, recursively. */
function stepInputs(step, root, out, seenActions = new Set()) {
  const r = runInputs(step.run);
  for (const s of r.scripts) out.scripts.add(s);
  for (const n of r.named) out.named.add(n);
  const m = /^\.\/(\.github\/actions\/[\w.-]+)\/?$/.exec(String(step.uses ?? ""));
  if (!m || seenActions.has(m[1])) return;
  seenActions.add(m[1]);
  const manifest = ["action.yml", "action.yaml"].map((f) => `${m[1]}/${f}`).find((f) => existsSync(join(root, f)));
  if (!manifest) return;
  out.named.add(manifest);
  const action = yamlModule.parse(readFileSync(join(root, manifest), "utf8"));
  for (const inner of action?.runs?.steps ?? []) stepInputs(inner, root, out, seenActions);
}

/** The steps of the job gates-pnpm ONLY, each through one rule. */
function jobInputs(doc, root = REPO_ROOT) {
  const steps = doc.jobs?.["gates-pnpm"]?.steps;
  if (!Array.isArray(steps)) throw new Error("the job gates-pnpm is not in the workflow");
  const out = { scripts: new Set(), named: new Set() };
  for (const step of steps) stepInputs(step, root, out);
  return { scripts: [...out.scripts], named: [...out.named] };
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']/g;
const LITERAL_RE = /["'`]((?:scripts|config|\.github)\/[\w./-]+\.(?:json|md|mjs|cjs|js|yml|yaml))["'`]/g;
const WALKED_RE = /\.(?:mjs|cjs|js)$/;

/** Every repository file reached from the job's inputs: scripts, relative imports (transitively), literal paths, named files. */
function reachedFiles({ scripts, named }, root = REPO_ROOT) {
  const seen = new Set();
  const literals = new Set();
  const queue = [...scripts];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel) || !existsSync(join(root, rel))) continue;
    seen.add(rel);
    if (!WALKED_RE.test(rel)) continue;
    const text = readFileSync(join(root, rel), "utf8");
    for (const m of text.matchAll(IMPORT_RE)) {
      queue.push(posix.normalize(posix.join(posix.dirname(rel), m[1] ?? m[2])));
    }
    // A literal path in code (comments stripped) is an input of the script, but is not walked on:
    // a file named in a list of paths is not thereby a helper that runs.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of code.matchAll(LITERAL_RE)) {
      if (existsSync(join(root, m[1]))) literals.add(m[1]);
    }
  }
  const all = new Set([...seen, ...literals, ...[...named].filter((f) => existsSync(join(root, f)))]);
  return [...all].sort();
}

function unmatched(files, globs) {
  const res = globs.map(globToRegExp);
  return files.filter((f) => !res.some((re) => re.test(f)));
}

describe("the gates-pnpm path filter matches the files the job runs and reads (cinatra#5431)", () => {
  const globs = filterGlobs(WORKFLOW_DOC);
  const inputs = jobInputs(WORKFLOW_DOC);

  it("derives the commands of every step of gates-pnpm, and of the local actions it uses", () => {
    expect(inputs.scripts).toEqual(
      expect.arrayContaining([
        "scripts/audit/application-border-gate.mjs",
        "scripts/audit/connector-artifact-road-gate.mjs",
        "scripts/audit/host-display-floor-gate.mjs",
        "scripts/extensions/conformance-gate.mjs",
        "scripts/ci/core-extension-border-gate.mjs",
        "scripts/ci/sync-dev-extensions.mjs",
      ]),
    );
    expect(inputs.named).toContain(".github/actions/clone-extensions/action.yml");
  });

  it("matches every derived script, imported helper, named file and local action", () => {
    const files = reachedFiles(inputs);
    expect(files.length).toBeGreaterThan(inputs.scripts.length);
    expect(unmatched(files, globs), "files the job runs or reads that the pnpm_suites filter does not match").toEqual([]);
  });

  it("reads the glob forms as the action does (dot files, ** and *)", () => {
    expect(unmatched([".github/actions/x/action.yml", "a.json", ".mcp.json"], ["*.json", ".github/actions/**"])).toEqual([]);
    expect(unmatched(["config/x/y.json", "sub/a.json", "scripts/ciX/a.mjs"], ["config/**/*.json", "*.json", "scripts/ci/**"])).toEqual([
      "sub/a.json",
      "scripts/ciX/a.mjs",
    ]);
  });
});
