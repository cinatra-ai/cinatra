import path from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { "server-only": path.resolve(__dirname, "../../tests/__stubs__/server-only.ts") },
  },
  test: {
    environment: "node",
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
    include: [
      "src/lib/__tests__/connector-behaviour.integration.test.ts",
      "src/lib/__tests__/connector-behaviour-parts.integration.test.ts",
    ],
    globalSetup: "src/lib/__tests__/support/connector-behaviour/server.ts",
    // Keep the host answers independent of the calling job.
    env: {
      SUPABASE_SCHEMA: "cinatra",
      BULLMQ_QUEUE_NAME: "cinatra-connector-behaviour",
      BETTER_AUTH_SECRET: "connector-behaviour-placeholder-only",
      BETTER_AUTH_URL: "http://localhost:3126",
      NEXT_PUBLIC_BETTER_AUTH_URL: "http://localhost:3126",
      NEXT_PUBLIC_APP_URL: "http://localhost:3126",
      NEXT_PUBLIC_SITE_URL: "http://localhost:3126",
      OPENAI_API_KEY: "sk-test-placeholder",
      CINATRA_ENCRYPTION_KEY: "a3".repeat(32),
      CINATRA_RUNTIME_MODE: "development",
      A2A_DEV_BYPASS: "",
      CINATRA_E2E_SETUP_BYPASS: "",
      CINATRA_SKIP_DEV_PREFLIGHT: "1",
      NEXT_PHASE: "",
    },
  },
})
