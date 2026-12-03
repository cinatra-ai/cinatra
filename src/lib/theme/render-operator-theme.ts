// SERVER RENDER of the operator theme (cinatra#4730).
//
// The validated diff is written as one inline <style> in the document head,
// before first paint and with no client fetch, under fully qualified selectors:
//
//   :root[data-theme="<pack>"]                      the shared values
//   :root[data-theme="<pack>"][data-mode="light"]   the light values
//   :root[data-theme="<pack>"][data-mode="dark"]    the dark values
//
// `:root` is part of each selector on purpose. The pack's own blocks still key
// on the legacy root classes `.cinatra` and `.dark` (specificity 0,1,0, see
// src/lib/mode.ts); `:root[data-theme]` is 0,2,0 and `:root[data-theme][data-mode]`
// is 0,3,0, so the operator's values win over the pack in both modes whatever
// the order of the stylesheets, and a per-mode value wins over a shared one.
//
// Only validated values reach this file; the renderer still holds every name
// and value to the validator's character set, so a stored row that was edited
// by hand can never write a `}` or a `<` into the page.

import { CURRENT_THEME_PACK } from "@/lib/mode";
import { hasOperatorOverrides, type OperatorThemeSet, type TokenOverrides } from "./operator-theme";
import { PINNED_TOKEN_NAMES } from "./theme-pack-values";
import { isSafeCssValue } from "./validate-overrides";

export const OPERATOR_THEME_STYLE_ID = "cinatra-operator-theme";

function declarations(overrides: TokenOverrides): string[] {
  const out: string[] = [];
  for (const token of Object.keys(overrides).sort()) {
    const value = overrides[token];
    if (!PINNED_TOKEN_NAMES.has(token) || !isSafeCssValue(value)) continue;
    out.push(`${token}:${value}`);
  }
  return out;
}

/**
 * The CSS text of the operator theme, or `null` when no override is set so the
 * layout renders nothing and the page is byte-identical to today.
 */
export function renderOperatorThemeCss(set: OperatorThemeSet | null | undefined): string | null {
  if (!set || !hasOperatorOverrides(set)) return null;
  const pack = set.pack;
  const blocks: string[] = [];
  const shared = declarations(set.overrides.shared);
  if (shared.length > 0) {
    blocks.push(`:root[data-theme="${pack}"]{${shared.join(";")}}`);
  }
  for (const mode of ["light", "dark"] as const) {
    const values = declarations(set.overrides[mode]);
    if (values.length > 0) {
      blocks.push(`:root[data-theme="${pack}"][data-mode="${mode}"]{${values.join(";")}}`);
    }
  }
  return blocks.length > 0 ? blocks.join("\n") : null;
}

/** The pack the root carries: the stored one, or the build-time constant. */
export function themePackOf(set: OperatorThemeSet | null | undefined): string {
  return set?.pack ?? CURRENT_THEME_PACK;
}
