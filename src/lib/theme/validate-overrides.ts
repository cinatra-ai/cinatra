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
//   - the three font roles (`--font-sans`, `--font-display`, `--font-mono`)
//     take only a family the application bundles (operator-fonts.ts,
//     cinatra#6708), and only in `shared`: a font holds in both modes;
//   - the roles, the pairs and the floors come from ONE file, a copy of the
//     design source's contrast floors (scripts/design/baselines/contrast-floors.json,
//     cinatra#5874); this file writes no floor of its own;
//   - a write is refused only under an ERROR floor: WCAG AA, 4.5:1, on the two
//     body text roles (`text` and `muted-text`);
//   - every role has a WARNING floor per mode, the value the shadcn default
//     reaches. A reading under it is a warning for the operator, never a
//     refusal, so a theme as good as the shadcn default gets no warning;
//   - both modes are checked together: one failing pair in either mode
//     refuses the save.
//
// EXPERT MODE is not a bypass. It admits more tokens (the shadows) and runs
// the same floors. The floors file states the pairs in key names; the
// application's token is the key with `--` in front (see PAIR NOTES).

import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  type Rgba,
} from "@/lib/color-contrast";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import contrastFloors from "../../../scripts/design/baselines/contrast-floors.json";
import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { deltaE2000 } from "./color-difference";
import {
  BRANDING_URL_FIELDS,
  MODES_FOR_VALIDATION,
  OVERRIDE_SCOPES,
  THEME_PACKS,
  isThemePack,
  type OperatorBranding,
  type OperatorThemeSet,
  type OverrideScope,
  type ThemePack,
} from "./operator-theme";
import { fontValueProblem } from "./operator-fonts";
import {
  PINNED_TOKEN_NAMES,
  RAW_TOKEN_NAMES,
  packValues,
  resolveTokenValue,
  tokenKind,
  type TokenKind,
} from "./theme-pack-values";

// ---------------------------------------------------------------------------
// Floors and pairs
// ---------------------------------------------------------------------------

export type FloorKind = "contrast" | "difference";

export type FloorRole = {
  label: string;
  /** `contrast`: the WCAG ratio of the pair. `difference`: CIEDE2000, each colour over the page. */
  kind: FloorKind;
  /** `[ink, ground]` in key names; the token is the key with `--` in front. */
  pairs: readonly (readonly [string, string])[];
  /** The floor a write is refused under. null: the role never refuses. */
  error: number | null;
  /** The floor a reading gets a warning under: what the shadcn default reaches in the mode. */
  warning: Readonly<Record<Mode, number>>;
};

/** The roles of the floors file, in the file's order. */
export const FLOOR_ROLES = contrastFloors.roles as unknown as Readonly<Record<string, FloorRole>>;

/** The pack the warning floors are measured on. */
export const FLOOR_REFERENCE: string = contrastFloors.meta.reference;

function errorFloorOf(role: string): number {
  const floor = FLOOR_ROLES[role]?.error;
  if (typeof floor !== "number") throw new Error(`the contrast floors file has no error floor for the role ${role}`);
  return floor;
}

/** WCAG AA for body text: the error floor of the `text` role, the only kind of floor that refuses a write. */
export const TEXT_CONTRAST_FLOOR = errorFloorOf("text");

// THE BUILDER'S TARGETS. The palette derivation (derive-palette.ts) moves a
// brand colour until it reaches these three. The validator does not refuse
// under them: its floors are the ones of the file.
export const NON_TEXT_CONTRAST_FLOOR = 3;
export const FOCUS_RING_CONTRAST_FLOOR = 3;
export const STATUS_SEPARATION_FLOOR = 20;

export type ContrastRule = "text-contrast" | "non-text-contrast" | "focus-ring";
export type MeasurementRule = ContrastRule | "status-separation";

/** `[ink, ground]`: the ink is read on the ground. */
export type TokenPair = readonly [ink: string, ground: string];

// The family a role is shown in. A role the file adds later is shown by its kind.
const ROLE_RULES: Readonly<Record<string, MeasurementRule>> = {
  text: "text-contrast",
  "muted-text": "text-contrast",
  "faint-text": "text-contrast",
  "status-ink": "text-contrast",
  "status-text": "text-contrast",
  "control-boundary": "non-text-contrast",
  mark: "non-text-contrast",
  hairline: "non-text-contrast",
  chart: "non-text-contrast",
  "focus-ring": "focus-ring",
  "status-separation": "status-separation",
};

