// MODE AND THEME ARE TWO AXES (cinatra#4727, epic #4725).
//
// Light or dark is the MODE. Which look paints it is the THEME PACK. The
// document root carries both: `data-mode="light|dark"`, written by next-themes
// from the person's stored preference (light, dark or system), and
// `data-theme="<pack>"`, a build-time constant until #4730 reads it from the
// instance. The one pack today is `retro`, the current look.
//
// TRANSITION. The palette blocks in @cinatra-ai/design (`.cinatra`, `.dark`),
// the structural rules in globals.css and hundreds of `dark:` utilities still
// key on the legacy root classes. Until #4728 migrates those selectors the
// classes stay on the root, in step with the mode: `cinatra` for light, `dark`
// for dark. Nothing a person sees changes in this phase.
//
// This module is plain TypeScript with no React, so the server layout can
// import the constants and the inline scripts below.

import type { ThemeProviderProps } from "next-themes";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

export type { Mode };

/** The pack that paints the current look. The only pack until #4728. */
export const CURRENT_THEME_PACK = "retro";

/** The two mode values the provider may write on the root. */
export const MODES: readonly Mode[] = ["light", "dark"];

/** The localStorage key next-themes reads. Unchanged, so a stored preference survives. */
export const MODE_STORAGE_KEY = "theme";

/** The stored value the application wrote for light before this change. */
export const LEGACY_LIGHT_PREFERENCE = "cinatra";

/** The root class each mode keeps during the transition (see the header). */
export const LEGACY_MODE_CLASS: Readonly<Record<Mode, string>> = {
  light: "cinatra",
  dark: "dark",
};

/**
 * The next-themes props that make the provider own the mode axis only:
 * `data-mode` on the root, `light` and `dark` as the two themes, `system`
 * resolved to one of them, light as the default for a person who never chose.
 */
export const MODE_THEME_PROVIDER_PROPS = {
  attribute: "data-mode",
  storageKey: MODE_STORAGE_KEY,
  themes: [...MODES],
  defaultTheme: "light",
  enableSystem: true,
} satisfies Omit<ThemeProviderProps, "children">;

/**
 * The stored preference a person's browser holds, read as a mode preference:
 * the legacy `cinatra` reads as `light`; `light`, `dark` and `system` stay;
 * anything else is left alone for next-themes to resolve as it always did.
 */
export function migrateStoredModePreference(stored: string | null): string | null {
  return stored === LEGACY_LIGHT_PREFERENCE ? "light" : stored;
}

/**
 * Inline script for `<head>`: runs BEFORE next-themes' own anti-flicker script
 * reads localStorage, so a stored `cinatra` is already `light` when it does.
 * next-themes writes the stored value on the root unchecked; without this step
 * a returning person would open with `data-mode="cinatra"`.
 */
export const STORED_MODE_MIGRATION_SCRIPT =
  `(function(){try{var k=${JSON.stringify(MODE_STORAGE_KEY)},v=localStorage.getItem(k);` +
  `if(v===${JSON.stringify(LEGACY_LIGHT_PREFERENCE)})localStorage.setItem(k,"light")}catch(e){}})()`;

/** The legacy root classes for a mode: the one to add and the one to drop. */
export function applyLegacyModeClasses(
  root: { classList: { add(...names: string[]): void; remove(...names: string[]): void } },
  mode: Mode,
): void {
  root.classList.remove(LEGACY_MODE_CLASS.light, LEGACY_MODE_CLASS.dark);
  root.classList.add(LEGACY_MODE_CLASS[mode]);
}

/**
 * Inline script rendered right after next-themes' script: reads the
 * `data-mode` the provider's script just wrote and paints the legacy class
 * before first paint, so the palette blocks that still key on `.cinatra` and
 * `.dark` apply from the first frame. The effect in `LegacyModeClasses` keeps
 * the class in step after hydration; both do what `applyLegacyModeClasses` does.
 */
export const LEGACY_MODE_CLASS_SYNC_SCRIPT =
  `(function(){var r=document.documentElement,d=r.getAttribute("data-mode")==="dark";` +
  `r.classList.remove(${JSON.stringify(LEGACY_MODE_CLASS.light)},${JSON.stringify(LEGACY_MODE_CLASS.dark)});` +
  `r.classList.add(d?${JSON.stringify(LEGACY_MODE_CLASS.dark)}:${JSON.stringify(LEGACY_MODE_CLASS.light)})})()`;
