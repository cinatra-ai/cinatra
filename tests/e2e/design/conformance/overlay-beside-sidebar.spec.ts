/**
 * The dim ground of a dialog covers the content part only (cinatra#7866).
 *
 * The ground of a dialog, an alert dialog and a side panel starts below the
 * app header and beside the left sidebar, with the sidebar open and folded to
 * icons, and it follows the sidebar while the dialog is open. On a phone no
 * sidebar is drawn, so the ground has the full width below the header.
 *
 * Measured under the real app shell on /design-fixtures/overlay-header-band,
 * in both packs and both modes. One rule of src/app/globals.css places it.
 */
import { expect, test, type Page } from "@playwright/test";

import { waitForHydration } from "../../config/hydration";
import { openInPack } from "../pack-state";

const FIXTURE = "/design-fixtures/overlay-header-band";
const KINDS = ["dialog", "alert-dialog", "sheet"] as const;

async function openFixture(page: Page, mode: "light" | "dark") {
  await page.goto(FIXTURE);
  await page.evaluate((m) => document.documentElement.setAttribute("data-mode", m), mode);
  await waitForHydration(page, { selectors: ['[data-testid="fixture-dialog-trigger"]'] });
}

/** The edges of the ground, the header and the sidebar, read in one frame. */
function edges(page: Page, kind: (typeof KINDS)[number]) {
  return page.evaluate((slot) => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const ground = box(`[data-slot="${slot}-overlay"]`);
    const sidebar = box('[data-slot="sidebar-container"]');
    return {
      left: Math.round(ground?.left ?? -1),
      top: Math.round(ground?.top ?? -1),
      toRight: Math.round(document.documentElement.clientWidth - (ground?.right ?? -1)),
      toFloor: Math.round(window.innerHeight - (ground?.bottom ?? -1)),
      headerBottom: Math.round(box('[data-testid="app-shell-topbar"]')?.bottom ?? -1),
      sidebarRight: Math.round(sidebar?.right ?? 0),
      sidebarWidth: Math.round(sidebar?.width ?? 0),
    };
  }, kind);
}

async function expectBesideSidebar(page: Page, kind: (typeof KINDS)[number], sidebar: "open" | "folded") {
  // The sidebar and the ground move in a short transition. Wait for its end and
  // for two frames after it, then read once: an edge that stays behind fails.
  await expect(page.locator('[data-slot="sidebar"][data-state]')).toHaveAttribute(
    "data-state",
    sidebar === "open" ? "expanded" : "collapsed",
  );
  await page.evaluate(async (slot) => {
    const twoFrames = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const moving = [`[data-slot="${slot}-overlay"]`, '[data-slot="sidebar-container"]'];
    await twoFrames();
    await Promise.allSettled(
      moving.flatMap((one) => document.querySelector(one)?.getAnimations() ?? []).map((animation) => animation.finished),
    );
    await twoFrames();
  }, kind);
  const read = await edges(page, kind);
  expect(read, `${kind}, sidebar ${sidebar}`).toMatchObject({
    left: read.sidebarRight,
    top: read.headerBottom,
    toRight: 0,
    toFloor: 0,
  });
  expect(read.sidebarWidth > 100, `${kind}, sidebar ${sidebar}: its width`).toBe(sidebar === "open");
}

for (const pack of ["neutral", "retro"] as const) {
  test.describe(`the dim ground of a dialog, ${pack} pack`, () => {
    openInPack(test, pack);

    for (const mode of ["light", "dark"] as const) {
      for (const kind of KINDS) {
        test(`${kind}, ${mode}: starts below the header and beside the sidebar, open and folded`, async ({ page }) => {
          await openFixture(page, mode);
          await page.getByTestId(`fixture-${kind}-trigger`).click();
          await expect(page.locator(`[data-slot="${kind}-overlay"]`)).toBeVisible();
          await expectBesideSidebar(page, kind, "open");
          // The shortcut of the sidebar works while the dialog is open.
          await page.keyboard.press("Control+b");
          await expectBesideSidebar(page, kind, "folded");
          await page.keyboard.press("Control+b");
          await expectBesideSidebar(page, kind, "open");
        });
      }

      test(`${mode}, below the impersonation banner: starts below the moved header, also on a scrolled page`, async ({ page }) => {
        await openFixture(page, mode);
        // The banner moves the header and the sidebar with this variable.
        await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "24px"));
        for (const kind of KINDS) {
          await page.getByTestId(`fixture-${kind}-trigger`).click();
          await expect(page.locator(`[data-slot="${kind}-overlay"]`)).toBeVisible();
          for (const scrolled of [0, 200]) {
            const at = await page.evaluate((y) => (window.scrollTo(0, y), window.scrollY), scrolled);
            expect(at, `${kind}: the page stands where it was scrolled to`).toBe(scrolled);
            await expectBesideSidebar(page, kind, "open");
            expect((await edges(page, kind)).top, `${kind}, scrolled by ${scrolled}`).toBe(88);
          }
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.keyboard.press("Escape");
          await expect(page.locator(`[data-slot="${kind}-overlay"]`)).toHaveCount(0);
        }
      });

      test(`${mode}, at phone width: has the full width below the header`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openFixture(page, mode);
        for (const kind of KINDS) {
          await page.getByTestId(`fixture-${kind}-trigger`).click();
          await expect(page.locator(`[data-slot="${kind}-overlay"]`)).toBeVisible();
          const read = await edges(page, kind);
          expect(read, kind).toMatchObject({ left: 0, top: read.headerBottom, toRight: 0, toFloor: 0, sidebarWidth: 0 });
          await page.keyboard.press("Escape");
          await expect(page.locator(`[data-slot="${kind}-overlay"]`)).toHaveCount(0);
        }
        // The ground of the phone's own sidebar panel stays where it was, also
        // below the impersonation banner.
        await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "24px"));
        await page.keyboard.press("Control+b");
        await expect(page.locator('[data-mobile="true"]')).toBeVisible();
        expect((await edges(page, "sheet")).top, "the sidebar panel").toBe(64);
      });
    }
  });
}
