/**
 * Driver for the extensions drawing's coloured-panel hover of an agent card
 * (surface: agent-card-accent-hover). The harness mounts ONE shipped
 * AgentAllCard with a scoped listing row
 * (src/app/design-fixtures/conformance/agent-card-accent-hover-fixture.tsx).
 * The driver checks the interactive panel, hover layer, in-place detail modal
 * and kind label. It measures the wide action column, both links and the Run glyph.
 */
import { expect } from "@playwright/test";
import { waitForHydration } from "../../config/hydration";
import type { SurfaceDriver } from "./contract";

const ROOT = '[data-surface-id="agent-card-accent-hover"]';
const BANNER = '[data-slot="extension-card-banner"][data-accent-detail]';
const SETTINGS = '[data-slot="agent-card-settings"]';
const PLAY = "svg.lucide-play";
const HOVER = '[data-slot="extension-card-accent-hover"]';
const MODAL = '[data-slot="dialog-content"]';
const HERO = '[data-slot="marketplace-modal-hero"]';

export const AGENT_CARD_ACCENT_HOVER_DRIVER: SurfaceDriver = {
  path: "/design-fixtures/conformance",
  root: (page) => page.locator(ROOT),
  present: async (_page, root) => {
    await expect(root).toBeVisible();
    const banner = root.locator(BANNER);
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
    await expect(banner).toHaveCSS("cursor", "pointer");
    await expect(banner).toHaveAttribute("aria-haspopup", "dialog");
    await expect(banner.locator(HOVER)).toHaveCount(1);

    const settings = root.locator(SETTINGS);
    const row = settings.locator("..");
    const details = row.locator(":scope > a").filter({ hasText: /^More details$/ });
    const column = row.locator("..");
    await expect(settings).toHaveText("Settings");
    await expect(column).toHaveCSS("padding-left", "16px");
    await expect(column).toHaveCSS("padding-right", "16px");
    for (const link of [settings, details]) {
      await expect(link).toBeVisible();
      await expect(link).toHaveCSS("padding-left", "4px");
      await expect(link).toHaveCSS("padding-right", "4px");
    }

    const play = column.getByRole("link", { name: "Run", exact: true }).locator(PLAY);
    await expect(play).toBeVisible();

    // Content above the card can shift between browser calls. Measure all five
    // elements synchronously after the fonts load so they share one layout.
    const { panel, actions, links, glyph } = await root.evaluate(
      async (surface, selectors) => {
        await document.fonts.ready;
        const settings = surface.querySelector(selectors.settings)!;
        const row = settings.parentElement!;
        const column = row.parentElement!;
        const details = Array.from(row.querySelectorAll(":scope > a")).find(
          (link) => link.textContent?.trim() === "More details",
        )!;
        const rect = (element: Element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        return {
          panel: rect(surface.querySelector(selectors.banner)!),
          actions: rect(column),
          links: [rect(settings), rect(details)],
          glyph: rect(column.querySelector(selectors.play)!),
        };
      },
      { banner: BANNER, settings: SETTINGS, play: PLAY },
    );
    expect(actions.width).toBe(208);
    expect(actions.x).toBeGreaterThanOrEqual(panel.x + panel.width);
    expect(actions.y).toBe(panel.y);

    for (const box of links) {
      expect(box.x).toBeGreaterThanOrEqual(actions.x + 16 - 0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(actions.x + actions.width - 16 + 0.5);
      expect(box.y).toBeGreaterThanOrEqual(actions.y - 0.5);
      expect(box.y + box.height).toBeLessThanOrEqual(actions.y + actions.height + 0.5);
    }

    expect(glyph).toMatchObject({ width: 13, height: 13 });
  },
  fields: {},
  actions: {
    "open-details": {
      outcome: "detail-modal-open",
      run: async (page, root) => {
        const banner = root.locator(BANNER);
        const modal = page.locator(MODAL);
        // A pre-hydration click follows the fallback href and leaves a hash even after a retry.
        await waitForHydration(page, { selectors: [`${ROOT} ${BANNER}`] });
        await expect(async () => {
          await banner.click();
          await expect(modal).toBeVisible({ timeout: 2_000 });
        }).toPass({ timeout: 30_000 });
        await expect(modal.locator(HERO)).toBeVisible();
        // Opened IN PLACE: the press did not follow the panel's fallback href.
        expect(new URL(page.url()).hash).toBe("");
        await page.keyboard.press("Escape");
        await expect(modal).toHaveCount(0);
      },
    },
  },
  states: {
    "kind:agent": async (_page, root) => {
      await expect(root.locator('[data-slot="installed-extension-kind-label"]')).toHaveText("Agent");
    },
  },
};
