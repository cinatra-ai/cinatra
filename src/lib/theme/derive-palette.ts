// THE THEME BUILDER'S DERIVATION (cinatra#4731, epic #4725).
//
// From a few brand inputs the builder derives an operator diff over a pack, for
// both modes, that the validator (validate-overrides.ts) accepts with zero
// refusals by construction. Pure and deterministic: the same inputs give the
// same diff, on the server and in a test, with no browser.
//
// COLOUR SPACES, fixed here because the contract leaves the builder's space open:
//
//   - Derivation happens in OKLCH (oklch.ts). A derived colour keeps the hue of
//     its source and moves in lightness only; a chroma the sRGB gamut cannot
//     carry is reduced, never the hue shifted. So a brand accent keeps its
//     family, and so does every status colour.
//   - Measurement happens in sRGB, as the contract's validation group states:
//     every derived value is written as an opaque `#rrggbb`, and the same
//     validator the save road runs measures WCAG 2.2 contrast on the relative
//     luminance of that hex and CIEDE2000 (color-difference.ts) between the
//     status colours composited over the page ground.
//
// RULES the derivation holds, in this order:
//
//   1. Accent, light: the input as given. White is its text. When white does
//      not reach 4.5:1 on it, or the accent does not reach 3:1 on the grounds a
//      focus ring sits on, the accent is darkened on its hue until both hold.
//      That darker colour is "the nearest passing accent" and is reported.
//   2. Accent, dark: the input lifted to lightness DARK_ACCENT_LIGHTNESS on its
//      hue (a lighter tint, as the pack itself lifts its accent in dark), with
//      the pack's dark primary ink as its text; lifted further only when the
//      text or the focus ring floor asks for it.
//   3. The second accent, when given, takes the sidebar's selection the same
//      way, against the sidebar ground. Without one, the sidebar follows the
//      accent.
//   4. The neutral tint, when given, re-hues the pack's greys: every ground and
//      ink keeps the pack's lightness and takes the tint's hue at a small
//      chroma. Inks are then moved in lightness until every text pair of the
//      contract holds again. Without a tint the greys are not in the diff.
//   5. Status colours keep the pack's hue. One that comes closer than 20 on the
//      CIEDE2000 scale to the new accent moves in lightness on its hue until it
//      is 20 apart from the accent and from the other status colours, with a
//      text ink that reaches 4.5:1. Otherwise they are not in the diff.
//   6. A radius step writes the five radius tokens for both modes.
//   7. A derived value equal to what the pack already resolves to is not written,
//      so the diff holds only what changed and a pack update flows through.
//
// The result carries every adjustment (what moved, from, to, why) so the screen
// can say it at the field, and the validator's measurements and refusals (the
// refusals are empty by construction; a test over a grid of inputs pins that).

import { compositeOver, contrastRatio, parseCssColor, type Rgba } from "@/lib/color-contrast";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import { deltaE2000 } from "./color-difference";
import { clampChroma, oklchToSrgb, srgbToOklch, toHex, type Oklch } from "./oklch";
import { MODES_FOR_VALIDATION, type OperatorThemeSet, type ThemePack } from "./operator-theme";
import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { packValues, resolveTokenValue } from "./theme-pack-values";
import {
  FOCUS_RING_CONTRAST_FLOOR,
  NON_TEXT_CONTRAST_FLOOR,
  STATUS_SEPARATION_FLOOR,
  TEXT_CONTRAST_FLOOR,
  validateOperatorTheme,
  type Measurement,
  type Refusal,
} from "./validate-overrides";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export type RadiusStep = 0 | 1 | 2 | 3 | 4;
export const RADIUS_STEPS: readonly RadiusStep[] = [0, 1, 2, 3, 4];

export type BrandInputs = {
  /** The brand colour: buttons, links, the focus ring, the sidebar's selection. Opaque. */
  accent: string;
  /** A second brand colour for the sidebar's selection, when it differs from the accent. */
  secondaryAccent?: string;
  /** A colour whose hue tints the greys (grounds and inks). */
  neutralTint?: string;
  /** How round the corners are, 0 (square) to 4 (round); 2 is the pack's own. */
  radiusStep?: RadiusStep;
};

export type BrandField = keyof BrandInputs;

export type InputProblem = { field: BrandField; message: string };

