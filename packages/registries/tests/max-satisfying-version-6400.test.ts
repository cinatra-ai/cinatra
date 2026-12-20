// cinatra#6400 — the planner picks an installed version for a range with the
// registry client's own reading of a range: the highest satisfying one, a
// pre-release only when the range itself names one.
// Before the change the export does not exist.
// red-first-expect: maxSatisfyingVersion) is not a function
import { describe, expect, it } from "vitest";

import { maxSatisfyingVersion } from "../src/version-compare";

describe("maxSatisfyingVersion", () => {
  it("takes the highest of several versions that satisfy the range", () => {
    expect(maxSatisfyingVersion(["1.0.0", "1.2.0", "1.1.0", "2.0.0"], "^1.0.0")).toBe("1.2.0");
    expect(maxSatisfyingVersion(["0.9.0", "1.0.0", "1.5.3", "2.4.0"], ">=1.0.0 <2.0.0")).toBe("1.5.3");
  });

  it("answers null when none satisfies", () => {
    expect(maxSatisfyingVersion(["2.0.0", "3.1.0"], "^1.0.0")).toBeNull();
    expect(maxSatisfyingVersion([], "*")).toBeNull();
  });

  it("does not take a pre-release unless the range names one", () => {
    expect(maxSatisfyingVersion(["1.0.0", "1.1.0-beta.1"], "^1.0.0")).toBe("1.0.0");
    expect(maxSatisfyingVersion(["1.1.0-beta.1"], "^1.0.0")).toBeNull();
    expect(maxSatisfyingVersion(["1.0.0", "1.1.0-beta.1"], ">=1.1.0-beta.0 <2.0.0")).toBe("1.1.0-beta.1");
  });

  it("answers null for a range that is not valid, and ignores a version that is not valid", () => {
    expect(maxSatisfyingVersion(["1.0.0"], "not a range")).toBeNull();
    expect(maxSatisfyingVersion(["latest", "1.0.0", "x.y.z"], "*")).toBe("1.0.0");
  });
});
