// THE OPERATOR LAYER (cinatra#4730, epic #4725).
//
// One record per instance: the pack the instance runs, a DIFF of token values
// on top of that pack (shared across modes, or one value per mode), and the
// branding slot. The record is stored once (src/lib/theme/operator-theme-store.ts),
// validated on every write (validate-overrides.ts) and rendered on the server
// as an inline <style> under the root attributes (render-operator-theme.ts).
//
// This module is plain TypeScript with no React and no server import, so the
// validator, the renderer, the route handler and the admin screen share it.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import { DEFAULT_THEME_PACK, THEME_PACK_IDS } from "@/lib/mode";

/** The packs an instance may run: `neutral` (the default) and `retro`, the
 *  earlier look (cinatra#4728, src/lib/mode.ts). */
export const THEME_PACKS = THEME_PACK_IDS;
export type ThemePack = (typeof THEME_PACKS)[number];

/** Token name -> CSS value, as the operator wrote it. */
export type TokenOverrides = Readonly<Record<string, string>>;

export type OperatorBranding = {
  /** The product name shown in the title. */
  name?: string;
  /** The mark (a square logo) that replaces the Cinatra mark in the shell head. */
  markUrl?: string;
  /** The wordmark (a wide logo) that replaces the Cinatra lockup where it fits. */
  wordmarkUrl?: string;
  /** The mark for the dark mode. Where it is not set, the dark mode shows `markUrl`. */
  darkMarkUrl?: string;
  /** The wordmark for the dark mode. Where it is not set, the dark mode shows `wordmarkUrl`. */
  darkWordmarkUrl?: string;
  /** The icon of the browser tab. Where it is not set, the tab shows the Cinatra icon. */
  faviconUrl?: string;
};

/** The URL fields of the branding slot, in the order the validator reads them. */
export const BRANDING_URL_FIELDS = ["markUrl", "wordmarkUrl", "darkMarkUrl", "darkWordmarkUrl", "faviconUrl"] as const;

export type OperatorThemeOverrides = {
  /** Values that hold in both modes. */
  shared: TokenOverrides;
  /** Values for one mode only. */
  light: TokenOverrides;
  dark: TokenOverrides;
};

export type OperatorThemeSet = {
  pack: ThemePack;
  overrides: OperatorThemeOverrides;
  branding: OperatorBranding;
};

export const OVERRIDE_SCOPES = ["shared", "light", "dark"] as const;
export type OverrideScope = (typeof OVERRIDE_SCOPES)[number];

export const MODES_FOR_VALIDATION: readonly Mode[] = ["light", "dark"];

/**
 * THE TOKEN NAMES A STORED RECORD IS WRITTEN IN (cinatra#5902).
 *
 * Version 2: `--muted` is the muted ground, as in shadcn, and the muted ink is
 * `--muted-foreground`. A record with no version is older: there `--muted` was
 * the muted ink, and `--muted-foreground` read it.
 *
 * Version 3: `--accent` is the hover ground, as in shadcn, and the brand colour
 * is `--primary`. In an older record `--accent` was the brand colour, and
 * `--primary` read it where the pack stated no value of its own.
 *
 * Version 4: the standard shadcn names hold the values, and the Cinatra names
 * read them: `--surface` reads `--card`, `--surface-strong` reads `--popover`,
 * `--surface-muted` reads `--muted`, `--accent-soft` reads `--accent` and
 * `--line` reads `--border`. In an older record each standard name read its
 * Cinatra name.
 *
 * Version 5: `--input` holds the control boundary, and `--line-control` reads
 * it. In an older record `--input` read `--line-control`.
 */
export const TOKEN_NAMES_VERSION = 5;

/**
 * One renamed role: the name an older record used, and the name that holds the
 * role now. With `fromReadsTo` the old name still exists and reads the new one.
 */
type RenamedToken = { since: number; from: string; to: string; fromReadsTo?: true };