export type ParsedBrandInputs = { ok: true; inputs: BrandInputs } | { ok: false; problems: InputProblem[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readColourField(raw: unknown, field: BrandField, required: boolean, problems: InputProblem[]): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    if (required) problems.push({ field, message: "a colour is required" });
    return undefined;
  }
  if (typeof raw !== "string") {
    problems.push({ field, message: "the colour must be a string" });
    return undefined;
  }
  const parsed = parseCssColor(raw.trim());
  if (!parsed) {
    problems.push({ field, message: "not a colour in hex, rgb(a) or oklch notation" });
    return undefined;
  }
  if (parsed.a < 1) {
    problems.push({ field, message: "the colour must be opaque" });
    return undefined;
  }
  return toHex(parsed);
}

/** Read and normalise the builder's inputs: every colour comes back as `#rrggbb`. */
export function parseBrandInputs(raw: unknown): ParsedBrandInputs {
  if (!isRecord(raw)) {
    return { ok: false, problems: [{ field: "accent", message: "the brand inputs must be an object" }] };
  }
  const problems: InputProblem[] = [];
  const accent = readColourField(raw.accent, "accent", true, problems);
  const secondaryAccent = readColourField(raw.secondaryAccent, "secondaryAccent", false, problems);
  const neutralTint = readColourField(raw.neutralTint, "neutralTint", false, problems);
  let radiusStep: RadiusStep | undefined;
  const rawStep = raw.radiusStep;
  if (rawStep !== undefined && rawStep !== null && rawStep !== "") {
    const n = typeof rawStep === "string" ? Number(rawStep) : rawStep;
    if (typeof n === "number" && (RADIUS_STEPS as readonly number[]).includes(n)) radiusStep = n as RadiusStep;
    else problems.push({ field: "radiusStep", message: "the radius step is 0 to 4" });
  }
  if (problems.length > 0 || accent === undefined) return { ok: false, problems };
  const inputs: BrandInputs = { accent };
  if (secondaryAccent) inputs.secondaryAccent = secondaryAccent;
  if (neutralTint) inputs.neutralTint = neutralTint;
  if (radiusStep !== undefined) inputs.radiusStep = radiusStep;
  return { ok: true, inputs };
}

// ---------------------------------------------------------------------------
// The tokens each input drives
// ---------------------------------------------------------------------------

/** Driven by the accent, both modes. `--accent`, the hover ground, is not written: it reads `--accent-soft`. */
export const ACCENT_TOKENS: readonly string[] = [
  "--accent",
  "--primary",
  "--primary-foreground",
  "--ring",
  "--accent-soft",
  "--sidebar-accent",
  "--chart-1",
];

/** The sidebar's selection: from the second accent when given, else from the accent. */
export const SIDEBAR_SELECTION_TOKENS: readonly string[] = [
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-ring",
  "--chart-2",
];

/** Grounds the neutral tint re-hues (only those the pack states as a literal in a mode). */
export const NEUTRAL_GROUND_TOKENS: readonly string[] = [
  "--background",
  "--surface",
  "--surface-strong",
  "--surface-muted",
  "--toolbar",
  "--toolbar-l2",
  "--toolbar-l3",
  "--sidebar",
  "--stripe-light",
  "--stripe-mid",
];

/** Inks the neutral tint re-hues, each fitted to its text or boundary pairs afterwards. */
export const NEUTRAL_INK_TOKENS: readonly string[] = ["--foreground", "--muted-foreground", "--line-strong"];

/** The status colours and their hue families (OKLCH degrees). Both packs keep
 *  their status colours inside these families (cinatra#4728). */
export const STATUS_FAMILIES: Readonly<Record<string, { name: string; hue: readonly [number, number] }>> = {
  "--success": { name: "success", hue: [120, 200] },
  "--warning": { name: "warning", hue: [50, 100] },
  "--destructive": { name: "destructive", hue: [340, 40] },
  "--info": { name: "info", hue: [220, 280] },
};

/** The status colours the derivation may move, in the order they are visited. */
const MOVABLE_STATUS_TOKENS: readonly string[] = ["--success", "--warning", "--destructive"];

export const RADIUS_TOKENS: readonly string[] = ["--radius", "--r-control", "--r-chip", "--r-panel", "--r-card"];

