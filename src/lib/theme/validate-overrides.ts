// THE VALIDATOR: the only road to a stored override (cinatra#4730).
//
// Every write of the operator theme passes here on the server. A write is
// refused as a whole when one rule fails, and the refusal names the token, the
// measured value and the floor. The rules follow the contract the design
// repository ratifies for the theme epic (#4725):
//
//   - a key is one of the pinned token names (scripts/design/baselines/token-names.json);
//   - a colour token takes a parsed colour (hex, rgb(a), oklch); a radius token
//     takes a length; the type scale is never settable; a Tailwind binding
//     name is never settable (the raw token it binds is);
//   - text inks reach 4.5:1 on every ground they sit on; control boundaries
//     and the focus ring reach 3:1; the status colours stay at least 20 apart
//     on the CIEDE2000 scale, each composited over the page ground;
//   - both modes are checked together: one failing pair in either mode
//     refuses the save.
//
// EXPERT MODE is not a bypass. It admits more tokens (the shadows) and runs
// the same floors. The pairs below are written in the application's token
// names; the contract states them in the neutral pack's names, and the
// mapping is this file's one assumption (see PAIR NOTES).

import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  type Rgba,
} from "@/lib/color-contrast";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { deltaE2000 } from "./color-difference";
import {
  MODES_FOR_VALIDATION,
  OVERRIDE_SCOPES,
  THEME_PACKS,
  isThemePack,
  type OperatorBranding,
  type OperatorThemeSet,
  type OverrideScope,
  type ThemePack,
} from "./operator-theme";
import {
  PINNED_TOKEN_NAMES,
  packValues,
  resolveTokenValue,
  tokenKind,
  type TokenKind,
} from "./theme-pack-values";

// ---------------------------------------------------------------------------
// Floors and pairs
// ---------------------------------------------------------------------------

export const TEXT_CONTRAST_FLOOR = 4.5;
export const NON_TEXT_CONTRAST_FLOOR = 3;
export const FOCUS_RING_CONTRAST_FLOOR = 3;
export const STATUS_SEPARATION_FLOOR = 20;

export type ContrastRule = "text-contrast" | "non-text-contrast" | "focus-ring";

/** `[ink, ground]`: the ink is read on the ground. */
export type TokenPair = readonly [ink: string, ground: string];

// PAIR NOTES. The contract names the pairs as (ink, bg), (muted, panel),
// (accent-ink, accent), (ok, ok-soft) and so on. Both packs (cinatra#4728) use
// the application's names, so one list serves both: the text ink is
// `--foreground`, the grounds are `--background`, `--surface`, `--surface-strong`,
// `--surface-muted`, `--toolbar` and `--sidebar`; the muted ink is
// `--muted-foreground`; every filled status colour carries its own `*-foreground`.
// A pair the retro pack itself does not reach as a non-text mark is NOT listed
// (`--warning` and `--success` are tints on the page ground, `--mustard-ink`
// reads on `--warning`). A pair a pack fails today stays listed: in retro, three
// text pairs in dark (`--success-foreground`, `--warning-foreground` and
// `--info-foreground` on their fills, 2.4 to 2.9:1, cinatra#5190); in neutral,
// the dark control boundary and the warning/destructive separation. A pair is
// refused only when the diff touches one of its tokens, so the pack's own defect
// does not block an unrelated override, and an operator who touches those tokens
// must clear the floor. `validate-overrides.test.ts` pins the exact set of
// pack-failing pairs for each pack.
export const TEXT_PAIRS: readonly TokenPair[] = [
  ["--foreground", "--background"],
  ["--foreground", "--surface"],
  ["--foreground", "--surface-strong"],
  ["--foreground", "--surface-muted"],
  ["--foreground", "--toolbar"],
  ["--foreground", "--sidebar"],
  ["--muted-foreground", "--background"],
  ["--muted-foreground", "--surface"],
  ["--muted-foreground", "--surface-strong"],
  ["--muted-foreground", "--sidebar"],
  ["--card-foreground", "--card"],
  ["--popover-foreground", "--popover"],
  ["--secondary-foreground", "--secondary"],
  ["--primary-foreground", "--primary"],
  ["--destructive-foreground", "--destructive"],
  ["--success-foreground", "--success"],
  ["--warning-foreground", "--warning"],
  ["--info-foreground", "--info"],
  ["--attention-foreground", "--cinatra-red"],
  ["--sidebar-foreground", "--sidebar"],
  ["--sidebar-accent-foreground", "--sidebar-accent"],
  ["--sidebar-primary-foreground", "--sidebar-primary"],
];

