// @vitest-environment jsdom
//
// THE STYLESHEETS FIND THE REVIEW FRAME BY ITS ATTRIBUTES ALONE (cinatra#7928).
//
// The frame's wrapper names the mode in `data-mode`; the theme pack is the
// `data-theme` of the document it stands in. Exactly one palette block of the
// design package matches it, in each of the four combinations of pack and mode,
// also where the document around it is in the other mode. The light-mode rules
// match a light frame by the same attribute, and those of the retro pack match
// in that pack only.
//
// The selectors are the stylesheets' own, matched by the DOM against a wrapper
// with the page's own class list. This proves which rules match, not which of
// two matching rules wins and not which colour is drawn. That the page puts
// `data-mode` on its wrapper is checked in `page.test.tsx`.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { islandBodyClassName, islandEmptyClassName, type IslandColorScheme } from "../island-color-scheme";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const TOKENS = read("packages/design/src/tokens.css");
const RETRO = read("packages/design/src/retro.css");
const HOST = read("src/app/globals.css");

type Rule = { selector: string; body: string };

/** The rules of a stylesheet that hold declarations, at any depth. */
const rulesOf = (css: string): Rule[] =>
  [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim().replace(/\s+/g, " "), body: m[2]! }));

/** The one palette block per pack and mode, by its first selector. */
const BLOCK = {
  "retro light": ':root[data-theme="retro"]:not([data-mode="dark"])',
  "retro dark": ':root[data-theme="retro"][data-mode="dark"]',
  "neutral light": ':root[data-theme="neutral"]:not([data-mode="dark"])',
  "neutral dark": ':root[data-theme="neutral"][data-mode="dark"]',
} as const;

/** The scope of a light-mode rule of the host: a frame that names light itself, or a light root. */
const LIGHT_SCOPE = ':is([data-mode="light"], :where(:root:not([data-mode="dark"])))';

/** The blocks that declare the page ground: the palette blocks. */
const PALETTES = rulesOf(TOKENS).filter((rule) => /(^|\s)--background\s*:/.test(rule.body));

/** Draw the frame's wrapper as `page.tsx` draws it, with one element inside. */
function frameWith(
  inside: string,
  at: { pack: "retro" | "neutral"; scheme: IslandColorScheme; around: IslandColorScheme; className?: string },
): { frame: HTMLElement; child: Element } {
  document.documentElement.setAttribute("data-theme", at.pack);
  document.documentElement.setAttribute("data-mode", at.around);
  const frame = document.createElement("div");
  frame.className = at.className ?? islandBodyClassName(at.scheme);
  frame.dataset.mode = at.scheme;
  frame.innerHTML = inside;
  document.body.replaceChildren(frame);
  return { frame, child: frame.firstElementChild! };
}

afterEach(() => {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-mode");
  document.body.replaceChildren();
});

const PACKS = ["retro", "neutral"] as const;
const MODES = ["light", "dark"] as const;
const COMBINATIONS = PACKS.flatMap((pack) => MODES.flatMap((scheme) => MODES.map((around) => ({ pack, scheme, around }))));

describe("the palette rules match the review frame by the two attributes", () => {
  it("the design package holds one palette block per pack and mode", () => {
    expect(PALETTES.map((rule) => rule.selector.split(",")[0]).sort()).toEqual(Object.values(BLOCK).sort());
  });

  it.each(COMBINATIONS)("$pack, $scheme, in a $around document: one palette block matches the frame", ({ pack, scheme, around }) => {
    for (const className of [islandBodyClassName(scheme), islandEmptyClassName(scheme)]) {
      const { frame } = frameWith("<p>work</p>", { pack, scheme, around, className });
      const matching = PALETTES.filter((rule) => frame.matches(rule.selector)).map((rule) => rule.selector.split(",")[0]);
      expect(matching).toEqual([BLOCK[`${pack} ${scheme}`]]);
    }
  });

  it.each(["body", ".soft-panel", ".ink-button", ".ink-button:hover", ".badge", "select"])(
    "the light-mode rule of the host for `%s` lists a frame that names light itself",
    (subject) => {
      expect(rulesOf(HOST).map((rule) => rule.selector)).toContain(`${LIGHT_SCOPE} ${subject}`);
    },
  );

  it("no other rule of the host names light, by its attribute, a class or a negated dark, except the branding slot", () => {
    // The branding slot shows one of two logos (cinatra#4730); the review frame draws none.
    const BRANDING =
      '[data-branding-mode="light"]:is(.dark *, [data-mode="dark"] *), [data-branding-mode="dark"]:not(:is(.dark *, [data-mode="dark"] *))';
    const light = /\[data-mode=["']?light|\.(?:cinatra|light)(?![\w-])/;
    const negatedDark = /:not\([^)]*(?:\.dark(?![\w-])|\[data-mode)/;
    const selectors = rulesOf(HOST)
      .map((rule) => rule.selector.replaceAll(`${LIGHT_SCOPE} `, ""))
      .filter((selector) => selector !== BRANDING);
    expect(selectors.filter((selector) => light.test(selector) || negatedDark.test(selector))).toEqual([]);
  });

  it.each(PACKS.flatMap((pack) => MODES.map((around) => ({ pack, around }))))(
    "$pack, a light frame in a $around document: a badge, a select, a heading and a text area take the light-mode rules",
    ({ pack, around }) => {
      const matches = (css: string, inside: string, declares: RegExp) => {
        const { child } = frameWith(inside, { pack, scheme: "light", around });
        return rulesOf(css).some((rule) => rule.selector.includes('[data-mode="dark"]))') && declares.test(rule.body) && child.matches(rule.selector));
      };
      // The rules of the host hold in each pack.
      expect(matches(HOST, '<span class="badge">1</span>', /background: var\(--surface-muted\)/)).toBe(true);
      expect(matches(HOST, "<select></select>", /background: var\(--surface-strong\)/)).toBe(true);
      // The rules of the retro stylesheet hold in the retro pack only.
      const retro = pack === "retro";
      expect(matches(RETRO, "<h2>Heading</h2>", /font-family: var\(--font-display\)/)).toBe(retro);
      expect(matches(RETRO, "<textarea></textarea>", /background: var\(--surface-strong\)/)).toBe(retro);
    },
  );
});
