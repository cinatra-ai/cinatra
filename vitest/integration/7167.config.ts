import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      { find: "server-only", replacement: path.resolve(__dirname, "../../tests/__stubs__/server-only.ts") },
    ],
  },
  test: {
    environment: "node",
    globalSetup: [path.join(__dirname, "7167.global-setup.ts")],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    include: ["src/lib/__tests__/crm-entry-run-area.integration.test.ts"],
    env: {
      SUPABASE_SCHEMA: "cinatra_x7167",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? randomUUID(),
    },
  },
});
