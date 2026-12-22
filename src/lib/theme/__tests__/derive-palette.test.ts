/**
 * The theme builder's derivation (cinatra#4731): a few brand inputs in, a diff
 * over a pack out that the save road's validator accepts by construction. The
 * pinned cases run on the retro pack; the last block runs the rules on the
 * default pack, neutral.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/derive-palette.test.ts
 */
import { describe, expect, it } from "vitest";

import { contrastRatio, parseCssColor, type Rgba } from "@/lib/color-contrast";
import { deltaE2000 } from "../color-difference";
import {
  ACCENT_TOKENS,
  DARK_ACCENT_LIGHTNESS,
  NEUTRAL_GROUND_TOKENS,
  NEUTRAL_INK_TOKENS,
  RADIUS_STEP_VALUES,
  RADIUS_TOKENS,
  SIDEBAR_SELECTION_TOKENS,
  STATUS_FAMILIES,
  derivePalette,
  parseBrandInputs,
  type BrandInputs,
} from "../derive-palette";
import { hueDistance, srgbToOklch } from "../oklch";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import { overrideFor, type OperatorThemeSet } from "../operator-theme";
import { packValues, resolveTokenValue } from "../theme-pack-values";
import { STATUS_SEPARATION_FLOOR, TEXT_CONTRAST_FLOOR, validateOperatorTheme } from "../validate-overrides";

const rgb = (hex: string) => parseCssColor(hex) as Rgba;

/** The value a token takes in one mode: the diff's, else the pack's resolved literal. */
function effective(set: OperatorThemeSet, token: string, mode: Mode): string {
  const values = { ...packValues(set.pack, mode), ...set.overrides.shared, ...set.overrides[mode] };
  return resolveTokenValue(values, token) as string;
}

function inFamily(hex: string, family: readonly [number, number]): boolean {
  const h = srgbToOklch(rgb(hex)).h;
  const [from, to] = family;
  return from <= to ? h >= from && h <= to : h >= from || h <= to;
}

const COBALT: BrandInputs = { accent: "#2559c9" };
const BRIGHT_AMBER: BrandInputs = { accent: "#f59e0b" };
const NEAR_GREY: BrandInputs = { accent: "#8a8f99" };

