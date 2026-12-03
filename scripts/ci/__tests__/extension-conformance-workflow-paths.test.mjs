// THE EXTENSION CONFORMANCE WORKFLOW RUNS WHEN THE SDK'S EXPORT MAP CHANGES
// (cinatra#3968).
//
// Proves: each trigger of .github/workflows/extension-conformance-gate.yml that
// has a `paths` list holds packages/sdk-ui/package.json as an exact string
// member.
//
// Not proven:
//   - that this is every file the check reads;
//   - a negated path that excludes it;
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

describe("the paths lists of extension-conformance-gate.yml (cinatra#3968)", () => {
  it("has at least one trigger with a paths list", () => {
    expect(withPaths.length).toBeGreaterThan(0);
  });

  for (const name of ["push", "pull_request"]) {
    it(`the ${name} trigger holds packages/sdk-ui/package.json`, () => {
      expect(triggers[name]?.paths).toContain("packages/sdk-ui/package.json");
    });
  }
});
