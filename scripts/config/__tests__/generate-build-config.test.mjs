// Unit + integration tests for the manifest-driven build-config generator.
// Proves: (1) the committed tsconfig.json + next.config.ts regions are
// BYTE-EXACT what the manifest renders (so the --check gate is green on main),
// (2) --check FAILS on drift, and (3) the pure helpers behave.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  validateManifest,
  renderTsconfigPathsBody,
  renderNextArrayBody,
  replaceRegion,
  renderTsconfig,
  renderNextConfig,
  checkExitCode,
  withGeneratedTsconfigPaths,
  withGeneratedServerExternalPackages,
} from "../generate-build-config.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const GENERATOR = join(REPO_ROOT, "scripts", "config", "generate-build-config.mjs");
const MANIFEST_PATH = join(REPO_ROOT, "config", "build-config.manifest.json");
const TSCONFIG_PATH = join(REPO_ROOT, "tsconfig.json");
const NEXT_CONFIG_PATH = join(REPO_ROOT, "next.config.ts");
const GENERATED_PATHS_REL = join("src", "lib", "generated", "artifact-renderer-aliases.json");
const GENERATED_SERVER_EXTERNALS_REL = join("src", "lib", "generated", "server-external-packages.json");

// The generated alias file lists the renderers of the extensions present on
// disk, and the committed tsconfig.json is rendered from it in the full tree.
// With only the required extensions present (cinatra#5323) the regenerated file
// omits the absent packs while tsconfig.json keeps their aliases, so the two
// committed-tree comparisons below skip there; the full-tree job runs them.
// The generated server externals (cinatra#5318) behave the same way: the
// regenerated file omits what an absent connector declares, while
// next.config.ts keeps it.
const REQUIRED_ONLY = requiredOnlyTree();

// No suite in this file may mutate REPO_ROOT/tsconfig.json or next.config.ts.
// This file shares one `vitest run` invocation with
// scripts/extensions/__tests__/generate-extension-manifest.test.mjs, whose
// buildManifest() reads REPO_ROOT/tsconfig.json fresh (the path alias of an
// agent renderer component).
// writeFileSync truncates before it writes, so rewriting the real file here
// left a window in which that parallel worker read a TORN tsconfig.json and
// failed with "has no resolution road" — a cross-file race, not a packaging
// defect. Drift is therefore exercised against a throwaway copy; these mtimes,
// captured before any suite runs, let the guard suite below hold that line.
const REPO_MTIMES_AT_LOAD = {
  "tsconfig.json": statSync(TSCONFIG_PATH).mtimeMs,
  "next.config.ts": statSync(NEXT_CONFIG_PATH).mtimeMs,
};

/**
 * Copy the files the generator reads into a throwaway root. The
 * generator resolves its own REPO_ROOT from import.meta.url and imports nothing
 * repo-local, so the copy is a self-contained generator tree that drift tests
 * can mutate freely without any parallel worker observing it.
 *
 * The two generated inputs list what the extensions present in THIS tree
 * declare; with only the required extensions present they omit entries the
 * committed tsconfig.json and next.config.ts keep. So the copy is regenerated
 * from its own inputs first: every drift a test then sees is the one it
 * injects, never a difference between the two universes.
 */
function makeIsolatedRoot() {
  const root = mkdtempSync(join(tmpdir(), "build-config-drift-"));
  mkdirSync(join(root, "scripts", "config"), { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });
  copyFileSync(GENERATOR, join(root, "scripts", "config", "generate-build-config.mjs"));
  copyFileSync(MANIFEST_PATH, join(root, "config", "build-config.manifest.json"));
  copyFileSync(TSCONFIG_PATH, join(root, "tsconfig.json"));
  copyFileSync(NEXT_CONFIG_PATH, join(root, "next.config.ts"));
  mkdirSync(join(root, "src", "lib", "generated"), { recursive: true });
  copyFileSync(join(REPO_ROOT, GENERATED_PATHS_REL), join(root, GENERATED_PATHS_REL));
  copyFileSync(join(REPO_ROOT, GENERATED_SERVER_EXTERNALS_REL), join(root, GENERATED_SERVER_EXTERNALS_REL));
  execFileSync("node", [isolatedGenerator(root)], { cwd: root, stdio: "pipe" });
  return root;
}

function isolatedGenerator(root) {
  return join(root, "scripts", "config", "generate-build-config.mjs");
}

/** Run `--check` in an isolated root: its exit status and the files it names as drifted. */
function checkIsolated(root) {
  try {
    execFileSync("node", [isolatedGenerator(root), "--check"], { cwd: root, stdio: "pipe" });
    return { status: 0, drifted: [] };
  } catch (err) {
    const drifted = String(err.stderr)
      .split("\n")
      .map((line) => /^\s+- (.+)$/.exec(line)?.[1])
      .filter(Boolean);
    return { status: err.status, drifted, stderr: String(err.stderr) };
  }
}

function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