export const NON_TEXT_PAIRS: readonly TokenPair[] = [
  ["--line-control", "--background"],
  ["--line-control", "--surface"],
  ["--line-control", "--surface-strong"],
  ["--primary", "--background"],
  ["--primary", "--surface"],
  ["--destructive", "--background"],
];

export const FOCUS_RING_PAIRS: readonly TokenPair[] = [
  ["--ring", "--background"],
  ["--ring", "--surface"],
  ["--ring", "--sidebar"],
];

/** The colours that must stay apart, each composited over `--background`. */
export const STATUS_TOKENS: readonly string[] = ["--success", "--warning", "--destructive", "--primary"];

/** The ground every translucent ground is itself composited over. */
const PAGE_GROUND = "--background";

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type RefusalRule =
  | "shape"
  | "unknown-token"
  | "not-settable"
  | "expert-only"
  | "bad-value"
  | ContrastRule
  | "status-separation"
  | "branding";

export type Refusal = {
  rule: RefusalRule;
  /** The token the refusal is about (for a pair: the ink). */
  token: string;
  /** Where the operator wrote it, when the refusal is about a written value. */
  scope?: OverrideScope;
  /** The mode the measurement failed in. */
  mode?: Mode;
  /** The second token of a pair or set. */
  against?: string;
  measured?: number;
  floor?: number;
  message: string;
};

export type Measurement = {
  rule: ContrastRule | "status-separation";
  mode: Mode;
  token: string;
  against: string;
  /** The ratio (contrast) or the distance (CIEDE2000). */
  measured: number;
  floor: number;
  ok: boolean;
  /** The pair touches a token the diff names (directly or through an alias). */
  affected: boolean;
};

export type ValidationResult =
  | { ok: true; value: OperatorThemeSet; measurements: Measurement[]; refusals: [] }
  | { ok: false; value: null; measurements: Measurement[]; refusals: Refusal[] };

export type ValidateOptions = {
  /** Expert mode admits the shadow tokens. The floors are the same. */
  expert?: boolean;
};

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** Characters a stored value may carry. Everything the renderer writes is first held to this. */
export const SAFE_CSS_VALUE_RE = /^[a-z0-9#.,%()\s/-]+$/i;
const MAX_VALUE_LENGTH = 120;
const MAX_SHADOW_LENGTH = 240;
const RADIUS_RE = /^(0|(\d+|\d*\.\d+)(px|rem|em))$/;
const SHADOW_RE = /^[0-9a-z#.,%()\s-]+$/i;

const STANDARD_KINDS: ReadonlySet<TokenKind> = new Set(["colour", "radius"]);
const EXPERT_KINDS: ReadonlySet<TokenKind> = new Set(["colour", "radius", "shadow"]);

export function isSafeCssValue(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SHADOW_LENGTH && SAFE_CSS_VALUE_RE.test(value);
}

/** Why a value is not acceptable for a token of this kind, or null when it is. */
export function valueProblem(kind: TokenKind, value: string): string | null {
  if (!isSafeCssValue(value)) {
    return "the value carries a character outside the colour and length notations";
  }
  switch (kind) {
    case "colour":
      if (value.length > MAX_VALUE_LENGTH) return "the value is too long for a colour";
      return parseCssColor(value) ? null : "not a colour in hex, rgb(a) or oklch notation";
    case "radius":
      return RADIUS_RE.test(value) ? null : "not a length in px, rem or em";
    case "shadow":
      if (/url/i.test(value)) return "a shadow cannot reference a resource";
      return SHADOW_RE.test(value) ? null : "not a box-shadow list";
    default:
      return "this token cannot be set";
  }
}

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOverrideScope(
  raw: unknown,
  scope: OverrideScope,
  refusals: Refusal[],
): Record<string, string> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    refusals.push({ rule: "shape", token: scope, scope, message: `overrides.${scope} must be an object of token names to values` });
    return {};
  }
  const out: Record<string, string> = {};
  for (const [token, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      refusals.push({ rule: "shape", token, scope, message: `${token}: the value must be a string` });
      continue;
    }
    out[token] = value.trim();
  }
  return out;
}

