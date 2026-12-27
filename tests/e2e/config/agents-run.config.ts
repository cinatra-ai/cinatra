/**
 * Path-gated Playwright config for the `/agents` (All Agents run-agent
 * picker — cinatra#1007 moved this from `/agents/run`) end-to-end harness.
 *
 * Runs against the canonical `cinatra` schema on port 3000 by default
 * (the main worktree's dev server) — distinct from the dashboards smoke
 * which targets port 3100. This is intentional: `/agents` E2E must
 * exercise real WayFlow mounts, real OAuth tokens, and the canonical
 * BullMQ queue, none of which a scoped feature-branch schema can
 * provide. Per the live-test invariant, actual execution happens on the
 * main worktree.
 *
 * The preflight project asserts the canonical visible agent set
 * BEFORE any agent test runs — if we're attached to a feature branch's
 * scoped schema by accident, this fails fast with a clear error
 * instead of pretending the harness is broken.
 */
import { defineConfig } from "@playwright/test";
import { REPO_ROOT, baseUse, desktopChrome, repoPath, suitePath } from "./base";

const PORT = Number(process.env.E2E_AGENTS_RUN_PORT ?? 3000);
const BASE_URL = process.env.E2E_AGENTS_RUN_BASE_URL ?? `http://localhost:${PORT}`;

// When E2E_REUSE_SERVER=1, Playwright attaches to an already-running server
// (or, for the static `tunnel-wiring` invariant project, needs no server at
// all) instead of booting its own `pnpm dev`. Mirrors the render-smoke config.
// The live agent-execution projects (preflight, agents-run, chat-*) still need
// the canonical long-lived schema + WayFlow + real credentials and are not run
// under this path.
const EXTERNAL_SERVER = process.env.E2E_REUSE_SERVER === "1";

