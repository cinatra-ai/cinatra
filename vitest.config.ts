import { defineConfig } from "vitest/config";
import * as path from "node:path";
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "./vitest.placeholder-db-url";
import "./tests/vitest.setup.git-env";

// Minimal root-level vitest config for src/** unit tests.
// Package-scoped tests still live in each workspace package (packages/*)
// and run via their own `pnpm --filter <pkg> test`.
//
// Hosts `src/lib/__tests__/enqueue-child-flow.test.ts`, a unit test for the
// FlowProducer helper that powers orchestrator child-flow composition. bullmq
// and ioredis are mocked via `vi.mock`; no live Redis is required.

const serverOnlyStub = path.join(__dirname, "tests/__stubs__/server-only.ts");

export default defineConfig({
  resolve: {
    // Vite 8 native: read tsconfig.json `paths` so we don't have to hand-
    // mirror every workspace subpath alias in this file. Vite runs the
    // `alias` block BEFORE this (and before user plugins, even enforce:"pre"),
    // so the stubs/mocks above continue to win. Closes the recurring
    // ERR_MODULE_NOT_FOUND class for tsconfig-mapped subpaths that lacked an
    // explicit alias (objects/register-artifact-extensions, skills/store,
    // apollo-connector/log-directory, etc. — entries in tsconfig).
    tsconfigPaths: true,
    alias: [
      // Order matters — Vite's alias resolver picks the FIRST match, so
      // more-specific stubs must come before broader prefixes.
      { find: "server-only", replacement: serverOnlyStub },
      {
        find: "@/lib/database",
        replacement: path.join(__dirname, "tests/__stubs__/database.ts"),
      },
      {
        find: "@/lib/logging",
        replacement: path.join(__dirname, "tests/__stubs__/logging.ts"),
      },
      // src/__tests__/a2a-route.test.ts imports src/app/api/a2a/route.ts,
      // which imports @cinatra-ai/a2a. The real a2a barrel pulls in
      // @cinatra/agent-builder (Drizzle + pacote), so we redirect the alias
      // to a minimal stub exposing only the two symbols route.ts actually
      // needs: `toSseResponse` + type `JSONRPCResponse`.
      {
        find: "@cinatra-ai/a2a",
        replacement: path.join(__dirname, "tests/__stubs__/cinatra-a2a.ts"),
      },
      // The model bridge keeps the model of a run in the database, which this
      // suite does not have (cinatra#6978).
      {
        find: "@cinatra-ai/agents/run-model-store",
        replacement: path.join(__dirname, "tests/__stubs__/run-model-store.ts"),
      },
      // src/app/settings/agents/actions.ts imports @/lib/agents-store and
      // @cinatra-ai/skills via the refresh/match flows. Those entry points
      // pull @cinatra-ai/llm and other modules that aren't
      // resolvable in the root vitest sandbox. Stub both to a minimal shape
      // the actions module loader accepts. The save-agent-install-path action
      // under test does not depend on either symbol.
      {
        find: "@/lib/agents-store",
        replacement: path.join(__dirname, "tests/__stubs__/agents-store.ts"),
      },
      {
        // Exact-match (not prefix): the bare `@cinatra-ai/skills` barrel pulls
        // @cinatra-ai/llm + heavy deps not resolvable in the root vitest
        // sandbox, so it is stubbed. But a PREFIX string match also captured
        // real subpaths like `@cinatra-ai/skills/mcp-handlers` (tsconfig maps it
        // to packages/skills/src/mcp/handlers.ts) and rewrote them to
        // `…/cinatra-skills.ts/mcp-handlers` → "Cannot find package". Anchor to
        // the bare specifier so subpaths fall through to tsconfigPaths.
        find: /^@cinatra-ai\/skills$/,
        replacement: path.join(__dirname, "tests/__stubs__/cinatra-skills.ts"),
      },
      {
        find: "@cinatra-ai/skills/skill-installation-restore",
        replacement: path.join(__dirname, "packages/skills/src/skill-installation-restore.ts"),
      },
      {
        find: "@cinatra-ai/skills/run-skill",
        replacement: path.join(__dirname, "packages/skills/src/run-skill.ts"),
      },
      // @cinatra-ai/mcp-client is a light barrel leaf (no heavy transitive
      // deps) imported by several root-vitest-covered modules (e.g.
      // src/app/api/chat, src/app/api/agents). Map it straight to source so
      // the barrel resolves without the tsconfig/vitest path gap.
      {
        find: "@cinatra-ai/mcp-client",
        replacement: path.join(
          __dirname,
          "packages/mcp-client/src/index.ts",
        ),
      },
      // The @cinatra-ai/artifacts barrel must resolve for the blob-store
      // tests. tsconfig has the path; vitest needs the mirrored alias to
      // close the recurring tsconfig/vitest gap.
      {
        find: "@cinatra-ai/artifacts",
        replacement: path.join(__dirname, "packages/artifacts/src/index.ts"),
      },
      // cinatra#4319: an extension's renderer imports the host-shared primitives
      // by the bare `@cinatra-ai/design-primitives`. tsconfig has the path (and
      // config/build-config.manifest.json the alias); vitest needs the mirrored
      // alias, because `tsconfigPaths` reads the importer's NEAREST tsconfig and
      // an extension clone ships its own, without that path. Exact match, as the
      // tsconfig key is exact.
      {
        find: /^@cinatra-ai\/design-primitives$/,
        replacement: path.join(__dirname, "src/lib/artifacts/host-shared-primitives.ts"),
      },
      // cinatra#1894 B1b: the host dashboards-artifact twin writer imports the
      // dashboards fail-closed seam by this leaf subpath. tsconfig has the path
      // alias; the root vitest run needs the mirrored entry so host-side twin
      // tests (src/lib/dashboards/) resolve it.
      {
        find: "@cinatra-ai/dashboards/twin-writer-seam",
        replacement: path.join(__dirname, "packages/dashboards/src/twin-writer-seam.ts"),
      },
      // `src/app/projects/[projectId]/permissions/actions.ts` imports
      // `handlers` from `@cinatra-ai/projects` to call the `project_access_*`
      // MCP handlers in-process through the server-action wrapper. tsconfig
      // has the path alias; vitest needs the mirrored entry.
      // The `module` subpath first: the prefix entry below would map it onto
      // the barrel file. Mirrors the tsconfig path; only `src/lib/mcp-server.ts`
      // imports it.
      {
        find: /^@cinatra-ai\/projects\/module$/,
        replacement: path.join(__dirname, "packages/projects/src/integration/module.ts"),
      },
      {
        find: "@cinatra-ai/projects",
        replacement: path.join(__dirname, "packages/projects/src/index.ts"),
      },
      // cinatra#2017 S2: the governed connector-instance invoker
      // (src/lib/connector-instance-invoker.ts) imports these two mcp-server leaf
      // subpaths — the pure per-instance tool-policy evaluator and the annotation
      // classifier. tsconfig has the path aliases; the root vitest run needs the
      // mirrored entries so every suite transitively reaching the invoker (via the
      // host connector-service registration) resolves them instead of failing to
      // collect.
      {
        find: "@cinatra-ai/mcp-server/instance-tool-policy",
        replacement: path.join(__dirname, "packages/mcp-server/src/instance-tool-policy.ts"),
      },
      {
        find: "@cinatra-ai/mcp-server/annotation-classifier",
        replacement: path.join(__dirname, "packages/mcp-server/src/annotation-classifier.ts"),
      },
      // `@cinatra-ai/objects/classifier-signals` is a leaf subpath. Listed
      // here so tests under `src/lib/artifacts/` (root vitest scope) can
      // import the leaf without the heavy objects barrel. tsconfig has the
      // matching path alias; this explicit alias keeps the leaf isolated.
      {
        find: "@cinatra-ai/objects/classifier-signals",
        replacement: path.join(__dirname, "packages/objects/src/classifier-signals.ts"),
      },
      // src/lib/__tests__/background-jobs-actor-context.test.ts imports
      // getActorContext from @cinatra-ai/llm. The actor-context
      // module is a leaf with no transitive heavy deps, so map the sub-path
      // entry directly to its source.
      // The `/actor-context` subpath must be aliased BEFORE the bare package:
      // @rollup/plugin-alias prefix-matches a string `find`, so the bare entry
      // would otherwise rewrite `@cinatra-ai/llm/actor-context`
      // to `…/actor-context.ts/actor-context` (ENOTDIR). Both map to the same leaf.
      {
        find: "@cinatra-ai/llm/actor-context",
        replacement: path.join(
          __dirname,
          "packages/llm/src/actor-context.ts",
        ),
      },
      // The attachment decision module (pure; its only value import is the
      // SDK's attachment check; it holds no provider rule since cinatra#5113).
      // Imported directly by the matcher runtime + the attachment resolver ports
      // (and their tests) for the mime→extension helpers; like /actor-context it
      // must be aliased BEFORE the bare entry so the prefix matcher does not
      // rewrite it into the actor-context leaf.
      {
        find: "@cinatra-ai/llm/attachment-capability",
        replacement: path.join(
          __dirname,
          "packages/llm/src/attachments/resolve-attachments.ts",
        ),
      },
      {
        find: "@cinatra-ai/llm/anthropic-log-directory",
        replacement: path.join(
          __dirname,
          "packages/llm/src/anthropic-log-directory.ts",
        ),
      },
      {
        find: "@cinatra-ai/llm/anthropic-logging-state",
        replacement: path.join(
          __dirname,
          "packages/llm/src/anthropic-logging-state.ts",
        ),
      },
      // Dependency-light deterministic UAT provider leaf (node:crypto + a type
      // import only). Imported by src/app/api/agents/[agentSlug]/stream/route.ts
      // (the widget relay's dev-only scripted stand-in) and its route test;
      // like /actor-context it must be aliased BEFORE the bare entry.
      {
        find: "@cinatra-ai/llm/scripted-test-provider",
        replacement: path.join(
          __dirname,
          "packages/llm/src/scripted-test-provider.ts",
        ),
      },
      // Execution-plane session/injection barrel (exec-plane, cinatra#1706 +
      // #2138). Dependency-light: node:crypto plus type-only imports of
      // ../types. The app's boot phase + surface issuers import it directly, so
      // — like /actor-context — it must be aliased BEFORE the bare entry or the
      // prefix matcher rewrites it into the actor-context leaf.
      {
        find: "@cinatra-ai/llm/execution-plane",
        replacement: path.join(
          __dirname,
          "packages/llm/src/execution-plane/index.ts",
        ),
      },
      // cinatra#2019 (provider-scale proof harness): the pure, dependency-free
      // MCP-server-tool materializer (no I/O, no `@/` imports — see the
      // module header). Like the other `@cinatra-ai/llm/*` leaves above, it
      // must be aliased BEFORE the bare entry so the prefix matcher does not
      // rewrite it into the actor-context leaf.
      {
        find: "@cinatra-ai/llm/mcp-materializer",
        replacement: path.join(
          __dirname,
          "packages/llm/src/mcp-materializer.ts",
        ),
      },
      // Dependency-free structured-JSON leaf (request-side schema sanitizer +
      // response-side tolerant extraction). The skills matcher's response
      // parser imports it via this subpath; like the other leaves it must be
      // aliased BEFORE the bare entry.
      {
        find: "@cinatra-ai/llm/structured-json",
        replacement: path.join(
          __dirname,
          "packages/llm/src/structured-json.ts",
        ),
      },
      // cinatra#2578: the usage-metering seam (the attribution frame + the
      // metering proxy). Dependency-light — node:async_hooks + node:crypto, the
      // metric-usage-api bus (itself stubbed above) and type-only imports.
      // Route modules import it through this leaf rather than the barrel, so a
      // route test does not have to widen its `@cinatra-ai/llm` mock factory to
      // keep loading. Like the leaves above it must be aliased BEFORE the bare
      // entry.
      {
        find: "@cinatra-ai/llm/usage-metering",
        replacement: path.join(
          __dirname,
          "packages/llm/src/usage-metering.ts",
        ),
      },
      // The chat self-MCP catalog resolver. Its module graph is `@/`-resolvable
      // from the ROOT sandbox (unlike the packages/llm sandbox, where the
      // package's own test mocks it), so it maps straight to source. Listed
      // BEFORE the bare `@cinatra-ai/llm` entry below, which is aliased to a
      // single light leaf and would otherwise swallow this subpath.
      {
        find: "@cinatra-ai/llm/mcp-access",
        replacement: path.join(
          __dirname,
          "packages/llm/src/mcp-access.ts",
        ),
      },
      {
        find: "@cinatra-ai/llm",
        replacement: path.join(
          __dirname,
          "packages/llm/src/actor-context.ts",
        ),
      },
      // src/app/api/llm-bridge/route.ts imports `emitUsageEvent` from
      // @cinatra-ai/metric-usage-api for the media branch. The real entry
      // point re-exports `createMetricUsageMcpModule`, which pulls
      // @cinatra-ai/mcp-server (heavy barrel, not loadable in the root vitest
      // sandbox). Stub the package surface to just the symbols the bridge
      // route references so all bridge tests can load route.ts. The
      // media-input-routing.test.ts file additionally `vi.mock`s this entry
      // to spy on emitUsageEvent payloads.
      // The `mcp-module` subpath first: the stub entry below would map it onto
      // the stub file. Mirrors the tsconfig path; only `src/lib/mcp-server.ts`
      // imports it.
      {
        find: /^@cinatra-ai\/metric-usage-api\/mcp-module$/,
        replacement: path.join(__dirname, "packages/metric-usage-api/src/mcp/module.ts"),
      },
      {
        find: "@cinatra-ai/metric-usage-api",
        replacement: path.join(
          __dirname,
          "tests/__stubs__/metric-usage-api.ts",
        ),
      },
      // src/app/setup/instance-name/actions.ts imports createNpmUser + typed
      // errors from @cinatra-ai/registries. The real barrel pulls in pacote /
      // semver install transitive chains that aren't needed for the wizard
      // action unit tests. Map the entry to a narrow stub that re-exports
      // only the user-provisioning slice.
      // Dependency-free leaves of @cinatra-ai/registries (pure read-model
      // builders / semver compare — no pacote chain), mapped to the REAL
      // modules and listed BEFORE the barrel stub (first match wins) so the
      // deep-path consumers (extension-auto-update,
      // extension-update-read-model-store, marketplace-sync-deps) get the
      // genuine implementations.
      {
        find: "@cinatra-ai/registries/src/update-read-model",
        replacement: path.join(
          __dirname,
          "packages/registries/src/update-read-model.ts",
        ),
      },
      {
        find: "@cinatra-ai/registries/src/version-compare",
        replacement: path.join(
          __dirname,
          "packages/registries/src/version-compare.ts",
        ),
      },
      {
        find: "@cinatra-ai/registries",
        replacement: path.join(
          __dirname,
          "tests/__stubs__/cinatra-registries.ts",
        ),
      },
      // src/app/projects/__tests__/projects-list.test.tsx imports
      // @/app/projects/page, which transitively pulls in @/lib/auth via
      // auth-session.ts. The real auth.ts imports
      // @cinatra-ai/google-oauth-connection, which chains through
      // campaigns/actions.ts → @cinatra-ai/connector-openai/actions. Stub
      // auth.ts with the minimal API auth-session.ts needs.
      {
        find: "@/lib/auth",
        replacement: path.join(__dirname, "tests/__stubs__/auth.ts"),
      },
      // The notifications package has four entry points. The test files stay
      // under src/ (root vitest's include glob only covers src/**) and import
      // these package specifiers, so map each to its package source. Listed
      // before the `@/` catch-all (first match wins). Each is its own distinct
      // sub-path alias; there is NO bare `@cinatra-ai/notifications` prefix
      // that a longer path could shadow. `/host-adapters` is the TRUE LEAF
      // the boot-reachable notifications-host.ts imports the setter from.
      {
        find: "@cinatra-ai/notifications/host-adapters",
        replacement: path.join(
          __dirname,
          "packages/notifications/src/host-adapters.ts",
        ),
      },
      {
        find: "@cinatra-ai/notifications/types",
        replacement: path.join(
          __dirname,
          "packages/notifications/src/types.ts",
        ),
      },
      {
        find: "@cinatra-ai/notifications/client",
        replacement: path.join(
          __dirname,
          "packages/notifications/src/client.ts",
        ),
      },
      {
        // The extracted shared client store (E6 / #1556). Its characterization
        // test at src/lib/notifications/__tests__/notifications-store.test.ts
        // imports it component-free; map the subpath to source so the store is
        // exercised directly (not the flyout-component barrel).
        find: "@cinatra-ai/notifications/notifications-store",
        replacement: path.join(
          __dirname,
          "packages/notifications/src/notifications-store.ts",
        ),
      },
      {
        find: "@cinatra-ai/notifications/server",
        replacement: path.join(
          __dirname,
          "packages/notifications/src/server.ts",
        ),
      },
      // Sentry is exposed through split entry points. The two sentry test
      // files stay under src/ (root vitest include) and import these
      // specifiers. The longer `/server` sub-path is listed BEFORE the bare
      // `@cinatra-ai/errors` so first-match-wins resolves correctly. Listed
      // before the `@/` catch-all.
      {
        find: "@cinatra-ai/errors/server",
        replacement: path.join(
          __dirname,
          "packages/errors/src/server.ts",
        ),
      },
      {
        find: "@cinatra-ai/errors",
        replacement: path.join(__dirname, "packages/errors/src/index.ts"),
      },
      // src/app/settings/__tests__/page-tile.test.tsx imports
      // src/app/settings/page.tsx, which uses `@/components/*`. A general
      // `@/` → `src/` fallback lets vitest resolve component imports without
      // adding per-import stubs. Specific `@/lib/*` stubs above still take
      // precedence.
      { find: /^@\/(.+)$/, replacement: path.join(__dirname, "src") + "/$1" },
    ],
  },
  test: {
    environment: "node",
    setupFiles: [
      path.join(__dirname, "vitest/setup-focus-scope-timer.ts"),
      path.join(__dirname, "tests/mock-extension-database-lock.ts"),
    ],
    // The wholesale `pnpm test:root` runs the entire root include (~4200 tests /
    // ~400 files) in one process. Several guards are repo-wide source scanners
    // (e.g. toast-import-guard) whose filesystem walk gets starved under that
    // load on a constrained CI runner and trips the 5s vitest default. 30s gives
    // those scanners headroom without masking a genuinely hung unit test.
    testTimeout: 30_000,
    // The wholesale root suite also runs beforeAll/beforeEach hooks that
    // import large slices of the app's module graph. Under the same
    // constrained-runner load, that import time crosses vitest's 10s hook
    // default even though the hook logic itself is trivial. Give hooks the
    // same headroom as tests; a genuinely hung hook still fails at 30s.
    hookTimeout: 30_000,
    include: [
      "src/**/__tests__/**/*.test.{ts,tsx}",
      "src/components/**/*.test.{ts,tsx}",
      "src/app/configuration/permissions/**/*.test.{ts,tsx}",
      "scripts/audit/__tests__/**/*.test.{ts,mjs}",
      // Vendor Anthropic skills fetcher safety tests (spawn-based; no network;
      // CI-postinstall env safety).
      "scripts/__tests__/**/*.test.{ts,mjs}",
      // Monorepo-owned dev/CI extension tooling (cinatra#402 P2): dev-extension
      // sync + prod-extension acquisition helpers (dependency-injected git/IO;
      // no real git/network). The user-facing CLI now ships externally as
      // @cinatra-ai/cinatra and is tested in the cinatra-ai/cinatra-cli repo.
      "packages/cli/src/__tests__/**/*.test.{ts,mjs}",
      // Schema-migration runner contract (cinatra#403: relocated from
      // packages/cli to the internal @cinatra-ai/migrations package; pure
      // filename/sequence preflight + assertion helpers, no DB).
      "packages/migrations/src/**/__tests__/**/*.test.{ts,mjs}",
      // SDK ABI contract: dependency-normalization shim (pure; no IO).
      "packages/sdk-extensions/src/**/__tests__/**/*.test.{ts,tsx}",
      // SDK Nango connect surfaces: orphaned Connect UI cleanup contract (#48)
      // (source-text + module-load smoke; vitest env is node — no DOM render).
      "packages/sdk-ui/src/**/__tests__/**/*.test.{ts,tsx}",
      // Connectors grid design-system contract (#604/#605/#606): source-text
      // assertions on the toggle-group spec, plug-status icon, and the ink mark
      // (vitest env is node — no DOM render).
      "packages/connectors/src/**/__tests__/**/*.test.{ts,tsx}",
      // Notifications service (cinatra#6437): the module read directly, its host
      // adapters a test double (no DB).
      "packages/notifications/src/**/__tests__/**/*.test.ts",
      // Extension inventory + dependency-graph generator (pure; reads repo).
      "scripts/extensions/__tests__/**/*.test.{ts,mjs}",
      // CI clone-back pinning helpers (pure cores; dependency-injected IO).
      "scripts/ci/__tests__/**/*.test.{ts,mjs}",
      // Generic WordPress blog-connector binding migration (pure; no DB).
      "scripts/signing/__tests__/**/*.test.{ts,mjs}",
      // Design-system CI guards (cinatra#2430): the conformance coverage
      // ratchet's base resolution. Real git over temp fixtures + the workflow
      // step's own shell body — no network, no browser, no DB.
      "scripts/design/__tests__/**/*.test.{ts,mjs}",
      // Manifest-driven build-config generator: renders the tsconfig path
      // aliases + next.config package lists from one manifest and gates
      // byte-exact drift. Pure renderers + CLI --check (no DB/network).
      "scripts/config/__tests__/**/*.test.{ts,mjs}",
      // Runtime dashboard cube/portlet registries (cinatra#660 / PR-7). Pure
      // unit tests over the runtime-cube registry, the CG-5 serve-gate decision,
      // the runtime portlet-kind registry, and the host-cube alias helper. No
      // DB/DOM — gated by the root suite (the rest of packages/dashboards stays
      // pinned in build-image.yml). Added by precise path (not whole-dir) so the
      // jsdom/DB dashboards tests are NOT pulled into the node root run.
      "packages/dashboards/src/cubes/__tests__/runtime-cube-registry.test.ts",
      "packages/dashboards/src/cubes/__tests__/runtime-cube-serve-gate.test.ts",
      "packages/dashboards/src/__tests__/runtime-portlet-kind.test.ts",
      "packages/sdk-dashboard/src/adapters/drizzle-cube/__tests__/alias-cube.test.ts",
      // packages/mcp-server unit tier — the inbound MCP surface (protocol
      // revisions, tool-input schemas, OBO ceilings, tool policies, actor
      // identity, advertised-URL/origin handling). The package HAS a full
      // suite and its own `pnpm test`, but no workflow ran it wholesale:
      // exactly two of its files were pinned anywhere in CI
      // (`advertised-url-routes.test.ts` in gates.yml,
      // `auth-plugins.test.ts` in build-image.yml), so the other 20 files —
      // including the revision-conformance suites added with the 2.0.0
      // inbound cutover (supported-revisions-inbound, tool-input-schema) —
      // executed on no PR at all, so nothing in CI turned red when one broke.
      // Wiring the tier into this include makes it ride the existing "Root
      // Vitest suite (wholesale — gate of record)" step: no new required
      // context, no branch-protection change, and new files under the glob
      // are gated by default (subject to the global `exclude` below — the
      // `*.integration.test.ts` tier still needs a DB-provisioned runner).
      // Node env, no DB/DOM; measured locally at ~0.8s of vitest for the
      // current 22 files / 356 tests.
      //
      // The package keeps `packages/mcp-server/vitest.config.ts` for the
      // standalone `pnpm --filter @cinatra-ai/mcp-server test` run and for
      // the two pinned CI steps. Its two aliases are covered here:
      // `server-only` → tests/__stubs__/server-only.ts (identical empty stub)
      // and `@cinatra-ai/skills` → tests/__stubs__/cinatra-skills.ts. The
      // latter is EQUIVALENT for the call this tier makes (a repo-root-CWD
      // read of a packages/*/skills SKILL.md) but is not the production
      // reader the package config points at — it omits that module's
      // __dirname-relative candidates, so the two can drift.
      // A NEW mcp-server test needing an alias only present in the package
      // config must have it mirrored above to preserve package-config
      // semantics: an unmirrored specifier does not reliably fail, it may
      // resolve through tsconfig paths to a different real module.
      "packages/mcp-server/src/**/__tests__/**/*.test.ts",
      // chat-hitl S9k held-turn suite (cinatra#2824) — the PURE decision rules its
      // setup and its teardown both obey: the one `admin` predicate, the
      // membership identity `(organizationId, userId)`, the per-run snapshot
      // claim, and the revert plans that stop a teardown removing or clearing what
      // it did not write. The e2e flow itself needs a live stack and is NOT run
      // here; `tests/e2e/chat-hitl-held-turn/state-rules.ts` deliberately has no
      // database, `server-only` or Playwright import so these arms run in the
      // ordinary node unit tier, and so a reader can re-run the coverage this
      // suite claims. Everything under tests/e2e/ stays out of the tier except
      // this glob and the two below it.
      "tests/e2e/chat-hitl-held-turn/__tests__/**/*.test.ts",
      // `tests/e2e/open-registration.ts` is the shared step every harness runs
      // before it mints a second account, now that a fresh instance keeps
      // registration closed. It is a read-modify-write against one settings
      // row, and getting it wrong would silently reconfigure the instance a
      // suite runs on, so its arms run here in the ordinary node unit tier
      // (`pg` is mocked; no live database is involved).
      "tests/e2e/__tests__/**/*.test.ts",
      // `tests/e2e/steps/` holds the maintained steps the suites and the picture
      // rounds drive the product through: signing in through the page, the island
      // wait, the run watch, the count reading and navigation. Each step's arms run
      // here against a page double over a local fixture app, so no browser and no
      // live stack is needed (`E2E_STEPS_UNIT_BROWSER=1` drives a real browser over
      // the same fixture pages as well).
      "tests/e2e/steps/__tests__/**/*.test.mjs",
    ],
    // The wholesale root suite (`pnpm test:root`) runs every `include` glob.
    // The exclusions below are the STABILIZED-set carve-outs — each one is a
    // structurally-out-of-scope tier or a quarantined sandbox gap, and each
    // carries an inline reason below. Anything NOT excluded here
    // must run and pass; new `src/**/__tests__` files are gated by default.
    exclude: [
      "**/node_modules/**",
      // Connector behaviour has its own tier and creates its own database.
      // Run it with pnpm test:connector-behaviour.
      "src/lib/__tests__/connector-behaviour*.integration.test.ts",
      // So has the use of a server for a call: pnpm test:connection-use-for-call.
      "src/lib/__tests__/external-mcp-server-use.integration.test.ts",
      "src/lib/__tests__/connection-use-of-connector.integration.test.ts",
      // Here "@/lib/database" is a stand-in, and this test needs the real one.
      // Run it with pnpm test:settings-save-keeps-others.
      "src/lib/__tests__/settings-save-keeps-others.integration.test.ts",
      // DB-integration file tier (`*.integration.test.ts`): needs a live
      // Postgres, so the default run (and the perpetual-loops-invariants CI
      // job, which has no DB service) excludes it. Lifted by the SAME
      // CINATRA_DB_INTEGRATION_TESTS=1 flag as the directory tier below —
      // identical contract (the flag asserts a live Postgres is provided) —
      // so these suites have an in-repo, reproducible runner:
      //   CINATRA_DB_INTEGRATION_TESTS=1 SUPABASE_DB_URL=<live> \
      //     pnpm exec vitest run <suite>
      // CI is unaffected: the only CI job setting the flag pins a single
      // non-tier file on its CLI filter.
      ...(process.env.CINATRA_DB_INTEGRATION_TESTS === "1"
        ? []
        : ["**/*.integration.test.ts"]),
      // node:test runner files (vitest reports "No test suite found"); each is
      // run via `node --test` by its own dedicated workflow or step
      // (gatekept-install-no-direct-registry, Parser and impact-selection tests,
      // workspace-phantom-deps, workspace-dep-cycles, file-size-ratchet,
      // route-graph-ratchet, crm-pointer-gate, schema-migration-gate,
      // sdk-abi-readme-gate), NOT as vitest tests.
      "scripts/audit/__tests__/gatekept-install-no-direct-registry.test.mjs",
      // wordpress-fixture-pins-gate + wp-gateway-capture-freshness are the S1
      // (#2016) node:test companions — each has its own dedicated `node --test`
      // step in build-image.yml, same convention as the entries above.
      "scripts/audit/__tests__/wordpress-fixture-pins-gate.test.mjs",
      "scripts/audit/__tests__/wp-gateway-capture-freshness.test.mjs",
      "scripts/audit/__tests__/actions-pinned-gate.test.mjs",
      // Dependency-free detector/fan-in feedback is run by the same dedicated node:test CI step.
      "scripts/ci/__tests__/ci-impact.test.mjs",
      "scripts/audit/__tests__/workspace-phantom-deps.test.mjs",
      "scripts/audit/__tests__/workspace-dep-cycles.test.mjs",
      "scripts/audit/__tests__/workspace-deps-resolve.test.mjs",
      "scripts/audit/__tests__/file-size-ratchet.test.mjs",
      "scripts/audit/__tests__/route-graph-ratchet.test.mjs",
      "scripts/audit/__tests__/crm-pointer-gate.test.mjs",
      "scripts/audit/__tests__/schema-migration-gate.test.mjs",
      "scripts/audit/__tests__/sdk-abi-readme-gate.test.mjs",
      "scripts/audit/__tests__/sdk-public-surface-ban.test.mjs",
      "scripts/audit/__tests__/skill-frontmatter-gate.test.mjs",
      // extension-produces-deps-gate (cinatra#2537) — same convention: a
      // dependency-free `node --test` companion to the produced-artifact
      // dependency gate, run by its own step in build-image.yml's
      // perpetual-loops-invariants job.
      "scripts/audit/__tests__/extension-produces-deps-gate.test.mjs",
      // artifact-review-floor-gate (cinatra#2931 W4) — same convention: a
      // `node --test` companion to the floor gate, run by its
      // own "Artifact-review floor gate tests" step in build-image.yml's
      // perpetual-core job (and locally by `pnpm gate:artifact-review-floor:test`).
      "scripts/audit/__tests__/artifact-review-floor-gate.test.mjs",
      // exec-compose-scoping-check is the same convention: a dependency-free
      // `node --test` gate (it must run without a pnpm install, like the
      // actions-pin gate above), run by the "Execution-plane compose scoping
      // gate tests" step in build-image.yml's perpetual-loops-invariants job
      // (and locally by `pnpm gate:exec-compose-scoping:test`). Until that step
      // existed this exclusion carved the suite out of the wholesale run with
      // no runner on the other side, so it executed nowhere; the
      // ci-pinned-tests-exist gate now fails closed on exactly that shape.
      "scripts/audit/__tests__/exec-compose-scoping-check.test.mjs",
      // DB-integration tier: needs a live Postgres (ECONNREFUSED 5432 in the
      // unit sandbox; the perpetual-loops-invariants CI job has no DB service).
      // Mirrors the `*.integration.test.ts` exclusion above. Lifted when
      // CINATRA_DB_INTEGRATION_TESTS=1 — the extension-lifecycle-db-tests CI
      // job (Postgres service container) and local runs against a dev
      // Postgres use that flag; the suites ALSO self-skip without a real
      // SUPABASE_DB_URL, so the flag alone can never make them fail-vacuous.
      ...(process.env.CINATRA_DB_INTEGRATION_TESTS === "1"
        ? []
        : // Every name there but demote-optional-extension-anchors.test.ts, which
          // also holds cases that need no database. The name of a new file or
          // folder must start with one of these, or this suite collects it.
          ["src/lib/__tests__/integration/{_,a,b,c,da,di,do,dr,du,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y,z}*"]),
      // QUARANTINE (sandbox gap): brittle `(\w+)\(\)`
      // scanner regex matches `resolveExtensionActorSummary()`; ungated in CI.
      "src/__tests__/mcp-server-tool-count.test.ts",
    ],
    env: {
      // The placeholder sits off the PostgreSQL default port and nothing in
      // the test environment answers it (see the module's comment).
      SUPABASE_DB_URL:
        process.env.SUPABASE_DB_URL ?? ROOT_SUITE_PLACEHOLDER_DB_URL,
      // rename-vendor-action.test.ts uses the real instance-secrets module
      // (no vi.mock for it), so encryptSecret needs a valid 32-byte key.
      // 64 hex chars = 32 bytes. Tests that want to assert the missing-key
      // branch can `delete process.env.CINATRA_ENCRYPTION_KEY` in their own
      // beforeEach. CINATRA_ENCRYPTION_KEY is the canonical encryption-key
      // env var.
      CINATRA_ENCRYPTION_KEY:
        process.env.CINATRA_ENCRYPTION_KEY ??
        "0".repeat(64),
    },
  },
});