describe("derivePalette: three brand inputs, pinned", () => {
  it("cobalt: the accent is taken as given in light and lifted in dark; nothing else moves", () => {
    const result = derivePalette(COBALT, "retro");
    expect(result.refusals).toEqual([]);
    expect(result.adjustments).toEqual([]);
    expect(result.set.overrides).toMatchInlineSnapshot(`
      {
        "dark": {
          "--accent": "#192846",
          "--chart-1": "#73a2ff",
          "--primary": "#73a2ff",
          "--sidebar-accent": "#172442",
          "--sidebar-primary": "#73a2ff",
          "--sidebar-primary-foreground": "#0f172b",
          "--sidebar-ring": "#73a2ff",
        },
        "light": {
          "--accent": "#dce8ff",
          "--chart-1": "#2559c9",
          "--primary": "#2559c9",
          "--sidebar-accent": "#dce2e7",
        },
        "shared": {},
      }
    `);
  });

  // The retro light warning is the gold of the design system, #9c7434; the
  // case starts from it. Before that value the pinned snapshot does not match.
  // red-first-expect: mismatched
  it("bright amber: white text fails on it, so the light accent darkens and the warning colour steps away", () => {
    const result = derivePalette(BRIGHT_AMBER, "retro");
    expect(result.refusals).toEqual([]);
    expect(result.set.overrides).toMatchInlineSnapshot(`
      {
        "dark": {
          "--accent": "#3b2301",
          "--chart-1": "#f59e0b",
          "--primary": "#f59e0b",
          "--sidebar-accent": "#2c241b",
          "--sidebar-primary": "#f59e0b",
          "--sidebar-primary-foreground": "#0f172b",
          "--sidebar-ring": "#f59e0b",
          "--warning": "#a26a00",
          "--warning-foreground": "#ffffff",
        },
        "light": {
          "--accent": "#fae4cc",
          "--chart-1": "#a66900",
          "--primary": "#a66900",
          "--sidebar-accent": "#e6e3d7",
          "--warning": "#d2a868",
        },
        "shared": {},
      }
    `);
    expect(result.adjustments).toMatchInlineSnapshot(`
      [
        {
          "field": "accent",
          "from": "#f59e0b",
          "mode": "light",
          "reason": "white text on it reaches 2.15:1, the floor is 4.5:1; the colour moved in lightness from 0.77 to 0.57 on the same hue",
          "to": "#a66900",
          "token": "--primary",
        },
        {
          "field": "accent",
          "from": "#9c7434",
          "mode": "light",
          "reason": "warning was 6.7 apart from the accent on the CIEDE2000 scale, the floor is 20; lightness moved from 0.59 to 0.76 on the same hue",
          "to": "#d2a868",
          "token": "--warning",
        },
        {
          "field": "accent",
          "from": "#de9300",
          "mode": "dark",
          "reason": "warning was 4.7 apart from the accent on the CIEDE2000 scale, the floor is 20; lightness moved from 0.72 to 0.57 on the same hue",
          "to": "#a26a00",
          "token": "--warning",
        },
      ]
    `);
  });

  it("a near-grey: the accent darkens for its text and the success colour steps away", () => {
    const result = derivePalette(NEAR_GREY, "retro");
    expect(result.refusals).toEqual([]);
    expect(result.set.overrides).toMatchInlineSnapshot(`
      {
        "dark": {
          "--accent": "#252931",
          "--chart-1": "#a0a5af",
          "--primary": "#a0a5af",
          "--sidebar-accent": "#1e2535",
          "--sidebar-primary": "#a0a5af",
          "--sidebar-primary-foreground": "#0f172b",
          "--sidebar-ring": "#a0a5af",
        },
        "light": {
          "--accent": "#e2e8f2",
          "--chart-1": "#71767f",
          "--primary": "#71767f",
          "--sidebar-accent": "#e2e4e1",
          "--success": "#2e5d5a",
        },
        "shared": {},
      }
    `);
    expect(result.adjustments.map((a) => [a.token, a.mode, a.from, a.to])).toMatchInlineSnapshot(`
      [
        [
          "--primary",
          "light",
          "#8a8f99",
          "#71767f",
        ],
        [
          "--success",
          "light",
          "#3f6e6b",
          "#2e5d5a",
        ],
      ]
    `);
  });
});