export default defineConfig({
  testDir: suitePath("agents-run"),
  outputDir: repoPath("test-results"),
  // Runs are long because real WayFlow execution + LLM bridge calls happen.
  // Tighten per-test in fixtures.ts if a specific agent needs less.
  timeout: 180_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  // Strictly serial — every test mutates real `agent_runs` rows and depends
  // on shared Redis/BullMQ ordering. Parallel is a regression footgun.
  fullyParallel: false,
  workers: 1,

  reporter: process.env.CI
    ? [["github"], ["html", { open: "never", outputFolder: repoPath("playwright-report") }]]
    : [["list"]],

  use: {
    baseURL: BASE_URL,
    // Diagnostics on failure: these flows have many moving parts
    // (WayFlow, A2A, BullMQ); silent failures are worse than verbose
    // trace dumps.
    ...baseUse,
  },

  // Attach to a running dev server if present (the developer's canonical
  // main dev server on port 3000). On CI / clean envs we boot a fresh
  // `pnpm dev`. The agents-run config defaults to `reuseExistingServer:
  // true` because the canonical schema can never be created on demand —
  // it lives in long-lived dev infrastructure.
  webServer: EXTERNAL_SERVER
    ? undefined
    : {
        // POSTGRES_SYNC_TIMEOUT_MS=90s: `pnpm dev` (Turbopack) + sustained
        // suite load starves the synchronous Postgres worker thread; the
        // production 30s ceiling false-positives mid-test ("Timed out while
        // executing Postgres query" → 500 → no redirect → waitForURL fails).
        // 90s absorbs the dev-load pathology. Only the test webServer gets
        // this; production stays at the 30s default.
        //
        // CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION=off — the ONE opt-out site in
        // the repo, and it is deliberate (cinatra#2047, ruling 2026-07-27). The
        // fixtures in this suite declare their HITL screens and terminal status
        // as a flow-level contract; with review orchestration active a produced
        // artifact also opens a CORE review gate, which is decided on the review
        // SURFACE, not through a flow HITL renderer. Until this harness can drive
        // a core gate, the live projects assert the FLOW contract and therefore
        // run in the pre-flip (inert) lifecycle posture. NOTE the scope: this is
        // the LOCAL webServer branch only — CI runs the static `tunnel-wiring`
        // project with `E2E_REUSE_SERVER=1`, which never reaches this command, so
        // no CI job opts out of the flip.
        command: `POSTGRES_SYNC_TIMEOUT_MS=90000 PORT=${PORT} CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION=off pnpm dev`,
        cwd: REPO_ROOT,
        url: BASE_URL,
        timeout: 240_000,
        reuseExistingServer: !process.env.CI,
        stdout: "pipe",
        stderr: "pipe",
      },

  projects: [
    {
      name: "setup",
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: "tunnel-wiring",
      // Pure code-level OAS invariant check; no auth, no dev server needed.
      // Runs alongside setup so a regression on the cinatra_llm contract
      // fails fast.
      testMatch: /tunnel-wiring\.spec\.ts/,
    },
    {
      name: "preflight",
      testMatch: /preflight\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
    {
      name: "agents-run",
      testMatch: /agents-run\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup", "preflight"],
    },
    {
      name: "chat-discovery",
      // API-level chat-discoverability probes. POST /api/assistants/chat
      // (the unified AG-UI wire) with vague prompts, assert the chat picked
      // the right cinatra_<slug>.
      testMatch: /chat-discovery\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup", "preflight"],
    },
    {
      name: "chat-mcp",
      // Chat-MCP end-to-end coverage. Send a specific prompt to
      // /api/assistants/chat (the unified AG-UI wire), resolve the spawned
      // runId (wire DATA_PART or DB fallback), drive the resulting run's
      // HITL gates via the UI helpers, and assert terminal status. Costs
      // about $0.05 per fixture in chat LLM tokens plus the agent's own
      // LLM cost; gated to manual / weekly runs.
      testMatch: /chat-mcp\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup", "preflight"],
    },
    {
      // Prompt-window HITL smoke. Browser-driven: load /chat, type a
      // dispatch prompt into the contenteditable prompt, wait for the
      // inline AgenticRunPanel HITL gate, then DRIVE THE GATE BY TYPING
      // the answer into the prompt window (never the embedded Continue
      // button). Proves the prompt-window path end-to-end; the chat-mcp
      // project is API-driven and cannot reach the browser DOM path.
      // Costs about $0.05 per fixture in chat LLM tokens plus the agent's
      // own run cost; manual / weekly.
      name: "chat-prompt-hitl",
      testMatch: /chat-prompt-hitl\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup", "preflight"],
    },
    {
      // Live /chat render-parity conformance (cinatra#1222, epic S6 — the
      // S2-enabled live-run target). Seeds a chat thread whose sole assistant
      // message is a corpus fixture through POST /api/assistants/threads, loads
      // /chat/<id>, and DOM-normalized-compares the rendered content against the
      // committed S3 packaged-renderer goldens. DETERMINISTIC — no LLM tokens
      // (seeded content, not a live turn), so unlike chat-mcp/chat-prompt-hitl
      // it is cost-free; still gated here (not per-PR) because it needs the real
      // authenticated app + persistence. Depends on `setup` (auth) ONLY — it
      // exercises no WayFlow/agent execution, so the visible-set preflight is not a
      // precondition.
      name: "chat-render-parity",
      testMatch: /chat-render-parity\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
    {
      // Live three-target render-parity (cinatra#1222 S6): drives the generic
      // embedded conversation-view (target 2) against the S3 packaged-renderer
      // reference via the target-agnostic divergence engine. Gated (needs the
      // real authenticated app + persistence); depends on `setup` (auth) ONLY.
      // The /embed/assistant route has LANDED (#1221), but the merged surface is
      // a live-bridge broker that mounts the shared renderer only after a
      // `token-broker` negotiation against /api/assistants/chat/capabilities
      // (Lane A's to land) AND has no deterministic seeded-corpus path. So it is
      // gated OFF behind an explicit opt-in flag (E2E_EMBED_PARITY_LIVE=1) and
      // SELF-SKIPS with a loud, tracked reason by default — enabling it once the
      // deps land + the drive is redesigned makes it ENFORCE for real. The CMS
      // iframe leg (target 3) frames the SAME embed (same interlock) and rides
      // the wp-drupal-uat suite (CMS docker stack + #1214 no-direct-egress); its
      // render-parity spec is the second half of the follow-up, not wired yet.
      name: "render-parity-cross-target",
      testMatch: /render-parity-cross-target\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
    {
      // The approval-gated trigger step (cinatra#2952). Drives ONE agent named
      // by env through its setup approval on the development runtime and
      // asserts the run page then offers the scheduling step, that arming from
      // it creates the `agent_run_triggers` row, and that the stale-approval
      // refusal can no longer be produced from the page's own controls.
      //
      // OPT-IN. It needs an approval-gated agent installed and its runtime
      // reachable, which neither CI nor a bare dev boot has, so the spec
      // self-skips unless E2E_TRIGGER_STEP_AFTER_APPROVAL=1. Depends on `setup`
      // (auth) ONLY: it drives an agent by name rather than the locked visible
      // set, so the fixture preflight is not a precondition.
      name: "trigger-step-after-approval",
      testMatch: /trigger-step-after-approval\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
    {
      // cinatra#7454: opt-in, drives a started application; signs in by itself.
      name: "stated-schedule-in-chat",
      testMatch: /stated-schedule-in-chat\.spec\.ts/,
      use: { ...desktopChrome, viewport: { width: 1440, height: 1100 }, timezoneId: "Europe/Berlin", locale: "en-US" },
    },
    {
      // Item 9 of cinatra#3080: the review floor pressed in a browser on a real
      // gate of the no-LLM marked review gate fixture, on the review page and
      // on the chat card, with the outcome read back from the store. Needs the
      // fixture staged into extensions/ before the server and the WayFlow
      // runtime boot; FAILS (no skip) when its template is not registered.
      // Depends on `setup` (auth) ONLY.
      name: "review-floor-browser",
      testMatch: /review-floor-browser\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
    {
      // Item 7 of cinatra#3487: on a booted instance, with the review screen of
      // a run active, the run window's tool manifest equals the chat composer's,
      // both read from GET /api/assistants/chat/tool-manifest. The run is named
      // by E2E_TOOL_MANIFEST_REVIEW_PATH; without it the spec FAILS (no skip).
      // Depends on `setup` (auth) ONLY. Not part of the design-conformance
      // suite the item names: that suite's boot has no signed-in session and
      // no run in review (see the spec's header).
      name: "tool-manifest-parity",
      testMatch: /tool-manifest-parity-3487\.spec\.ts/,
      use: {
        ...desktopChrome,
        storageState: suitePath("agents-run", ".auth/state.json"),
      },
      dependencies: ["setup"],
    },
  ],
});
