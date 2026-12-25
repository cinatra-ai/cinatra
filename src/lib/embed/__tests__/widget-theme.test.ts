import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import {
  WIDGET_THEME_DEFAULT_FORMAT,
  WIDGET_THEME_FORMAT,
  WIDGET_THEME_ROLES,
  negotiateWidgetThemeFormat,
  widgetThemeRolesOf,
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
      expect(names).toEqual(widgetThemeRolesOf(1).map((role) => role.property));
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
      // The light rule of format 2 is the rule of format 1, then the roles that format 2 added. The one
      // exception: format 2 composites the launcher edge over the page (the outline Button), format 1 over
      // the card; with an opaque border (the neutral pack) the two are the same.
      const format1Rule = renderWidgetThemeCss(set, 1).split("\n")[1];
      const light2Rule = body.split("\n")[1];
      const noEdge = (rule: string) => rule.replace(/--cinatra-widget-launcher-border:#[0-9a-f]{6}/, "");
      expect(noEdge(light2Rule).startsWith(noEdge(format1Rule).slice(0, -1) + ";")).toBe(true);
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
      "--cinatra-widget-launcher-border": "#232323",
      "--cinatra-widget-logo": "#fafafa",
      "--cinatra-widget-ring": "#8fb0cc",
      "--cinatra-widget-ring-halo": "#323c44",
      "--cinatra-widget-edge": "#222222",
      "--cinatra-widget-ring-halo-header": "#464f58",
      "--cinatra-widget-hover-header": "#2f2f2f",
    });
  });

  it("adds the halo of the focus ring and the panel edge in format 2 only", () => {
    const added = ["--cinatra-widget-ring", "--cinatra-widget-ring-halo", "--cinatra-widget-edge", "--cinatra-widget-ring-halo-header",
      "--cinatra-widget-hover-header"];
    const format2Only = WIDGET_THEME_ROLES.filter((role) => role.since === 2).map((role) => role.property);
    expect(format2Only).toEqual(added);
    for (const set of [null, emptyOperatorTheme("retro")]) {
      for (const name of added) expect(renderWidgetThemeCss(set, 1)).not.toContain(name);
    }
  });

  it("gives the halo as the ring at 30% over the page, where the launcher and the fallback button sit", () => {
    // focus-visible:ring-ring/30 over the white page, and over the dark page (#0a0a0a).
    expect(valuesOf(null)["--cinatra-widget-ring-halo"]).toBe("#c7d1d9");
    expect(darkValuesOf(null)["--cinatra-widget-ring-halo"]).toBe("#323c44");
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring-halo"]).toBe("#b9c0cd");
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring-halo"]).toBe("#454a59");
    // An override of the ring moves the halo with it.
    expect(valuesOf(withLight("neutral", { "--ring": "#000000" }))["--cinatra-widget-ring-halo"]).toBe("#b2b2b2");
    // A translucent ring: its own alpha times 30%.
    expect(valuesOf(withLight("neutral", { "--ring": "rgba(0, 0, 0, 0.5)" }))["--cinatra-widget-ring-halo"]).toBe("#d9d9d9");
  });

  it("gives the launcher edge in format 2 as the border over the page, as the outline Button", () => {
    // The dark border is white at 10%: over the dark background, not over the dark card.
    expect(darkValuesOf(null)["--cinatra-widget-launcher-border"]).toBe("#232323");
    expect(darkValuesOf(null)["--cinatra-widget-border"]).toBe("#2e2e2e");
    expect(valuesOf(null)["--cinatra-widget-launcher-border"]).toBe("#e5e5e5");
    // retro light: a translucent border, over the page in format 2, over the card in format 1 (unchanged).
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-launcher-border"]).toBe("#d2d4d4");
    expect(renderWidgetThemeCss(emptyOperatorTheme("retro"), 1)).toContain("--cinatra-widget-launcher-border:#d7d9d9");
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-launcher-border"]).toBe("#1b1f2f");
  });

  it("gives the halo of the header close over the header ground", () => {
    expect(valuesOf(null)["--cinatra-widget-ring-halo-header"]).toBe("#c0cad2");
    expect(darkValuesOf(null)["--cinatra-widget-ring-halo-header"]).toBe("#464f58");
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring-halo-header"]).toBe("#b3bac6");
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring-halo-header"]).toBe("#586273");
    // An override of the header ground moves it.
    expect(valuesOf(withLight("neutral", { "--muted": "#000000" }))["--cinatra-widget-ring-halo-header"]).toBe("#141e26");
  });

  it("writes a format 2 body that a consumer still reads when an optional role is absent", () => {
    // An instance can leave out a role whose token it cannot read, and an older format 2 instance
    // sends none of the optional roles. The body keeps the strict grammar and every required role,
    // so the consumer applies the theme and uses its own fallback for the missing role only.
    const optional = WIDGET_THEME_ROLES.filter((role) => role.since === 2).map((role) => role.property);
    const required = widgetThemeRolesOf(1).map((role) => role.property);
    expect(optional.length).toBe(5);
    const body = renderWidgetThemeCss(null, 2);
    for (const missing of [...optional.map((name) => [name]), optional]) {
      const cut = missing.reduce((text, name) => text.replace(new RegExp(`;${name}:#[0-9a-f]{6}`, "g"), ""), body);
      const match = cut.match(BODY_2_RE);
      expect(match, `without ${missing.join(", ")}`).not.toBeNull();
      for (const rule of [match![2], match![3]]) {
        const names = namesOf(rule);
        for (const name of required) expect(names).toContain(name);
        for (const name of missing) expect(names).not.toContain(name);
      }
    }
  });

  it("gives the hover of the header close: the header ground mixed with 5% foreground in oklch", () => {
    // The header ground is the hover ground (muted = accent; 1.03:1 in retro light), so the ghost hover would not show.
    // The stock secondary Button hovers its muted ground to color-mix(in oklch, ground, foreground 5%).
    expect(valuesOf(null)["--cinatra-widget-hover-header"]).toBe("#e7e7e7");
    expect(darkValuesOf(null)["--cinatra-widget-hover-header"]).toBe("#2f2f2f");
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-hover-header"]).toBe("#dcddd7");
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-hover-header"]).toBe("#253245");
    for (const name of ["--cinatra-widget-hover-header"]) expect(renderWidgetThemeCss(null, 1)).not.toContain(name);
  });

  it("gives the panel edge as the foreground at 5% over the surface, as the Popover ring", () => {
    expect(valuesOf(null)["--cinatra-widget-edge"]).toBe("#f3f3f3");
    expect(darkValuesOf(null)["--cinatra-widget-edge"]).toBe("#222222");
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-edge"]).toBe("#ececea");
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-edge"]).toBe("#111a2a");
    expect(valuesOf(withLight("neutral", { "--foreground": "#000000" }))["--cinatra-widget-edge"]).toBe("#f2f2f2");
  });

  it("adds the ring role in format 2 only, so format 1 keeps its roles", () => {
    expect(WIDGET_THEME_ROLES.map((role) => role.property)).toContain("--cinatra-widget-ring");
    expect(widgetThemeRolesOf(1).map((role) => role.property)).not.toContain("--cinatra-widget-ring");
    expect(widgetThemeRolesOf(2)).toEqual(WIDGET_THEME_ROLES);
    for (const set of [null, emptyOperatorTheme("neutral"), emptyOperatorTheme("retro")]) {
      expect(renderWidgetThemeCss(set, 1)).not.toContain("--cinatra-widget-ring");
      expect(Object.keys(Object.fromEntries(widgetThemeValues(set, "light", 1)))).not.toContain("--cinatra-widget-ring");
    }
  });

  it("takes the ring role from the ring token of the pack, in light and in dark", () => {
    // The stock neutral pack: the ring is the action colour.
    expect(valuesOf(null)["--cinatra-widget-ring"]).toBe("#44657f");
    expect(darkValuesOf(null)["--cinatra-widget-ring"]).toBe("#8fb0cc");
    expect(valuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring"]).toBe("#364e81");
    // The retro dark ring is an oklch value; the role is its sRGB hex.
    expect(darkValuesOf(emptyOperatorTheme("retro"))["--cinatra-widget-ring"]).toBe("#e2e8f0");
    const body = renderWidgetThemeCss(null, 2);
    expect(body).toContain(";--cinatra-widget-ring:#44657f;");
    expect(body).toContain(";--cinatra-widget-ring-halo-header:#c0cad2;--cinatra-widget-hover-header:#e7e7e7}\n");
    expect(body).toContain(";--cinatra-widget-ring:#8fb0cc;");
  });

  it("takes an operator override of the ring, and composites a translucent ring over the surface", () => {
    expect(valuesOf(withLight("neutral", { "--ring": "#102030" }))["--cinatra-widget-ring"]).toBe("#102030");
    const set = emptyOperatorTheme("neutral");
    const dark = { ...set, overrides: { ...set.overrides, dark: { "--ring": "#405060" } } };
    expect(darkValuesOf(dark)["--cinatra-widget-ring"]).toBe("#405060");
    // Black at 60% over the white card.
    expect(valuesOf(withLight("neutral", { "--ring": "rgba(0, 0, 0, 0.6)" }))["--cinatra-widget-ring"]).toBe("#666666");
    // An override the module cannot read keeps the value of the pack.
    expect(valuesOf(withLight("neutral", { "--ring": "color-mix(in oklch, red, blue)" }))["--cinatra-widget-ring"]).toBe("#44657f");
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
