import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import {
  WIDGET_THEME_DEFAULT_FORMAT,
  WIDGET_THEME_FORMAT,
  WIDGET_THEME_ROLES,
  negotiateWidgetThemeFormat,
  renderWidgetThemeCss,
  widgetThemeValues,
} from "../widget-theme";
import format1Golden from "./__fixtures__/widget-theme-format1.golden.json";

// The whole body, anchored: a consumer on a CMS server reads the file with
// this grammar and refuses anything else.
const BODY_RE =
  /^\/\* cinatra-widget-theme format=(\d+) pack=(neutral|retro) mode=light \*\/\n:root\{(--cinatra-widget-[a-z-]+:#[0-9a-f]{6}(?:;--cinatra-widget-[a-z-]+:#[0-9a-f]{6})*)\}\n$/;

// Format 2: the same light rule, then one dark rule in a media query.
const DECLS = "(--cinatra-widget-[a-z-]+:#[0-9a-f]{6}(?:;--cinatra-widget-[a-z-]+:#[0-9a-f]{6})*)";
const BODY_2_RE = new RegExp(
  "^\\/\\* cinatra-widget-theme format=2 pack=(neutral|retro) mode=light,dark \\*\\/\\n" +
    ":root\\{" + DECLS + "\\}\\n" +
    "@media \\(prefers-color-scheme: dark\\)\\{:root\\{" + DECLS + "\\}\\}\\n$",
);

function namesOf(declarations: string): string[] {
  return declarations.split(";").map((declaration) => declaration.split(":")[0]);
}

function darkValuesOf(set: OperatorThemeSet | null): Record<string, string> {
  return Object.fromEntries(widgetThemeValues(set, "dark"));
}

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
      expect(Number(match![1])).toBe(WIDGET_THEME_DEFAULT_FORMAT);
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

  it("keeps format 1 as the default, so an older plugin reads what it read before", () => {
    expect(WIDGET_THEME_DEFAULT_FORMAT).toBe(1);
    for (const set of [null, emptyOperatorTheme("neutral"), emptyOperatorTheme("retro")]) {
      expect(renderWidgetThemeCss(set, 1)).toBe(renderWidgetThemeCss(set));
      expect(renderWidgetThemeCss(set)).toMatch(BODY_RE);
    }
  });

  it("negotiates the format: none or unknown gives 1, 2 and above give the newest", () => {
    expect(WIDGET_THEME_FORMAT).toBe(2);
    expect(negotiateWidgetThemeFormat(null)).toBe(1);
    expect(negotiateWidgetThemeFormat("")).toBe(1);
    expect(negotiateWidgetThemeFormat("1")).toBe(1);
    expect(negotiateWidgetThemeFormat("x")).toBe(1);
    expect(negotiateWidgetThemeFormat("0")).toBe(1);
    expect(negotiateWidgetThemeFormat("2.5")).toBe(1);
    expect(negotiateWidgetThemeFormat("2")).toBe(2);
    expect(negotiateWidgetThemeFormat("7")).toBe(2);
  });

  it("gives the newest format for every whole number of 2 or more, 1000 and above included", () => {
    for (const param of ["2", "3", "99", "999", "1000", "1001", "65536", "02", "123456789012345678901234567890"]) {
      expect(negotiateWidgetThemeFormat(param), `format=${param}`).toBe(WIDGET_THEME_FORMAT);
    }
  });

  it("gives format 1 only when the parameter is absent, not a whole number, or 1", () => {
    for (const param of [null, undefined, "", "1", "01", "0", "-2", "+2", " 2", "2 ", "2.0", "2.5", "1e3", "0x2", "two"]) {
      expect(negotiateWidgetThemeFormat(param), `format=${String(param)}`).toBe(WIDGET_THEME_DEFAULT_FORMAT);
    }
  });

  it.each([null, emptyOperatorTheme("neutral"), emptyOperatorTheme("retro")])(
    "writes format 2 with a light rule and a dark rule, each with every role (%#)",
    (set) => {
      const body = renderWidgetThemeCss(set, 2);
      const match = body.match(BODY_2_RE);
      expect(match).not.toBeNull();
      expect(match![1]).toBe(set?.pack ?? "neutral");
      const roles = WIDGET_THEME_ROLES.map((role) => role.property);
      expect(namesOf(match![2])).toEqual(roles);
      expect(namesOf(match![3])).toEqual(roles);
      // The light rule of format 2 is the rule of format 1.
      expect(body).toContain(renderWidgetThemeCss(set, 1).split("\n")[1]);
    },
  );

  it("gives the default pack the stock neutral dark values", () => {
    expect(darkValuesOf(null)).toEqual({
      "--cinatra-widget-surface": "#171717",
      "--cinatra-widget-foreground": "#fafafa",
      "--cinatra-widget-border": "#2e2e2e",
      "--cinatra-widget-header": "#262626",
      "--cinatra-widget-muted-foreground": "#a1a1a1",
      "--cinatra-widget-hover": "#262626",
      "--cinatra-widget-hover-foreground": "#fafafa",
      "--cinatra-widget-frame": "#0a0a0a",
      "--cinatra-widget-launcher": "#171717",
      "--cinatra-widget-launcher-border": "#2e2e2e",
      "--cinatra-widget-logo": "#fafafa",
    });
  });

  it("takes an operator override for dark, and a shared one, in the dark values", () => {
    const set = emptyOperatorTheme("neutral");
    const dark = { ...set, overrides: { ...set.overrides, dark: { "--card": "#102030" } } };
    expect(darkValuesOf(dark)["--cinatra-widget-surface"]).toBe("#102030");
    expect(darkValuesOf(dark)["--cinatra-widget-launcher"]).toBe("#102030");
    const shared = { ...set, overrides: { ...set.overrides, shared: { "--foreground": "#223344" } } };
    expect(darkValuesOf(shared)["--cinatra-widget-foreground"]).toBe("#223344");
  });

  it("composites a translucent background over the base colour once in format 2: the frame is the page colour", () => {
    // From format 2 on the frame lies on the base, as the page does. Format 1 keeps the bytes of
    // the renderer before format 2, which lays the background over the page (so twice).
    const set = emptyOperatorTheme("neutral");
    const dark = { ...set, overrides: { ...set.overrides, dark: { "--background": "rgba(255,255,255,0.5)" } } };
    expect(widgetThemeValues(dark, "dark", 2).find(([p]) => p === "--cinatra-widget-frame")?.[1]).toBe("#808080");
    expect(renderWidgetThemeCss(dark, 2).split("@media")[1]).toContain(";--cinatra-widget-frame:#808080;");
    const light = withLight("neutral", { "--background": "rgba(0,0,0,0.5)" });
    expect(renderWidgetThemeCss(light, 2).split("@media")[0]).toContain(";--cinatra-widget-frame:#808080;");
    // Format 1: the value of main's renderer (and of the golden), the background laid twice.
    expect(renderWidgetThemeCss(light, 1)).toContain("--cinatra-widget-frame:#404040;");
    expect(widgetThemeValues(light, "light", 1).find(([p]) => p === "--cinatra-widget-frame")?.[1]).toBe("#404040");
  });

  it("does not take a light override in the dark values", () => {
    expect(darkValuesOf(withLight("neutral", { "--card": "#102030" }))["--cinatra-widget-surface"]).toBe("#171717");
  });

  it("never writes a character outside format 2, whatever a dark override holds", () => {
    const set = emptyOperatorTheme("neutral");
    const dark = { ...set, overrides: { ...set.overrides, dark: { "--card": "red}</style><script>" } } };
    expect(renderWidgetThemeCss(dark, 2)).toMatch(BODY_2_RE);
    expect(darkValuesOf(dark)["--cinatra-widget-surface"]).toBe("#171717");
  });

  it("writes format 1 byte for byte as the renderer before format 2 did (golden)", () => {
    const golden = format1Golden as unknown as {
      cases: Array<{ name: string; set: OperatorThemeSet | null; css: string }>;
    };
    expect(golden.cases.length).toBe(11);
    for (const { name, set, css } of golden.cases) {
      expect(renderWidgetThemeCss(set), name).toBe(css);
      expect(renderWidgetThemeCss(set, 1), name).toBe(css);
    }
  });
});
