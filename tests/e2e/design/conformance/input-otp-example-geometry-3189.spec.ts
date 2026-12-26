/**
 * #3189 approved example: six slots width40/height44, and a short dash.
 * The dash is the line of the minus icon of the stock file (cinatra#5902): in
 * its 16px box the drawn line is 10.67px long and 1.33px thick.
 * Narrow computed/box controls on the existing unmodified leg2 fixture.
 * Authoring does not claim execution, pictures or an independent UI grade.
 */
import { expect, test } from "@playwright/test";
import { openInPack } from "../pack-state";

// Graded in the retro pack before the suite switched to the default pack; it
// keeps that pack until it has a reading in the default pack (cinatra#5614).
openInPack(test, "retro");

const PALETTES = [
  { name: "light", theme: "cinatra" },
  { name: "dark", theme: "dark" },
] as const;

for (const palette of PALETTES) {
  test(`Input OTP example geometry — ${palette.name}`, async ({ page }) => {
    await page.addInitScript((theme) => {
      window.localStorage.setItem("theme", theme);
    }, palette.theme);
    await page.goto("/design-fixtures/conformance", { waitUntil: "domcontentloaded" });
    await expect.poll(() => page.evaluate((theme) =>
      document.documentElement.getAttribute("data-mode") === (theme === "dark" ? "dark" : "light"),
    palette.theme)).toBe(true);
    await page.evaluate(async () => { await document.fonts.ready; });

    const fixture = page.locator('[data-wave-seam="input-otp"]');
    await expect(fixture).toHaveCount(1);
    const groups = fixture.locator('[data-slot="input-otp-group"]');
    await expect(groups).toHaveCount(2);
    const slots = fixture.locator('[data-slot="input-otp-slot"]');
    await expect(slots).toHaveCount(6);
    for (const slot of await slots.all()) {
      await expect(slot).toBeVisible();
      const geometry = await slot.evaluate((element) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return { width: style.width, height: style.height,
          boxWidth: box.width, boxHeight: box.height };
      });
      expect(geometry).toEqual({ width: "40px", height: "44px", boxWidth: 40, boxHeight: 44 });
    }
    const separator = fixture.getByRole("separator");
    await expect(separator).toHaveCount(1);
    // The reading is the drawn line: its length with the round ends, and the
    // width of its stroke. The line is 14 of 24 units long; the stroke is 2 units.
    const icon = separator.locator("svg");
    await expect(icon).toHaveCount(1);
    await expect(icon).toBeVisible();
    const geometry = await icon.evaluate((svg: SVGSVGElement) => {
      const box = svg.getBoundingClientRect();
      const lines = svg.querySelectorAll<SVGGeometryElement>("path, line");
      const line = lines[0];
      const scale = box.width / svg.viewBox.baseVal.width;
      const length = line.getBBox();
      const stroke = parseFloat(getComputedStyle(line).strokeWidth);
      return { lines: lines.length, boxWidth: box.width, boxHeight: box.height,
        drawnWidth: (length.width + stroke) * scale, drawnHeight: (length.height + stroke) * scale };
    });
    expect(geometry.lines).toBe(1);
    expect({ boxWidth: geometry.boxWidth, boxHeight: geometry.boxHeight }).toEqual({ boxWidth: 16, boxHeight: 16 });
    expect(geometry.drawnWidth).toBeCloseTo(10.67, 1);
    expect(geometry.drawnHeight).toBeCloseTo(1.33, 1);
  });
}
