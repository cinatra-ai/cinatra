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
  vi.stubEnv("SUPABASE_DB_URL", "");
  process.argv = ["node", "next", command];
  vi.resetModules();
  return import("../../../next.config");
}

describe("next.config.ts without SUPABASE_DB_URL", () => {
  it.each(["build", "dev", "start"])("refuses `next %s`", async (command) => {
    await expect(loadConfigFor(command)).rejects.toThrow("Missing required environment variable: SUPABASE_DB_URL");
  });

  it("loads for `next typegen`", async () => {
    await expect(loadConfigFor("typegen")).resolves.toHaveProperty("default");
  });
});
