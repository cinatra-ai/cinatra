/**
 * cinatra#4424 — the reviewer's findings text is projected only into the input
 * a repair run's producer declares; the drain adds no CMS fallback input. The
 * structured findings still travel in `lifecycleRepairRequest`.
 *
 * 1. No code file except this test (the walk skips its own file) names
 *    `projectCmsRepairInputParams`: the dispatch drain no longer asks for
 *    `task` and `instructions` text, for any base, and the CMS repair bridge
 *    that defined it is gone (cinatra#3862 leg 7, slice S3). Source text, not
 *    behaviour: the invariant is the absence of a caller (the same technique as
 *    `blog-repair-new-run-road-structural.test.ts`).
 * 2. The development lock pins the Drupal and WordPress agent commits whose
 *    manifests declare `repairFindingsInput: { input: "instructions" }`, and,
 *    where the pinned tree is on disk, that declaration parses through the real
 *    manifest contract and projects the findings into `instructions`.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { agentLifecycleDeclarationSchema } from "../verdaccio/package-contract";
import { normalizeLifecycle, projectRepairFindingsInput } from "@/lib/lifecycle/lifecycle-policy";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const SELF = path.resolve(__filename);
const SCAN_ROOTS = ["src", "packages", "scripts"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".turbo"]);
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;

function codeFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) codeFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && CODE_FILE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

describe("cinatra#4424 — the dispatch drain no longer calls the CMS repair bridge's projection", () => {
  it("no module names projectCmsRepairInputParams (the bridge that defined it is gone)", () => {
    const files = SCAN_ROOTS.flatMap((root) => codeFiles(path.join(REPO_ROOT, root)));
    // The walk must actually reach the drain, or an empty scan passes.
    expect(files).toContain(path.join(REPO_ROOT, "packages/agents/src/lifecycle-repair-dispatch-store.ts"));
    const callers = files
      .filter((file) => path.resolve(file) !== SELF)
      .filter((file) => readFileSync(file, "utf8").includes("projectCmsRepairInputParams"))
      .map((file) => path.relative(REPO_ROOT, file));
    expect(callers).toEqual([]);
  });

  it("the drain loads no CMS module at all", () => {
    const drain = readFileSync(path.join(REPO_ROOT, "packages/agents/src/lifecycle-repair-dispatch-store.ts"), "utf8");
    expect(drain).not.toMatch(/["']\.\/(?:lifecycle-repair-cms|cms-)[^"']*["']/);
  });
});

type LockEntry = { packageName: string; resolvedSha: string };
const DECLARED = { repairCapable: true, repairFindingsInput: { input: "instructions" } };
// cinatra#4737 moved both pins to commits whose package.json still declares DECLARED;
// cinatra#4889 moved the WordPress pin to 53f641b0, which still declares it;
// the Drupal pin moved to 158d9a11, which still declares it;
// cinatra#3828 moved both pins to the commits that carry the conformance caller; their package.json is unchanged.
// cinatra#7022 moved both pins to commits whose package.json also states the SDK version and the provider need;
// it still declares DECLARED.
// cinatra#7458 moved the Drupal pin to the commit whose edit card shows the reviewed page; its lifecycle block is unchanged.
// cinatra#7458 moved the WordPress pin to the commit whose write step shows its publish card; its lifecycle block is unchanged.
// cinatra#7511 moved the WordPress pin to the commit that adds its run scenario; its package.json is unchanged.
const CMS_AGENTS = [
  { packageName: "@cinatra-ai/drupal-agent", dir: "drupal-agent", sha: "dcc3074b37d4e9f4bd3d3fd93034ef12dbfd8172" },
  { packageName: "@cinatra-ai/wordpress-agent", dir: "wordpress-agent", sha: "14028d6f5ec2e642ea46407ade3668966590334b" },
] as const;

function devLock(): LockEntry[] {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, "cinatra-dev-extensions.lock.json"), "utf8")).packages as LockEntry[];
}

describe("cinatra#4424 — the pinned CMS agents declare the input that gets the findings", () => {
  for (const agent of CMS_AGENTS) {
    it(`${agent.packageName}: the dev lock pins the commit that declares instructions`, () => {
      expect(devLock().find((entry) => entry.packageName === agent.packageName)?.resolvedSha).toBe(agent.sha);
    });

    it(`${agent.packageName}: where the pinned tree is on disk, its manifest declares instructions and the drain projects the findings there`, () => {
      const manifestPath = path.join(REPO_ROOT, "extensions", "cinatra-ai", agent.dir, "package.json");
      if (!existsSync(manifestPath)) return;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { cinatra?: { lifecycle?: unknown } };
      expect(manifest.cinatra?.lifecycle).toEqual(DECLARED);
      const parsed = agentLifecycleDeclarationSchema.parse(manifest.cinatra?.lifecycle);
      const compiled = normalizeLifecycle(parsed);
      const projected = projectRepairFindingsInput(compiled, [{ message: "Use the reviewed title", path: "title" }]);
      expect(Object.keys(projected ?? {})).toEqual(["instructions"]);
      expect(projected?.instructions).toContain("Use the reviewed title");
    });
  }
});
