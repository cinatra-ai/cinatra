import { defineConfig } from "vitest/config";
import * as path from "node:path";

// cinatra#7169 — DEDICATED config for the use of a saved connection against a
// real database: who may use it is read from memberships, the connection's
// identity row and its access policy, so the unit tier's stubs would agree
// with whatever the code says about them.
//
// The root config excludes `**/*.integration.test.ts`; this one includes the
// suites, with a database created for this run on the given server.
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:connection-use-for-call
// The REPOSITORY ROOT. This config lives in `vitest/integration/`, so `__dirname`
// is that directory and every path below has to climb back out of it — the paths
// themselves are unchanged, and still name the same files they always did.
const root = path.resolve(__dirname, "..", "..");

/** The schema this tier builds in its own database (7169.global-setup.ts). */
const TEST_SCHEMA = "cinatra_x7169";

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
    globalSetup: [path.join(__dirname, "7169.global-setup.ts")],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Serial: the suites own ONE shared schema.
    fileParallelism: false,
    include: [
      "src/lib/__tests__/external-mcp-server-use.integration.test.ts",
      // cinatra#5114: who gets a registration that was left behind, when two
      // people connect at once or the write fails.
      "src/lib/__tests__/connection-left-registration.integration.test.ts",
      // A connector asks whether the current call may use a connection it knows by its id.
      "src/lib/__tests__/connection-use-of-connector.integration.test.ts",
      // cinatra#7174: the saved connections of a connector, in two organizations.
      "src/lib/__tests__/connector-server.integration.test.ts",
    ],
    exclude: ["**/node_modules/**"],
    env: {
      // The suite SELF-SKIPS without a live database, and a suite whose only
      // failure mode is "skipped" reports success by doing nothing. This flag
      // says "you are in the lane that exists to run these", turning a missing
      // SUPABASE_DB_URL from a quiet skip into a hard, self-describing throw.
      CINATRA_CONNECTION_USE_FOR_CALL_REALDB: "1",
      SUPABASE_SCHEMA: TEST_SCHEMA,
      // Nothing in this tier signs or verifies anything. A fixed placeholder is
      // what belongs here; it is not a credential and must never be treated as
      // one.
      BETTER_AUTH_SECRET:
        process.env.BETTER_AUTH_SECRET ?? "x7169-placeholder-not-a-credential",
    },
  },
});
