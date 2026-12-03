// Tests for the one reading of framework entry files under src/app that every border
// check shares (cinatra#5363).

import { describe, expect, it } from "vitest";

import { appDirWalk, appEntryReading } from "../lib/app-entry-file.mjs";

describe("appEntryReading", () => {
  it.each([
    ["src/app/settings/probe/test/route.ts", "read"],
    ["src/app/settings/probe/tests/page.tsx", "read"],
    ["src/app/settings/probe/test/page.jsx", "read"],
    ["src/app/settings/probe/fixtures/layout.js", "read"],
    ["src/app/x/mocks/not-found.tsx", "read"],
    ["src/app/global-error.tsx", "read"],
    ["src/app/x/test/__tests__/route.ts", "left-out"],
    ["src/app/x/__fixtures__/route.ts", "left-out"],
    ["src/app/x/__mocks__/page.tsx", "left-out"],
    ["src/app/x/__stubs__/route.ts", "left-out"],
    ["src/app/x/test/page.mts", null],
    ["src/app/x/test/route.mjs", null],
    ["src/app/x/test/route.test.ts", null],
    ["src/app/x/test/page.spec.tsx", null],
    ["src/app/x/test/helper.ts", null],
    ["src/lib/test/route.ts", null],
    ["packages/p/src/app/test/route.ts", null],
  ])("%s -> %s", (rel, expected) => {
    expect(appEntryReading(rel)).toBe(expected);
  });
});

describe("appDirWalk", () => {
  it.each([
    ["src/app/x", false, "descend"],
    ["src/app/.well-known", false, "descend"],
    ["src/lib/vendor", true, "skip"],
    ["packages/p/src/dist", true, "skip"],
    ["src/app/vendor", true, "entries-only"],
    ["src/app/x/dist", true, "entries-only"],
    ["src/app/x/node_modules", true, "skip"],
    ["src/app/.next", true, "skip"],
    ["src/app/x/__stubs__", true, "skip"],
    ["src/app/x/__tests__", true, "skip"],
  ])("%s (pruned by the check: %s) -> %s", (relDir, pruned, expected) => {
    expect(appDirWalk(relDir, pruned)).toBe(expected);
  });
});
