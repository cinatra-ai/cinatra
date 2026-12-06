import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

/**
 * Contract (cinatra#4641): in dark mode a dashboard paints the application's
 * dark tokens, not drizzle-cube's slate palette.
 *
 * drizzle-cube declares 63 `--dc-*` colour tokens under
 * `[data-theme=dark], .dark, html.dark` (the root form `html.dark` has
 * specificity 0,1,1, the other two 0,1,0). Our theme maps
 * the `--dc-*` set onto shadcn tokens; that mapping must be declared under
 * selectors that win against drizzle-cube's dark block on a dark root
 * (`:root.dark`, `:root[data-mode="dark"]`, both 0,2,0) and on an inner dark
 * island (`.dark`, `[data-mode="dark"]`, 0,1,0, later in cascade order), and
 * it must cover EVERY token of the installed dark block. One token left out
 * paints slate in dark mode without any test noticing, so the dark block is
 * read from the INSTALLED bundle, not from a copy.
 */

const HERE = __dirname;
const THEME = readFileSync(
  join(HERE, "..", "components", "dashboard-theme.css"),
  "utf-8",
);
const DC_ROOT = realpathSync(join(HERE, "..", "..", "node_modules", "drizzle-cube"));
const DC_CSS = readFileSync(join(DC_ROOT, "dist", "client", "styles.css"), "utf-8");

function tokensOf(block: string): Set<string> {
  return new Set(block.match(/--dc-[a-z0-9-]+(?=\s*:)/g) ?? []);
}

/** The theme's token block: the rule that declares `--dc-card-bg`. */
function themeTokenBlock(): { selectors: string[]; tokens: Set<string> } {
  const rules = THEME.matchAll(/([^{}]+)\{([^{}]*--dc-card-bg\s*:[^{}]*)\}/g);
  const found = [...rules];
  expect(found, "dashboard-theme.css declares --dc-card-bg in exactly one rule").toHaveLength(1);
  const [, selectorText, body] = found[0];
  const selectors = selectorText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { selectors, tokens: tokensOf(body) };
}

/** drizzle-cube's dark block, from the installed bundle. */
function drizzleDarkTokens(): Set<string> {
  const m = DC_CSS.match(/\[data-theme=dark\],\s*\.dark,\s*html\.dark\s*\{([^}]*)\}/);
  expect(
    m,
    "drizzle-cube no longer declares its dark block under `[data-theme=dark], .dark, html.dark`; re-verify the dark precedence contract",
  ).toBeTruthy();
  return tokensOf(m![1]);
}

describe("dashboard-theme.css wins over drizzle-cube's dark block (cinatra#4641)", () => {
  it("declares the token block under selectors that out-rank `html.dark` on the root and tie-and-win on an island", () => {
    const { selectors } = themeTokenBlock();
    expect(selectors).toEqual([
      ":root",
      ":root.dark",
      ':root[data-mode="dark"]',
      ".light",
      ".dark",
      '[data-mode="light"]',
      '[data-mode="dark"]',
    ]);
  });

  it("declares the RGB triple per mode, outside the token block, and its dark rule carries the same root selectors", () => {
    expect(themeTokenBlock().tokens.has("--dc-primary-rgb"), "the token block must not carry --dc-primary-rgb: its root selectors would beat the dark rule").toBe(false);
    const rgbRules = [...THEME.matchAll(/([^{}]+)\{([^{}]*--dc-primary-rgb\s*:[^{}]*)\}/g)].map(([, sel, body]) => ({
      selectors: sel.replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((x) => x.trim()).filter(Boolean),
      value: body.match(/--dc-primary-rgb\s*:\s*([^;]+);/)![1].trim(),
    }));
    expect(rgbRules).toHaveLength(2);
    const [light, dark] = rgbRules;
    expect(light.selectors).toEqual([":root", ".light", '[data-mode="light"]']);
    expect(dark.selectors).toEqual([":root.dark", ':root[data-mode="dark"]', ".dark", '[data-mode="dark"]']);
    expect(light.value).not.toEqual(dark.value);
  });

  it("redeclares every token of the installed drizzle-cube dark block", () => {
    const ours = themeTokenBlock().tokens;
    const theirs = drizzleDarkTokens();
    expect(theirs.size).toBeGreaterThan(50);
    const missing = [...theirs].filter((t) => !ours.has(t)).sort();
    expect(missing, "drizzle-cube dark tokens the theme does not map (they would paint slate in dark mode)").toEqual([]);
  });

  it("keeps the slate palette out of the theme: every value in the token block reads a token (var() or color-mix())", () => {
    const block = THEME.match(/\{([^{}]*--dc-card-bg\s*:[^{}]*)\}/)![1].replace(/\/\*[\s\S]*?\*\//g, "");
    const values = [...block.matchAll(/--dc-[a-z0-9-]+\s*:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(values.length).toBeGreaterThan(60);
    const literal = values.filter((v) => !/^(var|color-mix)\(/.test(v));
    expect(literal, "token block values that are not var() or color-mix()").toEqual([]);
  });

  it("is imported after drizzle-cube's stylesheet, so a same-specificity tie goes to the theme", () => {
    const shell = readFileSync(join(HERE, "..", "components", "dashboards-client-shell.tsx"), "utf-8");
    const dc = shell.indexOf('import "drizzle-cube/client/styles.css"');
    const theme = shell.indexOf('import "./dashboard-theme.css"');
    expect(dc).toBeGreaterThan(-1);
    expect(theme).toBeGreaterThan(dc);
  });
});
