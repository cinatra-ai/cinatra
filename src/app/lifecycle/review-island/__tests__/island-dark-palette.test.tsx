// @vitest-environment jsdom
//
// THE ISLAND'S DARK PALETTE (cinatra#2931, epic #2926 W4) — the TOKEN half of
// "one card, drawn by its renderer, on every host".
//
// The island carries the host's palette on a WRAPPER inside its own document,
// because a page cannot write its document root's class list. That is enough for
// every colour a utility reads DIRECTLY: `@theme inline` binds
// `--color-surface-strong` straight to `var(--surface-strong)`, so the utility
// re-reads the token at the element it paints and a palette named anywhere above
// that element is honoured.
//
// It is NOT enough for the ALIAS layer `:root` declares over those tokens —
// `--border: var(--line)`, `--muted-foreground: var(--muted)`, and the rest. A
// custom property is substituted where it is DECLARED and then inherits its
// COMPUTED value, so an alias declared on the document root resolves against the
// ROOT's raw tokens once and hands the answer down; a palette named one element
// below cannot change it by redefining the token underneath. The light block re-
// declares the whole alias layer and so reproduces itself wherever it lands;
// the dark block was written as an increment on `:root` and only completed when it
// landed on the element `:root` matches.
//
// What this suite measures is that alias itself: `--border`, the token the base
// layer's `* { border-color: var(--border) }` gives every border the app does
// not colour explicitly, RESOLVED against a real element chain inside the
// panel. In the island's dark document it stayed at the LIGHT hairline and was
// composited over a dark panel — the panel's ground and no outline at all —
// while the same chain on the run page resolved the dark hairline.
//
// The chain is read at the panel's own frame, `[data-conformance-id=
// \"review-target\"]`. That frame declares `border border-line`, so `--line`
// and not `--border` is what paints the frame's own pixels; the frame is used
// here as a STABLE POINT ON THE CHAIN, because cinatra#3141 item 7 moved the
// one element the base layer alone used to colour — the target chip — out of
// this document entirely. Both tokens are therefore checked: the alias, which
// is the bug class, and the frame's own `--line`, which is what it draws.
//
// jsdom implements no custom-property substitution, so this suite resolves the
// cascade from the stylesheet itself against the element chain the render
// produced — the class lists are the components' own, never a copy of them.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// The mount is rendered, not exercised, here - it carries its own suite.
// Stubbed so this suite does not drag the renderer-resolution graph in behind
// the panel's markup.
vi.mock("@/app/artifacts/[id]/review-target-mount", () => ({
  ReviewTargetMount: () => null,
}));

import { ReviewTargetPanel } from "@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-target-panel";

import { islandBodyClassName } from "../island-color-scheme";

// ---------------------------------------------------------------------------
// The stylesheet, read as the browser reads it: the three palette blocks and the
// one base-layer rule that colours every border.
// ---------------------------------------------------------------------------

/** The stylesheet as the app composes it: the one token source
 *  (the design package, cinatra#4726), then the host's own rules. */
const GLOBALS_CSS = [
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "src/app/globals.css",
]
  .map((rel) => readFileSync(join(process.cwd(), rel), "utf8"))
  .join("\n");

type Decls = Map<string, string>;

/** Every top-level rule, by selector. Comments go first so a brace inside one
 *  cannot be read as structure. */
function topLevelRules(css: string): Array<{ selector: string; body: string }> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Array<{ selector: string; body: string }> = [];
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const c = stripped[i];
    if (c === "{") {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        rules.push({
          selector: stripped
            .slice(selectorStart, bodyStart - 1)
            .trim()
            .replace(/\s+/g, " "),
          body: stripped.slice(bodyStart, i),
        });
        selectorStart = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      // An at-statement (`@import`, `@custom-variant`) — not a rule.
      selectorStart = i + 1;
    }
  }
  return rules;
}

const RULES = topLevelRules(GLOBALS_CSS);

function declarationsIn(body: string): Decls {
  const out: Decls = new Map();
  for (const part of body.split(";")) {
    const m = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(part);
    if (m) out.set(m[1]!, m[2]!.replace(/\s+/g, " ").trim());
  }
  return out;
}

