// route-graph.mjs — invariant tests.
//
// Why: scripts/route-graph.mjs is the PRIMARY deterministic acceptance metric
// for the route-graph baseline (locked against its output, with the
// before/after delta asserted against it). If the script
// stops being deterministic, or its type-only-import erasure rule regresses,
// every later measurement loses its anchor — silently.
//
// What this file gates:
//   1) Byte-identical JSON output across two consecutive `--all` runs on the
//      same source tree (the determinism contract: zero variance, no server).
//   2) `isInlineTypeOnly` — the four named edge cases from the implementation
//      header comment. Statement-level `import type` is handled separately by
//      the regex's `typePrefix` group; this test asserts the four inline cases.
//
// Runner: hosted by the root vitest include glob `scripts/__tests__/**/*.test.{ts,mjs}`.

import { afterEach, describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Imported as a namespace so a missing export fails only the case that reads it.
import * as routeGraph from "../route-graph.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "route-graph.mjs");

// The pack-fixture tests below need a pack folder under an `extensions/` tree.
// They build a small repository of their own in the OS temp directory (a copy
// of the analyzer, which takes its repository root from its own location, a
// minimal tsconfig, a one-file `@cinatra-ai/errors` package and a made-up pack),
// never in this checkout's `extensions/` tree, which other tests list while they
// run in parallel (cinatra#5029).
const PACK_SCOPE = "rg-pack-fixture";
const tempRoots = [];

afterEach(() => {
  while (tempRoots.length) rmSync(tempRoots.pop(), { recursive: true, force: true });
});

function makeTempRepo() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rg-repo-")));
  tempRoots.push(root);
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  put("scripts/route-graph.mjs", readFileSync(SCRIPT, "utf8"));
  put("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@cinatra-ai/errors": ["./packages/errors/src/index.ts"] } } }));
  put("packages/errors/src/index.ts", "export const errorsFixture = 1;\n");
  return { root, put, script: path.join(root, "scripts", "route-graph.mjs") };
}

