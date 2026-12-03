import { defineConfig } from "vitest/config";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Integration test config
//
// Runs only the *.integration.test.ts files. These require real infrastructure
// (PostgreSQL + Redis + a running background worker) and are skipped by the
// default unit-test suite. Invoke via `pnpm --filter @cinatra-ai/a2a test:integration`.
// ---------------------------------------------------------------------------

const serverOnlyStub = path.join(
  __dirname,
  "tests/__stubs__/server-only.ts",
);

export default defineConfig({
  resolve: {
    // Vite 8 native: read tsconfig.json `paths`, as the root and agents configs
    // do. Root `src/` and packages/agents sources reached from these tests import
    // workspace packages the root has no node_modules link for (org-write-kernel,
    // registries, agent-ui-protocol subpaths). Vite runs `alias` BEFORE this, so
    // the stubs below continue to win.
    tsconfigPaths: true,
    alias: {
      "server-only": serverOnlyStub,
      // Fallback for app `@/` imports reached transitively through workspace
      // package sources (e.g. agents/src/store.ts -> @/lib/nango-system).
      // Integration runs use the real modules — DB/Redis are live here.
      "@/": path.join(__dirname, "../..", "src") + "/",
    },
  },
  test: {
    environment: "node",
    include: ["src/__tests__/**/*.integration.test.ts"],
    // Integration tests poll a BullMQ worker over Redis and talk to Postgres;
    // keep test timeouts generous (per-test timeouts are also set in code).
    testTimeout: 180_000,
    hookTimeout: 30_000,
  },
});