export function ruleOfRole(role: string): MeasurementRule {
  if (FLOOR_ROLES[role]?.kind === "difference") return "status-separation";
  return ROLE_RULES[role] ?? "non-text-contrast";
}

// PAIR NOTES. The file names the pairs in key names (`foreground` on
// `background`, `line-control` on `surface`); both packs use the application's
// names, so one list serves both. A pair with a key the application does not
// declare is left out BY NAME, not by a list here. Since cinatra#5874 the
// token source declares every key the file names (the faint ink, the status
// text keys and the soft grounds included), so every pair is measured; a key
// the file adds later is measured the day the token source declares it. A
// pair is refused or warned about only when the diff touches one of its
// tokens, so a reading the pack itself has does not block an unrelated
// override.
// `validate-overrides.test.ts` pins the pairs each shipped pack has under a
// floor; `pack-contrast-ratchet.test.ts` pins the lowest reading of every role
// of every pack as a ratchet.

/** The pairs of one role in token names. */
export function rolePairs(role: string): TokenPair[] {
  return (FLOOR_ROLES[role]?.pairs ?? [])
    .map(([ink, ground]): TokenPair => [`--${ink}`, `--${ground}`])
    .filter(([ink, ground]) => RAW_TOKEN_NAMES.has(ink) && RAW_TOKEN_NAMES.has(ground));
}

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

/** `error`: under the error floor. `warning`: under what the shadcn default reaches. */
export type MeasurementLevel = "pass" | "warning" | "error";

export type Measurement = {
  rule: MeasurementRule;
  /** The role of the floors file the pair belongs to. */
  role: string;
  mode: Mode;
  token: string;
  against: string;
  /** The ratio (contrast) or the distance (CIEDE2000). */
  measured: number;
  /** The floor a refusal is decided on; for a role that never refuses, the warning floor of the mode. */
  floor: number;
  /** The warning floor of the mode: what the shadcn default reaches. */
  warningFloor: number;
  level: MeasurementLevel;
  /** False only under an error floor: the reading refuses a write that touches the pair. */
  ok: boolean;
  /** The pair touches a token the diff names (directly or through an alias). */
  affected: boolean;
};

/** A reading under a warning floor on a pair the diff touches. Shown to the operator; never refuses. */
export type Warning = {
  rule: MeasurementRule;
  role: string;
  /** For a pair: the ink. */
  token: string;
  against: string;
  mode: Mode;
  /** Absent when the pair has no reading (a value that is not a measurable colour). */
  measured?: number;
  floor: number;
  message: string;
};

export type ValidationResult =
  | { ok: true; value: OperatorThemeSet; measurements: Measurement[]; refusals: []; warnings: Warning[] }
  | { ok: false; value: null; measurements: Measurement[]; refusals: Refusal[]; warnings: Warning[] };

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

const STANDARD_KINDS: ReadonlySet<TokenKind> = new Set(["colour", "radius", "font"]);
const EXPERT_KINDS: ReadonlySet<TokenKind> = new Set(["colour", "radius", "font", "shadow"]);

export function isSafeCssValue(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SHADOW_LENGTH && SAFE_CSS_VALUE_RE.test(value);
}

/**
 * Why a value is not acceptable for a token of this kind, or null when it is.
 * A font role needs its `token`: each role has its own allowlist.
 */
