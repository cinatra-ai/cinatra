import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The demotion database test needs Postgres. It carries the integration file
// name, and the image workflow runs it by that name.
const ROOT = path.resolve(__dirname, "../../..");
const TEST = "src/lib/__tests__/integration/demote-optional-extension-anchors.integration.test.ts";

describe("the demotion database test", () => {
  it("is run by the image workflow under its integration file name", () => {
    const workflow = readFileSync(path.join(ROOT, ".github/workflows/build-image.yml"), "utf8");
    expect(workflow).toContain(`run: pnpm exec vitest run ${TEST}\n`);
    expect(existsSync(path.join(ROOT, TEST))).toBe(true);
  });
});
