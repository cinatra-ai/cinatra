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
};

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
 */
export const TOKEN_NAMES_VERSION = 2;

const LEGACY_MUTED_INK = "--muted";
const MUTED_INK = "--muted-foreground";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A stored record in the current token names. A record that carries
 * `tokenNames: 2` (or later) is returned as it is. In an older record a
 * `--muted` value was the muted ink, so it moves to `--muted-foreground`.
 * The old cascade holds: a `--muted-foreground` the record already names, in
 * that scope or in `shared`, wins over the moved value, as it did when
 * `--muted-foreground` read `--muted` only where nothing set it.
 */
export function withCurrentTokenNames(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  if (typeof raw.tokenNames === "number" && raw.tokenNames >= TOKEN_NAMES_VERSION) return raw;
  if (!isPlainRecord(raw.overrides)) return raw;
  const scopes = raw.overrides;
  const sharedInk = isPlainRecord(scopes.shared) ? scopes.shared[MUTED_INK] : undefined;
  const next: Record<string, unknown> = { ...scopes };
  for (const scope of OVERRIDE_SCOPES) {
    const values = scopes[scope];
    if (!isPlainRecord(values) || !(LEGACY_MUTED_INK in values)) continue;
    const { [LEGACY_MUTED_INK]: ink, ...rest } = values;
    const alreadySet = MUTED_INK in rest || (scope !== "shared" && sharedInk !== undefined);
    next[scope] = alreadySet ? rest : { ...rest, [MUTED_INK]: ink };
  }
  return { ...raw, overrides: next };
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
  const { name, markUrl, wordmarkUrl } = set.branding;
  return Boolean(name || markUrl || wordmarkUrl);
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
