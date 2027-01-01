/**
 * The corners and heights of the filter, MEASURED in the browser (cinatra#2407):
 * the shared toggle group once overrode the corner this page asks for, while
 * the class in the source was correct. A class check would not have seen it.
 */
import { expect, test } from "@playwright/test";

// Stock pills: the 2xl corner on each, 32px high, 4px apart, no border on the group and a transparent one on a pill.
const SPEC_PILL_RADIUS_PX = "18px";
const SPEC_PILL_HEIGHT_PX = 32;
const SPEC_PILL_GAP_PX = 4;

test.describe("§III — toolbar filter geometry", () => {
  test("§III · the filter renders four separate pills as drawn", async ({ page }) => {
    // Deliberately NOT `gotoFeed`: this measures static geometry, which is
    // final at first paint, so it does not wait for the toolbar to hydrate.
    await page.goto("/notifications", { waitUntil: "domcontentloaded" });

    const group = page.locator('[data-conformance-id="notifications-filters"]');
    await expect(group).toBeVisible({ timeout: 30_000 });

    const pills = group.locator('[data-slot="toggle-group-item"]');
    // All, Needs action, Unread, In progress.
    await expect(pills).toHaveCount(4);
    const sides = ["top", "right", "bottom", "left"];
    for (const side of sides) await expect(group).toHaveCSS(`border-${side}-width`, "0px");
    for (const pill of await pills.all()) {
      for (const side of sides) {
        await expect(pill).toHaveCSS(`border-${side}-width`, "1px");
        await expect(pill).toHaveCSS(`border-${side}-color`, "rgba(0, 0, 0, 0)");
      }
    }
    const boxes = await pills.evaluateAll((els) =>
      els.map((el) => {
        const { left, right, height } = el.getBoundingClientRect();
        return { left, right, height };
      }),
    );
    for (const [i, box] of boxes.entries()) {
      expect(box.height).toBe(SPEC_PILL_HEIGHT_PX);
      if (i > 0) expect(box.left - boxes[i - 1]!.right).toBeCloseTo(SPEC_PILL_GAP_PX, 1);
      for (const corner of [
        "border-top-left-radius",
        "border-top-right-radius",
        "border-bottom-right-radius",
        "border-bottom-left-radius",
      ]) {
        await expect(pills.nth(i)).toHaveCSS(corner, SPEC_PILL_RADIUS_PX);
      }
    }
  });
});
