// MODE AND THEME ARE TWO AXES (cinatra#4727, epic #4725).
//
// Light or dark is the MODE. Which look paints it is the THEME PACK. The
// document root carries both: `data-mode="light|dark"`, written by next-themes
// from the person's stored preference (light, dark or system), and
// `data-theme="<pack>"`, written by the server layout (cinatra#4728): the
// person's stored pack, else the instance's stored pack, else the default.
//
// Two packs ship (cinatra#4728): `neutral`, the default, and `retro`, the
// earlier look. The token blocks in the design package key on the two root
// attributes; the application no longer sets the legacy classes `.cinatra` and
// `.dark` on the root.
//
// This module is plain TypeScript with no React, so the server layout can
// import the constants and the inline script below.

import type { ThemeProviderProps } from "next-themes";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

export type { Mode };

/** The packs the application ships, the default first. */
export const THEME_PACK_IDS = ["neutral", "retro"] as const;

/** The pack a root carries when nobody chose one (cinatra#4728). */
export const DEFAULT_THEME_PACK = "neutral";

/** The cookie that holds a person's own pack choice. A cookie, not local
 *  storage, so the server renders the chosen pack on the first paint. */
export const THEME_PACK_COOKIE = "cinatra-theme-pack";

/** One year: a person's pack choice outlives a session, like the stored mode. */
const THEME_PACK_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * The `document.cookie` string that stores a person's pack choice, or clears it
 * when the choice is `null` (the instance's pack applies again).
 */
export function themePackCookie(choice: (typeof THEME_PACK_IDS)[number] | null): string {
  return choice
    ? `${THEME_PACK_COOKIE}=${choice}; path=/; max-age=${THEME_PACK_COOKIE_MAX_AGE}; samesite=lax`
    : `${THEME_PACK_COOKIE}=; path=/; max-age=0; samesite=lax`;
}

/** True when the value names a pack the application ships. */
export function isShippedThemePack(value: unknown): value is (typeof THEME_PACK_IDS)[number] {
  return typeof value === "string" && (THEME_PACK_IDS as readonly string[]).includes(value);
}

/**
 * The pack the root carries: the person's choice when it names a shipped pack,
 * else the instance's stored pack, else the default. An unknown value at any
 * step is passed over, so a stale cookie never leaves the page unstyled.
 */
export function resolveThemePack(personChoice: string | null | undefined, instancePack: string | null | undefined): string {
  if (isShippedThemePack(personChoice)) return personChoice;
  if (isShippedThemePack(instancePack)) return instancePack;
  return DEFAULT_THEME_PACK;
}

/** The two mode values the provider may write on the root. */
export const MODES: readonly Mode[] = ["light", "dark"];

/** The localStorage key next-themes reads. Unchanged, so a stored preference survives. */
export const MODE_STORAGE_KEY = "theme";

/** The stored value the application wrote for light before this change. */
export const LEGACY_LIGHT_PREFERENCE = "cinatra";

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
 * The storage key of the embedded conversation's mode. The frame has no mode
 * switch, so nothing writes it: the frame always resolves `system`. A key of
 * its own keeps a choice that a person stored in the application out of the
 * frame, because the widget chrome around the frame follows the browser too.
 */
export const EMBED_MODE_STORAGE_KEY = "cinatra-embed-mode";

const EMBED_MODE_THEME_PROVIDER_PROPS = {
  ...MODE_THEME_PROVIDER_PROPS,
  storageKey: EMBED_MODE_STORAGE_KEY,
  defaultTheme: "system",
} satisfies Omit<ThemeProviderProps, "children">;

/**
 * The provider props for one pathname. The embedded conversation
 * (`/embed/assistant`, framed by a CMS page) follows the colour scheme that
 * the browser reports (`prefers-color-scheme`), as the widget chrome around it
 * does. Every other pathname gets the application's props: light as the
 * default for a person who never chose.
 */
export function modeThemeProviderPropsFor(
  pathname: string | null | undefined,
): typeof MODE_THEME_PROVIDER_PROPS | typeof EMBED_MODE_THEME_PROVIDER_PROPS {
  return pathname === "/embed/assistant" ? EMBED_MODE_THEME_PROVIDER_PROPS : MODE_THEME_PROVIDER_PROPS;
}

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