/** The declarations of every block with exactly this selector, in stylesheet
 *  order — the order the cascade reads them in: the block of the element's mode
 *  after `:root`. */
function paletteBlock(selector: string): Decls {
  const out: Decls = new Map();
  let seen = 0;
  for (const rule of RULES) {
    // A pack block lists its selectors (cinatra#4728): the form of a frame
    // that carries its own `data-mode` is one part of the list.
    if (!rule.selector.split(",").map((part) => part.trim()).includes(selector)) continue;
    seen += 1;
    for (const [name, value] of declarationsIn(rule.body)) out.set(name, value);
  }
  if (seen === 0) throw new Error(`no \`${selector}\` block in globals.css`);
  return out;
}

/** The two packs the root layout names on the document (`data-theme`). The
 *  island is a page of the app, so its document carries the same pack. */
const PACKS = ["neutral", "retro"] as const;
type Pack = (typeof PACKS)[number];

/** The block each pack paints a dark frame with. */
const DARK_FRAME: Record<Pack, string> = {
  neutral: ':root:not([data-theme="retro"]) [data-mode="dark"]',
  retro: '[data-theme="retro"] [data-mode="dark"]',
};

/** The block each pack paints a light frame with. */
const LIGHT_FRAME: Record<Pack, string> = {
  neutral: ':root:not([data-theme="retro"]) [data-mode="light"]',
  retro: '[data-theme="retro"] [data-mode="light"]',
};

const ROOT_TOKENS = paletteBlock(":root");
const THEME_COLORS = paletteBlock("@theme inline");

/** The declaration that colours every border in the app — read out of the base
 *  layer rather than restated, so this suite measures what the page paints. */
const BASE_BORDER_COLOR = (() => {
  const base = RULES.find((r) => r.selector === "@layer base");
  if (!base) throw new Error("no base layer in globals.css");
  const universal = /(^|})\s*\*\s*\{([^}]*)\}/.exec(base.body);
  if (!universal) throw new Error("the base layer states no universal rule");
  const decl = /(^|;)\s*border-color\s*:\s*([^;]+)/.exec(universal[2]!);
  if (!decl) throw new Error("the universal rule sets no border-color");
  return decl[2]!.trim();
})();

// ---------------------------------------------------------------------------
// The cascade, resolved against a real element chain.
// ---------------------------------------------------------------------------

type PaletteRule = { readonly decls: Decls; readonly selectors: readonly string[] };

/** Every top-level rule that declares a token, in stylesheet order. */
const PALETTE_RULES: readonly PaletteRule[] = RULES.filter((rule) => !rule.selector.startsWith("@"))
  .map((rule) => ({
    decls: declarationsIn(rule.body),
    selectors: rule.selector.split(",").map((part) => part.trim()),
  }))
  .filter((rule) => rule.decls.size > 0);

/** The weight of a palette selector. They are written in `:root`, attributes,
 *  classes and `:not()` of one of those, and each of these counts one. */
function weightOf(selector: string): number {
  return (selector.match(/:root|\[[^\]]*\]|\.[\w-]+/g) ?? []).length;
}

/** What the stylesheet declares for one token ON one element: the heaviest
 *  rule that matches it, the later one of two equals. The document's own
 *  `data-theme` and `data-mode` choose the palette, as they do in a browser. */
function declaredOn(el: Element, name: string): string | undefined {
  let value: string | undefined;
  let weight = -1;
  for (const rule of PALETTE_RULES) {
    const declared = rule.decls.get(name);
    if (declared === undefined) continue;
    const matching = rule.selectors.filter((selector) => el.matches(selector)).map(weightOf);
    if (matching.length > 0 && Math.max(...matching) >= weight) {
      weight = Math.max(...matching);
      value = declared;
    }
  }
  return value;
}

/** A custom property's COMPUTED value at one element: substituted where it is
 *  declared, inherited from the parent where it is not. */
function tokenAt(el: Element, name: string): string | undefined {
  const raw = declaredOn(el, name);
  if (raw === undefined) return el.parentElement ? tokenAt(el.parentElement, name) : undefined;
  return substituteAt(el, raw);
}

