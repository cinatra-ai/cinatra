/**
 * sRGB <-> OKLCH for the theme builder (cinatra#4731).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/oklch.test.ts
 */
import { describe, expect, it } from "vitest";

import { oklchToRgb, parseCssColor } from "@/lib/color-contrast";
import { clampChroma, hexOf, hueDistance, isInGamut, oklchToSrgb, srgbToOklch, toHex } from "../oklch";

const rgb = (hex: string) => parseCssColor(hex)!;

describe("srgbToOklch", () => {
  it("reads the reference values of the OKLab paper for the primaries and white", () => {
    // Ottosson (2020), table of sRGB primaries in OKLab, to three decimals.
    const red = srgbToOklch(rgb("#ff0000"));
    expect(red.l).toBeCloseTo(0.628, 3);
    expect(red.c).toBeCloseTo(0.258, 3);
    expect(red.h).toBeCloseTo(29.23, 1);
    const green = srgbToOklch(rgb("#00ff00"));
    expect(green.l).toBeCloseTo(0.866, 3);
    expect(green.h).toBeCloseTo(142.5, 1);
    const blue = srgbToOklch(rgb("#0000ff"));
    expect(blue.l).toBeCloseTo(0.452, 3);
    expect(blue.h).toBeCloseTo(264.05, 1);
    const white = srgbToOklch(rgb("#ffffff"));
    expect(white.l).toBeCloseTo(1, 4);
    expect(white.c).toBeLessThan(1e-4);
    const black = srgbToOklch(rgb("#000000"));
    expect(black.l).toBeCloseTo(0, 6);
  });

  it("agrees with the oklch() parser of color-contrast.ts on the way back", () => {
    for (const hex of ["#2559c9", "#f59e0b", "#8a8f99", "#15213a", "#f1f1ed", "#3f6e6b", "#a6384f"]) {
      const lch = srgbToOklch(rgb(hex));
      const theirs = oklchToRgb(lch.l, lch.c, lch.h);
      const mine = oklchToSrgb(lch);
      expect(Math.abs(theirs.r - mine.r)).toBeLessThanOrEqual(1);
      expect(Math.abs(theirs.g - mine.g)).toBeLessThanOrEqual(1);
      expect(Math.abs(theirs.b - mine.b)).toBeLessThanOrEqual(1);
      expect(toHex(mine)).toBe(hex);
    }
  });
});

describe("gamut", () => {
  it("knows a colour the sRGB gamut cannot carry", () => {
    expect(isInGamut({ l: 0.5, c: 0.1, h: 260 })).toBe(true);
    expect(isInGamut({ l: 0.9, c: 0.3, h: 260 })).toBe(false);
  });

  it("maps into the gamut by reducing chroma and holding lightness and hue", () => {
    const wanted = { l: 0.9, c: 0.3, h: 260 };
    const fitted = clampChroma(wanted);
    expect(fitted.l).toBe(0.9);
    expect(fitted.h).toBe(260);
    expect(fitted.c).toBeLessThan(0.3);
    expect(isInGamut(fitted)).toBe(true);
    expect(isInGamut({ ...fitted, c: fitted.c + 0.002 })).toBe(false);
    const back = srgbToOklch(oklchToSrgb(wanted));
    expect(back.l).toBeCloseTo(0.9, 2);
    expect(hueDistance(back.h, 260)).toBeLessThan(2);
  });

  it("clamps a lightness outside 0..1 and never throws", () => {
    expect(hexOf({ l: 1.4, c: 0.2, h: 100 })).toBe("#ffffff");
    expect(hexOf({ l: -0.2, c: 0.2, h: 100 })).toBe("#000000");
  });
});

describe("hueDistance", () => {
  it("is the shorter way round the circle", () => {
    expect(hueDistance(10, 350)).toBe(20);
    expect(hueDistance(350, 10)).toBe(20);
    expect(hueDistance(90, 270)).toBe(180);
    expect(hueDistance(45, 45)).toBe(0);
  });
});