/** The generated server externals file, as committed (or as regenerated in this tree). */
function loadGeneratedServerExternals() {
  return JSON.parse(readFileSync(join(REPO_ROOT, GENERATED_SERVER_EXTERNALS_REL), "utf8"));
}

/** The manifest as the generator renders it: with the generated aliases and server externals merged in. */
function loadRenderedManifest() {
  return withGeneratedServerExternalPackages(
    withGeneratedTsconfigPaths(
      loadManifest(),
      JSON.parse(readFileSync(join(REPO_ROOT, GENERATED_PATHS_REL), "utf8")),
    ),
    loadGeneratedServerExternals(),
  );
}

describe("manifest", () => {
  it("is valid JSON and passes shape validation", () => {
    const manifest = loadManifest();
    expect(() => validateManifest(manifest)).not.toThrow();
  });

  it("has a non-trivial alias list and package arrays", () => {
    const manifest = loadManifest();
    expect(manifest.tsconfigPaths.length).toBeGreaterThan(300);
    expect(manifest.nextServerExternalPackages.some((i) => i.package)).toBe(true);
    expect(manifest.nextTranspilePackages.some((i) => i.package)).toBe(true);
  });

  it("has no duplicate aliases", () => {
    const manifest = loadManifest();
    const aliases = manifest.tsconfigPaths.map((e) => e.alias);
    expect(new Set(aliases).size).toBe(aliases.length);
  });
});

// cinatra#5318: a server-only dependency of a connector is named by the
// connector (cinatra.serverExternalPackages), never by core's hand-kept list.
describe("the server externals the installed connectors declare", () => {
  it("are named by no line of the hand-kept manifest", () => {
    // red-first-expect: server-external-packages.json
    const hand = new Set(loadManifest().nextServerExternalPackages.filter((i) => i.package).map((i) => i.package));
    const declared = loadGeneratedServerExternals().nextServerExternalPackages.map((e) => e.package);
    expect(declared.filter((name) => hand.has(name))).toEqual([]);
  });

  it("are exactly the union of what the installed connectors declare", async () => {
    // red-first-expect: server-external-packages.json
    const { buildInventory } = await import("../../extensions/inventory.mjs");
    const inv = await buildInventory();
    const union = new Map();
    for (const x of inv.extensions) {
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, x.dir, "package.json"), "utf8"));
      if (pkg?.cinatra?.kind !== "connector" || !Array.isArray(pkg.cinatra.serverExternalPackages)) continue;
      for (const name of pkg.cinatra.serverExternalPackages) {
        union.set(name, [...(union.get(name) ?? []), pkg.name].sort());
      }
    }
    const expected = [...union.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, declaredBy]) => ({ package: name, declaredBy }));
    expect(loadGeneratedServerExternals().nextServerExternalPackages).toEqual(expected);
  });
});

describe("generate == committed (byte-exact)", () => {
  it.skipIf(REQUIRED_ONLY)("renders the committed tsconfig.json identically from the manifest", () => {
    const manifest = loadRenderedManifest();
    const current = readFileSync(TSCONFIG_PATH, "utf8");
    expect(renderTsconfig(current, manifest)).toBe(current);
  });

  it.skipIf(REQUIRED_ONLY)("renders the committed next.config.ts identically from the manifest", () => {
    // red-first-expect: server-external-packages.json
    const manifest = loadRenderedManifest();
    const current = readFileSync(NEXT_CONFIG_PATH, "utf8");
    expect(renderNextConfig(current, manifest)).toBe(current);
  });

  it.skipIf(REQUIRED_ONLY)("--check exits 0 against the committed tree", () => {
    // Throws (non-zero exit) on drift; success = no throw.
    expect(() =>
      execFileSync("node", [GENERATOR, "--check"], { cwd: REPO_ROOT, stdio: "pipe" }),
    ).not.toThrow();
  });
});