function substituteAt(el: Element, value: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const at = value.indexOf("var(", i);
    if (at === -1) {
      out += value.slice(i);
      return out.replace(/\s+/g, " ").trim();
    }
    out += value.slice(i, at);
    let depth = 1;
    let j = at + 4;
    while (depth > 0 && j < value.length) {
      const c = value[j];
      if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      j += 1;
    }
    const args = splitTopLevel(value.slice(at + 4, j - 1));
    const referenced = tokenAt(el, args[0]!.trim());
    const fallback = args.slice(1).join(",").trim();
    out +=
      referenced !== undefined
        ? referenced
        : fallback
          ? substituteAt(el, fallback)
          : `unresolved(${args[0]!.trim()})`;
    i = j;
  }
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const c of text) {
    if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    if (c === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += c;
  }
  parts.push(current);
  return parts;
}

// ---------------------------------------------------------------------------
// Colour, in the units the picture is measured in.
// ---------------------------------------------------------------------------

type Rgb = readonly [number, number, number];

function clamp255(x: number): number {
  return Math.max(0, Math.min(255, Math.round(x)));
}

function oklchToRgb(L: number, C: number, hDeg: number): Rgb {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const gamma = (x: number) =>
    x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  return [
    clamp255(gamma(linear[0]!) * 255),
    clamp255(gamma(linear[1]!) * 255),
    clamp255(gamma(linear[2]!) * 255),
  ];
}

/** The three colour notations this palette is written in. */
function parseColor(value: string): { rgb: Rgb; alpha: number } {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], alpha: 1 };
  }
  const rgba = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgba) {
    const parts = rgba[1]!.split(",").map((p) => Number(p.trim()));
    return {
      rgb: [clamp255(parts[0]!), clamp255(parts[1]!), clamp255(parts[2]!)],
      alpha: parts.length > 3 ? parts[3]! : 1,
    };
  }
  const oklch = /^oklch\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*(?:\/\s*([0-9.]+)(%?)\s*)?\)$/i.exec(
    value,
  );
  if (oklch) {
    const rawAlpha = oklch[4] === undefined ? 1 : Number(oklch[4]);
    return {
      rgb: oklchToRgb(Number(oklch[1]), Number(oklch[2]), Number(oklch[3])),
      alpha: oklch[5] === "%" ? rawAlpha / 100 : rawAlpha,
    };
  }
  throw new Error(`unreadable colour: ${value}`);
}

/** What the eye (and the screenshot) sees: `value` painted on `ground`. */
function paintedOn(value: string, ground: string): Rgb {
  const fg = parseColor(value);
  const bg = parseColor(ground);
  expect(bg.alpha, "a ground is opaque").toBe(1);
  return [0, 1, 2].map((i) =>
    clamp255(fg.alpha * fg.rgb[i]! + (1 - fg.alpha) * bg.rgb[i]!),
  ) as unknown as Rgb;
}

function channelDistance(a: Rgb, b: Rgb): number {
  return Math.max(...[0, 1, 2].map((i) => Math.abs(a[i]! - b[i]!)));
}

// ---------------------------------------------------------------------------
// The two documents, each with the REAL panel rendered inside it.
// ---------------------------------------------------------------------------

// cinatra#3141 item 7 moved the target chip and title into the CARD's own
// `ReviewTargetHeader` (packages/agents/src/review-gate-card.tsx), so this
// document no longer draws the one element the base layer alone coloured. The
// alias is therefore resolved at the panel's own frame instead — a different
// element, the SAME cascade question. The frame's own `border-line` is pinned
// alongside it so the element's actual paint is not left unasserted.

/** One pinned target, shaped like the gate the picture was taken of. */
const PREPARED = {
  target: {
    artifactId: "artifact-1",
    representationRevisionId: "rev-000000000000001",
  },
  props: {
    artifact: {
      title: "Launch announcement",
      objectType: "@example/field-note-artifact",
      ownerLevel: "Team",
      visibility: "Private",
      mime: "text/html",
      updatedAt: "8 min ago",
    },
  },
  // cinatra#3141 item 7 / §V: only the floor kind still draws a provenance
  // region (Floor pill + muted-foreground reading) — build-map and runtime
  // draw none, so the floor kind is what keeps this suite exercising the
  // "--muted-foreground" token the region paints with.
  mount: {
    kind: "floor",
    slot: "review",
    packageName: "@example/field-note-artifact",
  },
} as unknown as Parameters<typeof ReviewTargetPanel>[0]["prepared"];

