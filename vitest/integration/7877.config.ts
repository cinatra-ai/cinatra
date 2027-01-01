import { defineConfig } from "vitest/config";
import * as path from "node:path";

// cinatra#7877 — a save of the chat page and the answer of an outside assistant,
// against a real Postgres: what a save removes is decided in the statement itself.
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
// The suites make a schema and a database of their own and drop them.
if (!process.env.SUPABASE_DB_URL) {
  throw new Error("vitest/integration/7877.config.ts: SUPABASE_DB_URL is required, without a database nothing is tested.");
}

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      { find: "server-only", replacement: path.resolve(__dirname, "../../tests/__stubs__/server-only.ts") },
    ],
  },
  test: {
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 120_000,
    include: ["src/lib/__tests__/outside-answer-save.integration.test.ts", "src/lib/__tests__/outside-answer-audience.integration.test.ts", "src/lib/__tests__/chat-own-assistant-first-save.integration.test.ts"],
    env: { CINATRA_DB_INTEGRATION_TESTS: "1" },
  },
});
