// sRGB <-> OKLab / OKLCH (cinatra#4731).
//
// The theme builder derives a palette in OKLCH: a step in L is a step a person
// sees as "lighter" or "darker" whatever the hue, which the sRGB channels and
// the WCAG luminance do not give. The contract's measurements stay in sRGB
// (`validation.colourSpace`), so every derived value leaves this module as an
// opaque `#rrggbb`, and the validator measures that hex like any other value.
//
// The matrices are Björn Ottosson's (2020), the ones CSS Color 4 uses for
// `oklch()`. `src/lib/color-contrast.ts` already converts oklch -> sRGB for
// parsing; this module adds the inverse and a gamut map that holds the hue:
// a chroma the sRGB gamut cannot carry at a given lightness is reduced, never
// the hue shifted, so a derived accent keeps its family.

import type { Rgba } from "@/lib/color-contrast";

export type Oklch = {
  /** Perceptual lightness, 0 (black) to 1 (white). */
  l: number;
  /** Chroma, 0 for a grey; the sRGB gamut tops out near 0.37. */
  c: number;
  /** Hue in degrees, 0 to 360. */
  h: number;
};

type Linear = { r: number; g: number; b: number };

function toLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function toEncoded(linear: number): number {
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
}

/** sRGB (0-255) -> OKLCH. The alpha is ignored: callers composite first. */
export function srgbToOklch(color: Rgba): Oklch {
  const r = toLinear(color.r);
  const g = toLinear(color.g);
  const b = toLinear(color.b);
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  const c = Math.hypot(A, B);
  let h = c < 1e-7 ? 0 : (Math.atan2(B, A) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l: L, c, h };
}

function oklchToLinear(colour: Oklch): Linear {
  const hRad = (colour.h * Math.PI) / 180;
  const a = colour.c * Math.cos(hRad);
  const b = colour.c * Math.sin(hRad);
  const l_ = colour.l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = colour.l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = colour.l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ * l_ * l_;
  const M = m_ * m_ * m_;
  const S = s_ * s_ * s_;
  return {
    r: 4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    g: -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    b: -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  };
}

const GAMUT_EPSILON = 1e-4;

/** True when the colour fits the sRGB gamut (no channel clipped). */
export function isInGamut(colour: Oklch): boolean {
  const { r, g, b } = oklchToLinear(colour);
  const ok = (v: number) => v >= -GAMUT_EPSILON && v <= 1 + GAMUT_EPSILON;
  return ok(r) && ok(g) && ok(b);
}

/**
 * The same lightness and hue with the largest chroma (not above the given one)
 * the sRGB gamut carries. A lightness outside 0..1 is clamped first.
 */
export function clampChroma(colour: Oklch): Oklch {
  const l = Math.min(1, Math.max(0, colour.l));
  const base = { l, c: Math.max(0, colour.c), h: colour.h };
  if (isInGamut(base)) return base;
  let low = 0;
  let high = base.c;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (isInGamut({ ...base, c: mid })) low = mid;
    else high = mid;
  }
  return { ...base, c: low };
}

/** OKLCH -> opaque sRGB (0-255, rounded), through the chroma gamut map. */
export function oklchToSrgb(colour: Oklch): Rgba {
  const fitted = clampChroma(colour);
  const { r, g, b } = oklchToLinear(fitted);
  const channel = (v: number) => Math.round(Math.min(1, Math.max(0, toEncoded(Math.min(1, Math.max(0, v))))) * 255);
  return { r: channel(r), g: channel(g), b: channel(b), a: 1 };
}

/** `#rrggbb` of an opaque colour (a translucent one is written as if opaque). */
export function toHex(color: Rgba): string {
  const hex = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`;
}

/** The hex the builder writes for an OKLCH colour. */
export function hexOf(colour: Oklch): string {
  return toHex(oklchToSrgb(colour));
}

/** The shortest angular distance between two hues, 0 to 180. */
export function hueDistance(a: number, b: number): number {
  const d = Math.abs(((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}