const PANEL_MARKUP = renderToStaticMarkup(
  <ReviewTargetPanel prepared={PREPARED} orgId="org-1" />,
);

/**
 * THE RUN PAGE, dark. The theme control writes the mode onto the document
 * ROOT (`data-mode`, one of `light` / `dark`), and nothing
 * between that root and the panel names a palette.
 *
 * Each host is entered through a callback because the two share one document:
 * whatever is read off the panel has to be read while that panel is the one
 * mounted.
 */
function onRunPage<T>(pack: Pack, read: (at: Element) => T): T {
  return mounted(pack, "dark", (host) => {
    host.innerHTML = PANEL_MARKUP;
  }, read);
}

/**
 * THE ISLAND, dark. The frame's own theme store is partitioned away from the
 * app's, so nothing ever wrote it and the document root falls back to the app's
 * DEFAULT palette; the host's palette arrives on the wrapper the island draws
 * the ladder in.
 */
function inIsland<T>(pack: Pack, read: (at: Element) => T): T {
  return mounted(pack, "light", (host) => {
    const wrapper = document.createElement("div");
    wrapper.className = islandBodyClassName("dark");
    expect(wrapper.className, "the palette is the frame's mode, no class").not.toMatch(/(^| )(dark|cinatra)( |$)/);
    wrapper.setAttribute("data-mode", "dark");
    wrapper.innerHTML = PANEL_MARKUP;
    host.append(wrapper);
  }, read);
}

function mounted<T>(
  pack: Pack,
  rootMode: string,
  fill: (host: HTMLElement) => void,
  read: (at: Element) => T,
): T {
  document.documentElement.setAttribute("data-theme", pack);
  document.documentElement.setAttribute("data-mode", rootMode);
  document.body.className = "";
  document.body.innerHTML = "";
  fill(document.body);
  // The panel's own frame. The fixture renders exactly one target, so this is
  // the single `review-target` element in the document.
  const frames = document.body.querySelectorAll(
    "[data-conformance-id='review-target']",
  );
  expect(frames.length, "the fixture renders exactly one target panel").toBe(1);
  return read(frames[0]!);
}

/** The base layer's `border-color` alias, RESOLVED on this element's chain.
 *  Not a claim about what this element paints — a reading of the alias the
 *  island's palette wrapper used to leave unfinished. */
function baseBorderAt(at: Element): string {
  return substituteAt(at, BASE_BORDER_COLOR);
}

/** The token the frame's own `border-line` utility paints its border with. */
function declaredBorderAt(at: Element): string {
  const line = tokenAt(at, "--line");
  expect(line, "the frame's own border token resolves").toBeTruthy();
  return line!;
}

/** The ground it is painted on — the panel's own `bg-surface-strong`. */
function groundAt(at: Element): string {
  const ground = tokenAt(at, "--surface-strong");
  expect(ground, "the panel's ground resolves").toBeTruthy();
  return ground!;
}