const MAX_NAME_LENGTH = 80;
const MAX_URL_LENGTH = 2048;

function readBrandingField(
  branding: Record<string, unknown>,
  key: keyof OperatorBranding,
  refusals: Refusal[],
): string | undefined {
  const raw = branding[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    refusals.push({ rule: "branding", token: key, message: `branding.${key} must be a string` });
    return undefined;
  }
  const value = raw.trim();
  if (value === "") return undefined;
  if (key === "name") {
    if (value.length > MAX_NAME_LENGTH) {
      refusals.push({ rule: "branding", token: key, message: `branding.name is longer than ${MAX_NAME_LENGTH} characters` });
      return undefined;
    }
    if (/[<>]/.test(value)) {
      refusals.push({ rule: "branding", token: key, message: "branding.name cannot carry < or >" });
      return undefined;
    }
    // The trademark rule from the appearance drawing: an operator may use their
    // own name; "Cinatra", or a name that can be confused with it, is not allowed.
    if (/cinatra/i.test(value)) {
      refusals.push({ rule: "branding", token: key, message: 'branding.name cannot carry "Cinatra": the fixed line names the project' });
      return undefined;
    }
    return value;
  }
  if (value.length > MAX_URL_LENGTH || /[\s"'<>\\]/.test(value)) {
    refusals.push({ rule: "branding", token: key, message: `branding.${key} is not a URL the slot can load` });
    return undefined;
  }
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") {
      refusals.push({ rule: "branding", token: key, message: `branding.${key} must be https or a path on this instance` });
      return undefined;
    }
    return url.toString();
  } catch {
    refusals.push({ rule: "branding", token: key, message: `branding.${key} is not a URL the slot can load` });
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

type Resolved = {
  /** Resolved, opaque-composited colour per token (null: not a measurable colour). */
  colour: (token: string) => Rgba | null;
  /** True when the token, or a token its value refers to, is in the diff. */
  affected: (token: string) => boolean;
};

function resolveMode(set: OperatorThemeSet, mode: Mode): Resolved {
  const values: Record<string, string> = {
    ...packValues(set.pack, mode),
    ...set.overrides.shared,
    ...set.overrides[mode],
  };
  const written = new Set([...Object.keys(set.overrides.shared), ...Object.keys(set.overrides[mode])]);
  const chain = (token: string): string[] => {
    const seen: string[] = [];
    let current: string | undefined = token;
    for (let i = 0; current && i < 12; i += 1) {
      seen.push(current);
      const ref: RegExpMatchArray | null = (values[current] ?? "").trim().match(/^var\(\s*(--[a-z0-9-]+)/i);
      current = ref ? ref[1] : undefined;
    }
    return seen;
  };
  const parsed = new Map<string, Rgba | null>();
  const colour = (token: string): Rgba | null => {
    if (parsed.has(token)) return parsed.get(token) ?? null;
    const literal = resolveTokenValue(values, token);
    const rgba = literal ? parseCssColor(literal) : null;
    parsed.set(token, rgba);
    return rgba;
  };
  return {
    colour,
    affected: (token) => chain(token).some((name) => written.has(name)),
  };
}

/** The colour as painted: a translucent ground over the page, a translucent ink over its ground. */
function painted(resolved: Resolved, token: string, groundToken: string | null): Rgba | null {
  const own = resolved.colour(token);
  if (!own) return null;
  if (own.a >= 1) return own;
  if (!groundToken) return compositeOver(own, { r: 255, g: 255, b: 255, a: 1 });
  const ground = painted(resolved, groundToken, groundToken === PAGE_GROUND ? null : PAGE_GROUND);
  return ground ? compositeOver(own, ground) : null;
}

function measurePairs(
  mode: Mode,
  resolved: Resolved,
  pairs: readonly TokenPair[],
  rule: ContrastRule,
  floor: number,
  measurements: Measurement[],
  refusals: Refusal[],
): void {
  for (const [ink, ground] of pairs) {
    const groundRgb = painted(resolved, ground, PAGE_GROUND);
    const inkRgb = groundRgb ? (() => {
      const own = resolved.colour(ink);
      return own ? compositeOver(own, groundRgb) : null;
    })() : null;
    const affected = resolved.affected(ink) || resolved.affected(ground);
    if (!inkRgb || !groundRgb) {
      // A value this helper cannot read (`color-mix()`, a dangling alias).
      if (affected) {
        const which = resolved.colour(ink) ? ground : ink;
        refusals.push({
          rule, token: ink, against: ground, mode,
          message: `${ink} on ${ground} in ${mode}: ${which} does not resolve to a measurable colour`,
        });
      }
      continue;
    }
    const measured = contrastRatio(inkRgb, groundRgb);
    const ok = measured >= floor;
    measurements.push({ rule, mode, token: ink, against: ground, measured, floor, ok, affected });
    if (!ok && affected) {
      refusals.push({
        rule, token: ink, against: ground, mode, measured, floor,
        message: `${ink} on ${ground} in ${mode} reaches ${measured.toFixed(2)}:1, the floor is ${floor}:1`,
      });
    }
  }
}

function measureStatusSeparation(
  mode: Mode,
  resolved: Resolved,
  measurements: Measurement[],
  refusals: Refusal[],
): void {
  const colours = STATUS_TOKENS.map((token) => [token, painted(resolved, token, PAGE_GROUND)] as const);
  for (let i = 0; i < colours.length; i += 1) {
    for (let j = i + 1; j < colours.length; j += 1) {
      const [a, ca] = colours[i];
      const [b, cb] = colours[j];
      const affected = resolved.affected(a) || resolved.affected(b);
      if (!ca || !cb) {
        if (affected) {
          refusals.push({ rule: "status-separation", token: a, against: b, mode, message: `${!ca ? a : b} in ${mode} does not resolve to a measurable colour` });
        }
        continue;
      }
      const measured = deltaE2000(ca, cb);
      const ok = measured >= STATUS_SEPARATION_FLOOR;
      measurements.push({ rule: "status-separation", mode, token: a, against: b, measured, floor: STATUS_SEPARATION_FLOOR, ok, affected });
      if (!ok && affected) {
        refusals.push({
          rule: "status-separation", token: a, against: b, mode, measured, floor: STATUS_SEPARATION_FLOOR,
          message: `${a} and ${b} in ${mode} are ${measured.toFixed(1)} apart on the CIEDE2000 scale, the floor is ${STATUS_SEPARATION_FLOOR}`,
        });
      }
    }
  }
}

/**
 * Every pair and set of one validated set, both modes. A refusal is raised only
 * for a failing pair the diff touches; a pair the pack fails on its own is
 * reported in `measurements` with `ok: false` and `affected: false`.
 */
export function measureOperatorTheme(set: OperatorThemeSet): { measurements: Measurement[]; refusals: Refusal[] } {
  const measurements: Measurement[] = [];
  const refusals: Refusal[] = [];
  for (const mode of MODES_FOR_VALIDATION) {
    const resolved = resolveMode(set, mode);
    measurePairs(mode, resolved, TEXT_PAIRS, "text-contrast", TEXT_CONTRAST_FLOOR, measurements, refusals);
    measurePairs(mode, resolved, NON_TEXT_PAIRS, "non-text-contrast", NON_TEXT_CONTRAST_FLOOR, measurements, refusals);
    measurePairs(mode, resolved, FOCUS_RING_PAIRS, "focus-ring", FOCUS_RING_CONTRAST_FLOOR, measurements, refusals);
    measureStatusSeparation(mode, resolved, measurements, refusals);
  }
  return { measurements, refusals };
}

// ---------------------------------------------------------------------------
// The validator
// ---------------------------------------------------------------------------

/**
 * Validate one candidate operator theme. The result carries the parsed set on
 * success, or every refusal (never only the first) on failure, plus the
 * measurements of every pair for the admin screen.
 */
export function validateOperatorTheme(input: unknown, options: ValidateOptions = {}): ValidationResult {
  const refusals: Refusal[] = [];
  const allowed = options.expert ? EXPERT_KINDS : STANDARD_KINDS;

  if (!isRecord(input)) {
    return { ok: false, value: null, measurements: [], refusals: [{ rule: "shape", token: "set", message: "the override set must be an object" }] };
  }

  let pack: ThemePack = DEFAULT_THEME_PACK;
  if (input.pack !== undefined) {
    if (isThemePack(input.pack)) pack = input.pack;
    else refusals.push({ rule: "shape", token: "pack", message: `pack must be one of: ${THEME_PACKS.join(", ")}` });
  }

  const rawOverrides = input.overrides === undefined ? {} : input.overrides;
  if (!isRecord(rawOverrides)) {
    refusals.push({ rule: "shape", token: "overrides", message: "overrides must be an object with shared, light and dark" });
  }
  const overrides: Record<OverrideScope, Record<string, string>> = { shared: {}, light: {}, dark: {} };
  for (const scope of OVERRIDE_SCOPES) {
    overrides[scope] = readOverrideScope(isRecord(rawOverrides) ? rawOverrides[scope] : undefined, scope, refusals);
  }

  // Keys and values.
  for (const scope of OVERRIDE_SCOPES) {
    for (const [token, value] of Object.entries(overrides[scope])) {
      const kind = tokenKind(token);
      if (kind === "unknown") {
        refusals.push({
          rule: "unknown-token", token, scope,
          message: PINNED_TOKEN_NAMES.has(token)
            ? `${token} is not a raw token`
            : `${token} is not one of the ${PINNED_TOKEN_NAMES.size} pinned token names`,
        });
        continue;
      }
      if (kind === "binding") {
        refusals.push({ rule: "not-settable", token, scope, message: `${token} is a utility binding; set the raw token it reads` });
        continue;
      }
      if (kind === "type") {
        refusals.push({ rule: "not-settable", token, scope, message: `${token} is part of the type scale, which no pack and no operator sets` });
        continue;
      }
      if (!allowed.has(kind)) {
        refusals.push({ rule: "expert-only", token, scope, message: `${token} is a ${kind} token; it needs expert mode` });
        continue;
      }
      const problem = valueProblem(kind, value);
      if (problem) {
        refusals.push({ rule: "bad-value", token, scope, message: `${token}: ${problem} (${value})` });
      }
    }
  }

  // Branding.
  const rawBranding = input.branding === undefined ? {} : input.branding;
  const branding: OperatorBranding = {};
  if (!isRecord(rawBranding)) {
    refusals.push({ rule: "branding", token: "branding", message: "branding must be an object" });
  } else {
    for (const key of ["name", "markUrl", "wordmarkUrl"] as const) {
      const value = readBrandingField(rawBranding, key, refusals);
      if (value !== undefined) branding[key] = value;
    }
  }

  // Only well-formed values reach the measurement: a bad value would make a
  // pair unmeasurable and report the wrong reason.
  if (refusals.length > 0) {
    return { ok: false, value: null, measurements: [], refusals };
  }

  const candidate: OperatorThemeSet = { pack, overrides, branding };
  const measured = measureOperatorTheme(candidate);
  if (measured.refusals.length > 0) {
    return { ok: false, value: null, measurements: measured.measurements, refusals: measured.refusals };
  }
  return { ok: true, value: candidate, measurements: measured.measurements, refusals: [] };
}
