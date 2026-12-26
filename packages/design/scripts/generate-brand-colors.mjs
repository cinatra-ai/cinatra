#!/usr/bin/env node
// Generates src/brand/colors.ts from src/tokens.css (cinatra#4726).
//
// The TypeScript constants embed bundles and third-party widgets read are the
// `.cinatra` palette of tokens.css, resolved through `:root` the way the
// cascade resolves them. They were kept by hand before; now the CSS is the one
// source and this script writes the TypeScript.
//
// DEFAULT_PACK_DARK (cinatra#4729) is the default pack's dark block, the
// neutral pack in dark mode, with `var()` followed inside that block. The
// crash page `src/app/global-error.tsx` has no style sheet and paints it inline.
//
// WORDMARK_COLOR is the default pack's light `--foreground`, read from the
// default pack's light block. The logo is ink only, so the wordmark colour of
// the embed bundles is the ink of the default pack, not a brand colour.
//
// RATIFIED ENTRIES. Three values are not read from the CSS, because the CSS
// has no counterpart and the embed bundles have shipped them as they are:
//   accentHover      #2d416c  hand-tuned darker indigo; the app's own hover
//                             is color-mix(in srgb, var(--primary) 88%, black),
//                             which gives #304572, a different value.
//   accentSoftHover  #d8e7db  hand-tuned; no CSS token.
//   line             #15213a14  the CSS `--line` is rgba(21, 33, 58, 0.14),
//                             which is #15213a24; the constant has carried
//                             alpha 0x14 (about 8%) since it was written.
// This card is appearance-preserving, so the three stay as they shipped and
// are listed here, in one place, for a later card to ratify or correct.
//
// Usage:
//   node scripts/generate-brand-colors.mjs           # rewrite src/brand/colors.ts
//   node scripts/generate-brand-colors.mjs --check   # exit 1 when the file is stale

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const TOKENS = join(PKG, "src/tokens.css");
const OUT = join(PKG, "src/brand/colors.ts");

const RATIFIED = Object.freeze({
  accentHover: "#2d416c",
  accentSoftHover: "#d8e7db",
  line: "#15213a14",
  fontFamily: "Archivo, system-ui, sans-serif",
});

function topLevelRules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const c = stripped[i];
    if (c === "{") {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        rules.push({
          selector: stripped.slice(selectorStart, bodyStart - 1).trim().replace(/\s+/g, " "),
          body: stripped.slice(bodyStart, i),
        });
        selectorStart = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return rules;
}

function block(css, selector) {
  const out = new Map();
  let seen = 0;
  for (const rule of topLevelRules(css)) {
    if (!rule.selector.split(",").map((p) => p.trim()).includes(selector)) continue;
    seen += 1;
    for (const part of rule.body.replace(/\{[^{}]*\}/g, "").split(";")) {
      const m = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(part);
      if (m) out.set(m[1], m[2].replace(/\s+/g, " ").trim());
    }
  }
  if (seen === 0) throw new Error(`no \`${selector}\` block in src/tokens.css`);
  return out;
}

const css = readFileSync(TOKENS, "utf8");
const ROOT = block(css, ":root");
const CINATRA = block(css, ".cinatra");

