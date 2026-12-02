// Tests for the one reading of framework entry files under src/app that every border
// check shares (cinatra#5363).

import { describe, expect, it } from "vitest";

import { appEntryReading } from "../lib/app-entry-file.mjs";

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
