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
//   - one `:root{...}` rule with the light values;
//   - format 2 only: one `@media (prefers-color-scheme: dark){:root{...}}`
//     rule with the dark values;
//   - in each rule, only the names of WIDGET_THEME_ROLES, each at most once;
//   - each value an opaque sRGB colour, written `#rrggbb`.
//
// The two versions, byte for byte (the values are shortened here):
//
//   format 1   /* cinatra-widget-theme format=1 pack=neutral mode=light */\n
//              :root{--cinatra-widget-surface:#ffffff;...}\n
//
//   format 2   /* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n
//              :root{--cinatra-widget-surface:#ffffff;...}\n
//              @media (prefers-color-scheme: dark){:root{--cinatra-widget-surface:#171717;...}}\n
//
// VERSION NEGOTIATION. A consumer asks for the version it reads with the
// query parameter `format`. Every whole number of 2 or more gets the newest
// version. A request without it, with 1, or with a value that is not a whole
// number gets format 1, because the plugins released before format 2 send no
// parameter and refuse any other version. An instance released before format 2 ignores the parameter and
// sends format 1, so a new consumer reads both.
//
// A translucent token (a border stated as an alpha) is composited over the
// ground it lies on, so the consumer never needs colour maths. A role whose
// token does not resolve to a colour this module can read is left out; the
// consumer keeps its own fallback for that role.
//
// The dark values are the pack's dark block with the operator's shared and
// dark overrides on top, as the instance composes its own dark mode. The host
// uses them when the visitor prefers dark.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

import { compositeOver, parseCssColor, type Rgba } from "@/lib/color-contrast";
import { toHex } from "@/lib/theme/oklch";
import { packOfOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import { packValues, resolveTokenValue } from "@/lib/theme/theme-pack-values";

/**
 * The newest version of the format. A consumer refuses a version it does not
 * know. A new role needs no new version: a consumer leaves out a name it does
 * not know. A change of the grammar, or of the meaning of a name, raises it.
 * Format 2 added the dark rule.
 */
export const WIDGET_THEME_FORMAT = 2;

/** The version a request gets when it names none: the plugins released before format 2. */
export const WIDGET_THEME_DEFAULT_FORMAT = 1;

export type WidgetThemeFormat = 1 | 2;

/**
 * The version to serve for the `format` query parameter of a request. Every
 * whole number of 2 or more (decimal digits only, of any length) gives the
 * newest version: the consumer then reads the version in the body and keeps
 * its fallback if it does not know it. No parameter, a value that is not a
 * whole number, or 1 gives the default.
 */
export function negotiateWidgetThemeFormat(param: string | null | undefined): WidgetThemeFormat {
  if (typeof param !== "string" || !/^[0-9]+$/.test(param)) return WIDGET_THEME_DEFAULT_FORMAT;
  const digits = param.replace(/^0+/, "");
  // Compare as text, so a number of any length never loses precision.
  return digits.length > 1 || Number(digits) >= 2 ? WIDGET_THEME_FORMAT : WIDGET_THEME_DEFAULT_FORMAT;
}

/**
 * The ground a role is composited over when its token is translucent. `base`
 * is the colour under the page itself (white in light, black in dark).
 */
type Ground = "base" | "page" | "surface";

type Role = {
  readonly property: string;
  readonly token: string;
  readonly ground: Ground;
  /** The ground from format 2 on, when it differs from `ground` (format 1 keeps its bytes). */
  readonly ground2?: Ground;
};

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
  // The frame is the background token. Format 1 lays it over the page, which
  // is that same background over the base, so a translucent background counts
  // twice there; format 1 keeps those bytes for the plugins released before
  // format 2. From format 2 on it lies on the base, as the page does.
  { property: "--cinatra-widget-frame", token: "--background", ground: "page", ground2: "base" },
  { property: "--cinatra-widget-launcher", token: "--card", ground: "page" },
  { property: "--cinatra-widget-launcher-border", token: "--border", ground: "surface" },
  { property: "--cinatra-widget-logo", token: "--foreground", ground: "surface" },
];

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

function colourOf(values: Readonly<Record<string, string>>, token: string): Rgba | null {
  const resolved = resolveTokenValue(values, token);
  return resolved === null ? null : parseCssColor(resolved);
}

function opaque(colour: Rgba, ground: Rgba): Rgba {
  return colour.a >= 1 ? colour : { ...compositeOver(colour, ground), a: 1 };
}

/**
 * The value of each role for the theme the instance runs, in one mode, in the
 * order of WIDGET_THEME_ROLES. `set` is the stored operator theme, or `null`
 * for the default pack with no override. `format` is the format version the
 * values are written in: a role with `ground2` takes that ground from format 2
 * on.
 */
export function widgetThemeValues(
  set: OperatorThemeSet | null | undefined,
  mode: Mode = "light",
  format: WidgetThemeFormat = WIDGET_THEME_FORMAT,
): Array<[property: string, hex: string]> {
  const pack = packOfOperatorTheme(set);
  const packOnly = packValues(pack, mode);
  const values = set ? { ...packOnly, ...set.overrides.shared, ...set.overrides[mode] } : packOnly;
  const base = mode === "dark" ? BLACK : WHITE;

  // A token the operator set to a notation this module cannot read falls back
  // to the value of the pack, so one unreadable override never drops a role.
  const read = (token: string): Rgba | null => colourOf(values, token) ?? colourOf(packOnly, token);

  const page = opaque(read("--background") ?? base, base);
  const surface = opaque(read("--card") ?? page, page);
  const grounds: Record<Ground, Rgba> = { base, page, surface };

  const out: Array<[string, string]> = [];
  for (const role of WIDGET_THEME_ROLES) {
    const colour = read(role.token);
    if (colour === null) continue;
    const ground = format >= 2 && role.ground2 !== undefined ? role.ground2 : role.ground;
    out.push([role.property, toHex(opaque(colour, grounds[ground]))]);
  }
  return out;
}

function ruleOf(values: Array<[string, string]>): string {
  return `:root{${values.map(([property, hex]) => `${property}:${hex}`).join(";")}}`;
}

/**
 * The CSS text of the widget theme in one format version. Format 1 (the
 * default) is one comment line and the light rule. Format 2 adds the dark
 * rule in a `prefers-color-scheme` media query.
 */
export function renderWidgetThemeCss(
  set: OperatorThemeSet | null | undefined,
  format: WidgetThemeFormat = WIDGET_THEME_DEFAULT_FORMAT,
): string {
  const pack = packOfOperatorTheme(set);
  const light = ruleOf(widgetThemeValues(set, "light", format));
  if (format === 1) {
    return `/* cinatra-widget-theme format=1 pack=${pack} mode=light */\n${light}\n`;
  }
  const dark = ruleOf(widgetThemeValues(set, "dark", format));
  return (
    `/* cinatra-widget-theme format=2 pack=${pack} mode=light,dark */\n${light}\n` +
    `@media (prefers-color-scheme: dark){${dark}}\n`
  );
}
