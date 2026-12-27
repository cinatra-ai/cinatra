/**
 * The corners and heights of the filter, MEASURED in the browser (cinatra#2407):
 * the shared toggle group once overrode the corner this page asks for, while
 * the class in the source was correct. A class check would not have seen it.
 */
import { expect, test } from "@playwright/test";

// Default 2xl corner and two 1px hairlines around 30px segments.
const SPEC_TOGGLE_RADIUS_PX = "18px";
const SPEC_TOGGLE_HEIGHT_PX = 32;
const SPEC_TOGGLE_ITEM_HEIGHT_PX = 30;

test.describe("§III — toolbar filter geometry", () => {
  test("§III · the segmented filter renders the spec's 2xl radius on all four corners", async ({
    page,
  }) => {
    // Deliberately NOT `gotoFeed` — this measures static geometry, which is
    // final at first paint. The shared helper additionally waits for the
    // toolbar to HYDRATE, a wait whose budget is the whole test timeout and
    // which buys this assertion nothing.
    await page.goto("/notifications", { waitUntil: "domcontentloaded" });

    const toggle = page.locator('[data-conformance-id="notifications-filters"]');
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    // The size whose primitive rule used to clobber the consumer override.
    await expect(toggle).toHaveAttribute("data-size", "sm");

    for (const corner of [
      "border-top-left-radius",
      "border-top-right-radius",
      "border-bottom-right-radius",
      "border-bottom-left-radius",
    ]) {
      await expect(toggle).toHaveCSS(corner, SPEC_TOGGLE_RADIUS_PX);
    }
  });

  test("§III · the segmented filter renders the drawn 32px, on 30px segments", async ({
    page,
  }) => {
    await page.goto("/notifications", { waitUntil: "domcontentloaded" });

    const toggle = page.locator('[data-conformance-id="notifications-filters"]');
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    await expect(toggle).toHaveAttribute("data-size", "sm");

    expect(
      await toggle.evaluate((el) => el.getBoundingClientRect().height),
    ).toBe(SPEC_TOGGLE_HEIGHT_PX);

    const items = toggle.locator('[data-slot="toggle-group-item"]');
    const count = await items.count();
    // All · Needs action · Unread · In progress — this consumer has FOUR
    // segments where /connectors has three, so it exercises the shared rule on
    // a different item count.
    expect(count).toBe(4);
    for (let i = 0; i < count; i += 1) {
      expect(
        await items.nth(i).evaluate((el) => el.getBoundingClientRect().height),
      ).toBe(SPEC_TOGGLE_ITEM_HEIGHT_PX);
    }
  });
});
