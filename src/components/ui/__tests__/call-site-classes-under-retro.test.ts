// The retro stylesheet and the classes of call sites (cinatra#5902).
//
// A component file is the stock shadcn file. The retro stylesheet gives the
// stock classes their retro values. Before that change, a class of a call
// site won or lost against a class of the component by the rules of the old
// file. These tests hold the cases where a real call site relies on that:
//
// - A corner class of the design scale (`rounded-control`, `rounded-panel`,
//   `rounded-card`, `rounded-chip`) on a field or a small button holds its
//   value. The old field and the old small button stated their corner as an
//   arbitrary value, which such a class overrode.
// - The border of an outline button in dark mode is the control border at
//   rest, on hover and with the focus. The old file stated it with a `dark:`
//   class, which won against a `hover:` or `focus-visible:` border class of a
//   call site.
import { describe, expect, it } from "vitest";

import { RETRO_RULES } from "./retro-stylesheet-rules";

const declarationsOf = (selector: string) => RETRO_RULES.find((rule) => rule.selector === selector)?.declarations;

const SMALL_BUTTON = '.group\\/button:is([data-size="xs"], [data-size="icon-xs"], [data-size="sm"], [data-size="icon-sm"])';
const DARK = ':where(:is(.dark *, [data-mode="dark"] *))';
const OUTLINE = ':where(.dark\\:bg-transparent, [data-variant="outline"])';

describe("a corner class of the design scale that a call site states", () => {
  it.each(["control", "panel", "card", "chip"])("rounded-%s holds its value on a field and on a small button", (name) => {
    const own = `:is([class~="rounded-${name}"])`;
    const selector =
      `:where([data-theme="retro"] [data-slot="input"]${own}, [data-theme="retro"] [data-slot="textarea"]${own}, ` +
      `[data-theme="retro"] [data-slot="select-trigger"]${own}, ` +
      `[data-theme="retro"] ${SMALL_BUTTON}${own}).rounded-2xl`;
    expect(declarationsOf(selector)).toBe(`border-radius: var(--radius-${name});`);
  });

  it("comes after the corner rules of the field and of the button sizes, which it overrides", () => {
    const at = (selector: string) => RETRO_RULES.findIndex((rule) => rule.selector === selector);
    const first = RETRO_RULES.findIndex((rule) => rule.selector.includes('[class~="rounded-control"]'));
    expect(first).toBeGreaterThan(-1);
    for (const earlier of [
      ':where([data-theme="retro"] [data-slot="input"], [data-theme="retro"] [data-slot="textarea"]).rounded-2xl',
      ':where([data-theme="retro"] [data-slot="select-trigger"]).rounded-2xl',
      ':where([data-theme="retro"] .group\\/button).rounded-2xl',
      ':where([data-theme="retro"] .group\\/button:is([data-size="sm"], [data-size="icon-sm"], .h-7:not([data-size]), .size-7:not([data-size]))).rounded-2xl',
    ]) {
      expect(at(earlier), earlier).toBeGreaterThan(-1);
      expect(at(earlier), earlier).toBeLessThan(first);
    }
  });
});

describe("the border of an outline button in dark mode", () => {
  it.each(["", ":hover", ":focus-visible"])('is the control border in the state "%s"', (state) => {
    expect(declarationsOf(`:where([data-theme="retro"]) .group\\/button${state}${OUTLINE}${DARK}`)).toBe(
      "border-color: var(--input);",
    );
  });

  it("keeps the strong line of the current page link of a pagination on hover", () => {
    const button = RETRO_RULES.findIndex(
      (rule) => rule.selector === `:where([data-theme="retro"]) .group\\/button:hover${OUTLINE}${DARK}`,
    );
    const link = RETRO_RULES.findIndex(
      (rule) =>
        rule.selector ===
        `:where([data-theme="retro"]) [data-slot="pagination-link"]:hover:where([data-variant="outline"])${DARK}`,
    );
    expect(link).toBeGreaterThan(button);
    expect(RETRO_RULES[link].declarations).toBe("border-color: var(--line-strong);");
  });
});
