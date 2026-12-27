import { defineConfig } from "vitest/config";
import * as path from "node:path";
import * as fs from "node:fs";
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "../../vitest.placeholder-db-url";

const root = path.resolve(__dirname, "../..");


// Auto-load .env.local from the repo root so integration tests
// (trigger-store, extension-handler) see the real
// SUPABASE_DB_URL / SUPABASE_SCHEMA without each developer having to
// `source` it manually. The `process.env.X ?? ...` pattern below already
// honors this. Silently no-ops when .env.local is absent (CI). Existing
// process.env values win — we never overwrite.
function loadEnvLocal() {
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip surrounding single or double quotes if present.
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvLocal();

// Keep agent test aliases aligned with the @cinatra-ai/agents import surface.
// extension-handler.test.ts mocks @cinatra-ai/agents directly.
export default defineConfig({
  resolve: {
    // Vite 8 native: read tsconfig.json `paths` so this alias map only
    // needs to carry test-only stubs/mocks + dir-form overrides + entries
    // not present in tsconfig. Vite runs `alias` BEFORE this (and before
    // user plugins, even enforce:"pre"), so stubs (server-only, mcp-server,
    // @/lib/auth, etc.) and dir-form aliases continue to win. Closes the
    // recurring ERR_MODULE_NOT_FOUND class for tsconfig-mapped subpaths.
    tsconfigPaths: true,
    alias: {
      // Leaf subpath BEFORE the barrel (vite picks the more-specific alias
      // first, as packages/extensions/vitest.config.ts does): without it the
      // barrel alias prefix-matches `@cinatra-ai/registries/src/version-compare`
      // into `index.ts/src/version-compare` (ENOTDIR).
      "@cinatra-ai/registries/src/version-compare": path.join(
        root,
        "packages/registries/src/version-compare.ts",
      ),
      // The same for the update read model (the marketplace sweep's deps import it).
      "@cinatra-ai/registries/src/update-read-model": path.join(
        root,
        "packages/registries/src/update-read-model.ts",
      ),
      "@cinatra-ai/registries": path.join(root, "packages/registries/src/index.ts"),
      // `@modelcontextprotocol/server` is the published npm package (exact
      // `2.0.0`; cinatra#2218 L1 retired the vendored copy). Its dist
      // re-imports its own `./_shims` subpath at module top, which vite's
      // import-analysis cannot follow through a bare-package alias, so .tsx
      // tests that transitively touch `src/mcp/discovery.ts` (which imports
      // `ResourceTemplate`) fail at import-analysis. Point them at the stub.
      // Affects: grouped-setup-form-renderer.test.tsx,
      // permissions-tab-client.test.tsx (and any future test that loads
      // discovery.ts transitively).
      "@modelcontextprotocol/server": path.join(
        __dirname,
        "src/__tests__/__mocks__/modelcontextprotocol-server.ts",
      ),
      // Explicit subpath alias for skills/mcp-client. The tsconfig path map points to
      // deterministic-client.ts (not src/mcp-client.ts), so the
      // bare-skills alias below cannot resolve it naturally. MUST come
      // before the bare-skills alias so vite's prefix matcher picks the
      // more specific entry first.
      "@cinatra-ai/skills/mcp-client": path.join(
        root,
        "packages/skills/src/mcp/client/deterministic-client.ts",
      ),
      "@cinatra-ai/skills/mcp-handlers": path.join(
        root,
        "packages/skills/src/mcp/handlers.ts",
      ),
      // tsconfig.json:187 maps @cinatra-ai/skills/store to
      // packages/skills/src/skills-store.ts (different basename from the
      // subpath). vitest does NOT read tsconfig paths, and the bare-skills
      // dir alias below can only resolve subpaths whose basename matches
      // the file (store/ -> store.ts, which does not exist; the real file
      // is skills-store.ts). Mirror the /mcp-client and /mcp-handlers
      // explicit-alias pattern.
      "@cinatra-ai/skills/store": path.join(
        root,
        "packages/skills/src/skills-store.ts",
      ),
      // Request-aware recommendation subpaths (cinatra#2041 S3). Different-
      // basename targets (index.ts / recommend.server.ts), so — like /store —
      // they need explicit aliases BEFORE the bare-skills dir alias, which would
      // otherwise mis-map `/recommendation-server` onto `src/recommendation-server`.
      "@cinatra-ai/skills/recommendation-server": path.join(
        root,
        "packages/skills/src/recommendation/recommend.server.ts",
      ),
      "@cinatra-ai/skills/recommendation": path.join(
        root,
        "packages/skills/src/recommendation/index.ts",
      ),
      // Point to src directory (not index.ts) so subpath imports whose basename DOES match the file
      // (graphiti-projector -> graphiti-projector.ts, llm-matching/* etc.) resolve
      // via vite's natural extension resolution. Pointing at index.ts
      // caused ENOTDIR because vite tried to traverse into a file.
      // Different-basename subpaths need their own alias above (see /store).
      "@cinatra-ai/skills": path.join(root, "packages/skills/src"),
      "@cinatra-ai/extension-types": path.join(root, "packages/extension-types/src/index.ts"),
      "@cinatra-ai/extensions": path.join(root, "packages/extensions/src"),
      // server-only stub so packages guarded by import("server-only") don't crash.
      "server-only": path.join(__dirname, "src/__tests__/__mocks__/server-only.ts"),
      // cinatra#1927: host reader behind the declaration-driven protection gate
      // (`@cinatra-ai/extensions/protected-extension`). The real module walks the
      // materialized extension store; the stub answers "declares nothing" and the
      // refusal tests vi.mock this same specifier.
      "@/lib/extension-protection-host": path.join(
        __dirname,
        "src/__tests__/__mocks__/extension-protection-host.ts",
      ),
      // Sandbox stub for the host-app verdaccio-config wrapper. The real
      // wrapper at src/lib/verdaccio-config.ts wires
      // loadVerdaccioConfigAsync with the host-app's identity reader +
      // decryptor; the stub re-exports loadVerdaccioConfigAsync directly so
      // tests that mock @cinatra-ai/registries automatically intercept the
      // wrapper path too.
      "@/lib/verdaccio-config": path.join(
        __dirname,
        "src/__tests__/__mocks__/verdaccio-config.ts",
      ),
      // Stub `@/lib/auth`. The real module instantiates better-auth at
      // load time and pulls in @cinatra-ai/mcp-server,
      // @cinatra-ai/google-oauth-connection → @/lib/nango →
      // @cinatra-ai/nango-connector (React UI). Stubbing here breaks the chain
      // at the right layer; tests that exercise auth.* vi.mock per-test.
      "@/lib/auth": path.join(
        __dirname,
        "src/__tests__/__mocks__/auth.ts",
      ),
      // Stub primitive-handlers. The real module aggregates handlers from every connector package
      // (gmail, wordpress, drupal, linkedin, apollo, etc.), each pulling
      // in heavy React UI trees. Tests don't need the aggregation.
      "@/lib/primitive-handlers": path.join(
        __dirname,
        "src/__tests__/__mocks__/primitive-handlers.ts",
      ),
      // Stub mcp-instructions. The real module runs an IIFE at top-level that calls
      // `readLocalPackageSkillContent` from `@cinatra-ai/skills`; in vitest
      // the named export resolves undefined (ESM/CJS barrel interop in
      // the workspace chain) and the IIFE crashes module load.
      "@/lib/mcp-instructions": path.join(
        __dirname,
        "src/__tests__/__mocks__/mcp-instructions.ts",
      ),
      // Stub @/lib/cinatra-toast. The real module does
      // `sonnerToast.promise.bind(...)` at top level, but the Node test
      // environment resolves `sonner` to a CJS shim where the named
      // export is undefined → crash at module load.
      "@/lib/cinatra-toast": path.join(
        __dirname,
        "src/__tests__/__mocks__/toast.ts",
      ),
      // Host-app `@/lib/*` alias for tests in this package that import
      // authz, database, auth-session, background-jobs, etc.
      // More specific aliases above (verdaccio-config, auth) take precedence.
      "@/lib": path.join(root, "src/lib"),
      // `@cinatra-ai/mcp-server`'s package.json `exports` field only
      // declares `.`, but tsconfig.json path-maps the
      // `/credentials` subpath to llm-credentials.ts. The host app's
      // src/lib/auth.ts uses this subpath, which is reachable from any
      // test that imports `@/lib/authz` (barrel transitively touches
      // auth-session → auth). Mirror the tsconfig map here so vitest
      // resolves it.
      "@cinatra-ai/mcp-server/credentials": path.join(
        root,
        "packages/mcp-server/src/llm-credentials.ts",
      ),
      // `store.ts` imports the OBO scope-ceiling helper from this subpath. It is
      // a PURE module (no React/host deps), so alias to the REAL source — never
      // the barrel stub below. MUST precede the bare `@cinatra-ai/mcp-server`
      // alias so vite's prefix matcher picks this specific subpath first;
      // otherwise the stub swallows it and deriveOboCeilingChain is unresolved.
      "@cinatra-ai/mcp-server/obo-ceiling": path.join(
        root,
        "packages/mcp-server/src/obo-ceiling.ts",
      ),
      // cinatra#2017 S2: the governed connector-instance invoker (loaded via the
      // host connector-service registration these agent tests exercise) imports the
      // pure per-instance tool-policy evaluator + annotation classifier by subpath.
      // Both are PURE (no React/host deps) — alias to REAL source, BEFORE the barrel
      // stub, so vite's prefix matcher resolves them instead of the stub swallowing them.
      "@cinatra-ai/mcp-server/instance-tool-policy": path.join(
        root,
        "packages/mcp-server/src/instance-tool-policy.ts",
      ),
      "@cinatra-ai/mcp-server/annotation-classifier": path.join(
        root,
        "packages/mcp-server/src/annotation-classifier.ts",
      ),
      // cinatra#2020 S5: invoker step 3 additionally imports the pure
      // known-destructive name floor by subpath (same species as the two
      // above: no React/host deps) — alias to REAL source, BEFORE the barrel
      // stub, or the stub swallows it and the invoker import is unresolved.
      "@cinatra-ai/mcp-server/known-destructive-floor": path.join(
        root,
        "packages/mcp-server/src/known-destructive-floor.ts",
      ),
      // cinatra#2771: the host's extension MCP registry + version-keyed
      // retention normalize the typed delegated-chat declaration through this
      // subpath, and both are reachable from `@/lib` chains these tests pull
      // in. It is a PURE module (dependency-free on purpose — the same species
      // as instance-tool-policy / known-destructive-floor above), so alias to
      // REAL source, BEFORE the barrel stub, or the stub swallows it.
      "@cinatra-ai/mcp-server/delegated-chat-tool-policy": path.join(
        root,
        "packages/mcp-server/src/delegated-chat-tool-policy.ts",
      ),
      // cinatra#2817 N1/N2 — THE NEW `@cinatra-ai/mcp-server` SUBPATHS.
      // Every subpath the exports map gains must appear here AND in the root
      // tsconfig `paths` map, or the three maps disagree and only production
      // resolves.
      // The barrel below is aliased to a single-file stub, and vite matches
      // aliases by PREFIX in order, so ANY subpath that is not listed above it
      // falls through and resolves to an invalid `mcp-server.ts/<sub>` path (the
      // same trap the `obo-ceiling` entry documents). Two species, and the
      // distinction is load-bearing:
      //
      //   PURE LEAF  -> alias to REAL source, like obo-ceiling and
      //                 delegated-chat-tool-policy. No server-only, no host dep,
      //                 no cross-module shared instance; exercising the real logic
      //                 is the point. (`core-delegated-chat-surface` does memoize
      //                 ONE deterministic snapshot of this build's own core
      //                 records — a pure derivation of a frozen literal, not state
      //                 a caller can observe or a second resolution can split.)
      //   SINGLETON  -> alias to THE SAME STUB FILE the barrel resolves to.
      //                 `request-context` exports a live `AsyncLocalStorage`, so
      //                 pointing the subpath at real source while the barrel
      //                 stays stubbed would make them TWO storages: a frame
      //                 established through a barrel-imported storage would be
      //                 invisible to a writer that read the subpath one, and the
      //                 row would be written unscoped instead of failing loudly.
      //                 `src/lib/__tests__/sealed-room-inheritance.test.ts` mocks
      //                 both specifiers onto one storage for exactly this reason.
      "@cinatra-ai/mcp-server/request-context": path.join(__dirname, "src/__tests__/__mocks__/mcp-server.ts"),
      "@cinatra-ai/mcp-server/auth-plugins": path.join(root, "packages/mcp-server/src/auth-plugins.ts"),
      "@cinatra-ai/mcp-server/capability-plan": path.join(
        root,
        "packages/mcp-server/src/capability-plan.ts",
      ),
      "@cinatra-ai/mcp-server/delegated-chat-admission": path.join(
        root,
        "packages/mcp-server/src/delegated-chat-admission.ts",
      ),
      "@cinatra-ai/mcp-server/core-delegated-chat-surface": path.join(
        root,
        "packages/mcp-server/src/core-delegated-chat-surface.ts",
      ),
      // Stub the mcp-server barrel itself. The real index.tsx imports React UI components from the host app
      // (`@/components/ui/*`), which are out of reach for this package's
      // vitest config. Our stub exports the runtime values used by
      // `src/lib/auth.ts` (`mcpRequestContextStorage`,
      // `createMcpServerAuthPlugins`, `createMcpServerMount`).
      "@cinatra-ai/mcp-server": path.join(
        __dirname,
        "src/__tests__/__mocks__/mcp-server.ts",
      ),
      // Mirror tsconfig.json path map for workspace packages used transitively by tests in this package.
      // Subpath aliases must come BEFORE the bare-package alias so vite's
      // prefix matcher prefers the more specific one.
      // The lifecycle-card registry is imported by its DEEP specifier on
      // purpose (cinatra#2568): the `renderable-views` barrel would drag the
      // whole zod view-schema chain into the four locked routes that reach
      // this package's pre-dispatch path. Vite matches `alias` by prefix and
      // runs it before tsconfigPaths, so without this entry the bare-package
      // alias below would rewrite the deep specifier to `…/src/index.ts/…`.
      "@cinatra-ai/agent-ui-protocol/renderable-views/lifecycle-cards": path.join(
        root,
        "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts",
      ),
      // ChatMessagesView uses this leaf; it must precede the barrel prefix.
      "@cinatra-ai/agent-ui-protocol/renderable-views/chart": path.join(
        root,
        "packages/agent-ui-protocol/src/renderable-views/chart.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view": path.join(
        root,
        "packages/agent-ui-protocol/src/renderable-views/trigger-schedule-proposal-view.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/renderable-views": path.join(
        root,
        "packages/agent-ui-protocol/src/renderable-views/index.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/stream": path.join(
        root,
        "packages/agent-ui-protocol/src/stream.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/server": path.join(
        root,
        "packages/agent-ui-protocol/src/server.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/choice-translator": path.join(
        root,
        "packages/agent-ui-protocol/src/a2ui-choice-translator.ts",
      ),
      "@cinatra-ai/agent-ui-protocol/surface-reader": path.join(
        root,
        "packages/agent-ui-protocol/src/a2ui-surface-reader.ts",
      ),
      "@cinatra-ai/agent-ui-protocol": path.join(
        root,
        "packages/agent-ui-protocol/src/index.ts",
      ),
      "@/lib/blog/mcp/handlers": path.join(
        root,
        "src/lib/blog/mcp/handlers.ts",
      ),
      "@/lib/blog/integration/register-object-types": path.join(
        root,
        "src/lib/blog/integration/register-object-types.ts",
      ),
      // Use the src DIRECTORY (not index.ts) so FLAT subpath imports resolve via
      // vite's natural extension resolution — same pattern + reason as
      // @cinatra-ai/objects / @cinatra-ai/skills above. Flat subpaths such as
      // `@cinatra-ai/llm/actor-context` (reachable from host chains
      // pulled into agents integration tests) need this: the index.ts file-form
      // made such a subpath resolve to `…/src/index.ts/actor-context`
      // → ENOTDIR, breaking every agents integration test.
      "@cinatra-ai/llm": path.join(
        root,
        "packages/llm/src",
      ),
      "@cinatra-ai/objects/namespace": path.join(
        root,
        "packages/objects/src/namespace.ts",
      ),
      // src/lib/register-all-object-types.ts (reached via the @/lib alias) imports
      // @cinatra-ai/objects/register-artifact-extensions. Its package.json
      // export + tsconfig path both map to src/integration/..., but vitest
      // does NOT read tsconfig paths, and the bare @cinatra-ai/objects dir
      // alias below only resolves FLAT subpaths (graphiti-projector,
      // sync-adapters siblings at src/*.ts). NESTED-target subpaths
      // (register-artifact-extensions, module, mcp-handlers under
      // src/integration|mcp/) need an explicit alias — mirrors /namespace.
      "@cinatra-ai/objects/register-artifact-extensions": path.join(
        root,
        "packages/objects/src/integration/register-artifact-extensions.ts",
      ),
      // src/lib/artifacts/run-context-selections-store.ts (reached via the @/lib
      // alias) imports ./ensure-artifact-registry, which imports
      // src/lib/register-all-object-types.ts, which imports
      // @cinatra-ai/objects/register-object-types. Its package.json export maps
      // it to src/integration/register-types.ts, a NESTED target the bare dir
      // alias below cannot resolve — the same class as
      // register-artifact-extensions above. Must precede the bare alias.
      "@cinatra-ai/objects/register-object-types": path.join(
        root,
        "packages/objects/src/integration/register-types.ts",
      ),
      // crm-connector's mcp/module.ts imports from this subpath; tests
      // that transitively pull crm-connector (via @cinatra-ai/agents barrel
      // or its plugin layer) need the explicit alias because the bare
      // `@cinatra-ai/objects` dir alias below only resolves FLAT subpaths.
      // Must precede the bare alias.
      "@cinatra-ai/objects/mcp-handlers": path.join(
        root,
        "packages/objects/src/mcp/handlers.ts",
      ),
      // Use src dir so FLAT subpath imports (graphiti-projector,
      // etc.) resolve via vite's natural extension
      // resolution. NESTED-target subpaths need their own alias above.
      "@cinatra-ai/objects": path.join(
        root,
        "packages/objects/src",
      ),
      // Host-app component tree — needed by .tsx tests that render
      // components which transitively import shadcn-style primitives.
      "@/components": path.join(root, "src/components"),
      // Host-app context tree used by @cinatra-ai/google-oauth-connection's settings-form.tsx.
      "@/context": path.join(root, "src/context"),
      "@cinatra-ai/a2a": path.join(root, "packages/a2a/src/index.ts"),
      "@cinatra-ai/metric-cost-api": path.join(
        root,
        "packages/metric-cost-api/src",
      ),
      "@cinatra-ai/mcp-client": path.join(
        root,
        "packages/mcp-client/src/index.ts",
      ),
      // Host-app `@/app/*` for server actions referenced from connector
      // packages (e.g. google-oauth-connection).
      "@/app": path.join(root, "src/app"),
      // NO extension package aliases here (cinatra#151 Stage 5c): every
      // bundled extension — bare imports AND subpaths (/actions, /register,
      // /mcp-module, ...) — resolves through `tsconfigPaths: true` reading
      // the root tsconfig.json path maps (the epic's sanctioned per-extension
      // resolution mechanism, maintained alongside each extension's exports).
      // The historical explicit dir-form entries predated tsconfigPaths and
      // are retired; only the deliberate test stubs above stay hand-written.
    },
  },
  test: {
    environment: "node",
    setupFiles: [path.join(root, "vitest/setup-focus-scope-timer.ts")],
    // Several suites do an in-body `await import("../mcp/handlers")` (deferred so
    // `vi.mock(...)` is set up first). That dynamic import pulls the heavy agents
    // MCP module graph; on a loaded CI runner the FIRST such import can exceed the
    // 5s vitest default and time the test out (a flake unrelated to the assertion
    // under test — e.g. mcp-run-create-execute-gate / mcp-run-read-policy). Give
    // the import headroom so the gate measures behavior, not runner contention.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
    // Integration tests requiring an isolated Postgres schema are
    // excluded from the default run. Run
    // them via `pnpm test:integration` after `cinatra setup branch`
    // has provisioned `cinatra_<slug>`. See AGENTS.md "Integration tests".
    exclude: ["**/*.integration.test.ts"],
    // Use forks pool for true process isolation. Several tests dynamically import modules that other tests mock; the
    // default threads pool shares a worker process and the module-cache
    // pollution causes spurious failures (e.g.,
    // mcp-actor-context-a2a.test.ts vi.mock("../mcp/schemas") leaks vs.
    // tests that don't mock schemas at all). Forks isolates per file.
    pool: "forks",
    env: {
      SUPABASE_DB_URL:
        process.env.SUPABASE_DB_URL ??
        ROOT_SUITE_PLACEHOLDER_DB_URL,
    },
  },
});
