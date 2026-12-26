// Smoke test — will be fully implemented when the identity resolver exists.
import { describe, it, expect } from "vitest";

describe("identity (stub)", () => {
  it("resolveIdentity module will be importable once the identity resolver exists", () => {
    expect(true).toBe(true);
  });
});

// red-first-expect: namesItsSource is not a function
it("requires a nonblank external id and source", async () => {
  const { namesItsSource } = await import("../identity");
  expect(namesItsSource({ external_id: "1", external_source: "source" })).toBe(true);
  expect(namesItsSource({ externalId: "1", external_source: "source" })).toBe(true);
  expect(namesItsSource({ external_id: " ", external_source: "source" })).toBe(false);
  expect(namesItsSource({ external_id: "1", external_source: " " })).toBe(false);
  expect(namesItsSource({ external_id: 1, external_source: "source" })).toBe(false);
  expect(namesItsSource(null)).toBe(false);
});

// red-first-expect: nameTheSameSource is not a function
it("compares the id, the source and the workspace of two records", async () => {
  const { nameTheSameSource } = await import("../identity");
  const stored = { external_id: "1", external_source: "source", external_workspace: "one" };
  expect(nameTheSameSource(stored, { ...stored, name: "Ada" })).toBe(true);
  expect(nameTheSameSource(stored, { externalId: "1", external_source: "source", external_workspace: "one" })).toBe(true);
  expect(nameTheSameSource(stored, { ...stored, external_source: "other" })).toBe(false);
  expect(nameTheSameSource(stored, { ...stored, external_workspace: "two" })).toBe(false);
  expect(nameTheSameSource({ external_id: "1" }, { external_id: "1" })).toBe(false);
});
