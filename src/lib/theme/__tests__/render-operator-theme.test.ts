/**
 * The server render of the operator theme (cinatra#4730).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/render-operator-theme.test.ts
 */
import { describe, expect, it } from "vitest";

import { CURRENT_THEME_PACK } from "@/lib/mode";
import { emptyOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";
import {
  OPERATOR_THEME_STYLE_ID,
  renderOperatorThemeCss,
  themePackOf,
} from "@/lib/theme/render-operator-theme";

describe("renderOperatorThemeCss", () => {
  it("renders nothing when no override is set, so the page is unchanged", () => {
    expect(renderOperatorThemeCss(null)).toBeNull();
    expect(renderOperatorThemeCss(undefined)).toBeNull();
    expect(renderOperatorThemeCss(emptyOperatorTheme())).toBeNull();
    // Branding alone writes no CSS.
    expect(renderOperatorThemeCss({ ...emptyOperatorTheme(), branding: { name: "Nordlicht" } })).toBeNull();
  });

  it("writes the shared values under the pack selector and each mode under its own", () => {
    const set: OperatorThemeSet = {
      pack: "retro",
      overrides: {
        shared: { "--radius": "14px" },
        light: { "--accent": "#2559c9", "--primary": "#2559c9" },
        dark: { "--accent": "oklch(0.85 0.1 255)" },
      },
      branding: {},
    };
    const css = renderOperatorThemeCss(set);
    expect(css).toBe(
      [
        ':root[data-theme="retro"]{--radius:14px}',
        ':root[data-theme="retro"][data-mode="light"]{--accent:#2559c9;--primary:#2559c9}',
        ':root[data-theme="retro"][data-mode="dark"]{--accent:oklch(0.85 0.1 255)}',
      ].join("\n"),
    );
  });

  it("skips a block for a scope with no value", () => {
    const set: OperatorThemeSet = {
      pack: "retro",
      overrides: { shared: {}, light: {}, dark: { "--background": "#000000" } },
      branding: {},
    };
    expect(renderOperatorThemeCss(set)).toBe(':root[data-theme="retro"][data-mode="dark"]{--background:#000000}');
  });

  it("never writes an unpinned name or an unsafe value, even from a hand-edited row", () => {
    const set: OperatorThemeSet = {
      pack: "retro",
      overrides: {
        shared: {
          "--not-a-token": "#000",
          "--accent": "#000}</style><script>alert(1)</script>",
          "--primary": "#123456",
        },
        light: {},
        dark: {},
      },
      branding: {},
    };
    const css = renderOperatorThemeCss(set);
    expect(css).toBe(':root[data-theme="retro"]{--primary:#123456}');
    expect(css).not.toContain("<");
    expect(css).not.toContain("}<");
  });

  it("names the style element the layout and the tests look for", () => {
    expect(OPERATOR_THEME_STYLE_ID).toBe("cinatra-operator-theme");
  });
});

describe("themePackOf", () => {
  it("falls back to the build-time pack when nothing is stored", () => {
    expect(themePackOf(null)).toBe(CURRENT_THEME_PACK);
    expect(themePackOf(emptyOperatorTheme("retro"))).toBe("retro");
  });
});
