// cinatra#5105: the registry address has ONE declaration, in ./constants.ts.
// `actions.ts` (a "use server" module, so it can only export async functions)
// reads it from there instead of declaring its own copy.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REMOTE_REGISTRY_URL } from "@/app/configuration/network/constants";

const NETWORK_DIR = join(process.cwd(), "src/app/configuration/network");

describe("registry address declaration (cinatra#5105)", () => {
  it("actions.ts imports the registry address from constants.ts and declares no copy", () => {
    const source = readFileSync(join(NETWORK_DIR, "actions.ts"), "utf8");
    expect(source).not.toMatch(/\bconst\s+REMOTE_REGISTRY_URL\b/);
    expect(source).not.toContain("https://registry.cinatra.ai");
    expect(source).toMatch(
      /import\s*\{[^}]*\bREMOTE_REGISTRY_URL\b[^}]*\}\s*from\s*"\.\/constants"/,
    );
  });

  // red-first-pin: the registry address keeps its value
  it("the registry address keeps its value", () => {
    expect(REMOTE_REGISTRY_URL).toBe("https://registry.cinatra.ai");
  });
});
