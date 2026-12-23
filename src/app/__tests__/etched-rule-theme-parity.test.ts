/**
 * Token-source regression for #3142. Approved app.html Section rule:
 * "In the dark palette, the section rule takes that palette's own text colour."
 * This resolves source declarations and models contrast. Browser-computed
 * ink, grounds and geometry remain the conformance suite's responsibility.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { contrastAgainst, parseCssColor } from "@/lib/color-contrast";

/**
 * How far the dark reading may fall below the light one. The light reading is
 * the reference the drawing already sanctions; the criterion is light-versus-
 * dark parity, so the tolerance is stated here and nowhere else.
 */
const PARITY_TOLERANCE = 1.5;

/** The floor a mark that carries meaning but is not text may never fall under. */
const NON_TEXT_FLOOR = 3;

/** The one token source (cinatra#4726); src/app/globals.css imports it and
 *  declares no palette of its own. */
const SOURCES = {
  "packages/design/src/tokens.css": readFileSync(
    path.join(process.cwd(), "packages/design/src/tokens.css"),
    "utf8",
  ),
} as const;

/** The host stylesheet, read where an APPLICATION rule is inspected. */
const HOST_CSS = readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");

/** The declaration body of a top-level block, by its selector. */
function block(css: string, selector: string): string {
  const open = css.indexOf(`\n${selector} {\n`);
  if (open === -1) throw new Error(`no \`${selector}\` block`);
  const start = open + `\n${selector} {\n`.length;
  const end = css.indexOf("\n}\n", start);
  if (end === -1) throw new Error(`unterminated \`${selector}\` block`);
  return css.slice(start, end);
}

function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  const stripped = body.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const stmt of stripped.split(";")) {
    const m = stmt.match(/^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/);
    if (m) out.set(m[1], m[2].replace(/\s+/g, " "));
  }
  return out;
}

/** Resolve a token through its `var()` chain, falling back to `:root`. */
function resolve(css: string, selector: string, token: string): string {
  const theme = declarations(block(css, selector));
  const root = declarations(block(css, ":root"));
  let value = theme.get(token) ?? root.get(token);
  for (let hop = 0; hop < 8; hop += 1) {
    const alias = /^var\((--[\w-]+)\)$/.exec(value ?? "");
    if (!alias) break;
    value = theme.get(alias[1]) ?? root.get(alias[1]);
  }
  if (!value) throw new Error(`${selector}: ${token} does not resolve`);
  return value;
}

/** The grounds a major section rule sits on. */
const GROUND_TOKENS = ["--background", "--surface", "--surface-muted"] as const;

describe("`--line-strong` has a dark value", () => {
  for (const [label, css] of Object.entries(SOURCES)) {
    it(`${label}: the dark palette declares it rather than inheriting the light navy`, () => {
      const dark = declarations(block(css, ".dark"));
      expect(
        dark.get("--line-strong"),
        "the dark palette leaves --line-strong inherited, so every etched section " +
          "rule in the dark theme is painted in the light palette's full navy",
      ).toBeDefined();
    });

    it(`${label}: it resolves to a different parsed value under dark than under light`, () => {
      const light = parseCssColor(resolve(css, ".cinatra", "--line-strong"));
      const dark = parseCssColor(resolve(css, ".dark", "--line-strong"));
      expect(light, "the light --line-strong must parse").not.toBeNull();
      expect(dark, "the dark --line-strong must parse").not.toBeNull();
      expect(
        [dark!.r, dark!.g, dark!.b, dark!.a],
        "the two palettes paint the section rule in the same ink",
      ).not.toEqual([light!.r, light!.g, light!.b, light!.a]);
    });

    it(`${label}: every --line token the light palette declares is declared in dark too`, () => {
      const root = declarations(block(css, ":root"));
      const dark = declarations(block(css, ".dark"));
      const light = declarations(block(css, ".cinatra"));
      const lineTokens = [...new Set([...root.keys(), ...light.keys()])]
        .filter((name) => name.startsWith("--line"))
        .sort();
      expect(lineTokens.length, "the light palette must declare line tokens").toBeGreaterThan(0);
      const missing = lineTokens.filter((name) => !dark.has(name));
      expect(
        missing,
        `the dark palette does not declare ${missing.join(", ")} — a line token ` +
          "left out cascades in at its light value, and a hairline drawn in the " +
          "wrong ink for its ground is no hairline at all",
      ).toEqual([]);
    });
  }
});