export const RADIUS_STEP_VALUES: Readonly<Record<RadiusStep, Readonly<Record<string, string>>>> = {
  0: { "--radius": "0", "--r-control": "0", "--r-chip": "0", "--r-panel": "0", "--r-card": "0" },
  1: { "--radius": "0.25rem", "--r-control": "0.25rem", "--r-chip": "0.25rem", "--r-panel": "0.375rem", "--r-card": "0.5rem" },
  2: { "--radius": "0.5rem", "--r-control": "0.625rem", "--r-chip": "0.5rem", "--r-panel": "0.875rem", "--r-card": "1rem" },
  3: { "--radius": "0.75rem", "--r-control": "0.875rem", "--r-chip": "0.75rem", "--r-panel": "1.125rem", "--r-card": "1.375rem" },
  4: { "--radius": "1rem", "--r-control": "1.25rem", "--r-chip": "1rem", "--r-panel": "1.5rem", "--r-card": "2rem" },
};

export const RADIUS_STEP_LABELS: Readonly<Record<RadiusStep, string>> = {
  0: "Square",
  1: "Slight",
  2: "The pack's own",
  3: "Rounder",
  4: "Round",
};

/** The lightness the accent is lifted to in dark (the drawing's cobalt example sits here). */
export const DARK_ACCENT_LIGHTNESS = 0.72;

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const PAGE_GROUND = "--background";
/** The grounds a focus ring and a filled control sit on (the validator's focus and non-text pairs). */
const RING_GROUNDS: readonly string[] = ["--background", "--surface", "--sidebar"];
const FOREGROUND_GROUNDS: readonly string[] = ["--background", "--surface", "--surface-strong", "--surface-muted", "--toolbar", "--sidebar"];
const MUTED_GROUNDS: readonly string[] = ["--background", "--surface", "--surface-strong", "--sidebar"];
const BOUNDARY_GROUNDS: readonly string[] = ["--background", "--surface", "--surface-strong"];

const ACCENT_SOFT_LIGHTNESS: Record<Mode, number> = { light: 0.93, dark: 0.28 };
const ACCENT_SOFT_CHROMA_CAP: Record<Mode, number> = { light: 0.04, dark: 0.06 };
const SIDEBAR_ACCENT_ALPHA: Record<Mode, number> = { light: 0.08, dark: 0.16 };
const GROUND_CHROMA_CAP: Record<Mode, number> = { light: 0.012, dark: 0.035 };
const INK_CHROMA_CAP: Record<Mode, number> = { light: 0.05, dark: 0.02 };

const LIGHTNESS_STEP = 0.005;
const STATUS_LIGHTNESS_STEP = 0.01;
const STATUS_SEARCH_RANGE = 0.6;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type Adjustment = {
  /** The input the moved token belongs to. */
  field: BrandField;
  token: string;
  mode: Mode;
  /** The colour wanted before the floors, as hex. */
  from: string;
  /** The colour written, as hex. */
  to: string;
  /** Plain words: the pair, the measured value, the floor, what moved. */
  reason: string;
};

export type DerivedPalette = {
  inputs: BrandInputs;
  set: OperatorThemeSet;
  adjustments: Adjustment[];
  measurements: Measurement[];
  /** Empty by construction; returned, never swallowed, so the screen can show a gap. */
  refusals: Refusal[];
};

// ---------------------------------------------------------------------------
// One mode
// ---------------------------------------------------------------------------

type ModeContext = {
  mode: Mode;
  /** The pack the diff is derived over (cinatra#4728: neutral or retro). */
  pack: ThemePack;
  /** The pack's values with the diff so far on top. */
  values: Record<string, string>;
  /** The diff this derivation writes for the mode. */
  diff: Record<string, string>;
  adjustments: Adjustment[];
};

function literalColour(values: Readonly<Record<string, string>>, token: string): Rgba | null {
  const literal = resolveTokenValue(values, token);
  return literal ? parseCssColor(literal) : null;
}

/** The colour as painted: a translucent value over the page ground, the page ground over white. */
function painted(ctx: ModeContext, token: string): Rgba | null {
  const own = literalColour(ctx.values, token);
  if (!own) return null;
  if (own.a >= 1) return own;
  if (token === PAGE_GROUND) return compositeOver(own, WHITE);
  const page = painted(ctx, PAGE_GROUND);
  return page ? compositeOver(own, page) : null;
}

function paintedOrThrow(ctx: ModeContext, token: string): Rgba {
  const colour = painted(ctx, token);
  if (!colour) throw new Error(`derive-palette: ${token} does not resolve to a colour in ${ctx.mode}`);
  return colour;
}

/** Write a value unless the pack (with the diff so far) already resolves to it. */
function write(ctx: ModeContext, token: string, value: string): void {
  const current = resolveTokenValue(ctx.values, token);
  const currentColour = current ? parseCssColor(current) : null;
  const same = currentColour && currentColour.a >= 1 ? toHex(currentColour) === value : current === value;
  if (same) return;
  ctx.values[token] = value;
  ctx.diff[token] = value;
}

