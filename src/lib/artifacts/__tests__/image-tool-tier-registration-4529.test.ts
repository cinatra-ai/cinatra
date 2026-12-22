/**
 * cinatra#4529: the real-database image tool tier (vitest/integration/3032.config.ts,
 * `pnpm test:lifecycle-c-w8`) runs the files its `include` list names, and only
 * those. An integration file that builds the tier's own schema but is missing
 * from the list never runs in that tier: its suite stays green by not running.
 *
 * This guard reads every `*.integration.test.ts` file under `src/` and, for each
 * one that names the tier's schema, requires its path in the config's list.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const TIER_CONFIG = "vitest/integration/3032.config.ts";
const TIER_SCHEMA = "cinatra_test_w8_image_tool_3032";

function integrationFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") found.push(...integrationFiles(full));
    } else if (entry.name.endsWith(".integration.test.ts")) {
      found.push(full);
    }
  }
  return found;
}

describe("the image tool tier lists every integration file that builds its schema (cinatra#4529)", () => {
  it("names each such file in the include list of the tier config", () => {
    const config = readFileSync(path.join(ROOT, TIER_CONFIG), "utf8");
    const owners = integrationFiles(path.join(ROOT, "src"))
      .filter((file) => readFileSync(file, "utf8").includes(TIER_SCHEMA))
      .map((file) => path.relative(ROOT, file).split(path.sep).join("/"))
      .sort();
    // The tier has files of its own: an empty answer would make this guard pass by reading nothing.
    expect(owners.length).toBeGreaterThan(0);
    const unlisted = owners.filter((file) => !config.includes(`"${file}"`));
    expect(
      unlisted,
      `These integration files build the ${TIER_SCHEMA} schema but are not in the include list of ${TIER_CONFIG}, so the tier never runs them:\n  ${unlisted.join("\n  ")}`,
    ).toEqual([]);
  });
});
