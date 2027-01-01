/**
 * The default pack is the shadcn neutral theme with ONE action colour
 * (cinatra#5902; decision 10 of the design program).
 *
 * The two default blocks of `packages/design/src/tokens.css` hold grey values
 * only, with three exceptions that this suite names in full: the action
 * colour (Steel) on the names shadcn paints its primary and its ring with,
 * the status colours, and nothing else. No name holds a Cinatra brand colour:
 * the brand gold, the brand navy, the indigo, the brand red and the star
 * yellow stay in the retro blocks.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseCssColor } from "@/lib/color-contrast";

const css = readFileSync(join(__dirname, "../../../../packages/design/src/tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the pack block whose selector list starts with `selector`. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector}`);
  expect(start, selector).toBeGreaterThan(-1);
  const open = css.indexOf("{", start);
  const close = css.indexOf("\n}", open);
  const out: Record<string, string> = {};
  for (const m of css.slice(open + 1, close).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const BLOCKS = {
  light: block(':root[data-theme="neutral"]:not([data-mode="dark"])'),
  dark: block(':root[data-theme="neutral"][data-mode="dark"]'),
};

/** True when the value is a colour that is not a grey. */
function hasHue(value: string): boolean {
  const c = parseCssColor(value);
  if (!c) return false;
  return Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) > 2;
}

/** The names shadcn paints its primary and its ring with, as the application declares them. */
const ACTION = ["--primary", "--primary-foreground", "--ring", "--info-foreground", "--sidebar-primary-foreground", "--sidebar-ring"];

/** The status colours: shadcn red, Tailwind green and amber. */
const STATUS = /^--(destructive|success|warning|mustard-ink)(-[a-z]+)*$/;

describe("the default pack: shadcn neutral, one action colour, no brand colour", () => {
  for (const mode of ["light", "dark"] as const) {
    it(`${mode}: every colour with a hue is the action colour or a status colour`, () => {
      const coloured = Object.entries(BLOCKS[mode])
        .filter(([, value]) => hasHue(value))
        .map(([name]) => name);
      const other = coloured.filter((name) => !ACTION.includes(name) && !STATUS.test(name));
      expect(other).toEqual([]);
      expect(coloured).toContain("--primary");
      expect(coloured).toContain("--ring");
    });

    it(`${mode}: no declaration holds a retro brand value`, () => {
      const brand = /#(a6384f|c79545|9c7434|15213a|364e81|f5a623|d0cbbd|7a2e3a)\b/i;
      const held = Object.entries(BLOCKS[mode]).filter(([, value]) => brand.test(value)).map(([name]) => name);
      expect(held).toEqual([]);
    });
  }

  it("the action colour is Steel, one value per mode", () => {
    expect(BLOCKS.light["--primary"]).toBe("#44657f");
    expect(BLOCKS.light["--ring"]).toBe("#44657f");
    expect(BLOCKS.dark["--primary"]).toBe("#8fb0cc");
    expect(BLOCKS.dark["--ring"]).toBe("#8fb0cc");
    for (const mode of ["light", "dark"] as const) {
      const values = new Set(["--primary", "--ring", "--sidebar-ring"].map((name) => BLOCKS[mode][name]));
      expect([...values], mode).toHaveLength(1);
    }
  });

  it("the names that held a brand value read a standard name or a grey", () => {
    for (const mode of ["light", "dark"] as const) {
      const b = BLOCKS[mode];
      expect(b["--brand-mustard"]).toBe("var(--foreground)");
      expect(b["--cinatra-red"]).toBe("var(--destructive)");
      expect(b["--indigo-ink"]).toBe("var(--primary)");
      expect(b["--indigo-ink-foreground"]).toBe("var(--primary-foreground)");
      expect(b["--rating-star"]).toBe("var(--muted-foreground)");
      expect(b["--attention-foreground"]).toBe("var(--surface-strong)");
      // The ink on the white logo tile and the tile itself do not change with the mode.
      expect(b["--brand-navy"]).toBe("oklch(0.145 0 0)");
      expect(b["--logo-tile"]).toBe("oklch(1 0 0)");
      // cinatra#4517: the letter on that tile is the muted ink of the light mode.
      expect(b["--logo-tile-foreground"]).toBe(BLOCKS.light["--muted-foreground"]);
      expect(b["--logo-tile-foreground"]).toBe("oklch(0.556 0 0)");
    }
  });
});
