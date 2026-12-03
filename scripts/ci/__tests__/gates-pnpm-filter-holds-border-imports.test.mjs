// EVERY FILE A SCRIPT OF THE gates-pnpm JOB IMPORTS IS MATCHED BY THE
// pnpm_suites FILTER (cinatra#5431, second Done-when line).
//
// What the test reads:
//   - the pnpm_suites patterns, read as gates-pnpm-filter-holds-border-helper-paths
//     reads them (the step `id: filter` of the `changes` job, parsed with `yaml`);
//   - the scripts the `gates-pnpm` job runs, by one rule over each line of each
//     `run:` of its steps: after an optional leading `pnpm exec` or `npx`, the
//     command word is `node` and the next word is a file of the repository; or the
//     line is `pnpm <name>` and the package.json script <name> is such a command.
//     `echo node <script>` does not count: its command word is `echo`;
//   - the static import graph of each script inside the repository, through the
//     resolver of scripts/ci/design-select.mjs (importSpecifiers: `from "x"`,
//     side-effect `import "x"`, `import("x")` with a string literal, `require("x")`;
//     resolveSpecifier: relative paths and the tsconfig aliases). `node:` and package
//     imports are leaves outside the repository;
//   - a file is matched as the filter matches it, through matchesAnyPattern of
//     scripts/ci/merge-group-path-select.mjs (`*` stays inside one path segment,
//     `**` spans segments). That equals picomatch with `dot: true` for patterns of
//     literal characters and `*` only, which a test below asserts.
//
// Stated limits (not proven here):
//   - the wiring from the filter step to the job: the step `id: filter`, the
//     `changes` output and the `if:` of `gates-pnpm` that reads it;
//   - steps of a `uses:` action (the clone-extensions action), lifecycle scripts of
//     `pnpm install`, and commands that are not on a line of their own;
//   - files a script reads at run time (readFileSync of a ledger, a lock, a tree
//     walk), imports through a computed specifier, and package imports that resolve
//     into the workspace through node_modules rather than a tsconfig alias.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { aliasesFor, importSpecifiers, resolveSpecifier } from "../design-select.mjs";
import { matchesAnyPattern } from "../merge-group-path-select.mjs";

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
const JOB_STEPS = workflow.jobs?.["gates-pnpm"]?.steps ?? [];
const PACKAGE_SCRIPTS = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts ?? {};

const isRepoFile = (rel) => {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

/** The script a single command line runs with node, or null. */
function nodeScriptOf(line) {
  let words = line.trim().split(/\s+/);
  if (words[0] === "pnpm" && words[1] === "exec") words = words.slice(2);
  else if (words[0] === "npx") words = words.slice(1);
  if (words[0] === "node" && words[1] && isRepoFile(words[1])) return words[1];
  if (words[0] === "pnpm" && words.length >= 2 && Object.hasOwn(PACKAGE_SCRIPTS, words[1])) {
    const body = PACKAGE_SCRIPTS[words[1]];
    return body.includes("\n") ? null : nodeScriptOf(body);
  }
  return null;
}

/** [{step, script}] for every line of every `run:` of the given steps. */
function scriptsRunBy(steps) {
  const found = [];
  for (const step of steps) {
    for (const line of String(step.run ?? "").split("\n")) {
      const script = nodeScriptOf(line);
      if (script) found.push({ step: step.name ?? step.id ?? "(unnamed)", script });
    }
  }
  return found;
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
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Every repository file the scripts reach (scripts included), and in-code imports that did not resolve. */
function walkImports(scripts) {
  const aliases = aliasesFor(io);
  const reached = new Set();
  const unresolved = [];
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.shift();
    if (reached.has(file)) continue;
    reached.add(file);
    if (!CODE.test(file)) continue;
    for (const { specifier, inCode } of importSpecifiers(io.read(file) ?? "")) {
      const target = resolveSpecifier(specifier, file, { io, aliases });
      if (target.kind === "file") queue.push(target.file);
      else if (target.kind === "unresolved" && inCode) unresolved.push(`${file} -> ${specifier}`);
    }
  }
  return { reached: [...reached].sort(), unresolved };
}

/** The reached files that match no pattern. */
const unmatchedBy = (patterns, files) => files.filter((file) => !matchesAnyPattern(file, patterns));

const RUNS = scriptsRunBy(JOB_STEPS);
const SCRIPTS = [...new Set(RUNS.map((r) => r.script))];
const WALK = walkImports(SCRIPTS);

describe("every file a gates-pnpm script imports is matched by pnpm_suites (cinatra#5431)", () => {
  it("reads the filter patterns, and they use only literal characters and `*`", () => {
    expect(PATTERNS.length).toBeGreaterThanOrEqual(21);
    for (const pattern of PATTERNS) expect(pattern).toMatch(/^[\w./*-]+$/);
  });

  it("finds the scripts the job runs (at least 5) and walks their imports (at least 17 files)", () => {
    expect(SCRIPTS.length).toBeGreaterThanOrEqual(5);
    expect(WALK.reached.length).toBeGreaterThanOrEqual(17);
    for (const script of SCRIPTS) expect(WALK.reached).toContain(script);
    expect(WALK.unresolved).toEqual([]);
  });

  it("matches every reached file, each script included", () => {
    expect(unmatchedBy(PATTERNS, WALK.reached)).toEqual([]);
  });
});

describe("the assertion can fail (cinatra#5431)", () => {
  it("names the files left unmatched when scripts/extensions/** is removed from the filter", () => {
    const without = PATTERNS.filter((p) => p !== "scripts/extensions/**");
    expect(without.length).toBe(PATTERNS.length - 1);
    const expected = WALK.reached.filter((f) => f.startsWith("scripts/extensions/"));
    expect(expected).toContain("scripts/extensions/conformance-gate.mjs");
    expect(unmatchedBy(without, WALK.reached)).toEqual(expected);
  });

  it("does not count `echo node <script>` as a run of the script", () => {
    const script = SCRIPTS[0];
    expect(scriptsRunBy([{ name: "s", run: `echo node ${script}` }])).toEqual([]);
    expect(scriptsRunBy([{ name: "s", run: `node ${script} || status=1` }])).toEqual([{ step: "s", script }]);
  });
});
