/**
 * Opt-in config of the publish-card runs (cinatra#7458). It boots nothing: the
 * suite runs against an instance that already stands, and skips itself when the
 * parameters are missing. No trace, no picture and no video is kept.
 */
import { randomUUID } from "node:crypto";
import { defineConfig } from "@playwright/test";
import { baseUse, desktopChrome, repoPath, suitePath } from "./base";

// Drawn once for the run and inherited by every worker: the account the suite signs up and in.
process.env.E2E_PUBLISH_CARD_RUNS_ACCOUNT ??= randomUUID();
process.env.E2E_PUBLISH_CARD_RUNS_PASSWORD ??= `Pc-${randomUUID()}`;

export default defineConfig({
  testDir: suitePath("publish-card-runs"),
  outputDir: repoPath("test-results"),
  timeout: 1_800_000,
  expect: { timeout: 30_000 },
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    ...baseUse,
    ...desktopChrome,
    baseURL: process.env.E2E_PUBLISH_CARD_RUNS_BASE_URL ?? "http://localhost:3000",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