const listRealExtensions = () => {
  const dir = path.join(REPO_ROOT, "extensions");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

function runFixedRouteSet(outDir) {
  return spawnSync("node", [SCRIPT, "--out", outDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("route-graph.mjs — determinism contract", () => {
  it("produces byte-identical JSON on two consecutive runs of the LOCKED fixed route set", () => {
    const outA = mkdtempSync(path.join(tmpdir(), "route-graph-A-"));
    const outB = mkdtempSync(path.join(tmpdir(), "route-graph-B-"));
    try {
      const a = runFixedRouteSet(outA);
      const b = runFixedRouteSet(outB);
      expect(a.status, `stderr A: ${a.stderr}`).toBe(0);
      expect(b.status, `stderr B: ${b.stderr}`).toBe(0);
      const jsonA = readFileSync(path.join(outA, "route-graph.json"), "utf8");
      const jsonB = readFileSync(path.join(outB, "route-graph.json"), "utf8");
      // Byte-identical, NOT just structurally-equal — the analyzer must not
      // leak timestamps, run IDs, ordering instability, or absolute-path
      // differences into the persisted artifact (the baseline depends on this).
      expect(jsonB).toBe(jsonA);
    } finally {
      rmSync(outA, { recursive: true, force: true });
      rmSync(outB, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// `isInlineTypeOnly` is not exported. The script is a CLI module (calls main()
// at top-level), so a plain dynamic import would execute it. We re-derive the
// function from the source file at runtime — this is the same logic in lockstep
// and would FAIL the moment the implementation drifts.
// ---------------------------------------------------------------------------
async function loadIsInlineTypeOnly() {
  const src = readFileSync(SCRIPT, "utf8");
  const m = src.match(/function isInlineTypeOnly\([\s\S]*?\n\}\n/);
  if (!m) throw new Error("isInlineTypeOnly not found in route-graph.mjs");
  // Sanity: the function we extract must compile + return a boolean for a
  // baseline named-group case. (If a future refactor moves it to a different
  // shape, this assertion forces an explicit test update rather than a silent
  // drift.)
  const fn = new Function(`${m[0]}\nreturn isInlineTypeOnly;`)();
  expect(typeof fn("{ a }")).toBe("boolean");
  return fn;
}

describe("route-graph.mjs — isInlineTypeOnly type-only-import erasure rule", () => {
  it("returns false for a default-import clause (no named group → has a value binding)", async () => {
    const isInlineTypeOnly = await loadIsInlineTypeOnly();
    expect(isInlineTypeOnly("React")).toBe(false);
  });

  it("returns false for a `* as ns` namespace import (has a value binding)", async () => {
    const isInlineTypeOnly = await loadIsInlineTypeOnly();
    expect(isInlineTypeOnly("* as ns")).toBe(false);
  });

  it("returns true for an inline group where EVERY member is `type X` (erased)", async () => {
    const isInlineTypeOnly = await loadIsInlineTypeOnly();
    expect(isInlineTypeOnly("{ type A, type B }")).toBe(true);
    expect(isInlineTypeOnly("{ type A }")).toBe(true);
  });

  it("returns false for a mixed group with any value binding (still pulls the module)", async () => {
    const isInlineTypeOnly = await loadIsInlineTypeOnly();
    expect(isInlineTypeOnly("{ a, type B }")).toBe(false);
    expect(isInlineTypeOnly("{ type A, b }")).toBe(false);
    expect(isInlineTypeOnly("{ a }")).toBe(false);
  });
});


describe("route-graph.mjs — tryFile() containment guard", () => {
  it("rejects path-traversal targets that resolve outside REPO_ROOT", async () => {
    // Dynamically import the module's exported helpers — but route-graph.mjs runs
    // main() on import. To test tryFile()'s guard without running main(), we use
    // a behavioral assertion: a tsconfig path key that points to ../../../etc/*
    // is recorded as "missing" rather than read off-disk.
    //
    // Simulate by directly invoking the script with --routes pointing to a
    // synthetic entry file we control, in a tmpdir that imports a relative
    // path traversing above REPO_ROOT. The analyzer must classify the off-tree
    // target as missing (not chase it).
    const __filename = fileURLToPath(import.meta.url);
    const REPO_ROOT = path.resolve(path.dirname(__filename), "..", "..");
    const tmp = mkdtempSync(path.join(tmpdir(), "rg-traversal-"));
    try {
      // Real proof: create an EXISTING file OUTSIDE REPO_ROOT, then ask the
      // analyzer to resolve a relative path that lands on it. Without the
      // containment guard, tryFile() would readFile() the off-tree file
      // happily; WITH the guard, isInsideRepoRoot() returns false → "entry
      // not found". A non-existent traversal target would pass either way
      // (file-not-found masks the guard), so the test must use an existing
      // file to actually discriminate.
      const offTreeFile = path.join(tmp, "off-tree-target.ts");
      writeFileSync(offTreeFile, "export const OFF = 1;\n");
      const relativeFromRepo = path.relative(REPO_ROOT, offTreeFile);
      expect(relativeFromRepo.startsWith("..")).toBe(true); // sanity: outside repo
      const script = path.join(REPO_ROOT, "scripts", "route-graph.mjs");
      const outJson = path.join(tmp, "result.json");
      const res = spawnSync("node", [script, "--routes", relativeFromRepo, "--json", outJson], {
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      const result = JSON.parse(readFileSync(outJson, "utf8"));
      const route = result.routes.find((r) => r.route === relativeFromRepo);
      expect(route).toBeDefined();
      expect(route.ok).toBe(false);
      expect(route.error).toMatch(/entry not found/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("route-graph.mjs — package.json subpath-exports resolution", () => {
  // A workspace package's `exports` map points a subpath at an ARBITRARY src
  // location, not necessarily src/<sub>. @cinatra-ai/sdk-ui maps
  // "./tabs" -> "./src/ui/tabs.tsx". A consumer (e.g. the gmail-connector
  // setup page) imports `@cinatra-ai/sdk-ui/tabs`; the naive src/<sub> guess
  // (src/tabs) does NOT exist, so before exports-map resolution the analyzer
  // reported the edge as MISSING and the ratchet failed closed. This asserts
  // the analyzer now resolves the subpath through the exports map against the
  // REAL sdk-ui package in this repo (missingCount 0, sdk-ui counted).
  it("resolves an @cinatra-ai/* subpath whose exports target is not src/<sub>", () => {
    const tmp = mkdtempSync(path.join(REPO_ROOT, "rg-subpath-fixture-"));
    try {
      const entryAbs = path.join(tmp, "entry.ts");
      // value binding (not `import type`) so the edge is a real graph edge.
      writeFileSync(entryAbs, 'import { Tabs } from "@cinatra-ai/sdk-ui/tabs";\nexport const use = Tabs;\n');
      const entryRel = path.relative(REPO_ROOT, entryAbs).split(path.sep).join("/");
      const outJson = path.join(tmp, "result.json");
      const res = spawnSync("node", [SCRIPT, "--routes", entryRel, "--json", outJson], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const result = JSON.parse(readFileSync(outJson, "utf8"));
      const route = result.routes.find((r) => r.route === entryRel);
      expect(route).toBeDefined();
      expect(route.ok).toBe(true);
      // The subpath resolved: no unresolved edges, and sdk-ui is in the graph.
      expect(route.missingCount).toBe(0);
      expect(route.byOwner["@cinatra-ai/sdk-ui"]).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("route-graph.mjs — extension-owned modules leave the core count (cinatra#3664)", () => {
  // A pinned pack's own modules are walked (so a missing import inside a pack
  // still fails closed) and reported, but they are not core graph pressure: the
  // core count excludes every module under the extension tree.
  it("an extension-tree module is extension-owned and leaves the core count; the report names the excluded count", () => {
    const repo = makeTempRepo();
    const tmp = path.join(repo.root, "rg-core-fixture");
    {
      const packDir = path.join(repo.root, "extensions", PACK_SCOPE, "fixture-pack");
      repo.put(`extensions/${PACK_SCOPE}/fixture-pack/index.ts`, 'import { helper } from "./helper";\nexport const packValue = helper;\n');
      repo.put(`extensions/${PACK_SCOPE}/fixture-pack/helper.ts`, "export const helper = 1;\n");
      const packIndexRel = path.relative(tmp, path.join(packDir, "index")).split(path.sep).join("/");
      const entryAbs = path.join(tmp, "entry.ts");
      // value bindings (not `import type`) so both edges are real graph edges.
      repo.put(
        "rg-core-fixture/entry.ts",
        `import { packValue } from "./${packIndexRel}";\nimport * as errors from "@cinatra-ai/errors";\nexport const use = [packValue, errors];\n`,
      );
      const entryRel = path.relative(repo.root, entryAbs).split(path.sep).join("/");
      const packKey = `@${PACK_SCOPE}/fixture-pack`;
      const outJson = path.join(tmp, "result.json");
      const res = spawnSync("node", [repo.script, "--routes", entryRel, "--json", outJson], {
        cwd: repo.root,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const result = JSON.parse(readFileSync(outJson, "utf8"));
      const route = result.routes.find((r) => r.route === entryRel);
      expect(route).toBeDefined();
      expect(route.ok).toBe(true);
      expect(route.missingCount).toBe(0);
      expect(route.extensionModuleCount).toBe(2);
      expect(route.extensionModulesByPack).toEqual({ [packKey]: 2 });
      expect(route.coreModuleCount).toBe(route.moduleCount - 2);
      expect(route.byOwner["@cinatra-ai/errors"]).toBeGreaterThanOrEqual(1);
      // The report names the excluded count beside the core count.
      expect(res.stdout).toContain("| Core | Extension (excluded) |");
      expect(res.stdout).toContain(`| ${entryRel} | ${entryRel} | ${route.moduleCount} | ${route.coreModuleCount} | 2 |`);

      expect(routeGraph.isExtensionModule("extensions/fixture-org/pack-a/src/a.ts")).toBe(true);
      expect(routeGraph.isExtensionModule("src/lib/a.ts")).toBe(false);
      expect(routeGraph.isExtensionModule("packages/agents/src/a.ts")).toBe(false);
    }
  });
});

describe("route-graph.mjs — a core module reached only through a pack is that pack's (cinatra#3669)", () => {
  // The walk still follows every edge, but a core module counts toward the core
  // count only when the route reaches it through core modules. Reached only
  // through a pack's modules, it is listed under that pack and left out.
  it("a core module a pack imports stays out of the core count and is listed under the pack; imported by the route as well, it counts", () => {
    const repo = makeTempRepo();
    const tmp = path.join(repo.root, "rg-reach-fixture");
    {
      const packDir = path.join(repo.root, "extensions", PACK_SCOPE, "fixture-pack");
      // A core module outside the extension tree (a workspace package's entry),
      // imported by relative path so both importers name the same file.
      const coreModule = path.join(repo.root, "packages", "errors", "src", "index");
      const importPath = (fromDir) => path.relative(fromDir, coreModule).split(path.sep).join("/");
      // The pack imports the core module (value binding, a real edge).
      repo.put(`extensions/${PACK_SCOPE}/fixture-pack/index.ts`, `import * as core from "${importPath(packDir)}";\nexport const packValue = core;\n`);
      const packIndexRel = path.relative(tmp, path.join(packDir, "index")).split(path.sep).join("/");
      const packKey = `@${PACK_SCOPE}/fixture-pack`;
      const analyze = (name, source) => {
        const entryAbs = path.join(tmp, name);
        repo.put(path.relative(repo.root, entryAbs), source);
        const entryRel = path.relative(repo.root, entryAbs).split(path.sep).join("/");
        const outJson = path.join(tmp, `${name}.json`);
        const res = spawnSync("node", [repo.script, "--routes", entryRel, "--json", outJson], {
          cwd: repo.root,
          encoding: "utf8",
          timeout: 120_000,
        });
        expect(res.status, `stderr: ${res.stderr}`).toBe(0);
        const route = JSON.parse(readFileSync(outJson, "utf8")).routes.find((r) => r.route === entryRel);
        expect(route).toBeDefined();
        expect(route.ok).toBe(true);
        expect(route.missingCount).toBe(0);
        return { route, stdout: res.stdout };
      };

      // Reached only through the pack: out of the core count, listed under the pack.
      const viaPack = analyze("via-pack.ts", `import { packValue } from "./${packIndexRel}";\nexport const use = packValue;\n`);
      expect(viaPack.route.coreModuleCount).toBe(1);
      expect(viaPack.route.extensionModuleCount).toBe(1);
      expect(viaPack.route.packReachedCoreModuleCount).toBe(1);
      expect(viaPack.route.packReachedCoreModules).toEqual({ [packKey]: ["packages/errors/src/index.ts"] });
      expect(viaPack.route.moduleCount).toBe(3);
      expect(viaPack.stdout).toContain("| Reached through packs (excluded) |");
      expect(viaPack.stdout).toContain(`reached through ${packKey}: 1 core module — packages/errors/src/index.ts`);

      // Imported by the route as well: it counts as core, and no pack is charged.
      const both = analyze(
        "both.ts",
        `import { packValue } from "./${packIndexRel}";\nimport * as core from "${importPath(tmp)}";\nexport const use = [packValue, core];\n`,
      );
      expect(both.route.coreModuleCount).toBe(2);
      expect(both.route.packReachedCoreModuleCount).toBe(0);
      expect(both.route.packReachedCoreModules).toEqual({});
      expect(both.route.moduleCount).toBe(3);
      expect(both.stdout).not.toContain("reached through");
    }
  });
});

describe("route-graph.mjs — the pack fixtures stay out of the real extensions tree (cinatra#5029)", () => {
  // Other unit tests list this checkout's `extensions/` and read each folder in
  // parallel workers; a fixture folder there that is removed between the listing
  // and the read made them fail with ENOENT.
  // red-first-pin: the pack fixture repository is built outside this checkout and leaves the real extensions folder unchanged
  it("the pack fixture repository is built outside this checkout and leaves the real extensions folder unchanged", () => {
    const before = listRealExtensions();
    const repo = makeTempRepo();
    repo.put(`extensions/${PACK_SCOPE}/fixture-pack/index.ts`, "export const packValue = 1;\n");
    repo.put("rg-entry/entry.ts", `import { packValue } from "../extensions/${PACK_SCOPE}/fixture-pack/index";\nexport const use = packValue;\n`);
    const outJson = path.join(repo.root, "result.json");
    const res = spawnSync("node", [repo.script, "--routes", "rg-entry/entry.ts", "--json", outJson], {
      cwd: repo.root,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const route = JSON.parse(readFileSync(outJson, "utf8")).routes.find((r) => r.route === "rg-entry/entry.ts");
    expect(route.extensionModuleCount).toBe(1);
    // The fixture pack exists in its own root, not under this checkout.
    expect(path.relative(REPO_ROOT, repo.root).startsWith("..")).toBe(true);
    expect(existsSync(path.join(repo.root, "extensions", PACK_SCOPE, "fixture-pack"))).toBe(true);
    // A listing of the real extensions folder, taken while the fixture exists, shows no fixture folder.
    expect(listRealExtensions()).toEqual(before);
    expect(listRealExtensions().some((name) => name.startsWith("rg-pack"))).toBe(false);
  });
});
