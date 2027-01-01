import { defineConfig } from "vitest/config";
import * as path from "node:path";

const serverOnlyStub = path.join(__dirname, "tests/__stubs__/server-only.ts");
const mcpServerStub = path.join(__dirname, "tests/__stubs__/mcp-server.ts");
const betterAuthDbStub = path.join(__dirname, "tests/__stubs__/better-auth-db.ts");
const runtimeCubeServeHostStub = path.join(__dirname, "tests/__stubs__/runtime-cube-serve-host.ts");
const root = path.resolve(__dirname, "../..");

export default defineConfig({
  resolve: {
    alias: [
      { find: "server-only", replacement: serverOnlyStub },
      // cinatra#2088 — `src/lib/skill-bundle-store.ts` (reachable from
      // `src/lib/database.ts`, which this project's MCP-cube tests load) needs
      // four PURE helpers from @cinatra-ai/llm: the bundle digest, the one-hop
      // router lint, the bundled-path normalizer, and the router path constant.
      // Resolving the package BARREL here drags its entire graph in and breaks
      // module resolution for unrelated packages; nothing in packages/dashboards
      // uses the barrel itself, so map it to the leaf that actually holds those
      // helpers (node:crypto only). Must precede the generic patterns below.
      {
        find: /^@cinatra-ai\/llm$/,
        replacement: path.join(root, "packages/llm/src/tools/anthropic-skill-content-hash.ts"),
      },
      { find: /^@cinatra\/mcp-server$/, replacement: mcpServerStub },
      // Stub `@/lib/better-auth-db` before the generic `@/` pattern below;
      // otherwise the real module eagerly opens a Postgres pool and chains
      // through projects-store.ts which throws under missing SUPABASE_DB_URL.
      // The stub returns an empty membership list, which is sufficient for
      // MCP-side cube registration tests.
      { find: "@/lib/better-auth-db", replacement: betterAuthDbStub },
      // cinatra#660 — stub the host serve-gate bridge before the generic `@/`
      // pattern; the real module chains through the read-model → canonical
      // store → Postgres which throws under a missing SUPABASE_DB_URL. Bundled
      // cubes always pass the gate, which is what the MCP-path tests exercise;
      // cross-org runtime denial is covered host-side with a mocked read-model.
      { find: "@/lib/dashboards/runtime-cube-serve-host", replacement: runtimeCubeServeHostStub },
      // cinatra#1894 B1b: the host twin writer (imported by the substrate
      // kill-test under THIS config) resolves the fail-closed seam by its package
      // subpath; map it to the local module. Must precede the generic `@/` rule.
      {
        find: "@cinatra-ai/dashboards/twin-writer-seam",
        replacement: path.join(__dirname, "src/twin-writer-seam.ts"),
      },
      // cinatra#3092: the agent passthrough's run write (a ROOT-side file the
      // run-write test drives) imports the create-only dashboards MCP entry.
      {
        find: /^@cinatra-ai\/dashboards\/mcp$/,
        replacement: path.join(__dirname, "src/mcp/index.ts"),
      },
      { find: /^@\/(.+)$/, replacement: path.join(root, "src") + "/$1" },
      // Vitest can't resolve workspace package subpath imports without explicit
      // aliases, so mirror the tsconfig paths used by the host app for the
      // dashboards-cube wiring.
      {
        find: "@cinatra-ai/sdk-dashboard/adapters/drizzle-cube",
        replacement: path.join(root, "packages/sdk-dashboard/src/adapters/drizzle-cube/index.ts"),
      },
      {
        find: /^@cinatra\/sdk-dashboard$/,
        replacement: path.join(root, "packages/sdk-dashboard/src/index.ts"),
      },
      {
        find: "@cinatra-ai/agents/schema",
        replacement: path.join(root, "packages/agents/src/schema.ts"),
      },
      // The MCP cube singleton resolves the platform via
      // @cinatra-ai/dashboards/cubes-platform.
      // cinatra#2474 PR4: ROOT-side files reached from this package (the entity
      // landings' catalog node → the installed-catalog read + its pure
      // eligibility core) resolve these dashboards subpaths.
      {
        find: "@cinatra-ai/dashboards/extension-dashboard-reads",
        replacement: path.join(root, "packages/dashboards/src/store/extension-dashboard-reads.ts"),
      },
      {
        find: "@cinatra-ai/dashboards/entity-identity",
        replacement: path.join(root, "packages/dashboards/src/store/entity-identity.ts"),
      },
      {
        find: "@cinatra-ai/dashboards/cubes-platform",
        replacement: path.join(root, "packages/dashboards/src/cubes/platform-singleton.ts"),
      },
      // cinatra#660 — the host serve-gate bridge (imported by mcp-cubes/handlers
      // via @/lib/dashboards/runtime-cube-serve-host) resolves these subpaths.
      {
        find: "@cinatra-ai/dashboards/runtime-cube-registry",
        replacement: path.join(root, "packages/dashboards/src/cubes/runtime-cube-registry.ts"),
      },
      {
        find: "@cinatra-ai/dashboards/runtime-cube-serve-gate",
        replacement: path.join(root, "packages/dashboards/src/cubes/runtime-cube-serve-gate.ts"),
      },
      {
        find: /^@cinatra-ai\/sdk-dashboard$/,
        replacement: path.join(root, "packages/sdk-dashboard/src/index.ts"),
      },
      // cinatra#1939 S3: ROOT-side files reached from this package (e.g.
      // @/lib/dashboards/dashboard-actor → @/lib/org-write/authority) import
      // the kernel, but the ROOT has no node_modules link for it — alias both
      // entry points to the workspace source (same realpath the package-side
      // symlink resolves to, so class identity/instanceof stays intact).
      {
        find: "@cinatra-ai/org-write-kernel/testing",
        replacement: path.join(root, "packages/org-write-kernel/src/testing.ts"),
      },
      {
        find: /^@cinatra-ai\/org-write-kernel$/,
        replacement: path.join(root, "packages/org-write-kernel/src/index.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    // Suite-wide explicit test-twin registration (cinatra#1894 B1b, delta D4):
    // the fail-closed twin seam requires every writer-driving test to register a
    // twin. This registers the NOOP twin per-test without weakening the seam.
    setupFiles: [
      path.join(__dirname, "tests/setup-twin-writer.ts"),
      path.join(root, "vitest/setup-focus-scope-timer.ts"),
    ],
    // `.tsx` covers the React component tests (per-file `@vitest-environment
    // jsdom` pragmas opt those into the DOM environment).
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // DB-backed integration tests (cinatra#326) are gated on DASH_DB_IT + a real
    // SUPABASE_DB_URL and run explicitly; keep them out of the default unit run
    // (which has no Postgres) so the green unit gate never imports them.
    exclude: ["**/node_modules/**", "src/**/*.integration.test.ts"],
    testTimeout: 60_000,
    // A hook that imports a module of the package under a full run needs more
    // than vitest's default of 10s for hooks.
    hookTimeout: 30_000,
  },
});
