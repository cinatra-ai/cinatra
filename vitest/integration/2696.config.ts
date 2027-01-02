import { defineConfig } from "vitest/config";
import * as path from "node:path";

// cinatra#2696 — DEDICATED config for the INSTALL-SEMANTICS WRITE-PATH tier.
//
// WHY A SEPARATE CONFIG. The root config deliberately EXCLUDES
// `**/*.integration.test.ts`: those suites need a real Postgres, so they must
// never run (and never silently "pass" as skipped) inside the unit tier. This
// tier drives the REAL canonical store + lifecycle primitive against a real DB
// to prove the workspace-anchored row the write path resolves actually lands,
// reads back by identity, coexists with an organization-anchored row without
// touching it, and rolls back to nothing. Mirrors the #2578 / #2669 / #2691
// tiers' isolation reasoning.
//
// It does NOT inherit the root config — the root's stub set would replace
// `@/lib/database` with the inert unit stub, which is exactly the wiring this
// tier must exercise for real. The one alias it does need (server-only, pulled
// in transitively by canonical-store / lifecycle-primitive) is stated here.
//
// The suite SELF-SKIPS without a real `SUPABASE_DB_URL`, so it is safe to run
// anywhere; point it at a scratch Postgres:
//   SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:5634/postgres \
//     pnpm test:install-semantics
// The REPOSITORY ROOT. This config lives in `vitest/integration/`, so `__dirname`
// is that directory and every path below has to climb back out of it — the paths
// themselves are unchanged, and still name the same files they always did.
const root = path.resolve(__dirname, "..", "..");

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      {
        find: "server-only",
        replacement: path.join(root, "tests/__stubs__/server-only.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    // Real pg round trips per assertion, plus a schema build in beforeAll.
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // The shared `public` tables, once, before the first file starts (cinatra#9021).
    globalSetup: [path.join(__dirname, "2696.global-setup.ts")],
    // The INSTALL-SEMANTICS tier — extended per slice, never forked: S2's write
    // path, S3's connector substrate, S4's row-identity lifecycle and S5's §V
    // re-anchor share the same isolation reasoning, the same real-Postgres
    // requirement, and the same `pnpm test:install-semantics` entry point.
    include: [
      "src/lib/__tests__/integration/extension-uninstall-order.integration.test.ts",
      "src/lib/__tests__/install-semantics-write-path.integration.test.ts",
      "src/lib/__tests__/integration/tool-result-records-read.integration.test.ts",
      "src/lib/__tests__/install-semantics-agent-place.integration.test.ts",
      // cinatra#7661: whom a run belongs to, from the place its agent is installed for.
      "src/lib/__tests__/run-owner.integration.test.ts",
      "src/lib/__tests__/install-semantics-connector-substrate.integration.test.ts",
      "src/lib/__tests__/install-semantics-lifecycle-row-identity.integration.test.ts",
      "src/lib/__tests__/install-semantics-reanchor.integration.test.ts",
      "src/lib/__tests__/static-bundle-anchor-version.integration.test.ts",
      "src/lib/__tests__/integration/sign-in-use-host.integration.test.ts",
      "src/lib/__tests__/integration/agent-uninstall-records.integration.test.ts",
      // cinatra#6310: the mark of an agent that is tried out, and the runs it limits.
      "src/lib/__tests__/integration/test-agent-run-mark-6310.integration.test.ts",
    ],
    exclude: ["**/node_modules/**"],
  },
});
