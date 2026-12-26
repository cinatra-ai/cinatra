import { defineConfig } from "vitest/config";
import * as path from "node:path";
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "../../vitest.placeholder-db-url";

const serverOnlyStub = path.join(__dirname, "tests/__stubs__/server-only.ts");
// cinatra#2582: the breakdown's pure row formatters are exported from the table
// COMPONENT (they cannot live in the server-only store, and a new leaf module
// would grow every locked dev-perf route's reachable graph). Importing them
// therefore pulls the host UI barrel, which this sandbox cannot resolve — map it
// to a render-free stand-in so the formatters stay directly testable.
const uiTableStub = path.join(__dirname, "tests/__stubs__/ui-table.tsx");
// cinatra#2669: the budget alert is RENDERED in its honesty test — what an
// operator reads off a partial total is the claim under test, and no source
// assertion can check a sentence. Rendering pulls the host card wrappers.
const uiCardStub = path.join(__dirname, "tests/__stubs__/ui-card.tsx");

// cinatra#5066: the pricing module asks the provider's connector for its stated
// prices through the host's capability resolver. This sandbox cannot resolve the
// host tree; the stand-in answers "no connector", and a test that needs one
// mocks the module.
const llmProviderSurfacesStub = path.join(__dirname, "tests/__stubs__/llm-provider-surfaces.ts");

// The record that a price list was stored is a value of the host database
// (cinatra#5066). This sandbox has no host tree; the stand-in keeps none.
const databaseStub = path.join(__dirname, "tests/__stubs__/database.ts");

export default defineConfig({
  resolve: {
    alias: {
      "server-only": serverOnlyStub,
      "@/lib/database": databaseStub,
      "@/lib/llm-provider-surfaces": llmProviderSurfacesStub,
      "@/components/ui/table": uiTableStub,
      "@/components/ui/paginated-table": uiTableStub,
      "@/components/ui/card": uiCardStub,
    },
  },
  test: {
    // The wholesale package suite runs on the same constrained self-hosted
    // runner as the root suite and hits the same starvation under load —
    // imports and hooks alone can cross vitest's 5s/10s defaults. Give
    // tests and hooks the same 30s headroom as the root suite.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    env: {
      SUPABASE_DB_URL: ROOT_SUITE_PLACEHOLDER_DB_URL,
    },
  },
});
