import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { contrastAgainst } from "../../../../src/lib/color-contrast";

/**
 * Contract (cinatra#5911): the dashboard library paints `--dc-muted-bg` as a
 * pale ground and writes the muted ink on it. Its analysis builder draws a
 * badge with the class pair `bg-dc-muted-bg text-dc-muted` (drizzle-cube
 * 0.5.7), and its own defaults are a pale grey ground under a grey ink.
 *
 * Our theme maps both tokens onto the application palette. The ground must
 * read the muted GROUND (`--muted`) and the ink the muted INK
 * (`--muted-foreground`). When both read the same token, the badge text has
 * the colour of its ground and a user cannot read it.
 *
 * The test measures what a user sees: the contrast of the ink on the ground,
 * with the real values of each palette block.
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
const TOKENS = readFileSync(
  join(HERE, "..", "..", "..", "design", "src", "tokens.css"),
  "utf-8",
);

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

type Rule = { selectors: string; declarations: Record<string, string> };

/** Every flat `selectors { declarations }` rule of a stylesheet, in order. */
function rulesOf(css: string): Rule[] {
  return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.trim().replace(/\s+/g, " "),
    declarations: Object.fromEntries(
      [...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
    ),
  }));
}

/** The one value the theme declares for a `--dc-*` token. */
function themeValue(token: string): string {
  const values = rulesOf(THEME)
    .map((rule) => rule.declarations[token])
    .filter((value): value is string => value !== undefined);
  expect(values, `${token} is declared once in dashboard-theme.css`).toHaveLength(1);
  return values[0];
}

/** The palette token a `--dc-*` token reads: `var(--muted)` gives `--muted`. */
function tokenReadBy(dcToken: string): string {
  const read = themeValue(dcToken).match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/);
  if (!read) throw new Error(`${dcToken} does not read one palette token`);
  return read[1];
}

/** The palette blocks: every rule that declares the muted ground and the muted ink. */
const PALETTES = rulesOf(TOKENS).filter(
  (rule) =>
    rule.declarations["--muted"] !== undefined &&
    rule.declarations["--muted-foreground"] !== undefined,
);

/**
 * The lowest contrast the reference palette (the shadcn neutral default)
 * reaches with its own muted pair: 4.34 in light. A palette as good as the
 * reference passes.
 */
const FLOOR = 4.3;

describe("dashboard muted ground (cinatra#5911)", () => {
  it("maps the muted ground and the muted ink onto different tokens", () => {
    expect(themeValue("--dc-muted-bg")).toBe("var(--muted)");
    expect(themeValue("--dc-muted")).toBe("var(--muted-foreground)");
  });

  it("finds the four palette blocks (retro and default, light and dark)", () => {
    expect(PALETTES.map((rule) => rule.selectors)).toHaveLength(4);
  });

  it.each(PALETTES.map((rule) => [rule.selectors, rule] as const))(
    "the muted ink is readable on the muted ground: %s",
    (_selectors, rule) => {
      // The colours the library paints: each `--dc-*` token through the theme.
      const ground = rule.declarations[tokenReadBy("--dc-muted-bg")];
      const ink = rule.declarations[tokenReadBy("--dc-muted")];
      expect(contrastAgainst(ink, ground)).toBeGreaterThanOrEqual(FLOOR);
    },
  );
});
