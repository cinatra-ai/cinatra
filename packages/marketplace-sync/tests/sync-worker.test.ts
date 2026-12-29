import { describe, expect, it } from "vitest";
import { runMarketplaceSync, type NewestVersionEntry } from "../src";

describe("runMarketplaceSync (cinatra#8007)", () => {
  // red-first-expect: is not a function
  it("stores the newest version of each package and the SDK range that it needs, and goes on when one cannot be stored", async () => {
    const stored: NewestVersionEntry[] = [];
    const summary = await runMarketplaceSync({
      newestVersions: async () => [
        { packageName: "@acme/with-range", latestVersion: "1.5.0", latestSdkAbiRange: "^2" },
        { packageName: "@acme/unstored", latestVersion: "1.0.0", latestSdkAbiRange: null },
        { packageName: "@acme/without-range", latestVersion: "0.3.0", latestSdkAbiRange: null },
      ],
      store: async (entry) => {
        if (entry.packageName === "@acme/unstored") throw new Error("the store is down");
        stored.push(entry);
      },
    });
    expect(stored).toEqual([
      { packageName: "@acme/with-range", latestVersion: "1.5.0", latestSdkAbiRange: "^2", refreshedAt: expect.any(String) },
      { packageName: "@acme/without-range", latestVersion: "0.3.0", latestSdkAbiRange: null, refreshedAt: expect.any(String) },
    ]);
    expect(Number.isFinite(Date.parse(stored[0].refreshedAt))).toBe(true);
    expect(summary).toEqual({ total: 3, stored: 2, failures: [{ packageName: "@acme/unstored", reason: "the store is down" }] });
  });
});