describe("--check fails on drift", () => {
  it("starts from a clean regenerated copy", () => {
    const root = makeIsolatedRoot();
    try {
      expect(checkIsolated(root)).toEqual({ status: 0, drifted: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects a hand-edited tsconfig paths region", () => {
    const root = makeIsolatedRoot();
    try {
      expect(checkIsolated(root).status).toBe(0);
      const tsconfigPath = join(root, "tsconfig.json");
      const original = readFileSync(tsconfigPath, "utf8");
      // Introduce drift by mangling the first generated entry's whitespace
      // (a classic hand-edit).
      const drifted = original.replace(
        '"@/*": ["./src/*"],',
        '"@/*":   ["./src/*"],',
      );
      expect(drifted).not.toBe(original);
      writeFileSync(tsconfigPath, drifted);
      const result = checkIsolated(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("DRIFT");
      expect(result.drifted).toEqual(["tsconfig.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects a drifted next.config.ts package list", () => {
    const root = makeIsolatedRoot();
    try {
      expect(checkIsolated(root).status).toBe(0);
      const nextConfigPath = join(root, "next.config.ts");
      const original = readFileSync(nextConfigPath, "utf8");
      const drifted = original.replace('"bullmq",', '"bullmq",\n    "drifted-extra-pkg",');
      expect(drifted).not.toBe(original);
      writeFileSync(nextConfigPath, drifted);
      const result = checkIsolated(root);
      expect(result.status).toBe(1);
      expect(result.drifted).toEqual(["next.config.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the suites in this file leave the real repo tree untouched", () => {
  // Runs after the drift suites (vitest keeps a file's suites in declaration
  // order), so an in-place write above lands here as a changed mtime. Content
  // equality is NOT enough: the drift suites restore the bytes in a `finally`,
  // and it is the truncate window in between -- invisible to a content hash --
  // that a parallel worker reads.
  it.each(["tsconfig.json", "next.config.ts"])(
    "never writes REPO_ROOT/%s (a parallel worker reads it mid-run)",
    (rel) => {
      expect(statSync(join(REPO_ROOT, rel)).mtimeMs).toBe(REPO_MTIMES_AT_LOAD[rel]);
    },
  );
});

describe("renderTsconfigPathsBody", () => {
  it("emits one entry per line, trailing comma on all but the last", () => {
    const body = renderTsconfigPathsBody(
      [
        { alias: "@x/a", target: "./a.ts" },
        { alias: "@x/b", target: "./b.ts" },
      ],
      "  ",
    );
    expect(body).toBe('  "@x/a": ["./a.ts"],\n  "@x/b": ["./b.ts"]');
  });

  it("never puts a trailing comma after the final entry (route-graph JSON.parse safety)", () => {
    const body = renderTsconfigPathsBody([{ alias: "@x/a", target: "./a.ts" }], "  ");
    expect(body.endsWith(",")).toBe(false);
  });
});

describe("renderNextArrayBody", () => {
  it("renders comments as // lines and packages as quoted, comma-terminated lines", () => {
    const body = renderNextArrayBody(
      [{ comment: "native" }, { package: "openai" }, { package: "bullmq" }],
      "  ",
    );
    expect(body).toBe('  // native\n  "openai",\n  "bullmq",');
  });

  it("trims trailing whitespace from empty comments", () => {
    const body = renderNextArrayBody([{ comment: "" }], "  ");
    expect(body).toBe("  //");
  });
});

describe("replaceRegion", () => {
  it("replaces only the body between markers", () => {
    const content = ["before", "open {", "OLD", "}", "after"].join("\n");
    const out = replaceRegion(content, "open {", "}", "NEW");
    expect(out).toBe(["before", "open {", "NEW", "}", "after"].join("\n"));
  });

  it("throws when the open marker is missing", () => {
    expect(() => replaceRegion("a\nb", "open {", "}", "x")).toThrow(/open marker not found/);
  });

  it("throws when the close marker is missing after open", () => {
    expect(() => replaceRegion("open {\nbody", "open {", "}", "x")).toThrow(
      /close marker not found/,
    );
  });

  it("throws when the open marker is ambiguous", () => {
    expect(() => replaceRegion("open {\nx\nopen {\ny\n}", "open {", "}", "z")).toThrow(
      /ambiguous/,
    );
  });
});

describe("validateManifest", () => {
  it("rejects a non-object manifest", () => {
    expect(() => validateManifest([])).toThrow(/must be a JSON object/);
  });

  it("rejects a tsconfigPaths entry missing a target", () => {
    expect(() =>
      validateManifest({
        tsconfigPaths: [{ alias: "@x/a" }],
        nextServerExternalPackages: [],
        nextTranspilePackages: [],
      }),
    ).toThrow(/target must be a non-empty string/);
  });

  it("rejects a duplicate alias", () => {
    expect(() =>
      validateManifest({
        tsconfigPaths: [
          { alias: "@x/a", target: "./a.ts" },
          { alias: "@x/a", target: "./b.ts" },
        ],
        nextServerExternalPackages: [],
        nextTranspilePackages: [],
      }),
    ).toThrow(/duplicate alias/);
  });

  it("rejects a next array item with both comment and package", () => {
    expect(() =>
      validateManifest({
        tsconfigPaths: [],
        nextServerExternalPackages: [{ comment: "x", package: "y" }],
        nextTranspilePackages: [],
      }),
    ).toThrow(/exactly one of/);
  });

  it("rejects a duplicate package within a next array", () => {
    expect(() =>
      validateManifest({
        tsconfigPaths: [],
        nextServerExternalPackages: [{ package: "example-lib" }, { package: "example-lib" }],
        nextTranspilePackages: [],
      }),
    ).toThrow(/duplicate package/);
  });
});

describe("checkExitCode", () => {
  it("returns 1 when there is drift, 0 otherwise", () => {
    expect(checkExitCode(["tsconfig.json"])).toBe(1);
    expect(checkExitCode([])).toBe(0);
  });
});