/** Is the pack's own value for this token in this mode a literal colour (not an alias, not a mix)? */
function isLiteralColourInPack(pack: ThemePack, mode: Mode, token: string): boolean {
  const raw = packValues(pack, mode)[token];
  return raw !== undefined && !/^var\(/i.test(raw.trim()) && parseCssColor(raw) !== null;
}

type Fit = { colour: Oklch; rgba: Rgba; hex: string; moved: boolean; from: Oklch };

/**
 * Move in lightness from `start`, one step at a time in `direction`, until
 * `passes` holds for the rounded sRGB colour. Chroma is fitted into the gamut
 * at each step; the hue never moves.
 */
function fitLightness(start: Oklch, direction: 1 | -1, passes: (rgba: Rgba) => boolean): Fit {
  let l = start.l;
  let last: Fit | null = null;
  for (let i = 0; i < 240; i += 1) {
    const colour = clampChroma({ l, c: start.c, h: start.h });
    const rgba = oklchToSrgb(colour);
    last = { colour, rgba, hex: toHex(rgba), moved: i > 0, from: start };
    if (passes(rgba)) return last;
    l += direction * LIGHTNESS_STEP;
    if (l < 0 || l > 1) break;
  }
  // Nothing passed up to the end of the scale: return the last attempt; the
  // validator refuses it and the result carries the refusal.
  return last as Fit;
}

const ratio = (a: Rgba, b: Rgba) => contrastRatio(a, b);
const fmt = (n: number) => n.toFixed(2);
const fmtL = (l: number) => l.toFixed(2);

/** Why a candidate accent fails: the first floor it misses, in plain words, or null. */
function accentProblem(ctx: ModeContext, rgba: Rgba, ink: Rgba, inkName: string, grounds: readonly string[]): string | null {
  const text = ratio(ink, rgba);
  if (text < TEXT_CONTRAST_FLOOR) return `${inkName} text on it reaches ${fmt(text)}:1, the floor is ${TEXT_CONTRAST_FLOOR}:1`;
  for (const ground of grounds) {
    const r = ratio(rgba, paintedOrThrow(ctx, ground));
    if (r < FOCUS_RING_CONTRAST_FLOOR) return `on ${ground} it reaches ${fmt(r)}:1, the floor for a focus ring is ${FOCUS_RING_CONTRAST_FLOOR}:1`;
  }
  return null;
}

function deriveAccentLike(
  ctx: ModeContext,
  field: BrandField,
  token: string,
  input: string,
  grounds: readonly string[],
): { fill: string; ink: string } {
  const source = srgbToOklch(parseCssColor(input) as Rgba);
  const light = ctx.mode === "light";
  // Light: white text, darken when needed. Dark: the pack's dark primary ink on
  // a lifted tint, lighten when needed.
  const ink = light ? WHITE : (literalColour(packValues(ctx.pack, "dark"), "--primary-foreground") ?? WHITE);
  const inkName = light ? "white" : "the pack's dark primary ink";
  const target: Oklch = light ? source : clampChroma({ ...source, l: Math.max(source.l, DARK_ACCENT_LIGHTNESS) });
  const fit = fitLightness(target, light ? -1 : 1, (rgba) => accentProblem(ctx, rgba, ink, inkName, grounds) === null);
  if (fit.moved) {
    const wanted = oklchToSrgb(target);
    const problem = accentProblem(ctx, wanted, ink, inkName, grounds) ?? "a floor was missed";
    ctx.adjustments.push({
      field,
      token,
      mode: ctx.mode,
      from: toHex(wanted),
      to: fit.hex,
      reason: `${problem}; the colour moved in lightness from ${fmtL(target.l)} to ${fmtL(fit.colour.l)} on the same hue`,
    });
  }
  return { fill: fit.hex, ink: toHex(ink) };
}

function deriveAccent(ctx: ModeContext, inputs: BrandInputs): void {
  const { fill, ink } = deriveAccentLike(ctx, "accent", "--primary", inputs.accent, RING_GROUNDS);
  const accent = srgbToOklch(parseCssColor(fill) as Rgba);
  write(ctx, "--primary", fill);
  write(ctx, "--primary-foreground", ink);
  write(ctx, "--ring", fill);
  write(ctx, "--chart-1", fill);
  const soft = clampChroma({ l: ACCENT_SOFT_LIGHTNESS[ctx.mode], c: Math.min(accent.c, ACCENT_SOFT_CHROMA_CAP[ctx.mode]), h: accent.h });
  write(ctx, "--accent-soft", toHex(oklchToSrgb(soft)));
  const sidebar = paintedOrThrow(ctx, "--sidebar");
  const tinted = compositeOver({ ...(parseCssColor(fill) as Rgba), a: SIDEBAR_ACCENT_ALPHA[ctx.mode] }, sidebar);
  write(ctx, "--sidebar-accent", toHex(tinted));
}

function deriveSidebarSelection(ctx: ModeContext, inputs: BrandInputs): void {
  if (inputs.secondaryAccent) {
    const { fill, ink } = deriveAccentLike(ctx, "secondaryAccent", "--sidebar-primary", inputs.secondaryAccent, ["--sidebar"]);
    write(ctx, "--sidebar-primary", fill);
    write(ctx, "--sidebar-primary-foreground", ink);
    write(ctx, "--sidebar-ring", fill);
    write(ctx, "--chart-2", fill);
    return;
  }
  // The pack may state these as aliases (`var(--primary)`); write the resolved hex.
  const fill = toHex(paintedOrThrow(ctx, "--primary"));
  const ink = toHex(paintedOrThrow(ctx, "--primary-foreground"));
  write(ctx, "--sidebar-primary", fill);
  write(ctx, "--sidebar-primary-foreground", ink);
  write(ctx, "--sidebar-ring", fill);
}

function retinted(colour: Rgba, tint: Oklch, cap: number): Oklch {
  const own = srgbToOklch(colour);
  return clampChroma({ l: own.l, c: Math.min(tint.c, Math.max(own.c, cap)), h: tint.h });
}

function deriveNeutrals(ctx: ModeContext, pack: ThemePack, inputs: BrandInputs): void {
  if (!inputs.neutralTint) return;
  const tint = srgbToOklch(parseCssColor(inputs.neutralTint) as Rgba);
  const light = ctx.mode === "light";
  for (const token of NEUTRAL_GROUND_TOKENS) {
    if (!isLiteralColourInPack(pack, ctx.mode, token)) continue;
    const own = paintedOrThrow(ctx, token);
    write(ctx, token, toHex(oklchToSrgb(retinted(own, tint, GROUND_CHROMA_CAP[ctx.mode]))));
  }
  const inkRules: Array<{ token: string; grounds: readonly string[]; floor: number; what: string }> = [
    { token: "--foreground", grounds: FOREGROUND_GROUNDS, floor: TEXT_CONTRAST_FLOOR, what: "text" },
    { token: "--muted-foreground", grounds: MUTED_GROUNDS, floor: TEXT_CONTRAST_FLOOR, what: "muted text" },
    { token: "--line-strong", grounds: BOUNDARY_GROUNDS, floor: NON_TEXT_CONTRAST_FLOOR, what: "a control boundary" },
  ];
  for (const rule of inkRules) {
    if (!isLiteralColourInPack(pack, ctx.mode, rule.token)) continue;
    const own = paintedOrThrow(ctx, rule.token);
    const start = retinted(own, tint, INK_CHROMA_CAP[ctx.mode]);
    const worst = (rgba: Rgba) =>
      rule.grounds.reduce<{ ground: string; r: number } | null>((acc, ground) => {
        const r = ratio(rgba, paintedOrThrow(ctx, ground));
        return !acc || r < acc.r ? { ground, r } : acc;
      }, null) as { ground: string; r: number };
    const fit = fitLightness(start, light ? -1 : 1, (rgba) => worst(rgba).r >= rule.floor);
    if (fit.moved) {
      const wanted = oklchToSrgb(start);
      const w = worst(wanted);
      ctx.adjustments.push({
        field: "neutralTint",
        token: rule.token,
        mode: ctx.mode,
        from: toHex(wanted),
        to: fit.hex,
        reason: `as ${rule.what} on ${w.ground} it reached ${fmt(w.r)}:1, the floor is ${rule.floor}:1; lightness moved from ${fmtL(start.l)} to ${fmtL(fit.colour.l)} on the tint's hue`,
      });
    }
    write(ctx, rule.token, fit.hex);
  }
}

function inkCandidates(ctx: ModeContext, token: string): Rgba[] {
  const out: Rgba[] = [];
  const seen = new Set<string>();
  for (const candidate of [painted(ctx, `${token}-foreground`), WHITE, painted(ctx, "--foreground"), painted(ctx, PAGE_GROUND)]) {
    if (!candidate) continue;
    const hex = toHex(candidate);
    if (seen.has(hex)) continue;
    seen.add(hex);
    out.push(candidate);
  }
  return out;
}

function deriveStatusSeparation(ctx: ModeContext): void {
  const accent = paintedOrThrow(ctx, "--primary");
  const light = ctx.mode === "light";
  for (const token of MOVABLE_STATUS_TOKENS) {
    const current = paintedOrThrow(ctx, token);
    const apart = deltaE2000(current, accent);
    if (apart >= STATUS_SEPARATION_FLOOR) continue;
    const others = MOVABLE_STATUS_TOKENS.filter((other) => other !== token).map((other) => paintedOrThrow(ctx, other));
    const source = srgbToOklch(current);
    const preferred: 1 | -1 = light ? -1 : 1;
    let found: { rgba: Rgba; ink: Rgba; l: number } | null = null;
    for (let d = STATUS_LIGHTNESS_STEP; d <= STATUS_SEARCH_RANGE && !found; d += STATUS_LIGHTNESS_STEP) {
      for (const sign of [preferred, -preferred] as const) {
        const l = source.l + sign * d;
        if (l < 0.02 || l > 0.98) continue;
        const rgba = oklchToSrgb(clampChroma({ l, c: source.c, h: source.h }));
        if (deltaE2000(rgba, accent) < STATUS_SEPARATION_FLOOR) continue;
        if (others.some((other) => deltaE2000(rgba, other) < STATUS_SEPARATION_FLOOR)) continue;
        if (token === "--destructive" && ratio(rgba, paintedOrThrow(ctx, PAGE_GROUND)) < NON_TEXT_CONTRAST_FLOOR) continue;
        const ink = inkCandidates(ctx, token).find((candidate) => ratio(candidate, rgba) >= TEXT_CONTRAST_FLOOR);
        if (!ink) continue;
        found = { rgba, ink, l };
        break;
      }
    }
    if (!found) continue; // the validator refuses; the result carries the refusal
    const fill = toHex(found.rgba);
    const ink = toHex(found.ink);
    ctx.adjustments.push({
      field: "accent",
      token,
      mode: ctx.mode,
      from: toHex(current),
      to: fill,
      reason: `${STATUS_FAMILIES[token]?.name ?? token} was ${apart.toFixed(1)} apart from the accent on the CIEDE2000 scale, the floor is ${STATUS_SEPARATION_FLOOR}; lightness moved from ${fmtL(source.l)} to ${fmtL(found.l)} on the same hue`,
    });
    write(ctx, token, fill);
    write(ctx, `${token}-foreground`, ink);
  }
}

// ---------------------------------------------------------------------------
// The derivation
// ---------------------------------------------------------------------------

function sortedRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
}

