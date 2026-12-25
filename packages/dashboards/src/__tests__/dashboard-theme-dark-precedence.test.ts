import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { parseCssColor } from "../../../../src/lib/color-contrast";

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
// Every stylesheet of ours the dashboards shell loads, in its order: the token
// block sits beside the read-only composition (cinatra#3092), and the home's own
// file could still declare a token a second time.
const THEME = [
  join(HERE, "..", "..", "..", "sdk-dashboard", "src", "components", "dashboard-tokens.css"),
  join(HERE, "..", "components", "dashboard-theme.css"),
]
  .filter((file) => existsSync(file))
  .map((file) => readFileSync(file, "utf-8"))
  .join("\n");
const DC_ROOT = realpathSync(join(HERE, "..", "..", "node_modules", "drizzle-cube"));
const DC_CSS = readFileSync(join(DC_ROOT, "dist", "client", "styles.css"), "utf-8");
/** The one token source (cinatra#4726): the pack blocks that declare `--primary`. */
const TOKENS_CSS = readFileSync(
  join(HERE, "..", "..", "..", "design", "src", "tokens.css"),
  "utf-8",
);

type Rule = { selectors: string[]; declarations: Record<string, string> };

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Every flat `selectors { declarations }` rule of a stylesheet, in order. */
function rulesOf(css: string): Rule[] {
  return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(",").map((x) => x.trim()).filter(Boolean),
    declarations: Object.fromEntries(
      [...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
    ),
  }));
}

/** Follow `var(--x)` inside one declaration table (the block on top of `:root`). */
function resolveVar(values: Record<string, string>, token: string, depth = 0): string | null {
  const raw = values[token];
  if (raw === undefined || depth > 12) return null;
  const ref = raw.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/);
  return ref ? resolveVar(values, ref[1], depth + 1) : raw;
}

/** The RGB triple drizzle-cube expects for the `--primary` a pack block declares. */
function primaryTripleOf(block: Rule): string {
  const root = rulesOf(TOKENS_CSS).find((r) => r.selectors.length === 1 && r.selectors[0] === ":root");
  const values = { ...(root?.declarations ?? {}), ...block.declarations };
  const primary = resolveVar(values, "--primary");
  expect(primary, `--primary of ${block.selectors.join(", ")}`).not.toBeNull();
  const rgb = parseCssColor(primary!);
  expect(rgb, `--primary ${primary} must parse`).not.toBeNull();
  return [rgb!.r, rgb!.g, rgb!.b].map((c) => Math.round(c)).join(", ");
}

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

  it("declares the RGB triple of --primary once per pack and mode, under the pack block's own selector list", () => {
    expect(themeTokenBlock().tokens.has("--dc-primary-rgb"), "the token block must not carry --dc-primary-rgb: its root selectors would beat the pack rules' class forms").toBe(false);
    const rgbRules = rulesOf(THEME).filter((r) => "--dc-primary-rgb" in r.declarations);
    // retro light, retro dark, neutral light, neutral dark
    expect(rgbRules).toHaveLength(4);
    const packBlocks = rulesOf(TOKENS_CSS).filter((r) => "--primary" in r.declarations);
    expect(packBlocks).toHaveLength(4);
    for (const rule of rgbRules) {
      const block = packBlocks.find((b) => b.selectors.join(",") === rule.selectors.join(","));
      expect(block, `no pack block in tokens.css declares --primary under exactly: ${rule.selectors.join(", ")}`).toBeDefined();
      expect(rule.declarations["--dc-primary-rgb"], `triple of ${rule.selectors[0]}`).toBe(primaryTripleOf(block!));
    }
    const triples = new Set(rgbRules.map((r) => r.declarations["--dc-primary-rgb"]));
    expect(triples.size, "the four pack values differ").toBe(4);
    // Every pack block that declares --primary has its triple.
    for (const block of packBlocks) {
      expect(rgbRules.some((r) => r.selectors.join(",") === block.selectors.join(",")), `no triple for ${block.selectors[0]}`).toBe(true);
    }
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
