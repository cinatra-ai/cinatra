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
//   - in each rule, only the names of the roles of that format
//     (widgetThemeRolesOf), each at most once;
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
// THE FOCUS AND EDGE ROLES (format 2 only). The focus style of Input and
// Button is `focus-visible:border-ring focus-visible:ring-3
// focus-visible:ring-ring/30`: a border in the ring colour and a 3px halo of
// the ring at 30%. Two roles give it to the chrome:
//
//   - `--cinatra-widget-ring`: the `--ring` token at its own alpha (the
//     border of a focused control);
//   - `--cinatra-widget-ring-halo`: the ring at 30% (RING_HALO_ALPHA),
//     composited over the page (the 3px halo of the launcher and the
//     fallback button, which sit on the host page).
//
// The Popover draws its edge as a 1px ring of the foreground at 5% and no
// border. `--cinatra-widget-edge` is the foreground at 5% (EDGE_ALPHA),
// composited over the surface; the chrome uses it for the panel edge only.
// `--cinatra-widget-ring-halo-header` is the ring at 30% over the header
// ground: the halo of the header close, which sits on the header.
// `--cinatra-widget-hover-header` is the header ground mixed with 5% of the
// foreground in oklch (MUTED_HOVER_MIX): the hover of the header close, since
// the ghost hover ground equals the header ground in neutral light, neutral
// dark and retro dark, and is 1.03:1 from it in retro light: no hover shows.
//
// THE LAUNCHER EDGE. The launcher is the outline Button, which draws its
// border over the background. From format 2 on, `--cinatra-widget-launcher-
// border` is the border composited over the page (in dark: white at 10% over
// the background). Format 1 composites it over the card, as before.
// Format 1 has none of these roles, so its body stays byte for byte as before.
//
// The dark values are the pack's dark block with the operator's shared and
// dark overrides on top, as the instance composes its own dark mode. The host
// uses them when the visitor prefers dark.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

import { compositeOver, parseCssColor, type Rgba } from "@/lib/color-contrast";
import { oklchToSrgb, srgbToOklch, toHex } from "@/lib/theme/oklch";
import { packOfOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import { packValues, resolveTokenValue } from "@/lib/theme/theme-pack-values";

/**
 * The newest version of the format. A consumer refuses a version it does not
 * know. A new role needs no new version: a consumer leaves out a name it does
 * not know. A change of the grammar, or of the meaning of a name, raises it.
 * Format 2 added the dark rule and the ring, ring-halo and edge roles.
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
 * The alpha of the 3px halo of the focus ring: `focus-visible:ring-ring/30`
 * of Input and Button.
 */
export const RING_HALO_ALPHA = 0.3;

/**
 * The alpha of the edge of the panel: the Popover draws a 1px ring of the
 * foreground at 5% (`ring-1 ring-foreground/5`) and no border.
 */
export const EDGE_ALPHA = 0.05;

/**
 * The share of foreground in the hover of a control on a muted ground: the
 * stock secondary Button hovers to `color-mix(in oklch, var(--secondary),
 * var(--foreground) 5%)`. The header close sits on the muted header, where
 * the ghost hover (the accent token) would not show: accent equals muted in
 * neutral light, neutral dark and retro dark, and is 1.03:1 from it in retro
 * light.
 */
export const MUTED_HOVER_MIX = 0.05;

/**
 * The ground a role is composited over when its token is translucent. `base`
 * is the colour under the page itself (white in light, black in dark).
 */
type Ground = "base" | "page" | "surface" | "header";

type Role = {
  readonly property: string;
  readonly token: string;
  readonly ground: Ground;
  /** The first format version that writes the role. Absent: every version. */
  readonly since?: WidgetThemeFormat;
  /** A factor on the alpha of the token before it is composited. Absent: 1. */
  readonly alpha?: number;
  /** The ground from format 2 on, when it differs from `ground` (format 1 keeps its bytes). */
  readonly ground2?: Ground;
  /**
   * When set, the opaque token is mixed with this share of the opaque
   * foreground in oklch, as `color-mix(in oklch, token, foreground N%)`.
   */
  readonly mixForeground?: number;
};

/**
 * The closed list of roles: the custom property a host reads, the design token
 * it takes its value from, the ground under it, and the first format version
 * that writes it.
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
  { property: "--cinatra-widget-launcher-border", token: "--border", ground: "surface", ground2: "page" },
  { property: "--cinatra-widget-logo", token: "--foreground", ground: "surface" },
  { property: "--cinatra-widget-ring", token: "--ring", ground: "surface", since: 2 },
  { property: "--cinatra-widget-ring-halo", token: "--ring", ground: "page", since: 2, alpha: RING_HALO_ALPHA },
  { property: "--cinatra-widget-edge", token: "--foreground", ground: "surface", since: 2, alpha: EDGE_ALPHA },
  {
    property: "--cinatra-widget-ring-halo-header",
    token: "--ring",
    ground: "header",
    since: 2,
    alpha: RING_HALO_ALPHA,
  },
  {
    property: "--cinatra-widget-hover-header",
    token: "--muted",
    ground: "surface",
    since: 2,
    mixForeground: MUTED_HOVER_MIX,
  },
];

/** The roles that one format version writes, in the order of WIDGET_THEME_ROLES. */
export function widgetThemeRolesOf(format: WidgetThemeFormat): readonly Role[] {
  return WIDGET_THEME_ROLES.filter((role) => (role.since ?? 1) <= format);
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

function colourOf(values: Readonly<Record<string, string>>, token: string): Rgba | null {
  const resolved = resolveTokenValue(values, token);
  return resolved === null ? null : parseCssColor(resolved);
}

/**
 * `color-mix(in oklch, a, b t)` of two opaque colours: lightness, chroma and
 * hue are interpolated, the hue along the shorter arc. A grey has no hue, so
 * it takes the hue of the other colour, as CSS treats a powerless hue.
 */
function mixOklch(a: Rgba, b: Rgba, t: number): Rgba {
  const from = srgbToOklch(a);
  const to = srgbToOklch(b);
  const grey = 1e-4;
  const h1 = from.c < grey ? to.h : from.h;
  const h2 = to.c < grey ? h1 : to.h;
  let delta = h2 - h1;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return oklchToSrgb({
    l: from.l + (to.l - from.l) * t,
    c: from.c + (to.c - from.c) * t,
    h: (((h1 + delta * t) % 360) + 360) % 360,
  });
}

function opaque(colour: Rgba, ground: Rgba): Rgba {
  return colour.a >= 1 ? colour : { ...compositeOver(colour, ground), a: 1 };
}

/**
 * The value of each role of one format version for the theme the instance
 * runs, in one mode, in the order of WIDGET_THEME_ROLES. `set` is the stored
 * operator theme, or `null` for the default pack with no override. The
 * default format is the newest, so every role is in the result.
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
  const header = opaque(read("--muted") ?? surface, surface);
  const grounds: Record<Ground, Rgba> = { base, page, surface, header };

  const out: Array<[string, string]> = [];
  for (const role of widgetThemeRolesOf(format)) {
    const token = read(role.token);
    if (token === null) continue;
    const colour = role.alpha === undefined ? token : { ...token, a: token.a * role.alpha };
    const ground = format >= 2 && role.ground2 !== undefined ? role.ground2 : role.ground;
    const flat = opaque(colour, grounds[ground]);
    const share = role.mixForeground;
    const ink = share === undefined ? null : read("--foreground");
    const value = share === undefined || ink === null ? flat : mixOklch(flat, opaque(ink, surface), share);
    out.push([role.property, toHex(value)]);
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
