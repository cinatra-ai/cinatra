// Tests for the core outside-system check (cinatra#5059): core depends on no vendor
// SDK. The host rule is not part of this check yet. Every rule runs over a fixture
// tree in a temporary directory; one test runs the check over the real tree.
//
// The base guard of the recorded list has its own suite:
// core-outside-system-gate-base.test.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ALLOW_REL, RECORDED_REL, REPO_ROOT, runCheck, scanDependencies } from "../core-outside-system-gate.mjs";
import { envWithoutBase } from "./floor-base-fixture.mjs";

const CATEGORIES = { own: "a service of core itself", lib: "a general library", workspace: "a package of this repository" };

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** A fixture tree: `files` maps repo-relative paths to text (or a value written as JSON). */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "core-outside-system-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

/** A minimal core tree with its two data files. */
function coreTree({ rootDeps = {}, pkgs = {}, allowDeps = {}, recordedDeps = [] } = {}) {
  const files = {
    "package.json": { name: "core", dependencies: rootDeps },
    [ALLOW_REL]: { categories: CATEGORIES, dependencies: allowDeps },
    [RECORDED_REL]: { dependencies: recordedDeps },
  };
  for (const [name, manifest] of Object.entries(pkgs)) files[`packages/${name}/package.json`] = manifest;
  return tree(files);
}

const check = (root) => runCheck({ repoRoot: root, env: envWithoutBase() });
const failText = (r) => r.lines.filter((l) => l.includes("FAIL") || /^\s+[+~!-] /.test(l)).join("\n");

describe("dependency rule", () => {
  it("reads `dependencies` of the root and every packages/<name>/package.json, not the dev dependencies", () => {
    const root = coreTree({
      rootDeps: { lib: "1" },
      pkgs: { p: { name: "p", dependencies: { other: "1" }, devDependencies: { tool: "1" }, peerDependencies: { peer: "1" } } },
    });
    expect(scanDependencies(root)).toEqual([
      { manifest: "package.json", name: "lib" },
      { manifest: "packages/p/package.json", name: "other" },
    ]);
  });

  it("passes a dependency that is on the allow list", () => {
    const root = coreTree({ rootDeps: { lib: "1" }, allowDeps: { lib: "lib" } });
    const r = check(root);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts).toMatchObject({ dependenciesRead: 1, dependenciesAllowed: 1, dependenciesRecorded: 0 });
  });

  it("RED: fails a dependency that is not on the allow list and not recorded", () => {
    const root = coreTree({ pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } } } });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a core package depends on a package that is not on the allow list");
    expect(failText(r)).toContain("outside-system-sdk @ packages/p/package.json");
  });

  it("passes a recorded dependency in its own manifest, and fails it in another one", () => {
    const recordedDeps = [{ name: "outside-system-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" }];
    const ok = coreTree({ pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } } }, recordedDeps });
    expect(check(ok).ok, failText(check(ok))).toBe(true);
    const moved = coreTree({
      pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } }, q: { name: "q", dependencies: { "outside-system-sdk": "1" } } },
      recordedDeps,
    });
    expect(failText(check(moved))).toContain("+ outside-system-sdk @ packages/q/package.json");
  });

  it("RED: a recorded dependency that is gone must be removed from the recorded list", () => {
    const root = coreTree({
      pkgs: { p: { name: "p", dependencies: {} } },
      recordedDeps: [{ name: "outside-system-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" }],
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a recorded dependency is gone");
  });

  it("RED: an allowed dependency that no manifest declares fails", () => {
    const root = coreTree({ allowDeps: { gone: "lib" } });
    expect(failText(check(root))).toContain("an allowed dependency is declared by no core package any more");
  });

  it("judges a workspace package by its name, whatever the `workspace:*` value", () => {
    const pkgs = { p: { name: "p", dependencies: { "@scope/q": "workspace:*" } } };
    const failing = check(coreTree({ pkgs }));
    expect(failText(failing)).toContain("@scope/q @ packages/p/package.json");
    const passing = check(coreTree({ pkgs, allowDeps: { "@scope/q": "workspace" } }));
    expect(passing.ok, failText(passing)).toBe(true);
  });

  it("judges the key of an alias, not the package behind it (a stated limit)", () => {
    const pkgs = { p: { name: "p", dependencies: { "innocent-name": "npm:outside-system-sdk@1" } } };
    expect(failText(check(coreTree({ pkgs })))).toContain("innocent-name @ packages/p/package.json");
    const passing = check(coreTree({ pkgs, allowDeps: { "innocent-name": "lib" } }));
    expect(passing.ok, failText(passing)).toBe(true);
  });

  it("does not read optional and peer dependencies (a stated limit)", () => {
    const pkgs = { p: { name: "p", optionalDependencies: { "opt-sdk": "1" }, peerDependencies: { "peer-sdk": "1" } } };
    const r = check(coreTree({ pkgs }));
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.dependenciesRead).toBe(0);
  });
});

describe("the data files", () => {
  it("RED: an allowed dependency without a named category, a recorded entry without an issue, or one on both lists fails", () => {
    const root = coreTree({
      pkgs: { p: { name: "p", dependencies: { "a-sdk": "1", "b-sdk": "1" } } },
      allowDeps: { "a-sdk": "nope" },
      recordedDeps: [
        { name: "a-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" },
        { name: "b-sdk", manifest: "packages/p/package.json" },
      ],
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(r.counts).toBe(null);
    const text = failText(r);
    expect(text).toContain("the data files are not well formed");
    expect(text).toContain('dependency "a-sdk" has no category named in "categories"');
    expect(text).toContain("needs name, manifest and issue");
    expect(text).toContain('dependency "a-sdk" is recorded and also on the allow list');
  });

  it("RED: a recorded dependency listed twice, or a list of the wrong type, fails", () => {
    const entry = { name: "a-sdk", manifest: "package.json", issue: "cinatra#1" };
    const twice = check(coreTree({ rootDeps: { "a-sdk": "1" }, recordedDeps: [entry, entry] }));
    expect(failText(twice)).toContain('dependency entry "a-sdk @ package.json" is recorded twice');
    const wrong = tree({
      "package.json": { name: "core", dependencies: {} },
      [ALLOW_REL]: { categories: CATEGORIES, dependencies: [] },
      [RECORDED_REL]: { dependencies: {} },
    });
    const text = failText(check(wrong));
    expect(text).toContain('"dependencies" must be an object of package -> category');
    expect(text).toContain('"dependencies" must be an array');
  });

  it("RED: a data file that does not parse, or a missing one, fails", () => {
    const broken = tree({ "package.json": { name: "core" }, [ALLOW_REL]: "{ not json", [RECORDED_REL]: { dependencies: [] } });
    expect(failText(check(broken))).toContain("a data file does not parse");
    const missing = tree({ "package.json": { name: "core" }, [ALLOW_REL]: { categories: CATEGORIES, dependencies: {} } });
    expect(failText(check(missing))).toContain("must both exist");
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed (and, on a pull request's run, holds the recorded list against the base)",
    () => {
      const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.dependenciesRead).toBeGreaterThan(0);
      expect(r.counts.dependenciesRecorded).toBe(6);
    },
    120_000,
  );
});
