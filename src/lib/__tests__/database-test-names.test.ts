import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { extractRunBlocks, pinnedTestsInBlock } from "../../../scripts/audit/ci-pinned-tests-exist.mjs";

// A database test of src/lib/__tests__/integration that the image workflow runs
// by its path carries the integration file name, like the other database tests
// of that folder. The run steps are read the way the pinned tests check reads
// them.
const WORKFLOW = path.resolve(__dirname, "../../../.github/workflows/build-image.yml");
const FOLDER = "src/lib/__tests__/integration/";

/** Every test file of that folder that a run step of the workflow names. */
function namedTests(workflow: string): string[] {
  return extractRunBlocks(workflow)
    .flatMap(({ body, fold, baseCwd }) => pinnedTestsInBlock(body, fold, baseCwd))
    .map(({ token, cwd }) => path.posix.join(cwd, token))
    .filter((file) => file.startsWith(FOLDER) && file.endsWith(".test.ts"));
}

const wrongNames = (workflow: string) =>
  namedTests(workflow).filter((file) => !file.endsWith(".integration.test.ts"));

/** A workflow of one job and one step with this `run` value. */
const withRun = (run: string) =>
  ["on: push", "jobs:", "  a:", "    runs-on: ubuntu-latest", "    steps:", `      - run: ${run}`, ""].join("\n");

const RIGHT = `${FOLDER}a.integration.test.ts`;
const WRONG = `${FOLDER}b.test.ts`;

describe("database tests the image workflow runs by path", () => {
  it("carry the integration file name", () => {
    const workflow = readFileSync(WORKFLOW, "utf8");
    expect(namedTests(workflow).length).toBeGreaterThan(0);
    expect(wrongNames(workflow)).toEqual([]);
  });

  it("are read from a call with one path", () => {
    expect(wrongNames(withRun(`pnpm exec vitest run ${RIGHT}`))).toEqual([]);
    expect(wrongNames(withRun(`pnpm exec vitest run ${WRONG}`))).toEqual([WRONG]);
  });

  it("are read from a call with several paths", () => {
    expect(wrongNames(withRun(`npx vitest run ${RIGHT} ${RIGHT} --no-coverage`))).toEqual([]);
    expect(wrongNames(withRun(`npx vitest run ${RIGHT} ${WRONG} --no-coverage`))).toEqual([WRONG]);
  });

  it("are read from a path on a continued line", () => {
    const folded = (file: string) =>
      [">-", "          pnpm exec vitest run", `          ${RIGHT}`, `          ${file}`].join("\n");
    const backslash = (file: string) =>
      ["|", `          pnpm exec vitest run ${RIGHT} \\`, `            ${file}`].join("\n");
    for (const form of [folded, backslash]) {
      expect(wrongNames(withRun(form(RIGHT)))).toEqual([]);
      expect(wrongNames(withRun(form(WRONG)))).toEqual([WRONG]);
    }
  });
});