describe("the panel keeps its hairline inside the island's dark document", () => {
  it("draws the outline the run page draws, not the ground it sits on", () => {
    for (const pack of PACKS) {
      const run = onRunPage(pack, (at) => ({
        outline: baseBorderAt(at),
        ground: groundAt(at),
      }));
      const island = inIsland(pack, (at) => ({
        outline: baseBorderAt(at),
        ground: groundAt(at),
      }));

      // The same hairline token, so the same pixels.
      expect(island.outline).toBe(run.outline);
      expect(paintedOn(island.outline, island.ground)).toEqual(
        paintedOn(run.outline, run.ground),
      );

      // And an outline that is visible AS an outline: a hairline the panel's own
      // ground swallows is not one.
      expect(
        channelDistance(
          paintedOn(island.outline, island.ground),
          parseColor(island.ground).rgb,
        ),
      ).toBeGreaterThan(8);
    }
  });

  // The alias above is the bug class. This is the element's OWN paint: the
  // frame declares `border-line`, and that token has to land identically in
  // both documents too, or the frame diverges even while the alias agrees.
  it("draws the hairline it actually declares the same in both documents", () => {
    for (const pack of PACKS) {
      const run = onRunPage(pack, declaredBorderAt);
      const island = inIsland(pack, declaredBorderAt);
      expect(island).toBe(run);
      expect(
        channelDistance(
          paintedOn(island, inIsland(pack, groundAt)),
          parseColor(inIsland(pack, groundAt)).rgb,
        ),
      ).toBeGreaterThan(8);
    }
  });

  it("keeps the run page exactly where it was — the dark hairline over the panel", () => {
    for (const pack of PACKS) {
      const run = onRunPage(pack, (at) => ({
        outline: baseBorderAt(at),
        ground: groundAt(at),
      }));
      expect(run.outline).toBe("oklch(1 0 0 / 10%)");
      expect(paintedOn(run.outline, run.ground)).toEqual(
        { neutral: [46, 46, 46], retro: [37, 47, 63] }[pack],
      );
    }
  });
});

describe("every token the panel paints with reads the same on both hosts", () => {
  it("resolves identically in the island's dark document and on the run page", () => {
    for (const pack of PACKS) {
      const PREFIXES = [
        "bg",
        "text",
        "border",
        "ring",
        "outline",
        "divide",
        "fill",
        "stroke",
        "from",
        "via",
        "to",
        "shadow",
        "decoration",
        "accent",
        "caret",
      ];

      /** The token the base layer colours every unclaimed border with. */
      const baseBorderMatch = /var\(\s*(--[A-Za-z0-9-]+)\s*\)/.exec(BASE_BORDER_COLOR);
      if (!baseBorderMatch) throw new Error("the border colour is not a token");
      const baseBorderToken = baseBorderMatch[1]!;

      /** Every token the rendered panel asks for, resolved WHERE it asks for it —
       *  walking the markup's own class lists through the theme's colour
       *  bindings, so the enumeration is the panel's and not a copy of it. */
      function tokensUnder(at: Element): Map<string, string | undefined> {
        const panel = at.closest("[data-conformance-id='review-target']");
        if (!panel) throw new Error("the anchor is not inside a target panel");
        const resolved = new Map<string, string | undefined>();
        const note = (token: string, at: Element) => {
          if (!resolved.has(token)) resolved.set(token, tokenAt(at, token));
        };
        for (const el of [panel, ...Array.from(panel.querySelectorAll("*"))]) {
          for (const cls of Array.from(el.classList)) {
            const utility = cls.split("/")[0]!;
            for (const prefix of PREFIXES) {
              if (!utility.startsWith(`${prefix}-`)) continue;
              const binding = THEME_COLORS.get(
                `--color-${utility.slice(prefix.length + 1)}`,
              );
              if (!binding) continue;
              const referenced = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(binding);
              if (referenced) note(referenced[1]!, el);
            }
          }
        }
        note(baseBorderToken, at);
        return resolved;
      }

      const run = onRunPage(pack, tokensUnder);
      const island = inIsland(pack, tokensUnder);

      // The enumeration is the panel's own, so it must not quietly become empty.
      expect(Array.from(island.keys()).sort()).toEqual(Array.from(run.keys()).sort());
      // `--foreground` is NOT on this list any more (cinatra#3141 item 7): the
      // target's own header — its title, its type chip and its pinned revision —
      // is drawn by the CARD now, not inside this document, because the header
      // has to survive the states in which this document has not painted at all.
      // What the island still paints is the provenance reading and the
      // representation, and those are the tokens enumerated here.
      for (const name of [
        "--surface-strong",
        "--line",
        "--muted-foreground",
        "--border",
      ]) {
        expect(Array.from(run.keys())).toContain(name);
      }

      const divergent: Array<{ token: string; runPage?: string; island?: string }> = [];
      for (const [name, onRunPageValue] of run) {
        const inIslandValue = island.get(name);
        if (onRunPageValue !== inIslandValue) {
          divergent.push({ token: name, runPage: onRunPageValue, island: inIslandValue });
        }
      }
      expect(divergent, pack).toEqual([]);
    }
  });
});