const RENAMED_TOKENS: readonly RenamedToken[] = [
  { since: 2, from: "--muted", to: "--muted-foreground" },
  { since: 3, from: "--accent", to: "--primary" },
  { since: 4, from: "--surface", to: "--card", fromReadsTo: true },
  { since: 4, from: "--surface-strong", to: "--popover", fromReadsTo: true },
  { since: 4, from: "--surface-muted", to: "--muted", fromReadsTo: true },
  { since: 4, from: "--accent-soft", to: "--accent", fromReadsTo: true },
  { since: 4, from: "--line", to: "--border", fromReadsTo: true },
  { since: 5, from: "--line-control", to: "--input", fromReadsTo: true },
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The pack that an instance runs: the pack of the stored operator theme, or
 * the default pack when no theme is stored. Code outside `src/lib/theme/`
 * calls this and never names a pack itself (`scan-theme-names` holds that).
 */
export function packOfOperatorTheme(set: OperatorThemeSet | null | undefined): ThemePack {
  return set?.pack ?? DEFAULT_THEME_PACK;
}

/**
 * A stored record in the current token names. A record that carries the
 * current `tokenNames` is returned as it is. In an older record the value
 * under an old name moves to the name that holds the role now.
 * The old cascade holds: a value the record already names for the new name, in
 * that scope or in `shared`, wins over the moved value, as it did when the
 * new name read the old one only where nothing set it.
 * Where the old name still exists and reads the new one, a record that names
 * both keeps both: each name keeps the value it had. One case cannot be kept: a
 * record that names only the standard name of a version 4 or 5 pair. There the
 * Cinatra name kept the pack value; it now follows the standard name.
 */
export function withCurrentTokenNames(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const version = typeof raw.tokenNames === "number" ? raw.tokenNames : 1;
  if (version >= TOKEN_NAMES_VERSION) return raw;
  if (!isPlainRecord(raw.overrides)) return raw;
  let scopes: Record<string, unknown> = raw.overrides;
  for (const { since, from, to, fromReadsTo } of RENAMED_TOKENS) {
    if (version >= since) continue;
    const current: Record<string, unknown> = scopes;
    const shared = isPlainRecord(current.shared) ? current.shared[to] : undefined;
    const setInAMode = OVERRIDE_SCOPES.some((scope) => {
      const values = current[scope];
      return scope !== "shared" && isPlainRecord(values) && to in values;
    });
    const next: Record<string, unknown> = { ...current };
    for (const scope of OVERRIDE_SCOPES) {
      const values = current[scope];
      if (!isPlainRecord(values) || !(from in values)) continue;
      const { [from]: moved, ...rest } = values;
      const alreadySet = to in rest || (scope !== "shared" && shared !== undefined);
      if (!fromReadsTo) next[scope] = alreadySet ? rest : { ...rest, [to]: moved };
      else if (alreadySet) continue;
      // A mode that sets the new name must not move the old name of `shared` with it.
      else next[scope] = scope === "shared" && setInAMode ? { ...values, [to]: moved } : { ...rest, [to]: moved };
    }
    scopes = next;
  }
  return { ...raw, overrides: scopes };
}

export function emptyOperatorTheme(pack: ThemePack = DEFAULT_THEME_PACK): OperatorThemeSet {
  return { pack, overrides: { shared: {}, light: {}, dark: {} }, branding: {} };
}

export function isThemePack(value: unknown): value is ThemePack {
  return typeof value === "string" && (THEME_PACKS as readonly string[]).includes(value);
}

/** True when at least one override or one branding field is set. */
export function hasOperatorOverrides(set: OperatorThemeSet | null | undefined): boolean {
  if (!set) return false;
  return OVERRIDE_SCOPES.some((scope) => Object.keys(set.overrides[scope]).length > 0);
}

export function hasOperatorBranding(set: OperatorThemeSet | null | undefined): boolean {
  if (!set) return false;
  const { branding } = set;
  return Boolean(branding.name || BRANDING_URL_FIELDS.some((field) => branding[field]));
}

/**
 * The icons of the page head. With a favicon in the slot, the root layout
 * gives Next this value as `metadata.icons`, and Next then omits the static
 * Cinatra icons (`src/app/icon.svg`, `src/app/apple-icon.png`). Without a
 * favicon the value is undefined, and the static icons stay as shipped.
 */
export function operatorIconsOf(branding: OperatorBranding | null | undefined): { icon: string } | undefined {
  const url = branding?.faviconUrl;
  return url ? { icon: url } : undefined;
}

/**
 * The value a token takes in one mode after the operator diff: the per-mode
 * value wins over the shared one; a token not in the diff is undefined.
 */
export function overrideFor(set: OperatorThemeSet, token: string, mode: Mode): string | undefined {
  return set.overrides[mode][token] ?? set.overrides.shared[token];
}

/** Every token the diff names, in a stable order. */
export function overriddenTokens(set: OperatorThemeSet): string[] {
  const names = new Set<string>();
  for (const scope of OVERRIDE_SCOPES) {
    for (const token of Object.keys(set.overrides[scope])) names.add(token);
  }
  return [...names].sort();
}
