/**
 * Warm dev-session HMR smoke (cinatra#1093).
 *
 * The HMR-re-evaluation-over-framework-locked-objects class (cinatra#1068:
 * "Cannot redefine property: $$typeof" in the server-reference bridge under
 * Turbopack HMR) is invisible to every other automated surface: vitest and the
 * production-build render-smoke/dashboards suites run fresh, deterministic
 * builds; the fresh-install gate is deliberately fresh-boot-only. The class
 * only manifests in a WARM dev session AFTER a true recompile re-evaluates a
 * module that copies props onto an object React has already locked.
 *
 * This spec looks for that class:
 *   1. WARM  — visit the server-action surfaces (connector setup dispatch
 *      routes, which hand server actions to the page, plus /connectors and
 *      /agents). Rendering them is meant to register the server-reference
 *      objects React then locks. Assert the no-500 / no-error-boundary / no-dev-overlay
 *      FLOOR (baseline).
 *   2. EDIT — add a benign comment to the "use server" module of the setup
 *      route (src/lib/connector-readiness-action.ts) while the dev server runs;
 *      it is restored afterwards. This is meant to make Turbopack compile the
 *      module again.
 *   3. RE-WALK — visit the SAME surfaces again and assert the same floor.
 *
 * What a pass shows, and no more: after that edit no visit answered with
 * HTTP 5xx, and none showed an error-boundary or dev-overlay marker. It does
 * NOT show
 *   - that the surface itself rendered: a 4xx answer or a redirect to another
 *     page passes when no marker appears;
 *   - that the dev server compiled the module again: nothing here observes the
 *     compile, so an edit the file watcher missed passes too.
 *
 * The workflow additionally scans the captured dev-server log for the
 * server-reference redefine stack (scripts/ci/hmr-smoke-scan.mjs).
 *
 * REPORT-ONLY rollout: this suite runs in a non-required workflow (nightly +
 * path-filtered PRs). A red here means "a warm-dev HMR regression slipped in",
 * never "main is broken".
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { test, expect } from "@playwright/test";
import type { Page, Response } from "@playwright/test";
import { withSmokeResourcePhase } from "./smoke-resources";
import {
  selectConnectorSetupRoutes,
  SMOKE_WALK_BUDGET_MS,
  walkSmokeSurfaces,
  type ConnectorDescriptor,
  type SmokePhase,
} from "./smoke-walk";

// Same CLI-safe, dependency-free catalog module render-smoke imports — the
// source of the connector setup-page route enumeration (no hand-curated list).
import { CONNECTOR_DESCRIPTORS } from "@cinatra-ai/connectors-catalog/descriptors.mjs";

// ---------------------------------------------------------------------------
// Surfaces: the server-action-bearing routes. Bounded to a small representative
// set — a warm `pnpm dev` compiles each route cold on first hit, so an unbounded
// walk would exhaust the CI runner (the documented reason dashboards run a prod
// build).
// ---------------------------------------------------------------------------

const CONNECTOR_SETUP_ROUTES = selectConnectorSetupRoutes(CONNECTOR_DESCRIPTORS as ConnectorDescriptor[]);

const SURFACES: string[] = ["/connectors", "/agents", ...CONNECTOR_SETUP_ROUTES];

// The "use server" module that every setup route imports; the smoke edits it.
// Resolved from the repo root (Playwright runs with cwd = REPO_ROOT via the config's webServer.cwd).
const ACTION_FILE = resolve(process.cwd(), "src/lib/connector-readiness-action.ts");

// ---------------------------------------------------------------------------
// Floor detection (no-500 / no-error-boundary / no-dev-overlay)
// ---------------------------------------------------------------------------

const ERROR_BOUNDARY_MARKERS = [
  "Application Error",
  "Application error: a client-side exception has occurred",
  "Application error: a server-side exception has occurred",
];

// Next.js dev overlay chrome (the visible face of a warm-dev compile/runtime
// error — exactly what #1068 renders).
const DEV_OVERLAY_MARKERS = ["Unhandled Runtime Error", "Build Error", "Failed to compile"];

async function pageProblem(page: Page): Promise<string | null> {
  const body = await page.locator("body").innerText({ timeout: 5_000 });
  for (const marker of [...ERROR_BOUNDARY_MARKERS, ...DEV_OVERLAY_MARKERS]) {
    if (body.includes(marker)) return marker;
  }
  // The Next dev ERROR overlay renders into a `nextjs-portal` shadow root — but
  // so does the always-present dev-tools indicator, so the element's mere
  // PRESENCE is not an error (checking for it flags every healthy dev page).
  // Read the portal shadow text and flag ONLY when it carries a dev-overlay
  // error heading. The #1068 server-reference throw also returns HTTP 5xx
  // (checkSurface) and prints the redefine stack (hmr-smoke-scan.mjs), so this
  // is the client-visible-overlay leg of a three-way floor, not the sole one.
  const overlayError = await page
    .evaluate((markers: string[]) => {
      for (const host of Array.from(document.querySelectorAll("nextjs-portal"))) {
        const text = (host as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot?.textContent ?? "";
        for (const m of markers) if (text.includes(m)) return m;
      }
      return null;
    }, DEV_OVERLAY_MARKERS);
  if (overlayError) return `dev-overlay error: "${overlayError}"`;
  return null;
}

/** Visit one surface and assert the floor. Returns a failure string or null. */
async function checkSurface(page: Page, route: string, navigationTimeout: number): Promise<string | null> {
  let response: Response | null = null;
  try {
    response = await page.goto(route, { waitUntil: "domcontentloaded", timeout: navigationTimeout });
  } catch (err) {
    return `navigation threw (${(err as Error).message})`;
  }
  const status = response?.status() ?? 0;
  if (status >= 500) return `HTTP ${status}`;
  const problem = await pageProblem(page);
  if (problem) return `rendered error surface ("${problem}")`;
  return null;
}

