/**
 * next.config.ts refuses to load without the database address, so a build or a
 * server start fails early with a clear message. `next typegen` only writes the
 * route types and must run without it (cinatra#6960).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const ARGV = process.argv;

afterEach(() => {
  process.argv = ARGV;
  vi.unstubAllEnvs();
  vi.resetModules();
});

function loadConfigFor(command: string) {
  // Nothing of the test runner's environment reaches the config.
  for (const name of Object.keys(process.env)) vi.stubEnv(name, undefined);
  vi.stubEnv("NODE_ENV", command === "dev" ? "development" : "production");
  process.argv = ["node", "next", command];
  vi.resetModules();
  return import("../../../next.config");
}

describe("next.config.ts without SUPABASE_DB_URL", () => {
  it.each(["build", "dev", "start"])("refuses `next %s`", async (command) => {
    // red-first-pin: the config refused these commands before and still does
    await expect(loadConfigFor(command)).rejects.toThrow("Missing required environment variable: SUPABASE_DB_URL");
  });

  it("loads for `next typegen`", async () => {
    // red-first-expect: promise rejected
    await expect(loadConfigFor("typegen")).resolves.toHaveProperty("default");
  });
});
