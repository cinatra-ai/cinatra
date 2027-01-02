/**
 * The server render of the operator theme (cinatra#4730).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/render-operator-theme.test.ts
 */
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { emptyOperatorTheme, type OperatorThemeSet } from "../operator-theme";
import {
  OPERATOR_THEME_STYLE_ID,
  renderOperatorThemeCss,
  themePackOf,
} from "../render-operator-theme";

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
        'html:root[data-theme="retro"][data-theme]{--radius:14px}',
        'html:root[data-theme="retro"][data-theme]:not([data-mode="dark"]){--accent:#2559c9;--primary:#2559c9}',
        'html:root[data-theme="retro"][data-theme][data-mode="dark"]{--accent:oklch(0.85 0.1 255)}',
      ].join("\n"),
    );
  });

  it("skips a block for a scope with no value", () => {
    const set: OperatorThemeSet = {
      pack: "retro",
      overrides: { shared: {}, light: {}, dark: { "--background": "#000000" } },
      branding: {},
    };
    expect(renderOperatorThemeCss(set)).toBe('html:root[data-theme="retro"][data-theme][data-mode="dark"]{--background:#000000}');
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
    expect(css).toBe('html:root[data-theme="retro"][data-theme]{--primary:#123456}');
    expect(css).not.toContain("<");
    expect(css).not.toContain("}<");
  });

  it("writes a font choice on the pack face the role reads (cinatra#6708)", () => {
    const set: OperatorThemeSet = {
      pack: "neutral",
      overrides: {
        shared: { "--font-sans": "var(--font-inter)", "--font-mono": "var(--font-jetbrains-mono)", "--radius": "4px" },
        light: {},
        dark: {},
      },
      branding: {},
    };
    expect(renderOperatorThemeCss(set)).toBe(
      'html:root[data-theme="neutral"][data-theme]{--font-pack-mono:var(--font-jetbrains-mono);--font-pack-sans:var(--font-inter);--radius:4px}',
    );
  });

  it("writes no font that is off the allowlist, even from a hand-edited row", () => {
    const set: OperatorThemeSet = {
      pack: "neutral",
      overrides: { shared: { "--font-sans": "Comic Sans MS", "--font-display": "var(--font-jetbrains-mono)" }, light: {}, dark: {} },
      branding: {},
    };
    expect(renderOperatorThemeCss(set)).toBeNull();
  });

  it("names the style element the layout and the tests look for", () => {
    expect(OPERATOR_THEME_STYLE_ID).toBe("cinatra-operator-theme");
  });
});

/** Specificity (ids, classes + attributes + pseudo-classes, types) of a simple
 *  selector of the forms the pack blocks and the renderer write. */
function specificity(selector: string): [number, number, number] {
  let rest = selector;
  let b = 0;
  let c = 0;
  rest = rest.replace(/:not\(([^()]*)\)/g, (_m, inner: string) => {
    const [, ib, ic] = specificity(inner);
    b += ib;
    c += ic;
    return "";
  });
  b += (rest.match(/\[[^\]]*\]/g) ?? []).length;
  rest = rest.replace(/\[[^\]]*\]/g, "");
  b += (rest.match(/:[a-z-]+/g) ?? []).length + (rest.match(/\.[a-z-]+/g) ?? []).length;
  rest = rest.replace(/:[a-z-]+/g, "").replace(/\.[a-z-]+/g, "");
  c += (rest.match(/[a-z]+/g) ?? []).length;
  return [0, b, c];
}
const outranks = (a: [number, number, number], z: [number, number, number]) =>
  a[1] > z[1] || (a[1] === z[1] && a[2] > z[2]);

describe("the operator's values outrank the pack blocks (cinatra#4728)", () => {
  it("shared values outrank both pack blocks, a per-mode value outranks a shared one", () => {
    const tokens = readFileSync(path.join(process.cwd(), "packages/design/src/tokens.css"), "utf8");
    // The first selector of each pack block, as the design package writes it.
    const packBlocks = [
      ':root[data-theme="retro"]:not([data-mode="dark"])',
      ':root[data-theme="retro"][data-mode="dark"]',
      ':root[data-theme="neutral"]:not([data-mode="dark"])',
      ':root[data-theme="neutral"][data-mode="dark"]',
    ];
    for (const block of packBlocks) expect(tokens, `tokens.css carries the block ${block}`).toContain(block);
    const set = (shared: Record<string, string>, light: Record<string, string>, dark: Record<string, string>): OperatorThemeSet => ({
      pack: "neutral",
      overrides: { shared, light, dark },
      branding: {},
    });
    const css = renderOperatorThemeCss(set({ "--radius": "4px" }, { "--accent": "#123456" }, { "--accent": "#abcdef" })) ?? "";
    const [shared, light, dark] = css.split("\n").map((rule) => rule.slice(0, rule.indexOf("{")));
    for (const block of packBlocks) {
      expect(outranks(specificity(shared!), specificity(block)), `${shared} outranks ${block}`).toBe(true);
    }
    expect(outranks(specificity(light!), specificity(shared!))).toBe(true);
    expect(outranks(specificity(dark!), specificity(shared!))).toBe(true);
  });
});

describe("themePackOf", () => {
  it("is the default pack, neutral, when nothing is stored and nobody chose", () => {
    expect(DEFAULT_THEME_PACK).toBe("neutral");
    expect(themePackOf(null)).toBe("neutral");
    expect(themePackOf(emptyOperatorTheme("retro"))).toBe("retro");
  });

  it("takes a person's stored choice over the instance's pack, and passes over an unknown one", () => {
    expect(themePackOf(emptyOperatorTheme("neutral"), "retro")).toBe("retro");
    expect(themePackOf(null, "retro")).toBe("retro");
    expect(themePackOf(emptyOperatorTheme("retro"), "sepia")).toBe("retro");
    expect(themePackOf(null, "sepia")).toBe("neutral");
  });
});
