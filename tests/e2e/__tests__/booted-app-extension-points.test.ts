// THE BOOTED APPLICATION'S EXPECTED-FAILURE LIST ONLY SHRINKS (cinatra#5057).
//
// The upload walk (tests/e2e/extensions-upload/upload-any-kind.spec.ts) asserts
// each extension point of a made-up package on a booted application, and its one
// expected-failure list stands in tests/e2e/extensions-upload/booted-app-points.ts.
// That walk needs a running application; this comparison of two files does not,
// so it runs here, in the root vitest suite every pull request runs, the way the
// in-process border proof guards its own list
// (src/lib/__tests__/made-up-extension-border-proof.test.ts, last describe).
//
// The list is read with the shared reader (scripts/audit/lib/expected-failure-list.mjs)
// and compared with the copy on the pull request's base branch through the shared
// floor base guard (scripts/audit/lib/floor-base-guard.mjs): with no base named
// (a push, a local run) the guard says so and passes; on a pull request's run a
// base it cannot read fails, except that the change introducing the list has no
// copy on its base.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase } from "../../../scripts/audit/lib/floor-base-guard.mjs";
import {
  listGrowth,
  parseExpectedFailureIds,
} from "../../../scripts/audit/lib/expected-failure-list.mjs";
import {
  BOOTED_APP_POINTS,
  EXPECTED_FAILURE_REASONS,
  EXPECTED_FAILURES,
} from "../extensions-upload/booted-app-points";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIST_REL = "tests/e2e/extensions-upload/booted-app-points.ts";
const SPEC_REL = "tests/e2e/extensions-upload/upload-any-kind.spec.ts";

const POINTS_BEGIN = "// BEGIN POINTS";
const POINTS_END = "// END POINTS";

/** The point ids of the POINTS block in a copy of the list's file (one `  "<id>",` line each). */
export function parseBootedAppPointIds(text: string): string[] {
  const lines = text.split("\n");
  const begin = lines.findIndex((l) => l.trim() === POINTS_BEGIN);
  const end = lines.findIndex((l) => l.trim() === POINTS_END);
  if (begin < 0 || end < begin) throw new Error("the points block markers are missing");
  const ids: string[] = [];
  for (const line of lines.slice(begin + 1, end)) {
    const m = /^\s*"([^"]+)",?\s*$/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

describe("the booted application's extension points stand on a list that only shrinks", () => {
  const listText = read(LIST_REL);
  const head = parseExpectedFailureIds(listText);

  it("the blocks in the list's file are the list and the points the walk runs", () => {
    expect([...head].sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
    expect(parseBootedAppPointIds(listText)).toEqual([...BOOTED_APP_POINTS]);
  });

  it("every listed point names a point of the walk, an issue and its reason", () => {
    for (const [id, issue] of Object.entries(EXPECTED_FAILURES)) {
      expect(BOOTED_APP_POINTS as readonly string[], `listed point ${id}`).toContain(id);
      expect(issue, `the issue of ${id}`).toMatch(/^(cinatra#\d+(-TBD)?|NEEDS-ISSUE: .+)$/);
      expect(EXPECTED_FAILURE_REASONS[id], `the stated reason of ${id}`).toBeInstanceOf(RegExp);
    }
    expect(Object.keys(EXPECTED_FAILURE_REASONS).sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
  });

  it("the walk asserts every point, each once", () => {
    const spec = read(SPEC_REL);
    for (const id of BOOTED_APP_POINTS) {
      const calls = spec.split(`point(${JSON.stringify(id)},`).length - 1;
      expect(calls, `the walk's point(${JSON.stringify(id)}, ...) calls`).toBe(1);
    }
  });

  it("an entry for a point the base has is growth; an entry for a new point is its seed", () => {
    const base = { listed: ["a"], points: ["a", "b"] };
    expect(listGrowth(base, ["a", "b"]), "b is a point of the base").toEqual(["b"]);
    expect(listGrowth(base, ["a", "c"]), "c is a new point").toEqual([]);
    expect(listGrowth(base, []), "a removed entry is not growth").toEqual([]);
  });

  it("no point joins the list against the base", () => {
    const result = compareFloorWithBase({
      gate: "booted-app-extension-points",
      floorPath: LIST_REL,
      headFloor: head,
      parse: (text: string) => ({ listed: parseExpectedFailureIds(text), points: parseBootedAppPointIds(text) }),
      grown: (base: { listed: string[]; points: string[] }, headIds: string[]) => listGrowth(base, headIds),
      repoRoot: REPO_ROOT,
    });
    // The pull request that introduces the list has no copy on its base: the
    // list is new, so it cannot have grown. Every other unreadable base fails.
    const introduced =
      result.status === "unreadable" && result.lines.some((l: string) => l.includes(`${LIST_REL} is not on the base`));
    expect(result.ok || introduced, result.lines.join("\n")).toBe(true);
  }, 90_000);
});
