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
