// THE PATH FILTER OF gates-pnpm MATCHES EVERY FILE THE BORDER CHECKS READ
// (cinatra#5431).
//
// `gates-pnpm` is skipped when the `changes` job's `pnpm_suites` filter matches
// no changed file, and the merge-readiness inventory accepts that skip. So a
// file a border check reads, but the filter does not match, can change without
// the check running. This suite derives the files from the check scripts
// themselves, not from a hand list: it reads the two border steps of the job,
// takes every `node scripts/...` they run, follows each script's static
// relative imports transitively, and asserts that each reached file (the
// script itself included) and each file named by a literal scripts/ or config/
// path in those files is matched by at least one glob of the filter.
//
// Limit: only what the import walk and literal paths reach is derived. Inputs
// reached at run time (the roots a script walks, the cloned companion
// extensions) are covered by the filter's root globs (src/**, packages/**,
// extensions/**, *.json, config/**/*.json), not by this walk. Globs are
// matched with a small converter (`**`, `*`, `?`, dot files included, as the
// action runs picomatch with dot: true); the filter uses no other syntax.
// The workflow is read line-based, as border-floors-base-guard.test.mjs does.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKFLOW = readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8");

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

/** The globs of the `pnpm_suites:` filter: its quoted `- '<glob>'` lines. */
function filterGlobs(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s+pnpm_suites:\s*$/.test(l));
  if (start < 0) throw new Error("the pnpm_suites filter is not in the workflow");
  const indent = /^\s*/.exec(lines[start])[0].length;
  const globs = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && /^\s*/.exec(line)[0].length <= indent) break;
    const m = /^\s*-\s+'([^']+)'\s*$/.exec(line);
    if (m) globs.push(m[1]);
  }
  return globs;
}

/** The scripts the two border steps of gates-pnpm run, from the job's own text. */
function borderScripts(text) {
  const job = text.slice(text.indexOf("\n  gates-pnpm:"));
  const from = job.indexOf("name: Border floors");
  if (from < 0) throw new Error("the border floors step is not in gates-pnpm");
  const end = job.indexOf("\n  # ----", from);
  const steps = job.slice(from, end < 0 ? undefined : end);
  return [...new Set([...steps.matchAll(/\bnode (scripts\/[\w./-]+\.mjs)/g)].map((m) => m[1]))];
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']/g;
const LITERAL_RE = /["'`]((?:scripts|config)\/[\w./-]+\.(?:json|md|mjs))["'`]/g;

/** Every repository file reached from the scripts: relative imports, transitively, and literal paths. */
function reachedFiles(scripts, root = REPO_ROOT) {
  const seen = new Set();
  const named = new Set();
  const queue = [...scripts];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel) || !existsSync(join(root, rel))) continue;
    seen.add(rel);
    const text = readFileSync(join(root, rel), "utf8");
    for (const m of text.matchAll(IMPORT_RE)) {
      queue.push(posix.normalize(posix.join(posix.dirname(rel), m[1] ?? m[2])));
    }
    // A literal path in code (comments stripped) is an input of the script, but is not walked on:
    // a file named in a list of paths is not thereby a helper that runs.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of code.matchAll(LITERAL_RE)) {
      if (existsSync(join(root, m[1]))) named.add(m[1]);
    }
  }
  return [...new Set([...seen, ...named])].sort();
}

function unmatched(files, globs) {
  const res = globs.map(globToRegExp);
  return files.filter((f) => !res.some((re) => re.test(f)));
}

describe("the gates-pnpm path filter matches the files the border checks read (cinatra#5431)", () => {
  const globs = filterGlobs(WORKFLOW);
  const scripts = borderScripts(WORKFLOW);

  it("reads the border scripts from the job's two border steps", () => {
    expect(scripts).toEqual(
      expect.arrayContaining([
        "scripts/audit/application-border-gate.mjs",
        "scripts/audit/connector-artifact-road-gate.mjs",
        "scripts/audit/host-display-floor-gate.mjs",
        "scripts/extensions/conformance-gate.mjs",
        "scripts/ci/core-extension-border-gate.mjs",
      ]),
    );
  });

  it("matches every script, imported helper and named baseline file", () => {
    const files = reachedFiles(scripts);
    expect(files.length).toBeGreaterThan(scripts.length);
    expect(unmatched(files, globs), "files a border check reads that the pnpm_suites filter does not match").toEqual([]);
  });

  it("reads the glob forms as the action does (dot files, ** and *)", () => {
    expect(unmatched([".github/actions/clone-extensions/action.yml", "a.json", ".mcp.json"], ["*.json", ".github/actions/**"])).toEqual([]);
    expect(unmatched(["config/x/y.json", "sub/a.json", "scripts/ciX/a.mjs"], ["config/**/*.json", "*.json", "scripts/ci/**"])).toEqual([
      "sub/a.json",
      "scripts/ciX/a.mjs",
    ]);
  });
});
