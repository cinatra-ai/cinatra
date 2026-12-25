/**
 * `/design-fixtures` pixel-diff + axe-core gate.
 *
 * Captures full-page screenshots of `/design-fixtures` in BOTH themes
 * (light = `cinatra`, dark = `dark`) and runs `@axe-core/playwright`
 * against each viewport. Baselines live alongside this spec under
 * `__screenshots__/`. The pixel-diff threshold (0.5% of pixels OR 800
 * absolute pixels) is configured in `tests/e2e/config/design.config.ts`.
 *
 * Theme forcing: `next-themes` reads from `localStorage["theme"]` by
 * default. We `goto` once to bootstrap, `localStorage.setItem("theme", …)`,
 * then `reload`. We intentionally do NOT introduce a cookie-based path
 * because `/design-fixtures` is a static client-themed page and the
 * localStorage write is the same path a real user takes via the theme
 * switcher.
 *
 * Packs (cinatra#4728, cinatra#5614): the suite opens every page in the
 * default pack, `neutral` (the person's pack cookie, set in
 * tests/e2e/config/design.config.ts). This spec takes its baselines in both
 * packs and names the pack of each describe itself. The neutral pack, the
 * product's default, has the two baselines `design-fixtures-neutral-{light,dark}.png`.
 * The retro pack keeps the two committed baselines `design-fixtures-{light,dark}.png`:
 * its describe opens in retro (`openInPack`, tests/e2e/design/pack-state.ts).
 * Until the CI runner draws a neutral baseline (the baseline refresh workflow),
 * a missing neutral baseline skips its test by name instead of failing it.
 *
 * axe-core gate: zero `serious` or `critical` violations on this route.
 * Site-wide accessibility cleanup is out of scope for this harness (it
 * would convert this work into unrelated cleanup).
 */
import { existsSync } from "node:fs";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { THEME_PACK_COOKIE } from "../../../src/lib/mode";
import { openInPack } from "./pack-state";

const FIXTURE_PATH = "/design-fixtures";

async function setTheme(page: import("@playwright/test").Page, theme: "cinatra" | "dark") {
  // 1. Land on the page — next-themes mounts and seeds defaults.
  await page.goto(FIXTURE_PATH, { waitUntil: "domcontentloaded" });
  // 2. Set the persisted theme key (next-themes uses `theme` by default).
  await page.evaluate((t) => {
    window.localStorage.setItem("theme", t);
  }, theme);
  // 3. Reload so SSR + the inline anti-flicker script pick up the new
  //    value before paint. The reload waits for the load event only, not for
  //    network idle: once the pairs card's island frames load after
  //    hydration, Playwright's network idle never came in CI (cinatra#4188).
  //    Steps 4 and 5 (fonts ready, both islands `timed-out`) are the page's
  //    readiness reading, and `toHaveScreenshot` waits for two equal frames.
  await page.reload({ waitUntil: "load" });
  // 4. Wait for fonts to settle so AA hinting is stable across runs.
  await page.evaluate(() => document.fonts?.ready ?? Promise.resolve());
  // 5. Wait until the pairs card's two islands both read `timed-out`
  //    (cinatra#4188), in ONE reading inside the page: an empty, partial or
  //    otherwise-settled card never passes. They reach their failed-body plate
  //    at once when the frame serves the island's denial, or at their
  //    12-second bound.
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Array.from(
            document.querySelectorAll(
              '[data-fixture="review-target-pairs"] [data-conformance-id="review-target-island"]',
            ),
            (island) => island.getAttribute("data-island-load-state"),
          ),
        ),
      { timeout: 30_000 },
    )
    .toEqual(["timed-out", "timed-out"]);
}

async function expectAxeClean(page: import("@playwright/test").Page, label: string) {
  // axe-core gate: zero `serious` or `critical` violations on the
  // `/design-fixtures` CONTENT area (NOT the AppShell chrome that
  // wraps it — sidebar + toolbar + nav-user have their own a11y debt that's
  // out of scope for the design harness; site-wide axe would convert
  // this work into unrelated a11y cleanup).
  //
  // Scope: the inner `<main data-layout>` element rendered by the
  // `<Main>` layout component inside `/design-fixtures/page.tsx`. The outer
  // `<main>` (from AppShell) is intentionally excluded.
  //
  // Disabled rules (each justified):
  // - `color-contrast`: the fixture page is the design-token DOCUMENTATION.
  //   The spec's mustard StatusPill variants and the BrandMark wordmark are
  //   intentionally low-contrast on white per the spec — flagging them on
  //   the fixture page would invert the spec choice. Production a11y on
  //   actual chrome surfaces is out of scope for this harness
  //   (`/design-fixtures` only; not site-wide). Real call sites
  //   that use these tokens have to pass their own contrast checks.
  const results = await new AxeBuilder({ page })
    .include("main[data-layout]")
    .disableRules(["color-contrast"])
    .options({ resultTypes: ["violations"] })
    .analyze();

  // Belt-and-braces: also filter `color-contrast` out of the violations
  // array. `disableRules` is meant to prevent the rule from running, but
  // `@axe-core/playwright` 4.11 still surfaces it in the violations list
  // in some runs (axe-core upstream behavior). Filter explicitly here.
  const blocking = results.violations.filter(
    (v) =>
      v.id !== "color-contrast" &&
      (v.impact === "serious" || v.impact === "critical"),
  );

  if (blocking.length > 0) {
    const summary = blocking
      .map((v) => {
        const nodeSummaries = v.nodes
          .slice(0, 5)
          .map((n) => `    target: ${n.target.join(" ")}\n    html: ${n.html.slice(0, 200)}`)
          .join("\n");
        return `- [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} node${v.nodes.length === 1 ? "" : "s"})\n${nodeSummaries}`;
      })
      .join("\n");
    throw new Error(
      `axe-core found ${blocking.length} serious/critical violations on ${label}:\n${summary}\n\n` +
        `See ${results.testRunner.name} report for details. Resolve at the call site or add a register row before allowlisting.`,
    );
  }
  expect(blocking.length).toBe(0);
}

