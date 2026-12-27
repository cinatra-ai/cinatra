// red-first-expect: is not a function
import { describe, expect, it } from "vitest";
import { refreshNewestVersions, type NewestVersionEntry, type PublishedManifest } from "../src";

function run(manifests: Record<string, PublishedManifest | Error>, failToStore: string[] = []) {
  const stored: NewestVersionEntry[] = [];
  const summary = refreshNewestVersions({
    packageNames: async () => Object.keys(manifests),
    readNewestManifest: async (name) => {
      const manifest = manifests[name];
      if (manifest instanceof Error) throw manifest;
      return manifest;
    },
    store: async (entry) => {
      if (failToStore.includes(entry.packageName)) throw new Error("the store is down");
      stored.push(entry);
    },
  });
  return summary.then((result) => ({ result, stored }));
}

describe("refreshNewestVersions (cinatra#8007)", () => {
  it("stores the newest version of each package and the SDK range that it needs, and nothing else of the manifest", async () => {
    const { result, stored } = await run({
      "@acme/with-range": {
        version: "1.5.0",
        cinatra: { sdkAbiRange: "^2" },
        ...{ description: "Text", license: "MIT", readme: "# Text" },
      },
      "@acme/without-range": { version: "0.3.0" },
    });
    expect(result).toEqual({ total: 2, stored: 2, failures: [] });
    expect(stored).toEqual([
      { packageName: "@acme/with-range", latestVersion: "1.5.0", latestSdkAbiRange: "^2", refreshedAt: expect.any(String) },
      { packageName: "@acme/without-range", latestVersion: "0.3.0", latestSdkAbiRange: null, refreshedAt: expect.any(String) },
    ]);
    expect(Number.isFinite(Date.parse(stored[0].refreshedAt))).toBe(true);
  });

  it("stores no version and no range where the manifest has an empty text or another value", async () => {
    const { stored } = await run({ "@acme/empty": { version: "", cinatra: { sdkAbiRange: "  " } }, "@acme/other": { version: 1 } });
    expect(stored.map((e) => [e.latestVersion, e.latestSdkAbiRange])).toEqual([[null, null], [null, null]]);
  });

  it("goes on with the next package when one cannot be read or stored, and names both", async () => {
    const { result, stored } = await run(
      { "@acme/unread": new Error("the tarball is broken"), "@acme/unstored": { version: "1.0.0" }, "@acme/last": { version: "2.0.0" } },
      ["@acme/unstored"],
    );
    expect(stored.map((e) => e.packageName)).toEqual(["@acme/last"]);
    expect(result).toEqual({
      total: 3,
      stored: 1,
      failures: [
        { packageName: "@acme/unread", reason: "the tarball is broken" },
        { packageName: "@acme/unstored", reason: "the store is down" },
      ],
    });
  });
});