describe("derivePalette: the rules", () => {
  it("is deterministic", () => {
    const a = derivePalette({ accent: "#2559c9", secondaryAccent: "#1f7a5c", neutralTint: "#c0392b", radiusStep: 1 }, "retro");
    const b = derivePalette({ accent: "#2559c9", secondaryAccent: "#1f7a5c", neutralTint: "#c0392b", radiusStep: 1 }, "retro");
    expect(a).toEqual(b);
  });

  it("passes the save road's validator with zero refusals over a grid of accents", () => {
    let checked = 0;
    for (let hue = 0; hue < 360; hue += 30) {
      for (const l of [0.15, 0.4, 0.6, 0.8, 0.97]) {
        for (const c of [0.03, 0.12, 0.25]) {
          const accent = `oklch(${l} ${c} ${hue})`;
          const parsed = parseBrandInputs({ accent });
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) continue;
          const result = derivePalette(parsed.inputs, "retro");
          expect(result.refusals, `accent ${accent}`).toEqual([]);
          const again = validateOperatorTheme(result.set);
          expect(again.ok, `accent ${accent} re-validated`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(180);
  });

  it("passes with a second accent, a neutral tint and every radius step", () => {
    for (const tint of ["#c0392b", "#2e7d32", "#5b3cc4", "#8a8f99", "#111111", "#fafafa"]) {
      for (const secondary of ["#1f7a5c", "#f59e0b", "#ffffff", "#000000"]) {
        const result = derivePalette({ accent: "#2559c9", secondaryAccent: secondary, neutralTint: tint, radiusStep: 0 }, "retro");
        expect(result.refusals, `tint ${tint} secondary ${secondary}`).toEqual([]);
      }
    }
    for (const step of [0, 1, 2, 3, 4] as const) {
      expect(derivePalette({ accent: "#2559c9", radiusStep: step }, "retro").refusals).toEqual([]);
    }
  });

  it("returns the nearest passing accent for a very light accent and says what moved", () => {
    const result = derivePalette({ accent: "#ffff00" }, "retro");
    expect(result.refusals).toEqual([]);
    const light = result.set.overrides.light["--primary"];
    expect(light).not.toBe("#ffff00");
    // White text reaches the floor on the written accent, and would not one step lighter.
    expect(contrastRatio(rgb("#ffffff"), rgb(light))).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
    const written = srgbToOklch(rgb(light));
    const wanted = srgbToOklch(rgb("#ffff00"));
    expect(hueDistance(written.h, wanted.h)).toBeLessThan(3);
    expect(written.l).toBeLessThan(wanted.l);
    const oneStepLighter = parseCssColor(`oklch(${(written.l + 0.012).toFixed(3)} ${written.c.toFixed(3)} ${written.h.toFixed(1)})`) as Rgba;
    expect(contrastRatio(rgb("#ffffff"), oneStepLighter)).toBeLessThan(TEXT_CONTRAST_FLOOR);
    const adjustment = result.adjustments.find((a) => a.token === "--primary" && a.mode === "light");
    expect(adjustment).toBeDefined();
    expect(adjustment?.from).toBe("#ffff00");
    expect(adjustment?.to).toBe(light);
    expect(adjustment?.reason).toMatch(/white text on it reaches 1\.\d\d:1, the floor is 4\.5:1/);
    expect(adjustment?.field).toBe("accent");
    // In dark the bright accent stays as given: dark text reads on it.
    expect(result.set.overrides.dark["--primary"]).toBe("#ffff00");
  });

  it("lifts a dark accent to the dark lightness on its hue and writes the pack's dark ink", () => {
    const result = derivePalette({ accent: "#15213a" }, "retro");
    expect(result.refusals).toEqual([]);
    const dark = srgbToOklch(rgb(result.set.overrides.dark["--primary"]));
    expect(dark.l).toBeGreaterThanOrEqual(DARK_ACCENT_LIGHTNESS - 0.01);
    expect(hueDistance(dark.h, srgbToOklch(rgb("#15213a")).h)).toBeLessThan(3);
    // The pack's dark primary ink reads on the lifted accent.
    const ink = rgb(effective(result.set, "--primary-foreground", "dark"));
    expect(contrastRatio(ink, rgb(result.set.overrides.dark["--primary"]))).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
    // Light keeps the input: it already carries white text.
    expect(result.set.overrides.light["--primary"]).toBe("#15213a");
    expect(result.adjustments).toEqual([]);
  });

  it("keeps the status colours in their hue families and 20 apart from the accent, both modes", () => {
    for (const inputs of [COBALT, BRIGHT_AMBER, NEAR_GREY, { accent: "#3f6e6b" }, { accent: "#a6384f" }, { accent: "#c79545" }]) {
      const result = derivePalette(inputs, "retro");
      expect(result.refusals, inputs.accent).toEqual([]);
      for (const mode of ["light", "dark"] as const) {
        const accent = rgb(effective(result.set, "--primary", mode));
        for (const token of ["--success", "--warning", "--destructive"]) {
          const value = effective(result.set, token, mode);
          expect(inFamily(value, STATUS_FAMILIES[token].hue), `${inputs.accent} ${mode} ${token} ${value}`).toBe(true);
          expect(deltaE2000(rgb(value), accent), `${inputs.accent} ${mode} ${token}`).toBeGreaterThanOrEqual(STATUS_SEPARATION_FLOOR);
        }
      }
    }
  });

  it("writes only the tokens the inputs drive: no greys without a tint, no radii without a step", () => {
    const result = derivePalette(COBALT, "retro");
    const written = new Set([
      ...Object.keys(result.set.overrides.shared),
      ...Object.keys(result.set.overrides.light),
      ...Object.keys(result.set.overrides.dark),
    ]);
    for (const token of [...NEUTRAL_GROUND_TOKENS, ...NEUTRAL_INK_TOKENS, ...RADIUS_TOKENS]) {
      expect(written.has(token), token).toBe(false);
    }
    for (const token of written) {
      expect([...ACCENT_TOKENS, ...SIDEBAR_SELECTION_TOKENS].includes(token), token).toBe(true);
    }
    expect(result.set.branding).toEqual({});
    expect(result.set.pack).toBe("retro");
  });

  it("does not write a value the pack already resolves to, so the diff stays a diff", () => {
    // Light: `--primary-foreground` is white in the pack and white is the derived ink.
    const result = derivePalette(COBALT, "retro");
    expect(result.set.overrides.light["--primary-foreground"]).toBeUndefined();
    // Dark: `--ring` aliases `--primary`, so writing `--primary` is enough.
    expect(result.set.overrides.dark["--ring"]).toBeUndefined();
    expect(effective(result.set, "--ring", "dark")).toBe(result.set.overrides.dark["--primary"]);
    // Radius step 2 is the pack's own set in both modes (the pack states
    // `--radius` as 0.5rem in light and in dark), so no radius is written.
    expect(derivePalette({ ...COBALT, radiusStep: 2 }, "retro").set.overrides.shared).toEqual({});
  });

  it("writes the radius step for both modes as shared values", () => {
    const result = derivePalette({ ...COBALT, radiusStep: 4 }, "retro");
    expect(result.set.overrides.shared).toEqual(RADIUS_STEP_VALUES[4]);
    const square = derivePalette({ ...COBALT, radiusStep: 0 }, "retro");
    expect(square.set.overrides.shared["--radius"]).toBe("0");
  });

  it("re-hues the greys with the neutral tint at the pack's lightness and keeps every text pair", () => {
    const result = derivePalette({ ...COBALT, neutralTint: "#c0392b" }, "retro");
    expect(result.refusals).toEqual([]);
    const tintHue = srgbToOklch(rgb("#c0392b")).h;
    for (const mode of ["light", "dark"] as const) {
      for (const token of ["--background", "--card", "--sidebar", "--foreground", "--muted-foreground"]) {
        const value = result.set.overrides[mode][token];
        expect(value, `${mode} ${token}`).toBeDefined();
        const own = srgbToOklch(rgb(value));
        const pack = srgbToOklch(rgb(resolveTokenValue(packValues("retro", mode), token) as string));
        // A ground carries a tiny chroma; 8-bit rounding moves its hue a few degrees.
        expect(hueDistance(own.h, tintHue), `${mode} ${token} hue`).toBeLessThan(token.endsWith("ground") ? 3 : 15);
        expect(Math.abs(own.l - pack.l), `${mode} ${token} lightness`).toBeLessThan(0.06);
      }
      const fg = rgb(effective(result.set, "--foreground", mode));
      for (const ground of ["--background", "--surface", "--surface-strong", "--surface-muted", "--toolbar", "--sidebar"]) {
        expect(contrastRatio(fg, rgb(effective(result.set, ground, mode))), `${mode} ${ground}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
      }
    }
    // White stays white: the tint cannot move a ground at lightness 1.
    expect(result.set.overrides.light["--popover"]).toBeUndefined();
  });

  it("gives the sidebar's selection to the second accent, else to the accent", () => {
    const own = derivePalette({ ...COBALT, secondaryAccent: "#1f7a5c" }, "retro");
    expect(own.refusals).toEqual([]);
    expect(own.set.overrides.light["--sidebar-primary"]).toBe("#1f7a5c");
    expect(own.set.overrides.light["--chart-2"]).toBe("#1f7a5c");
    const ink = rgb(effective(own.set, "--sidebar-primary-foreground", "dark"));
    expect(contrastRatio(ink, rgb(own.set.overrides.dark["--sidebar-primary"]))).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);

    const follows = derivePalette(COBALT, "retro");
    for (const mode of ["light", "dark"] as const) {
      expect(effective(follows.set, "--sidebar-primary", mode)).toBe(effective(follows.set, "--primary", mode));
      expect(overrideFor(follows.set, "--chart-2", mode)).toBeUndefined();
    }
  });
});

describe("derivePalette on the default pack, neutral", () => {
  // In light the derivation darkens an accent until white text reaches 4.5:1
  // and the accent reaches 3:1 on the ring grounds. On both packs the ring
  // grounds are so light that the text floor decides first, so the light
  // accent is the same on neutral as in the retro snapshots above. In dark
  // the three inputs pass the neutral dark ink at their lifted lightness, so
  // they stay as lifted, again as in the retro snapshots.
  const NEUTRAL_ACCENT = resolveTokenValue(packValues("neutral", "light"), "--primary") as string;

  it("the defaults: the pack's own accent gives zero refusals in both modes", () => {
    const result = derivePalette({ accent: NEUTRAL_ACCENT }, "neutral");
    expect(result.set.pack).toBe("neutral");
    expect(result.refusals).toEqual([]);
    expect(validateOperatorTheme(result.set).ok).toBe(true);
    expect(new Set(result.measurements.map((m) => m.mode))).toEqual(new Set(["light", "dark"]));
    expect(result.measurements.filter((m) => m.level === "error")).toEqual([]);
    // White text reads on the pack's accent, so light keeps it and writes no accent.
    expect(result.adjustments.filter((a) => a.token === "--primary")).toEqual([]);
    expect(result.set.overrides.light["--primary"]).toBeUndefined();
    expect(result.set.overrides.light["--ring"]).toBeUndefined();
    expect(effective(result.set, "--primary", "light")).toBe(NEUTRAL_ACCENT);
    // The pack's light primary ink is not pure white; the derived ink is.
    expect(result.set.overrides.light["--primary-foreground"]).toBe("#ffffff");
    // In dark the accent is lifted on its hue and the pack's dark ink reads on it.
    const dark = rgb(effective(result.set, "--primary", "dark"));
    expect(srgbToOklch(dark).l).toBeGreaterThanOrEqual(DARK_ACCENT_LIGHTNESS - 0.01);
    expect(contrastRatio(rgb(effective(result.set, "--primary-foreground", "dark")), dark)).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
  });

  it("the three brand inputs: zero refusals, and the accent lands where it lands on retro", () => {
    const cases: Array<{ inputs: BrandInputs; light: string; dark: string }> = [
      { inputs: COBALT, light: "#2559c9", dark: "#73a2ff" },
      { inputs: BRIGHT_AMBER, light: "#a66900", dark: "#f59e0b" },
      { inputs: NEAR_GREY, light: "#71767f", dark: "#a0a5af" },
    ];
    for (const { inputs, light, dark } of cases) {
      const result = derivePalette(inputs, "neutral");
      expect(result.set.pack, inputs.accent).toBe("neutral");
      expect(result.refusals, inputs.accent).toEqual([]);
      expect(validateOperatorTheme(result.set).ok, `${inputs.accent} re-validated`).toBe(true);
      expect(result.set.overrides.light["--primary"], `${inputs.accent} light`).toBe(light);
      expect(result.set.overrides.dark["--primary"], `${inputs.accent} dark`).toBe(dark);
      for (const mode of ["light", "dark"] as const) {
        // The neutral pack states the sidebar's selection as the accent itself.
        expect(effective(result.set, "--sidebar-primary", mode), `${inputs.accent} ${mode}`).toBe(effective(result.set, "--primary", mode));
        const fill = rgb(effective(result.set, "--primary", mode));
        const ink = rgb(effective(result.set, "--primary-foreground", mode));
        expect(contrastRatio(ink, fill), `${inputs.accent} ${mode} ink`).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
      }
    }
    // The light primary inks are white; the dark one is the pack's own, so it is not written.
    expect(derivePalette(COBALT, "neutral").set.overrides.light["--primary-foreground"]).toBe("#ffffff");
    expect(derivePalette(COBALT, "neutral").set.overrides.dark["--primary-foreground"]).toBeUndefined();
  });

  it("a known-bad accent: bright amber fails white text and is moved the same way as on retro", () => {
    const result = derivePalette(BRIGHT_AMBER, "neutral");
    expect(result.refusals).toEqual([]);
    expect(result.adjustments.filter((a) => a.token === "--primary")).toEqual([
      {
        field: "accent",
        from: "#f59e0b",
        mode: "light",
        reason: "white text on it reaches 2.15:1, the floor is 4.5:1; the colour moved in lightness from 0.77 to 0.57 on the same hue",
        to: "#a66900",
        token: "--primary",
      },
    ]);
    const nearGrey = derivePalette(NEAR_GREY, "neutral");
    expect(nearGrey.refusals).toEqual([]);
    expect(nearGrey.adjustments.filter((a) => a.token === "--primary").map((a) => [a.token, a.mode, a.from, a.to])).toEqual([
      ["--primary", "light", "#8a8f99", "#71767f"],
    ]);
  });

  it("a very light accent: the nearest passing accent in light, as given in dark", () => {
    const result = derivePalette({ accent: "#ffff00" }, "neutral");
    expect(result.refusals).toEqual([]);
    const light = result.set.overrides.light["--primary"];
    expect(light).not.toBe("#ffff00");
    expect(contrastRatio(rgb("#ffffff"), rgb(light))).toBeGreaterThanOrEqual(TEXT_CONTRAST_FLOOR);
    const written = srgbToOklch(rgb(light));
    const wanted = srgbToOklch(rgb("#ffff00"));
    expect(hueDistance(written.h, wanted.h)).toBeLessThan(3);
    expect(written.l).toBeLessThan(wanted.l);
    const oneStepLighter = parseCssColor(`oklch(${(written.l + 0.012).toFixed(3)} ${written.c.toFixed(3)} ${written.h.toFixed(1)})`) as Rgba;
    expect(contrastRatio(rgb("#ffffff"), oneStepLighter)).toBeLessThan(TEXT_CONTRAST_FLOOR);
    const adjustment = result.adjustments.find((a) => a.token === "--primary" && a.mode === "light");
    expect(adjustment?.from).toBe("#ffff00");
    expect(adjustment?.to).toBe(light);
    expect(adjustment?.reason).toMatch(/white text on it reaches 1\.\d\d:1, the floor is 4\.5:1/);
    expect(result.set.overrides.dark["--primary"]).toBe("#ffff00");
  });

  it("passes the save road's validator with zero refusals over a grid of accents", () => {
    let checked = 0;
    for (let hue = 0; hue < 360; hue += 30) {
      for (const l of [0.15, 0.4, 0.6, 0.8, 0.97]) {
        for (const c of [0.03, 0.12, 0.25]) {
          const accent = `oklch(${l} ${c} ${hue})`;
          const parsed = parseBrandInputs({ accent });
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) continue;
          const result = derivePalette(parsed.inputs, "neutral");
          expect(result.refusals, `accent ${accent}`).toEqual([]);
          expect(validateOperatorTheme(result.set).ok, `accent ${accent} re-validated`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(180);
  });

  it("passes with a second accent, a neutral tint and every radius step", () => {
    for (const tint of ["#c0392b", "#2e7d32", "#5b3cc4", "#8a8f99", "#111111", "#fafafa"]) {
      for (const secondary of ["#1f7a5c", "#f59e0b", "#ffffff", "#000000"]) {
        const result = derivePalette({ accent: "#2559c9", secondaryAccent: secondary, neutralTint: tint, radiusStep: 0 }, "neutral");
        expect(result.refusals, `tint ${tint} secondary ${secondary}`).toEqual([]);
      }
    }
    for (const step of [0, 1, 2, 3, 4] as const) {
      const result = derivePalette({ accent: "#2559c9", radiusStep: step }, "neutral");
      expect(result.refusals).toEqual([]);
    }
    // The neutral pack's radii are not step 2 (its `--radius` is 0.625rem), so step 2 is written.
    expect(derivePalette({ ...COBALT, radiusStep: 2 }, "neutral").set.overrides.shared["--radius"]).toBe("0.5rem");
  });
});

describe("parseBrandInputs", () => {
  it("normalises every colour to hex and reads the radius step", () => {
    const parsed = parseBrandInputs({ accent: "rgb(37, 89, 201)", secondaryAccent: "oklch(0.5 0.1 160)", neutralTint: "", radiusStep: "3" });
    expect(parsed).toEqual({ ok: true, inputs: { accent: "#2559c9", secondaryAccent: expect.stringMatching(/^#[0-9a-f]{6}$/), radiusStep: 3 } });
  });

  it("names every problem at its field", () => {
    const parsed = parseBrandInputs({ accent: "blue", secondaryAccent: "#ffffff80", radiusStep: 9 });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems).toEqual([
      { field: "accent", message: "not a colour in hex, rgb(a) or oklch notation" },
      { field: "secondaryAccent", message: "the colour must be opaque" },
      { field: "radiusStep", message: "the radius step is 0 to 4" },
    ]);
    expect(parseBrandInputs({})).toEqual({ ok: false, problems: [{ field: "accent", message: "a colour is required" }] });
    expect(parseBrandInputs("x").ok).toBe(false);
  });
});