/**
 * Derive the operator diff over `pack` for the given brand inputs, both modes,
 * and validate it with the save road's validator. Deterministic.
 */
export function derivePalette(inputs: BrandInputs, pack: ThemePack = DEFAULT_THEME_PACK): DerivedPalette {
  const adjustments: Adjustment[] = [];
  const perMode: Record<Mode, Record<string, string>> = { light: {}, dark: {} };

  for (const mode of MODES_FOR_VALIDATION) {
    const ctx: ModeContext = { mode, pack, values: { ...packValues(pack, mode) }, diff: {}, adjustments };
    deriveNeutrals(ctx, pack, inputs);
    deriveAccent(ctx, inputs);
    deriveSidebarSelection(ctx, inputs);
    deriveStatusSeparation(ctx);
    perMode[mode] = sortedRecord(ctx.diff);
  }

  const shared: Record<string, string> = {};
  if (inputs.radiusStep !== undefined) {
    const wanted = RADIUS_STEP_VALUES[inputs.radiusStep];
    for (const token of RADIUS_TOKENS) {
      const value = wanted[token];
      const same = MODES_FOR_VALIDATION.every((mode) => resolveTokenValue(packValues(pack, mode), token) === value);
      if (!same) shared[token] = value;
    }
  }

  const set: OperatorThemeSet = {
    pack,
    overrides: { shared: sortedRecord(shared), light: perMode.light, dark: perMode.dark },
    branding: {},
  };
  const result = validateOperatorTheme(set);
  return {
    inputs,
    set: result.ok ? result.value : set,
    adjustments,
    measurements: result.measurements,
    refusals: result.refusals,
  };
}