describe("the etched rule is visible in dark", () => {
  for (const [label, css] of Object.entries(SOURCES)) {
    for (const ground of GROUND_TOKENS) {
      it(`${label}: on ${ground}, the dark reading holds parity with the light one`, () => {
        const lightRatio = contrastAgainst(
          resolve(css, ".cinatra", "--line-strong"),
          resolve(css, ".cinatra", ground),
        );
        const darkRatio = contrastAgainst(
          resolve(css, ".dark", "--line-strong"),
          resolve(css, ".dark", ground),
        );
        expect(
          darkRatio,
          `the section rule reads ${darkRatio.toFixed(2)}:1 against ${ground} in dark ` +
            `while the light palette reads ${lightRatio.toFixed(2)}:1 — a shortfall ` +
            `beyond the ${PARITY_TOLERANCE} tolerance this test states`,
        ).toBeGreaterThanOrEqual(lightRatio - PARITY_TOLERANCE);
        expect(
          darkRatio,
          `the section rule reads ${darkRatio.toFixed(2)}:1 against ${ground} in dark`,
        ).toBeGreaterThanOrEqual(NON_TEXT_FLOOR);
      });
    }
  }
});

/** The retro stylesheet: its PACK rule sets the divider of the retro pack. */
const RETRO_CSS = readFileSync(path.join(process.cwd(), "packages/design/src/retro.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
/** The utilities of the design package: the same divider rules as the host. */
const UTILITIES_CSS = readFileSync(path.join(process.cwd(), "packages/design/src/utilities.css"), "utf8");

/** The body of the first rule whose selector is exactly `selector`, comments stripped. */
function ruleBody(css: string, selector: string): string {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const start = stripped.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no \`${selector}\` rule`);
  return stripped.slice(start + selector.length + 2, stripped.indexOf("}", start)).replace(/\s+/g, " ");
}

describe("the divider structure is a token that the pack sets (cinatra#5875)", () => {
  // The stock hairline of the default pack (`divider-style: hairline`) is the
  // fallback of each token; under `divider-style: etched` (the retro pack) a
  // style query sets the three tokens on the divider.
  const READS = [
    "height: var(--divider-size, 1px)",
    "background-color: var(--divider-ground, var(--line))",
    "background-image: var(--divider-image, none)",
  ];

  for (const [label, css] of [
    ["src/app/globals.css", HOST_CSS],
    ["packages/design/src/utilities.css", UTILITIES_CSS],
  ] as const) {
    for (const selector of [".divider-etched", ".divider-etched-after::after"]) {
      it(`${label}: \`${selector}\` reads the divider tokens, with the stock hairline as the fallback`, () => {
        const body = ruleBody(css, selector);
        for (const read of READS) expect(body, `${selector} must read ${read}`).toContain(read);
        expect(body, `${selector} draws no etched line of its own`).not.toContain("line-strong");
      });
    }

    it(`${label}: no divider rule names a pack`, () => {
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
      const selectors = [...stripped.matchAll(/([^{}]+)\{/g)].map((m) => m[1]!.trim());
      const named = selectors.filter((selector) => selector.includes("divider") && selector.includes("data-theme"));
      expect(named, `${label} tests the pack name on a divider`).toEqual([]);
    });
  }

  for (const [label, css] of [
    ["src/app/globals.css", HOST_CSS],
    ["packages/design/src/utilities.css", UTILITIES_CSS],
  ] as const) {
    it(`${label}: \`divider-style: etched\` sets the drawing's paired 1px lines with a 5px gap, 7px high, on no ground`, () => {
      // The structure key of the token source (cinatra#5875), read through a
      // style query: no selector names a pack.
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
      const etched =
        /@container style\(--divider-style: etched\)\s*\{\s*\.divider-etched,\s*\.divider-etched-after::after\s*\{([^}]*)\}/
          .exec(stripped)?.[1]
          ?.replace(/\s+/g, " ") ?? "";
      expect(etched, `${label} must hold the etched divider under its style query`).not.toBe("");
      expect(etched).toContain("--divider-size: 7px;");
      expect(etched).toContain("--divider-ground: transparent;");
      const image = /--divider-image:\s*([^;]+);/.exec(etched)?.[1] ?? "";
      expect(image.startsWith("linear-gradient(to bottom,"), "the etched divider is a gradient from the top").toBe(true);
      for (const stop of ["var(--line-strong) 0", "var(--line-strong) 1px", "transparent 1px", "transparent 6px", "var(--line-strong) 6px", "var(--line-strong) 7px"]) {
        expect(image, `the etched divider must paint ${stop}`).toContain(stop);
      }
    });
  }

  it("the token source declares `divider-style` per pack and mode: etched in retro, hairline in the default pack", () => {
    const tokens = SOURCES["packages/design/src/tokens.css"].replace(/\/\*[\s\S]*?\*\//g, "");
    const structure = [...tokens.matchAll(/([^{}]+)\{([^{}]*--divider-style:[^{}]*)\}/g)].map((m) => ({
      selector: m[1]!.trim().replace(/\s+/g, " "),
      style: /--divider-style:\s*([a-z]+);/.exec(m[2]!)?.[1],
    }));
    const expected: Record<string, string> = {
      ':root[data-theme="retro"]:not([data-mode="dark"])': "etched",
      ':root[data-theme="retro"][data-mode="dark"]': "etched",
      ':root:not([data-theme="retro"]):not([data-mode="dark"])': "hairline",
      ':root:not([data-theme="retro"])[data-mode="dark"]': "hairline",
    };
    for (const [first, style] of Object.entries(expected)) {
      const found = structure.filter((block) => block.selector.startsWith(`${first},`));
      expect(found.map((block) => block.style), first).toEqual([style]);
    }
    // The PACK rule of the retro stylesheet holds no divider value.
    const pack = /\[data-theme="retro"\]\s*\{([^}]*)\}/.exec(RETRO_CSS)?.[1] ?? "";
    expect(pack, "the PACK rule of the retro stylesheet must exist").not.toBe("");
    expect(pack).not.toContain("--divider-");
  });

  it("no palette introduces a divider token beside the section rule", () => {
    // The divider tokens are structure, not colour: the palette blocks of the
    // token source do not declare them, so no operator override reaches them.
    // `--divider-style` lives in the structure blocks (cinatra#5875).
    for (const [label, css] of Object.entries(SOURCES)) {
      for (const selector of [":root", ".cinatra", ".dark"]) {
        const names = [...declarations(block(css, selector)).keys()];
        const strays = names.filter((n) => /^--divider/.test(n));
        expect(strays, `${label} ${selector}: ${strays.join(", ")}`).toEqual([]);
      }
    }
  });
});

describe("the section rule is the palette's own ink, never a neutral", () => {
  /**
   * The drawing states the section rule as an INK, not as a fresh colour: the
   * `--line-strong` swatch reads "Etched paired-line dividers between major page
   * sections, primary button strokes, table head underline. Full navy, 1px each,
   * 5px gap", and the navy it points at is the ink swatch beside it — "--ink ·
   * --foreground", whose use reads "All primary text. Section rules, hairline
   * border-strong, and table-head underlines all use this navy." So in the light
   * palette the rule's ink and the page's ink are ONE value, and the hairline
   * beside them is that same navy at low alpha, "never grey".
   *
   * Over a dark ground the pairing inverts, but what inverts is the INK — the
   * dark palette's own `--foreground` — and not the principle. A hand-picked
   * neutral white (chroma 0, no hue at all) is precisely the "neutral grey on a
   * divider" the drawing forbids, whichever end of the lightness scale it sits
   * at, and it also breaks the identity the light palette states.
   */
  for (const [label, css] of Object.entries(SOURCES)) {
    for (const selector of [".cinatra", ".dark"] as const) {
      it(`${label} ${selector}: the section rule is the palette's own ink token`, () => {
        const rule = parseCssColor(resolve(css, selector, "--line-strong"));
        const ink = parseCssColor(resolve(css, selector, "--foreground"));
        expect(rule, "the section rule ink must parse").not.toBeNull();
        expect(ink, "the palette's ink must parse").not.toBeNull();
        expect(
          [rule!.r, rule!.g, rule!.b, rule!.a],
          "the section rule is painted in an ink of its own rather than in the " +
            "palette's ink, which is the one colour the drawing names for it",
        ).toEqual([ink!.r, ink!.g, ink!.b, ink!.a]);
      });

      it(`${label} ${selector}: the section rule ink is not a neutral`, () => {
        const rule = parseCssColor(resolve(css, selector, "--line-strong"))!;
        expect(
          rule.r === rule.g && rule.g === rule.b,
          `the section rule resolves to the neutral rgb(${rule.r}, ${rule.g}, ` +
            `${rule.b}) — "Never use a neutral grey on a divider"`,
        ).toBe(false);
      });
    }
  }
});
