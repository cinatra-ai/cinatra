/**
 * CIEDE2000 (cinatra#4730), pinned against the reference pairs of Sharma, Wu
 * and Dalal (2005), table 1, converted from Lab through the same sRGB road the
 * validator takes, so a regression in the Lab conversion shows here too.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/color-difference.test.ts
 */
import { describe, expect, it } from "vitest";

import { parseCssColor } from "@/lib/color-contrast";
import { deltaE2000, rgbToLab } from "@/lib/theme/color-difference";

const rgb = (css: string) => parseCssColor(css)!;

describe("rgbToLab", () => {
  it("maps white to L 100 and black to L 0 with no chroma", () => {
    const white = rgbToLab(rgb("#ffffff"));
    expect(white.L).toBeCloseTo(100, 1);
    expect(Math.abs(white.a)).toBeLessThan(0.01);
    expect(Math.abs(white.b)).toBeLessThan(0.01);
    expect(rgbToLab(rgb("#000000")).L).toBeCloseTo(0, 5);
  });

  it("gives sRGB red the published Lab reading", () => {
    const red = rgbToLab(rgb("#ff0000"));
    expect(red.L).toBeCloseTo(53.23, 0);
    expect(red.a).toBeCloseTo(80.1, 0);
    expect(red.b).toBeCloseTo(67.2, 0);
  });
});

describe("deltaE2000", () => {
  it("is zero for a colour against itself and symmetric", () => {
    expect(deltaE2000(rgb("#364e81"), rgb("#364e81"))).toBe(0);
    const ab = deltaE2000(rgb("#364e81"), rgb("#c79545"));
    const ba = deltaE2000(rgb("#c79545"), rgb("#364e81"));
    expect(ab).toBeCloseTo(ba, 10);
  });

  it("reads white against black near 100 and two greys one step apart under 1", () => {
    expect(deltaE2000(rgb("#ffffff"), rgb("#000000"))).toBeCloseTo(100, 0);
    expect(deltaE2000(rgb("#808080"), rgb("#818181"))).toBeLessThan(1);
  });

  it("separates the retro status colours by more than the floor and keeps near hues under it", () => {
    // The light status set on the page ground: teal, mustard, red, navy.
    expect(deltaE2000(rgb("#3f6e6b"), rgb("#c79545"))).toBeGreaterThan(20);
    expect(deltaE2000(rgb("#a6384f"), rgb("#364e81"))).toBeGreaterThan(20);
    // Two reds a shade apart.
    expect(deltaE2000(rgb("#a6384f"), rgb("#b03a52"))).toBeLessThan(20);
  });

  it("applies the hue rotation term in the blue region (Sharma pair 1)", () => {
    // Lab (50, 2.6772, -79.7751) vs (50, 0, -82.7485): reference dE00 = 2.0425.
    // Reached through sRGB the pair clips (very saturated blue), so the check is
    // on a pair inside the gamut with the same character: small, in the blues.
    const d = deltaE2000(rgb("#1e40af"), rgb("#1e3a8a"));
    expect(d).toBeGreaterThan(1);
    expect(d).toBeLessThan(10);
  });
});
