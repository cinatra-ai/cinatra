/**
 * GENERATED FILE. Do not edit by hand.
 *
 * Source: packages/design/src/tokens.css, the `.cinatra` palette resolved
 * through `:root`. Generator: packages/design/scripts/generate-brand-colors.mjs
 *   pnpm --filter ./packages/design build:colors   rewrite this file
 *   pnpm --filter ./packages/design check:colors   fail when it is stale
 * The check runs with the design gates (`pnpm design:tokens:check`).
 *
 * Cinatra brand color tokens for tech-stack-agnostic consumers: embed bundles,
 * third-party widgets, and any consumer that cannot read the CSS variables at
 * run time. CSS-aware consumers prefer the Tailwind utilities or the raw vars:
 *   className="bg-surface text-foreground border-line"
 *   style={{ background: 'var(--brand-mustard)' }}
 *
 * Three entries are RATIFIED LITERALS the CSS has no counterpart for
 * (`accentHover`, `accentSoftHover`, `line`); the generator header lists them
 * with their reasons.
 */

/**
 * The wordmark colour: the default pack's light `--foreground`, from
 * `:root[data-theme="neutral"]:not([data-mode="dark"])` in tokens.css.
 * The logo is ink only.
 */
export const WORDMARK_COLOR = "oklch(0.145 0 0)" as const;

export const CINATRA_THEME = {
  background: "#f1f1ed",
  foreground: "#15213a",
  /** Canonical desaturated indigo. Matches `--primary`. */
  accent: "#364e81",
  /** Ratified literal: hand-tuned darker indigo for hover (no CSS token). */
  accentHover: "#2d416c",
  accentForeground: "#ffffff",
  accentSoft: "#e6ede7",
  /** Ratified literal: hand-tuned hover tint (no CSS token). */
  accentSoftHover: "#d8e7db",
  surface: "#f7f7f3",
  surfaceStrong: "#ffffff",
  surfaceMuted: "#e8e8e3",
  muted: "#5a6477",
  /** Ratified literal: navy hairline at ~8% alpha (`--line` is navy at 14%). */
  line: "#15213a14",
  lineStrong: "#15213a",
  sidebar: "#eceeea",
  /** Ink wordmark color for embed bundles: the default pack's light foreground. */
  wordmarkColor: WORDMARK_COLOR,
  /** Burgundy logo color — exclusive to `.cinatra` themed mode. */
  logoColor: "#7a2e3a",
  /** Brand red. */
  red: "#a6384f",
  /** Brand typography — Archivo is the Cinatra heading/wordmark font. */
  fontFamily: "Archivo, system-ui, sans-serif",
} as const;

export const CINATRA_STATUS = {
  success: "#3f6e6b",
  successForeground: "#ffffff",
  warning: "#9c7434",
  warningForeground: "#15213a",
  info: "#364e81",
  infoForeground: "#ffffff",
  destructive: "#a6384f",
  destructiveForeground: "#ffffff",
} as const;

export const CINATRA_CHART_PALETTE = [
  "#364e81", // chart-1 indigo
  "#3f6e6b", // chart-2 sea-green
  "#9c7434", // chart-3 mustard
  "#7a2e3a", // chart-4 burgundy
  "#a6384f", // chart-5 red
] as const;

/**
 * The default pack's dark values (`:root[data-theme="neutral"][data-mode="dark"]` in
 * tokens.css), for a surface that has no style sheet: the crash page
 * `src/app/global-error.tsx` replaces the root layout and paints these
 * values inline (cinatra#4729).
 */
export const DEFAULT_PACK_DARK = {
  background: "oklch(0.145 0 0)",
  foreground: "oklch(0.985 0 0)",
  card: "oklch(0.205 0 0)",
  border: "oklch(1 0 0 / 10%)",
  mutedForeground: "oklch(0.708 0 0)",
  destructive: "oklch(0.704 0.191 22.216)",
  primary: "#8fb0cc",
  primaryForeground: "#0b1620",
} as const;

export type CinatraTheme = typeof CINATRA_THEME;
export type CinatraStatus = typeof CINATRA_STATUS;
export type DefaultPackDark = typeof DEFAULT_PACK_DARK;
