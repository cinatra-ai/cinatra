// THE WIDGET THEME (the chrome a host page draws around the embed frame).
//
// A CMS page draws the launcher and the panel header of the assistant itself;
// the frame inside is this application. The chrome has to show the colours of
// the theme the instance runs, and the host has no access to the design tokens.
// This module resolves a small, closed set of colour roles from the tokens of
// the instance pack (operator overrides included) and writes them as one CSS
// rule of custom properties.
//
// The format is strict on purpose, because a consumer reads it by machine:
//
//   - one comment line with the format version and the pack;
//   - one `:root{...}` rule;
//   - only the names of WIDGET_THEME_ROLES, each at most once;
//   - each value an opaque sRGB colour, written `#rrggbb`.
//
// A translucent token (a border stated as an alpha) is composited over the
// ground it lies on, so the consumer never needs colour maths. A role whose
// token does not resolve to a colour this module can read is left out; the
// consumer keeps its own fallback for that role.
//
// Light mode only: the frame starts in light on a host page. How the panel
// takes dark is a separate decision; when it is made, the format version rises.

import { compositeOver, parseCssColor, type Rgba } from "@/lib/color-contrast";
import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { toHex } from "@/lib/theme/oklch";
import type { OperatorThemeSet } from "@/lib/theme/operator-theme";
import { packValues, resolveTokenValue } from "@/lib/theme/theme-pack-values";

/**
 * The version of the format. A consumer refuses a version it does not know.
 * A new role needs no new version: a consumer leaves out a name it does not
 * know. A change of the grammar, or of the meaning of a name, raises it.
 */
export const WIDGET_THEME_FORMAT = 1;

/** The ground a role is composited over when its token is translucent. */
type Ground = "page" | "surface";

type Role = { readonly property: string; readonly token: string; readonly ground: Ground };

/**
 * The closed list of roles: the custom property a host reads, the design token
 * it takes its value from, and the ground under it.
 */
export const WIDGET_THEME_ROLES: readonly Role[] = [
  { property: "--cinatra-widget-surface", token: "--card", ground: "page" },
  { property: "--cinatra-widget-foreground", token: "--foreground", ground: "surface" },
  { property: "--cinatra-widget-border", token: "--border", ground: "surface" },
  { property: "--cinatra-widget-header", token: "--muted", ground: "surface" },
  { property: "--cinatra-widget-muted-foreground", token: "--muted-foreground", ground: "surface" },
  { property: "--cinatra-widget-hover", token: "--accent", ground: "surface" },
  { property: "--cinatra-widget-hover-foreground", token: "--accent-foreground", ground: "surface" },
  { property: "--cinatra-widget-frame", token: "--background", ground: "page" },
  { property: "--cinatra-widget-launcher", token: "--card", ground: "page" },
  { property: "--cinatra-widget-launcher-border", token: "--border", ground: "surface" },
  { property: "--cinatra-widget-logo", token: "--foreground", ground: "surface" },
];

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

function colourOf(values: Readonly<Record<string, string>>, token: string): Rgba | null {
  const resolved = resolveTokenValue(values, token);
  return resolved === null ? null : parseCssColor(resolved);
}

function opaque(colour: Rgba, ground: Rgba): Rgba {
  return colour.a >= 1 ? colour : { ...compositeOver(colour, ground), a: 1 };
}

/**
 * The value of each role for the theme the instance runs, in the order of
 * WIDGET_THEME_ROLES. `set` is the stored operator theme, or `null` for the
 * default pack with no override.
 */
export function widgetThemeValues(set: OperatorThemeSet | null | undefined): Array<[property: string, hex: string]> {
  const pack = set?.pack ?? DEFAULT_THEME_PACK;
  const packOnly = packValues(pack, "light");
  const values = set ? { ...packOnly, ...set.overrides.shared, ...set.overrides.light } : packOnly;

  // A token the operator set to a notation this module cannot read falls back
  // to the value of the pack, so one unreadable override never drops a role.
  const read = (token: string): Rgba | null => colourOf(values, token) ?? colourOf(packOnly, token);

  const page = opaque(read("--background") ?? WHITE, WHITE);
  const surface = opaque(read("--card") ?? page, page);

  const out: Array<[string, string]> = [];
  for (const role of WIDGET_THEME_ROLES) {
    const colour = read(role.token);
    if (colour === null) continue;
    out.push([role.property, toHex(opaque(colour, role.ground === "page" ? page : surface))]);
  }
  return out;
}

/** The CSS text of the widget theme: one comment line and one rule. */
export function renderWidgetThemeCss(set: OperatorThemeSet | null | undefined): string {
  const pack = set?.pack ?? DEFAULT_THEME_PACK;
  const declarations = widgetThemeValues(set).map(([property, hex]) => `${property}:${hex}`);
  return `/* cinatra-widget-theme format=${WIDGET_THEME_FORMAT} pack=${pack} mode=light */\n:root{${declarations.join(";")}}\n`;
}
