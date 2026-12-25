import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import {
  WIDGET_THEME_FORMAT,
  WIDGET_THEME_ROLES,
  renderWidgetThemeCss,
  widgetThemeValues,
} from "../widget-theme";

// The whole body, anchored: a consumer on a CMS server reads the file with
// this grammar and refuses anything else.
const BODY_RE =
  /^\/\* cinatra-widget-theme format=(\d+) pack=(neutral|retro) mode=light \*\/\n:root\{(--cinatra-widget-[a-z-]+:#[0-9a-f]{6}(?:;--cinatra-widget-[a-z-]+:#[0-9a-f]{6})*)\}\n$/;

function valuesOf(set: OperatorThemeSet | null): Record<string, string> {
  return Object.fromEntries(widgetThemeValues(set));
}

function withLight(pack: "neutral" | "retro", light: Record<string, string>): OperatorThemeSet {
  const set = emptyOperatorTheme(pack);
  return { ...set, overrides: { ...set.overrides, light } };
}

describe("the widget theme", () => {
  it("names each role once, under the widget prefix", () => {
    const names = WIDGET_THEME_ROLES.map((role) => role.property);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^--cinatra-widget-[a-z-]+$/);
  });

  it.each([null, emptyOperatorTheme("neutral"), emptyOperatorTheme("retro")])(
    "writes the strict format with every role (%#)",
    (set) => {
      const body = renderWidgetThemeCss(set);
      const match = body.match(BODY_RE);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBe(WIDGET_THEME_FORMAT);
      expect(match![2]).toBe(set?.pack ?? "neutral");
      const names = match![3].split(";").map((declaration) => declaration.split(":")[0]);
      expect(names).toEqual(WIDGET_THEME_ROLES.map((role) => role.property));
    },
  );

  it("gives the default pack when no theme is stored", () => {
    expect(renderWidgetThemeCss(null)).toBe(renderWidgetThemeCss(emptyOperatorTheme("neutral")));
    const values = valuesOf(null);
    expect(values["--cinatra-widget-surface"]).toBe("#ffffff");
    expect(values["--cinatra-widget-frame"]).toBe("#ffffff");
    expect(values["--cinatra-widget-foreground"]).toBe("#0a0a0a");
  });

  it("gives the retro pack its own values", () => {
    const values = valuesOf(emptyOperatorTheme("retro"));
    expect(values["--cinatra-widget-surface"]).toBe("#f7f7f3");
    expect(values["--cinatra-widget-foreground"]).toBe("#15213a");
    expect(values["--cinatra-widget-muted-foreground"]).toBe("#5a6477");
  });

  it("composites a translucent token over the surface, so each value is opaque", () => {
    // retro `--border` is rgba(21, 33, 58, 0.14) on the card #f7f7f3.
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-border"]).toBe("#d7d9d9");
  });

  it("takes an operator override for light, and a shared one", () => {
    expect(valuesOf(withLight("neutral", { "--card": "#102030" }))["--cinatra-widget-surface"]).toBe("#102030");
    const set = emptyOperatorTheme("neutral");
    const shared = { ...set, overrides: { ...set.overrides, shared: { "--foreground": "#223344" } } };
    expect(valuesOf(shared)["--cinatra-widget-foreground"]).toBe("#223344");
    expect(valuesOf(shared)["--cinatra-widget-logo"]).toBe("#223344");
  });

  it("does not take a dark override", () => {
    const set = emptyOperatorTheme("neutral");
    const dark = { ...set, overrides: { ...set.overrides, dark: { "--card": "#102030" } } };
    expect(valuesOf(dark)["--cinatra-widget-surface"]).toBe("#ffffff");
  });

  it("keeps the pack value when an override is in a notation it cannot read", () => {
    const values = valuesOf(withLight("neutral", { "--card": "color-mix(in oklch, red, blue)" }));
    expect(values["--cinatra-widget-surface"]).toBe("#ffffff");
  });

  it("never writes a character outside the format, whatever an override holds", () => {
    const body = renderWidgetThemeCss(withLight("neutral", { "--card": "red}</style><script>" }));
    expect(body).toMatch(BODY_RE);
  });
});