async function walk(page: Page, phase: SmokePhase, routes: readonly string[], deadline: number, visitedRoutes: Set<string>): Promise<string[]> {
  return withSmokeResourcePhase(phase, () => walkSmokeSurfaces({
    phase,
    routes,
    deadline,
    visitedRoutes,
    now: () => performance.now(),
    // Bound the entire visit, including body/shadow-root inspection. A stuck
    // evaluate must fail the smoke while there is still time to retain a trace.
    check: (route, timeoutMs) => test.step(`${phase}: ${route}`, async () => {
      if (phase !== "precompile") return checkSurface(page, route, timeoutMs);
      // Use the authenticated browser context to compile cold routes before
      // measuring their warm browser visit. This still spends the shared budget.
      const response = await page.request.get(route, { timeout: timeoutMs });
      try {
        return response.ok() ? null : `precompile HTTP ${response.status()}`;
      } finally {
        await response.dispose();
      }
    }, { timeout: timeoutMs }),
    report: (visit) => process.stdout.write(`[hmr-smoke] ${JSON.stringify(visit)}\n`),
  }));
}

// ---------------------------------------------------------------------------

test.describe("warm dev-session HMR smoke", () => {
  test("no HTTP 5xx and no error marker on the visited routes after a server-action module is edited", async ({ page }) => {
    const deadline = performance.now() + SMOKE_WALK_BUDGET_MS;
    const visitedRoutes = new Set<string>();
    expect(CONNECTOR_SETUP_ROUTES.length, "the smoke needs a setup route that imports the edited module").toBeGreaterThan(0);
    test.info().annotations.push({
      type: "surfaces",
      description: `${SURFACES.length} server-action surfaces: ${SURFACES.join(", ")}`,
    });

    // 1. WARM — baseline floor + register the server-reference objects.
    // Every first visit compiles its route and activates extensions. The
    // failing baseline returned /connectors 200 after 133 s. Each route gets
    // at most 180s on first use, then 90s, always capped by the shared deadline.
    // Precompilation remains sequential and spends that same budget.
    // Precompilation and both walks share 540s, leaving 60s of the test budget
    // for failure reporting and cleanup rather than losing the trace to the job
    // limit. Two sampled setup routes avoid compiling four separate setup pages.
    const entryFailures = await walk(page, "warm", SURFACES.slice(0, 1), deadline, visitedRoutes);
    expect(entryFailures, `cold-entry floor failures:\n${entryFailures.join("\n")}`).toEqual([]);
    const precompileFailures = await walk(page, "precompile", SURFACES.slice(1), deadline, visitedRoutes);
    expect(precompileFailures, `bounded precompile failures:\n${precompileFailures.join("\n")}`).toEqual([]);
    const warmFailures = await walk(page, "warm", SURFACES.slice(1), deadline, visitedRoutes);
    expect(warmFailures, `warm-walk floor failures (baseline broken, independent of HMR):\n${warmFailures.join("\n")}`).toEqual([]);

    // 2. EDIT — benign, restored change of the server-action module.
    const original = readFileSync(ACTION_FILE, "utf8");
    let reWalkFailures: string[] = [];
    try {
      await withSmokeResourcePhase("recompile", async () => {
        writeFileSync(
          ACTION_FILE,
          `${original}\n// cinatra#1093 warm-dev HMR smoke recompile touch ${Date.now()} (auto-restored)\n`,
          "utf8",
        );
        // Give the file watcher time to notice the change before the next request.
        await page.waitForTimeout(2_000);
      });
      // 3. RE-WALK — request a setup route FIRST, because it
      // imports the edited module, and assert the floor on that response itself:
      // an HTTP 5xx or an error marker there is not lost behind a later visit.
      reWalkFailures = await walk(page, "post-recompile", [...CONNECTOR_SETUP_ROUTES, "/connectors", "/agents"], deadline, visitedRoutes);
    } finally {
      writeFileSync(ACTION_FILE, original, "utf8");
    }

    expect(
      reWalkFailures,
      `floor failures after the edit (look for the warm-dev HMR regression class, cinatra#1068):\n${reWalkFailures.join("\n")}`,
    ).toEqual([]);
  });
});
