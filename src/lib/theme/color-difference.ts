// CIEDE2000 colour difference (cinatra#4730). The status colours of a palette
// must stay apart from each other and from the accent: the contract states a
// floor of 20 on this scale, measured with each colour composited over the
// page ground. Sharma, Wu and Dalal (2005), the usual reference implementation.

import type { Rgba } from "@/lib/color-contrast";

type Lab = { L: number; a: number; b: number };

function linear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** sRGB (0-255, opaque) -> CIE L*a*b* under D65. */
export function rgbToLab(color: Rgba): Lab {
  const r = linear(color.r);
  const g = linear(color.g);
  const b = linear(color.b);
  // sRGB -> XYZ (D65), then scale to the white point.
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = (0.2126729 * r + 0.7151522 * g + 0.072175 * b) / 1.0;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

const deg = (rad: number) => (rad * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;

function hueOf(a: number, b: number): number {
  if (a === 0 && b === 0) return 0;
  const h = deg(Math.atan2(b, a));
  return h < 0 ? h + 360 : h;
}

/** CIEDE2000 between two opaque colours, kL = kC = kH = 1. */
export function deltaE2000(x: Rgba, y: Rgba): number {
  const lab1 = rgbToLab(x);
  const lab2 = rgbToLab(y);

  const c1 = Math.hypot(lab1.a, lab1.b);
  const c2 = Math.hypot(lab2.a, lab2.b);
  const cMean = (c1 + c2) / 2;
  const cMean7 = Math.pow(cMean, 7);
  const g = 0.5 * (1 - Math.sqrt(cMean7 / (cMean7 + Math.pow(25, 7))));

  const a1p = lab1.a * (1 + g);
  const a2p = lab2.a * (1 + g);
  const c1p = Math.hypot(a1p, lab1.b);
  const c2p = Math.hypot(a2p, lab2.b);
  const h1p = hueOf(a1p, lab1.b);
  const h2p = hueOf(a2p, lab2.b);

  const dLp = lab2.L - lab1.L;
  const dCp = c2p - c1p;

  let dhp: number;
  if (c1p * c2p === 0) dhp = 0;
  else if (Math.abs(h2p - h1p) <= 180) dhp = h2p - h1p;
  else dhp = h2p - h1p > 180 ? h2p - h1p - 360 : h2p - h1p + 360;
  const dHp = 2 * Math.sqrt(c1p * c2p) * Math.sin(rad(dhp) / 2);

  const lMeanP = (lab1.L + lab2.L) / 2;
  const cMeanP = (c1p + c2p) / 2;

  let hMeanP: number;
  if (c1p * c2p === 0) hMeanP = h1p + h2p;
  else if (Math.abs(h1p - h2p) <= 180) hMeanP = (h1p + h2p) / 2;
  else hMeanP = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;

  const t =
    1 -
    0.17 * Math.cos(rad(hMeanP - 30)) +
    0.24 * Math.cos(rad(2 * hMeanP)) +
    0.32 * Math.cos(rad(3 * hMeanP + 6)) -
    0.2 * Math.cos(rad(4 * hMeanP - 63));

  const dTheta = 30 * Math.exp(-Math.pow((hMeanP - 275) / 25, 2));
  const cMeanP7 = Math.pow(cMeanP, 7);
  const rc = 2 * Math.sqrt(cMeanP7 / (cMeanP7 + Math.pow(25, 7)));
  const lTerm = Math.pow(lMeanP - 50, 2);
  const sl = 1 + (0.015 * lTerm) / Math.sqrt(20 + lTerm);
  const sc = 1 + 0.045 * cMeanP;
  const sh = 1 + 0.015 * cMeanP * t;
  const rt = -Math.sin(rad(2 * dTheta)) * rc;

  const l = dLp / sl;
  const c = dCp / sc;
  const h = dHp / sh;
  return Math.sqrt(l * l + c * c + h * h + rt * c * h);
}
