import path from "node:path"
import { defineConfig } from "vitest/config"

// Saving one setting of a stored row keeps the others, against a real Postgres. The test makes its own scratch schema.
//   SUPABASE_DB_URL=<scratch DSN> pnpm test:settings-save-keeps-others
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
    include: ["src/lib/__tests__/settings-save-keeps-others.integration.test.ts"],
  },
})