test.describe("/design-fixtures visual + a11y harness", () => {
  // The retro pack: these two baselines are the retro drawing (cinatra#5614).
  openInPack(test, "retro");

  test("light theme — pixel-diff + axe clean", async ({ page }) => {
    await setTheme(page, "cinatra");

    await expect(page).toHaveScreenshot("design-fixtures-light.png", {
      fullPage: true,
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "retro");

    await expectAxeClean(page, "design-fixtures (light)");
  });

  test("dark theme — pixel-diff + axe clean", async ({ page }) => {
    await setTheme(page, "dark");

    await expect(page).toHaveScreenshot("design-fixtures-dark.png", {
      fullPage: true,
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "retro");

    await expectAxeClean(page, "design-fixtures (dark)");
  });
});

test.describe("/design-fixtures in the neutral pack (cinatra#4728)", () => {
  for (const [mode, theme] of [
    ["light", "cinatra"],
    ["dark", "dark"],
  ] as const) {
    test(`neutral ${mode} theme: pixel-diff + axe clean`, async ({ page, context, baseURL }, testInfo) => {
      const baseline = `design-fixtures-neutral-${mode}.png`;
      const drawing = testInfo.config.updateSnapshots === "all" || testInfo.config.updateSnapshots === "changed";
      test.skip(
        !drawing && !existsSync(testInfo.snapshotPath(baseline)),
        `the neutral baseline ${baseline} is pending: the CI runner draws it (design-baselines-refresh)`,
      );
      await context.addCookies([{ name: THEME_PACK_COOKIE, value: "neutral", url: baseURL! }]);
      await setTheme(page, theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "neutral");
      await expect(page.locator("html")).toHaveAttribute("data-mode", mode);

      await expect(page).toHaveScreenshot(baseline, { fullPage: true });

      await expectAxeClean(page, `design-fixtures (neutral, ${mode})`);
    });
  }
});

// The Connectors page itself: the REAL ConnectorsClient of the seeded harness
// (/design-fixtures/conformance/seeded, the "populated" mount of
// connector-grid-fixture.tsx: eight seeded cards, the toolbar and the closing
// CTA). The /design-fixtures index above does not show the page. One picture
// per pack and mode, of that region only. A missing baseline skips its test by
// name, as the neutral baselines above do, until the CI runner draws it
// (design-baselines-refresh).
const CONNECTORS_PATH = "/design-fixtures/conformance/seeded";
const CONNECTORS_REGION = '[data-surface-id="connector-grid"][data-variant="populated"]';

async function openConnectors(page: import("@playwright/test").Page, theme: "cinatra" | "dark") {
  await page.goto(CONNECTORS_PATH, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    window.localStorage.setItem("theme", t);
  }, theme);
  await page.reload({ waitUntil: "load" });
  await page.evaluate(() => document.fonts?.ready ?? Promise.resolve());
  const region = page.locator(CONNECTORS_REGION);
  await expect(region.locator('[data-testid="connector-card"]').first()).toBeVisible();
  return region;
}

for (const pack of ["retro", "neutral"] as const) {
  test.describe(`the Connectors page in the ${pack} pack`, () => {
    if (pack === "retro") openInPack(test, "retro");
    for (const [mode, theme] of [
      ["light", "cinatra"],
      ["dark", "dark"],
    ] as const) {
      test(`connectors ${pack} ${mode}: pixel-diff`, async ({ page, context, baseURL }, testInfo) => {
        const baseline = pack === "retro" ? `design-fixtures-connectors-${mode}.png` : `design-fixtures-connectors-neutral-${mode}.png`;
        const drawing = testInfo.config.updateSnapshots === "all" || testInfo.config.updateSnapshots === "changed";
        test.skip(
          !drawing && !existsSync(testInfo.snapshotPath(baseline)),
          `the connectors baseline ${baseline} is pending: the CI runner draws it (design-baselines-refresh)`,
        );
        if (pack === "neutral") {
          await context.addCookies([{ name: THEME_PACK_COOKIE, value: "neutral", url: baseURL! }]);
        }
        const region = await openConnectors(page, theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", pack);
        await expect(region).toHaveScreenshot(baseline);
      });
    }
  });
}
