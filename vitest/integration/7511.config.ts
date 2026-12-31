import { defineConfig } from "vitest/config";
import * as path from "node:path";
import rootConfig from "../../vitest.config";
import { isPlaceholderDbUrl } from "../../vitest.placeholder-db-url";

// cinatra#7511 — the confirmation card of every pinned writing agent against a
// real database. The root config excludes `**/*.integration.test.ts`; this one
// includes the one suite and keeps the root config's aliases, because the suite
// takes the root stand-in of `@/lib/database` and gives it the real connection.
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:pinned-writing-agents-card
// CI runs it chained to `test:lifecycle-c-w4`, in a job that has the pinned packs
// and a Postgres service.
if (!process.env.SUPABASE_DB_URL || isPlaceholderDbUrl(process.env.SUPABASE_DB_URL)) {
  throw new Error("vitest/integration/7511.config.ts: SUPABASE_DB_URL is required, without a database no card is opened.");
}

const root = path.resolve(__dirname, "..", "..");

const { alias = [] } = (rootConfig as { resolve?: { alias?: { find: string | RegExp; replacement: string }[] } })
  .resolve ?? {};
const { env = {}, setupFiles = [] } =
  (rootConfig as { test?: { env?: Record<string, string>; setupFiles?: string[] } }).test ?? {};

export default defineConfig({
  root,
  resolve: {
    tsconfigPaths: true,
    alias: [{ find: "server-only", replacement: path.join(root, "tests/__stubs__/server-only.ts") }, ...alias],
  },
  test: {
    environment: "node",
    setupFiles,
    include: ["src/lib/__tests__/integration/pinned-writing-agents-card-7511.integration.test.ts"],
    exclude: ["**/node_modules/**"],
    env,
  },
});