export function valueProblem(kind: TokenKind, value: string, token = ""): string | null {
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
    case "font":
      return fontValueProblem(token, value);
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

type Findings = { measurements: Measurement[]; refusals: Refusal[]; warnings: Warning[] };

/** The reading of one pair, or the token that has no measurable colour. */
function readPair(resolved: Resolved, kind: FloorKind, ink: string, ground: string): { measured: number } | { unreadable: string } {
  if (kind === "difference") {
    const a = painted(resolved, ink, PAGE_GROUND);
    const b = painted(resolved, ground, PAGE_GROUND);
    if (!a || !b) return { unreadable: !a ? ink : ground };
    return { measured: deltaE2000(a, b) };
  }
  const groundRgb = painted(resolved, ground, PAGE_GROUND);
  const own = resolved.colour(ink);
  if (!groundRgb || !own) return { unreadable: own ? ground : ink };
  return { measured: contrastRatio(compositeOver(own, groundRgb), groundRgb) };
}

function describeReading(kind: FloorKind, ink: string, ground: string, mode: Mode, measured: number): string {
  return kind === "difference"
    ? `${ink} and ${ground} in ${mode} are ${measured.toFixed(1)} apart on the CIEDE2000 scale`
    : `${ink} on ${ground} in ${mode} reaches ${measured.toFixed(2)}:1`;
}

const describeFloor = (kind: FloorKind, floor: number): string => (kind === "difference" ? `${floor}` : `${floor}:1`);

function measureRole(mode: Mode, resolved: Resolved, name: string, role: FloorRole, out: Findings): void {
  const rule = ruleOfRole(name);
  const warningFloor = role.warning[mode];
  const floor = role.error ?? warningFloor;
  for (const [ink, ground] of rolePairs(name)) {
    const affected = resolved.affected(ink) || resolved.affected(ground);
    const reading = readPair(resolved, role.kind, ink, ground);
    if ("unreadable" in reading) {
      // A value this helper cannot read (`color-mix()`, a dangling alias).
      if (!affected) continue;
      const message = `${ink} ${role.kind === "difference" ? "and" : "on"} ${ground} in ${mode}: ${reading.unreadable} does not resolve to a measurable colour`;
      if (role.error !== null) {
        out.refusals.push({ rule, token: ink, against: ground, mode, message });
      } else {
        out.warnings.push({ rule, role: name, token: ink, against: ground, mode, floor: warningFloor, message });
      }
      continue;
    }
    const { measured } = reading;
    const level: MeasurementLevel =
      role.error !== null && measured < role.error ? "error" : measured < warningFloor ? "warning" : "pass";
    out.measurements.push({
      rule, role: name, mode, token: ink, against: ground, measured, floor, warningFloor, level, ok: level !== "error", affected,
    });
    if (!affected || level === "pass") continue;
    const reads = describeReading(role.kind, ink, ground, mode, measured);
    if (level === "error") {
      out.refusals.push({
        rule, token: ink, against: ground, mode, measured, floor,
        message: `${reads}, the floor is ${describeFloor(role.kind, floor)}`,
      });
    } else {
      out.warnings.push({
        rule, role: name, token: ink, against: ground, mode, measured, floor: warningFloor,
        message: `${reads}, the ${FLOOR_REFERENCE} default reaches ${describeFloor(role.kind, warningFloor)}`,
      });
    }
  }
}

/**
 * Every pair of every role of one validated set, both modes. A refusal or a
 * warning is raised only for a pair the diff touches; a reading the pack has
 * on its own is reported in `measurements` with its `level` and `affected: false`.
 */
export function measureOperatorTheme(set: OperatorThemeSet): Findings {
  const out: Findings = { measurements: [], refusals: [], warnings: [] };
  for (const mode of MODES_FOR_VALIDATION) {
    const resolved = resolveMode(set, mode);
    for (const [name, role] of Object.entries(FLOOR_ROLES)) measureRole(mode, resolved, name, role, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The validator
// ---------------------------------------------------------------------------

/**
 * Validate one candidate operator theme. The result carries the parsed set on
 * success, or every refusal (never only the first) on failure, plus the
 * warnings and the measurements of every pair for the admin screen.
 */
export function validateOperatorTheme(input: unknown, options: ValidateOptions = {}): ValidationResult {
  const refusals: Refusal[] = [];
  const allowed = options.expert ? EXPERT_KINDS : STANDARD_KINDS;

  if (!isRecord(input)) {
    return {
      ok: false, value: null, measurements: [], warnings: [],
      refusals: [{ rule: "shape", token: "set", message: "the override set must be an object" }],
    };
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
      if (kind === "font" && scope !== "shared") {
        refusals.push({ rule: "not-settable", token, scope, message: `${token} is a font role; a font holds in both modes, so set it in shared` });
        continue;
      }
      const problem = valueProblem(kind, value, token);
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
    for (const key of ["name", ...BRANDING_URL_FIELDS] as const) {
      const value = readBrandingField(rawBranding, key, refusals);
      if (value !== undefined) branding[key] = value;
    }
  }

  // Only well-formed values reach the measurement: a bad value would make a
  // pair unmeasurable and report the wrong reason.
  if (refusals.length > 0) {
    return { ok: false, value: null, measurements: [], refusals, warnings: [] };
  }

  const candidate: OperatorThemeSet = { pack, overrides, branding };
  const measured = measureOperatorTheme(candidate);
  if (measured.refusals.length > 0) {
    return { ok: false, value: null, measurements: measured.measurements, refusals: measured.refusals, warnings: measured.warnings };
  }
  return { ok: true, value: candidate, measurements: measured.measurements, refusals: [], warnings: measured.warnings };
}