/** The `.cinatra` literal of a token, `:root` as fallback, `var()` followed. */
function hex(token, seen = new Set()) {
  if (seen.has(token)) throw new Error(`token cycle at ${token}`);
  seen.add(token);
  const raw = CINATRA.get(token) ?? ROOT.get(token);
  if (raw === undefined) throw new Error(`${token} is not declared in :root or .cinatra`);
  const alias = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(raw);
  if (alias) return hex(alias[1], seen);
  if (!/^#[0-9a-f]{6}$/i.test(raw)) throw new Error(`${token} resolves to ${raw}, not a 6-digit hex`);
  return raw.toLowerCase();
}

/** The selector of the default pack's light block (the neutral pack, light mode). */
const DEFAULT_PACK_LIGHT_SELECTOR = ':root[data-theme="neutral"]:not([data-mode="dark"])';
/** The selector of the default pack's dark block (the neutral pack, dark mode). */
const DEFAULT_PACK_DARK_SELECTOR = ':root[data-theme="neutral"][data-mode="dark"]';

/**
 * A reader for one default-pack block: the literal of a token, `var()`
 * followed inside the same block.
 */
function packReader(selector) {
  const values = block(css, selector);
  return function read(token, seen = new Set()) {
    if (seen.has(token)) throw new Error(`token cycle at ${token}`);
    seen.add(token);
    const raw = values.get(token);
    if (raw === undefined) throw new Error(`${token} is not declared in ${selector}`);
    const alias = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(raw);
    if (alias) return read(alias[1], seen);
    if (raw.includes("var(")) throw new Error(`${token} resolves to ${raw}, not a literal`);
    return raw;
  };
}

/** The default pack's light literal of a token (the wordmark ink). */
const neutralLight = packReader(DEFAULT_PACK_LIGHT_SELECTOR);

/**
 * The default pack's dark literal of a token. The crash page
 * (`src/app/global-error.tsx`) replaces the root layout and has no style
 * sheet, so it paints these values inline (cinatra#4729).
 */
const neutralDark = packReader(DEFAULT_PACK_DARK_SELECTOR);

const q = (v) => JSON.stringify(v);

export function render() {
  return `/**
 * GENERATED FILE. Do not edit by hand.
 *
 * Source: packages/design/src/tokens.css, the \`.cinatra\` palette resolved
 * through \`:root\`. Generator: packages/design/scripts/generate-brand-colors.mjs
 *   pnpm --filter ./packages/design build:colors   rewrite this file
 *   pnpm --filter ./packages/design check:colors   fail when it is stale
 * The check runs with the design gates (\`pnpm design:tokens:check\`).
 *
 * Cinatra brand color tokens for tech-stack-agnostic consumers: embed bundles,
 * third-party widgets, and any consumer that cannot read the CSS variables at
 * run time. CSS-aware consumers prefer the Tailwind utilities or the raw vars:
 *   className="bg-surface text-foreground border-line"
 *   style={{ background: 'var(--brand-mustard)' }}
 *
 * Three entries are RATIFIED LITERALS the CSS has no counterpart for
 * (\`accentHover\`, \`accentSoftHover\`, \`line\`); the generator header lists them
 * with their reasons.
 */

/**
 * The wordmark colour: the default pack's light \`--foreground\`, from
 * \`${DEFAULT_PACK_LIGHT_SELECTOR}\` in tokens.css.
 * The logo is ink only.
 */
export const WORDMARK_COLOR = ${q(neutralLight("--foreground"))} as const;

export const CINATRA_THEME = {
  background: ${q(hex("--background"))},
  foreground: ${q(hex("--foreground"))},
  /** Canonical desaturated indigo. Matches \`--primary\`. */
  accent: ${q(hex("--primary"))},
  /** Ratified literal: hand-tuned darker indigo for hover (no CSS token). */
  accentHover: ${q(RATIFIED.accentHover)},
  accentForeground: ${q(hex("--primary-foreground"))},
  accentSoft: ${q(hex("--accent-soft"))},
  /** Ratified literal: hand-tuned hover tint (no CSS token). */
  accentSoftHover: ${q(RATIFIED.accentSoftHover)},
  surface: ${q(hex("--surface"))},
  surfaceStrong: ${q(hex("--surface-strong"))},
  surfaceMuted: ${q(hex("--surface-muted"))},
  muted: ${q(hex("--muted-foreground"))},
  /** Ratified literal: navy hairline at ~8% alpha (\`--line\` is navy at 14%). */
  line: ${q(RATIFIED.line)},
  lineStrong: ${q(hex("--line-strong"))},
  sidebar: ${q(hex("--sidebar"))},
  /** Ink wordmark color for embed bundles: the default pack's light foreground. */
  wordmarkColor: WORDMARK_COLOR,
  /** Burgundy logo color — exclusive to \`.cinatra\` themed mode. */
  logoColor: ${q(hex("--logo-color"))},
  /** Brand red. */
  red: ${q(hex("--cinatra-red"))},
  /** Brand typography — Archivo is the Cinatra heading/wordmark font. */
  fontFamily: ${q(RATIFIED.fontFamily)},
} as const;

export const CINATRA_STATUS = {
  success: ${q(hex("--success"))},
  successForeground: ${q(hex("--success-foreground"))},
  warning: ${q(hex("--warning"))},
  warningForeground: ${q(hex("--warning-foreground"))},
  info: ${q(hex("--info"))},
  infoForeground: ${q(hex("--info-foreground"))},
  destructive: ${q(hex("--destructive"))},
  destructiveForeground: ${q(hex("--destructive-foreground"))},
} as const;

export const CINATRA_CHART_PALETTE = [
  ${q(hex("--chart-1"))}, // chart-1 indigo
  ${q(hex("--chart-2"))}, // chart-2 sea-green
  ${q(hex("--chart-3"))}, // chart-3 mustard
  ${q(hex("--chart-4"))}, // chart-4 burgundy
  ${q(hex("--chart-5"))}, // chart-5 red
] as const;

/**
 * The default pack's dark values (\`${DEFAULT_PACK_DARK_SELECTOR}\` in
 * tokens.css), for a surface that has no style sheet: the crash page
 * \`src/app/global-error.tsx\` replaces the root layout and paints these
 * values inline (cinatra#4729).
 */
export const DEFAULT_PACK_DARK = {
  background: ${q(neutralDark("--background"))},
  foreground: ${q(neutralDark("--foreground"))},
  card: ${q(neutralDark("--card"))},
  border: ${q(neutralDark("--border"))},
  mutedForeground: ${q(neutralDark("--muted-foreground"))},
  destructive: ${q(neutralDark("--destructive"))},
  primary: ${q(neutralDark("--primary"))},
  primaryForeground: ${q(neutralDark("--primary-foreground"))},
} as const;

export type CinatraTheme = typeof CINATRA_THEME;
export type CinatraStatus = typeof CINATRA_STATUS;
export type DefaultPackDark = typeof DEFAULT_PACK_DARK;
`;
}

const rel = relative(process.cwd(), OUT) || OUT;
const next = render();
if (process.argv.includes("--check")) {
  const current = readFileSync(OUT, "utf8");
  if (current === next) {
    console.log(`[generate-brand-colors] OK — ${rel} matches src/tokens.css`);
  } else {
    console.error(`[generate-brand-colors] STALE — ${rel} differs from what src/tokens.css gives; run: pnpm --filter ./packages/design build:colors`);
    process.exit(1);
  }
} else {
  writeFileSync(OUT, next);
  console.log(`[generate-brand-colors] wrote ${rel}`);
}
