// The image build sets no model provider's key (cinatra#5374), and the
// configuration that build loads asks for none. A provider key reaches the
// application from its stored configuration at run time.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("the image build and a model provider's key", () => {
  it("the Dockerfile names no _API_KEY variable in any instruction", () => {
    const instructions = dockerfile.split("\n").filter((line) => !/^\s*#/.test(line));
    expect(instructions.join("\n").match(/\b[A-Za-z0-9_]*_API_KEY\b/g) ?? []).toEqual([]);
  });

  // red-first-pin: next.config.ts loads for the build and the server
  it("next.config.ts loads for the build and the server with no _API_KEY variable set", async () => {
    for (const name of Object.keys(process.env).filter((key) => key.endsWith("_API_KEY"))) {
      vi.stubEnv(name, undefined);
    }
    // Both Dockerfile stages set production mode; the test runner's own mode
    // would let a production-only requirement through.
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const { default: nextConfigForPhase } = await import("../../../next.config");
    expect(process.env.NODE_ENV).toBe("production");
    for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER]) {
      expect(nextConfigForPhase(phase)).toBeTypeOf("object");
    }
  });
});
