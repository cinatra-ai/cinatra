import path from "node:path"
import { defineConfig } from "vitest/config"

// The two MCP logs saved by two processes, against a real Postgres.
//   SUPABASE_DB_URL=<scratch DSN> pnpm test:mcp-logs-two-processes
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { "server-only": path.resolve(__dirname, "../../tests/__stubs__/server-only.ts") },
  },
  test: {
    environment: "node",
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ["src/lib/__tests__/mcp-logs-two-processes.integration.test.ts"],
    env: { SUPABASE_SCHEMA: `cinatra_x8054_${process.pid}` },
  },
})
