import { randomBytes } from "node:crypto"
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
    include: ["src/lib/__tests__/connector-behaviour.integration.test.ts"],
    // The settings handed on to every process, independent of the calling job.
    env: {
      TZ: "UTC",
      SUPABASE_SCHEMA: "cinatra",
      // Nothing in these attempts reaches Redis.
      REDIS_URL: "redis://127.0.0.1:1",
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://localhost:3126",
      CINATRA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      CINATRA_RUNTIME_MODE: "development",
    },
  },
})
