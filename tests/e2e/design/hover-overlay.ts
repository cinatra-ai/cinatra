/**
 * Hover a control until the overlay it opens is there.
 *
 * A design page can be read before React has attached its handlers. A pointer
 * that arrives in that time is not replayed afterwards, and a pointer that then
 * rests on the control sends nothing more, so a single hover can leave the
 * overlay closed for good. Each look moves the pointer away and hovers again,
 * within one time limit: an overlay that never opens still fails.
 */
import { expect, type Locator, type Page } from "@playwright/test";

export async function hoverUntilShown(page: Page, trigger: Locator, surface: Locator): Promise<void> {
  await expect(async () => {
    await page.mouse.move(0, 0);
    await trigger.hover({ timeout: 2_000 });
    await expect(surface).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}
