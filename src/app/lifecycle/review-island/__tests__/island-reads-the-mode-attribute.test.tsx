// @vitest-environment jsdom
//
// THE STYLESHEETS FIND THE REVIEW FRAME BY ITS ATTRIBUTES ALONE (cinatra#7928).
//
// The frame's wrapper names the mode in `data-mode`; the theme pack is the
// `data-theme` of the document it stands in, and that document can be in the
// other mode. The style sheets are parsed, and the DOM says which of their
// rules match a wrapper with the page's own class list and what stands in it.
//
// This proves which rules match, not which of two matching rules wins and not
// which colour is drawn. That the page puts `data-mode` on its wrapper is
// checked in `page.test.tsx`.

import { afterEach, describe, expect, it } from "vitest";

import { cssRules, holdsFor, type CssRule } from "../../../../../tests/css-rules";
import { islandBodyClassName, islandEmptyClassName, type IslandColorScheme } from "../island-color-scheme";

const TOKENS = cssRules("packages/design/src/fonts.css", "packages/design/src/tokens.css", "packages/design/src/theme.css");
const RETRO = cssRules("packages/design/src/retro.css");
const HOST = cssRules("src/app/globals.css");

/** The palette rules: those that declare the page ground. */
const PALETTES = TOKENS.filter((rule) => rule.declarations.has("--background"));

const PACKS = ["retro", "neutral"] as const;
const MODES = ["light", "dark"] as const;
type Pack = (typeof PACKS)[number];

function documentIn(pack: Pack, mode: IslandColorScheme): HTMLElement {
  document.documentElement.setAttribute("data-theme", pack);
  document.documentElement.setAttribute("data-mode", mode);
  return document.documentElement;
}

/** Put `inside` straight into the document, or into the frame's wrapper as `page.tsx` draws it. */
function draw(inside: string, frame?: { scheme: IslandColorScheme; className?: string }): { wrapper: HTMLElement; sample: Element } {
  const wrapper = document.createElement("div");
  if (frame) {
    wrapper.className = frame.className ?? islandBodyClassName(frame.scheme);
    wrapper.dataset.mode = frame.scheme;
  }
  wrapper.innerHTML = inside;
  document.body.replaceChildren(wrapper);
  return { wrapper, sample: wrapper.querySelector("[data-sample]")! };
}

afterEach(() => {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-mode");
  document.body.replaceChildren();
});