/** The alias layer of each pack on a dark document root. */
const DARK_ROOT: Record<Pack, Record<string, string>> = {
  neutral: {
    "--border": "oklch(1 0 0 / 10%)",
    "--card": "oklch(0.205 0 0)",
    "--card-foreground": "oklch(0.985 0 0)",
    "--popover": "oklch(0.205 0 0)",
    "--popover-foreground": "oklch(0.985 0 0)",
    "--primary": "#8fb0cc",
    "--secondary": "oklch(0.269 0 0)",
    "--muted-foreground": "oklch(0.708 0 0)",
    "--ring": "#8fb0cc",
  },
  retro: {
    "--border": "oklch(1 0 0 / 10%)",
    "--card": "oklch(0.165 0.04 259)",
    "--card-foreground": "oklch(0.984 0.003 247.858)",
    "--popover": "oklch(0.21 0.04 259)",
    "--popover-foreground": "oklch(0.984 0.003 247.858)",
    "--primary": "oklch(0.929 0.013 255.508)",
    "--secondary": "oklch(0.279 0.041 260.031)",
    "--muted-foreground": "oklch(0.704 0.04 256.788)",
    "--ring": "oklch(0.929 0.013 255.508)",
  },
};

describe("the dark palette is closed, so it cannot reopen one alias at a time", () => {
  it("re-declares every alias whose token it overrides", () => {
    for (const pack of PACKS) {
      const darkTokens = paletteBlock(DARK_FRAME[pack]);
      // What a dark frame would inherit from a light document: the root's tokens and the pack's own light block.
      const lightTokens = new Map([...ROOT_TOKENS, ...paletteBlock(LIGHT_FRAME[pack])]);
      const unclosed: string[] = [];
      const aliases: string[] = [];
      for (const [name, value] of lightTokens) {
        if (value.includes("var(")) aliases.push(name);
        if (darkTokens.has(name)) continue;
        const referenced = Array.from(value.matchAll(/var\(\s*(--[A-Za-z0-9-]+)/g)).map(
          (m) => m[1]!,
        );
        if (referenced.some((token) => darkTokens.has(token))) unclosed.push(name);
      }
      // The light block brings the alias layer, so the reading cannot become empty unseen.
      expect(aliases, pack).toEqual(expect.arrayContaining(["--sidebar-muted"]));
      expect(unclosed, pack).toEqual([]);
    }
  });

  it("changes nothing on the document root — each alias is the one it completes", () => {
    for (const pack of PACKS) {
      // The palette on the document root, resolved: the values the app has always
      // computed there, alias layer completed or not.
      const root = document.documentElement;
      root.setAttribute("data-theme", pack);
      root.setAttribute("data-mode", "dark");
      for (const [name, value] of Object.entries(DARK_ROOT[pack])) {
        expect(tokenAt(root, name), `${pack} ${name}`).toBe(value);
      }
    }
  });
});

describe("the markup read here is the panel's whole drawing (cinatra#3862 leg 8)", () => {
  // Every token check above reads PANEL_MARKUP, with the mount stubbed because
  // it carries its own suite. That covers the panel only while the panel draws
  // no other component of its own: the pinned before/after pictures it used to
  // draw under the mount painted their own frame in the island's dark document.
  // They are not drawn anywhere now (lifecycle cards, section III), so the
  // panel imports the mount and the floor view as its only components.
  it("imports no component beside the mount and the floor view", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-target-panel.tsx",
      ),
      "utf8",
    );
    const components = [...source.matchAll(/^import \{([^}]*)\} from "[^"]+";$/gm)]
      .flatMap((m) => m[1]!.split(","))
      .map((name) => name.trim())
      .filter((name) => /^[A-Z]/.test(name))
      .sort();
    expect(components).toEqual(["ArtifactStructuredDataView", "ReviewTargetMount"]);
  });
});
