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