describe("the palette follows the frame's mode", () => {
  it.each(PACKS.flatMap((pack) => MODES.flatMap((scheme) => MODES.map((around) => ({ pack, scheme, around })))))(
    "$pack, a $scheme frame in a $around document: the one palette rule of a $scheme document matches the frame",
    ({ pack, scheme, around }) => {
      const own = PALETTES.filter((rule) => holdsFor(rule, documentIn(pack, scheme)));
      expect(own).toHaveLength(1);
      documentIn(pack, around);
      for (const className of [islandBodyClassName(scheme), islandEmptyClassName(scheme)]) {
        const { wrapper } = draw("<p>work</p>", { scheme, className });
        expect(PALETTES.filter((rule) => holdsFor(rule, wrapper))).toEqual(own);
      }
    },
  );

  it("each pack and mode has a palette rule of its own", () => {
    const rules = PACKS.flatMap((pack) => MODES.flatMap((mode) => PALETTES.filter((rule) => holdsFor(rule, documentIn(pack, mode)))));
    expect(new Set(rules).size).toBe(4);
  });

  // A custom property that the wrapper does not declare is inherited from the
  // document with the value of the document's mode.
  // red-first-pin: a dark frame declares every token whose value depends on the mode of the document
  it.each(PACKS)("%s: a dark frame declares every token whose value depends on the mode of the document", (pack) => {
    const tokensOf = (rules: CssRule[]) => rules.flatMap((rule) => [...rule.declarations]).filter(([name]) => name.startsWith("--"));
    const rules = [...TOKENS, ...RETRO, ...HOST];
    const [light, dark] = MODES.map((mode) => rules.filter((rule) => holdsFor(rule, documentIn(pack, mode))));
    // Declared by a rule of one mode, or read from such a token by a rule of both.
    const depends = new Set(tokensOf(rules.filter((rule) => light!.includes(rule) !== dark!.includes(rule))).map(([name]) => name));
    expect([...depends]).toContain("--background");
    const both = tokensOf(rules.filter((rule) => light!.includes(rule) && dark!.includes(rule)));
    for (let before = -1; before !== depends.size; ) {
      before = depends.size;
      for (const [name, value] of both) {
        if ([...value.matchAll(/var\(\s*(--[\w-]+)/g)].some(([, source]) => depends.has(source!))) depends.add(name);
      }
    }
    documentIn(pack, "light");
    const { wrapper } = draw("<p>work</p>", { scheme: "dark" });
    const declared = new Set(tokensOf(rules.filter((rule) => holdsFor(rule, wrapper))).map(([name]) => name));
    expect([...depends].filter((name) => !declared.has(name))).toEqual([]);
  });
});

/** The rules of a sheet that hold for the sample in a light document and not in a dark one. */
function lightModeRules(sheet: CssRule[], pack: Pack, inside: string): CssRule[] {
  const { sample } = draw(inside);
  documentIn(pack, "dark");
  const inDark = new Set(sheet.filter((rule) => holdsFor(rule, sample)));
  documentIn(pack, "light");
  return sheet.filter((rule) => holdsFor(rule, sample) && !inDark.has(rule));
}

describe("a light frame takes the light-mode rules of these samples, in a light and in a dark document", () => {
  function expectInFrame(sheet: CssRule[], pack: Pack, inside: string) {
    const rules = lightModeRules(sheet, pack, inside);
    expect(rules.length, "the sheet has a light-mode rule for the sample").toBeGreaterThan(0);
    for (const around of MODES) {
      documentIn(pack, around);
      const { sample } = draw(inside, { scheme: "light" });
      expect(rules.filter((rule) => !holdsFor(rule, sample)).map((rule) => rule.selectors), `in a ${around} document`).toEqual([]);
    }
  }

  const HOST_SAMPLES = {
    "a soft panel": '<div class="soft-panel" data-sample></div>',
    "an ink button": '<button class="ink-button" data-sample></button>',
    "a badge": '<span class="badge" data-sample></span>',
    "a select": "<select data-sample></select>",
  };
  it.each(PACKS.flatMap((pack) => Object.entries(HOST_SAMPLES).map(([name, inside]) => ({ pack, name, inside }))))(
    "$pack: $name, from the host's stylesheet",
    ({ pack, inside }) => expectInFrame(HOST, pack, inside),
  );

  const RETRO_SAMPLES = {
    "an h2": "<h2 data-sample></h2>",
    "an h3": "<h3 data-sample></h3>",
    "an outline button": '<button data-slot="button" class="bg-background" data-sample></button>',
    "an input": '<input type="text" data-sample>',
    "a text area": "<textarea data-sample></textarea>",
    "an input group": '<div data-slot="input-group" data-sample></div>',
    "a select trigger": '<button data-slot="select-trigger" data-sample></button>',
    "a link of the sidebar header": '<div data-slot="sidebar-header"><a data-sample></a></div>',
    "the sidebar brand": '<span class="sidebar-brand" data-sample></span>',
  };
  it.each(Object.entries(RETRO_SAMPLES))("retro: %s, from the retro stylesheet", (_name, inside) => expectInFrame(RETRO, "retro", inside));

  it.each(Object.entries(RETRO_SAMPLES))("neutral: %s takes no rule of the retro stylesheet", (_name, inside) => {
    for (const around of MODES) {
      documentIn("neutral", around);
      const { sample } = draw(inside, { scheme: "light" });
      expect(RETRO.filter((rule) => holdsFor(rule, sample)).map((rule) => rule.selectors), `in a ${around} document`).toEqual([]);
    }
  });
});
