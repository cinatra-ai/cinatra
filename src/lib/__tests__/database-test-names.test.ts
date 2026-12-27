import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// A database test of src/lib/__tests__/integration that the image workflow runs
// by its path carries the integration file name, like the other database tests
// of that folder.
const WORKFLOW = path.resolve(__dirname, "../../../.github/workflows/build-image.yml");

describe("database tests the image workflow runs by path", () => {
  it("carry the integration file name", () => {
    const run = /^\s*run: pnpm exec vitest run (src\/lib\/__tests__\/integration\/\S+)/gm;
    const paths = [...readFileSync(WORKFLOW, "utf8").matchAll(run)].map((match) => match[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((file) => !file.endsWith(".integration.test.ts"))).toEqual([]);
  });
});
