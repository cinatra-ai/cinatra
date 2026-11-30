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
