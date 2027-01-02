// SERVER RENDER of the operator theme (cinatra#4730).
//
// The validated diff is written as one inline <style> in the document head,
// before first paint and with no client fetch, under fully qualified selectors:
//
//   html:root[data-theme="<pack>"][data-theme]                              shared  (0,3,1)
//   html:root[data-theme="<pack>"][data-theme]:not([data-mode="dark"])      light   (0,4,1)
//   html:root[data-theme="<pack>"][data-theme][data-mode="dark"]            dark    (0,4,1)
//
// The weights are on purpose. Since cinatra#4728 the pack blocks of the design
// package are `:root[data-theme="<pack>"]:not([data-mode="dark"])` and
// `:root[data-theme="<pack>"][data-mode="dark"]`, both 0,3,0. The type
// selector `html` and the repeated `[data-theme]` lift the shared values above
// either pack block, and a per-mode value above a shared one, whatever the
// order of the stylesheets. Light is "not dark", the same test the pack's own
// light block makes, so a root whose mode is not written yet takes light.
//
// A font role (cinatra#6708) is written on the pack face it reads, not on the
// role token: `--font-sans: var(--font-inter)` in the record becomes
// `--font-pack-sans:var(--font-inter)` here (see operator-fonts.ts). A value
// off the allowlist writes nothing.
//
// Only validated values reach this file; the renderer still holds every name
// and value to the validator's character set, so a stored row that was edited
// by hand can never write a `}` or a `<` into the page.

import { resolveThemePack } from "@/lib/mode";
import { fontFaceDeclaration, isFontRoleToken } from "./operator-fonts";
import { hasOperatorOverrides, type OperatorThemeSet, type TokenOverrides } from "./operator-theme";
import { PINNED_TOKEN_NAMES } from "./theme-pack-values";
import { isSafeCssValue } from "./validate-overrides";

export const OPERATOR_THEME_STYLE_ID = "cinatra-operator-theme";

function declarations(overrides: TokenOverrides): string[] {
  const out: string[] = [];
  for (const token of Object.keys(overrides).sort()) {
    const value = overrides[token];
    if (!PINNED_TOKEN_NAMES.has(token) || !isSafeCssValue(value)) continue;
    if (isFontRoleToken(token)) {
      const face = fontFaceDeclaration(token, value);
      if (face) out.push(`${face[0]}:${face[1]}`);
      continue;
    }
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
    blocks.push(`${operatorSelector(pack)}{${shared.join(";")}}`);
  }
  for (const mode of ["light", "dark"] as const) {
    const values = declarations(set.overrides[mode]);
    if (values.length > 0) {
      blocks.push(`${operatorSelector(pack, mode)}{${values.join(";")}}`);
    }
  }
  return blocks.length > 0 ? blocks.join("\n") : null;
}

/** The selector the operator's values for one pack (and one mode) are written under. */
export function operatorSelector(pack: string, mode?: "light" | "dark"): string {
  const base = `html:root[data-theme="${pack}"][data-theme]`;
  if (mode === "light") return `${base}:not([data-mode="dark"])`;
  if (mode === "dark") return `${base}[data-mode="dark"]`;
  return base;
}

/**
 * The pack the root carries: the person's own choice when it names a shipped
 * pack, else the instance's stored pack, else the default pack (neutral).
 */
export function themePackOf(set: OperatorThemeSet | null | undefined, personChoice: string | null = null): string {
  return resolveThemePack(personChoice, set?.pack ?? null);
}
