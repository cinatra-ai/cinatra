// THE pnpm_suites FILTER HOLDS THE PATHS OF THE BORDER CHECKS' HELPER FILES
// (cinatra#5431).
//
// Proves: the list under `pnpm_suites` in the `with.filters` of the step with
// `id: filter` in the `changes` job of .github/workflows/gates.yml contains each
// of scripts/ci/**, scripts/extensions/** and .github/actions/** as an exact
// string member.
//
// Not proven (next stage):
//   - that these three are ALL the files the border checks read: a new helper
//     file outside them is not noticed;
//   - the settings of the filter step;
//   - a negated glob that excludes one of the three;
//   - the wiring from the step's output to the `gates-pnpm` job;
//   - the commands of the job.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is a root devDependency; it is loaded here and not by a static import, as
// extension-suite-gate.test.mjs does, so that this file loads on a tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));

const workflow = yamlModule.parse(readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8"));
const step = (workflow.jobs?.changes?.steps ?? []).find((s) => s.id === "filter");
const pnpmSuites = yamlModule.parse(String(step?.with?.filters ?? ""))?.pnpm_suites;

describe("the pnpm_suites filter of the changes job (cinatra#5431)", () => {
  it("is found by the step id `filter`", () => {
    expect(Array.isArray(pnpmSuites)).toBe(true);
  });

  for (const glob of ["scripts/ci/**", "scripts/extensions/**", ".github/actions/**"]) {
    it(`holds ${glob}`, () => {
      expect(pnpmSuites).toContain(glob);
    });
  }
});
