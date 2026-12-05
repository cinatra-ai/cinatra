// THE EXTENSION CONFORMANCE WORKFLOW RUNS WHEN THE SDK'S EXPORT MAP CHANGES
// (cinatra#3968).
//
// Proves: push and pull_request each have a `paths` list, and every trigger of
// .github/workflows/extension-conformance-gate.yml that has a `paths` list holds
// each string of REQUIRED_PATHS below as an exact member.
//
// Not proven:
//   - that this is every file the check reads (the list is complete);
//   - a negated path that excludes one of them;
//   - the reusable workflow's callers in other repositories.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is loaded here and not by a static import, so that this file loads on a
// tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));

const workflow = yamlModule.parse(
  readFileSync(join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml"), "utf8"),
);
const triggers = workflow.on ?? workflow.true ?? {};
const withPaths = Object.entries(triggers).filter(([, trigger]) => Array.isArray(trigger?.paths));

// The files the conformance check reads that a list must hold, as exact strings.
const REQUIRED_PATHS = [
  "packages/sdk-ui/package.json",
  "scripts/audit/lib/strip-comments.mjs",
  "scripts/audit/connector-access-config-gate.mjs",
  "packages/sdk-extensions/src/chat-views-contract.ts",
  "packages/sdk-extensions/src/llm-provider-contract.ts",
  "packages/sdk-extensions/src/artifact-client-bundle.ts",
  "extensions/**/*.js",
  "extensions/**/*.jsx",
  "extensions/**/*.md",
  "extensions/**/*.json",
];

describe("the paths lists of extension-conformance-gate.yml (cinatra#3968)", () => {
  for (const name of ["push", "pull_request"]) {
    it(`the ${name} trigger exists and has a paths list`, () => {
      expect(Array.isArray(triggers[name]?.paths)).toBe(true);
    });
  }

  for (const [name, trigger] of withPaths) {
    for (const path of REQUIRED_PATHS) {
      it(`the ${name} trigger holds ${path}`, () => {
        expect(trigger.paths).toContain(path);
      });
    }
  }
});

// cinatra#3968, line 5: the scan joins the merge road's expected checks. The clone set (the root
// package.json's `cinatra.devExtensions`, read by packages/cli/src/cinatra-dev-extensions.mjs) and the
// two modules that clone it are inputs of the scan, so both paths lists name them; the workflow
// triggers on merge_group, answers the queue's path question with the shared selector, and the
// generated inventory lists the scan as a skippable expected check.
describe("the extension scan on the merge road (cinatra#3968)", () => {
  const CLONE_INPUTS = [
    "package.json",
    "packages/cli/src/cinatra-dev-extensions.mjs",
    "packages/cli/src/dev-repo-sync.mjs",
  ];

  for (const name of ["push", "pull_request"]) {
    it(`the ${name} paths list names the clone set and the modules that clone it`, () => {
      for (const path of CLONE_INPUTS) expect(triggers[name]?.paths ?? [], path).toContain(path);
    });
  }

  it("triggers on merge_group, which GitHub fires with no paths filter", () => {
    expect(Object.hasOwn(triggers, "merge_group")).toBe(true);
    expect(triggers.merge_group?.paths).toBeUndefined();
  });

  it("selects the scan for a queue candidate with the shared path selector over this workflow's own list", () => {
    const select = workflow.jobs?.select;
    expect(select?.name).toBe("Extension conformance queue path selection");
    const step = (select?.steps ?? []).find((s) => s.id === "select");
    expect(step?.run).toBe("node scripts/ci/merge-group-path-select.mjs");
    expect(step?.env?.MERGE_GROUP_SELECT_WORKFLOW).toBe(".github/workflows/extension-conformance-gate.yml");
    const scan = workflow.jobs?.["extension-conformance-gate"];
    expect([scan?.needs].flat()).toContain("select");
    expect(String(scan?.if)).toContain("needs.select.outputs.applies == 'true'");
  });

  it("is an expected, skippable check of the merge road, with this workflow's pull_request paths", () => {
    const inventory = JSON.parse(readFileSync(join(REPO_ROOT, ".github", "merge-readiness.json"), "utf8"));
    const entry = inventory.expected.find((e) => e.context === "Extension conformance gate (materialized tree)");
    expect(entry?.workflow).toBe(".github/workflows/extension-conformance-gate.yml");
    expect(entry?.skippable).toBe(true);
    expect(entry?.paths).toEqual(triggers.pull_request.paths);
  });
});
