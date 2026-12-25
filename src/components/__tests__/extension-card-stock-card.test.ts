// The extension card draws the Card primitive of the default theme (the
// extensions drawing, section I, and the components drawing, Card): the card
// radius token (--r-card), a 1px ring at foreground 5% in place of the border,
// shadow-sm; on hover the clickable card keeps its ground and deepens the
// shadow to shadow-md. The listing banner draws the 14px corner of the 46px
// logo tile, the name at 500 in the upright style, the body at 12px 14px,
// and the first letter of the name when the extension declares no logo
// (the extensions drawing, rule of the card without a logo). Each value that
// the retro pack draws differently is a variable whose fallback is the
// default value; the ONE retro pack rule sets the retro value, so retro does
// not change. The app file and its sdk-ui mirror carry the same values.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..", "..");
const RETRO = readFileSync(join(ROOT, "packages", "design", "src", "retro.css"), "utf8");
const PACK = RETRO.match(/\n  \[data-theme="retro"\] \{([^}]*)\}/)?.[1] ?? "";
const FILES = {
  app: readFileSync(join(ROOT, "src", "components", "extension-card.tsx"), "utf8"),
  sdk: readFileSync(join(ROOT, "packages", "sdk-ui", "src", "extension-card.tsx"), "utf8"),
};

const EDGE = [
  "border-[length:var(--extension-card-border-width,0px)]",
  "border-line",
  "ring-[length:var(--extension-card-ring-width,1px)]",
  "ring-foreground/5",
  "shadow-[var(--extension-card-shadow,var(--shadow-sm))]",
];

for (const [which, SRC] of Object.entries(FILES)) {
  describe(`the ${which} extension card draws the Card primitive`, () => {
    const button = (SRC.match(/"(group\/extension relative w-full[^"]*)"/)?.[1] ?? "").split(/\s+/);
    const shell = (SRC.match(/"(flex h-full flex-col overflow-hidden rounded-card[^"]*)"/)?.[1] ?? "").split(/\s+/);

    it("draws a ring and shadow-sm in place of the border, on both card forms", () => {
      for (const cls of [button, shell]) {
        expect(cls).toEqual(expect.arrayContaining(EDGE));
        expect(cls).not.toContain("border");
      }
      expect(button).toContain("rounded-[var(--radius-card)]");
      expect(shell).toContain("rounded-card");
    });

    it("keeps the ground on hover and deepens the shadow, with no lift", () => {
      expect(button).toContain("hover:shadow-[var(--extension-card-hover-shadow,var(--shadow-md))]");
      expect(button).toContain("hover:-translate-y-[var(--extension-card-hover-lift,0px)]");
      expect(button).not.toContain("hover:shadow-strong");
      expect(button).not.toContain("hover:-translate-y-px");
    });

    it("gives the 46px logo tile the 14px corner", () => {
      expect(SRC).toContain("rounded-[var(--extension-tile-radius,var(--radius-xl))]");
      expect(SRC).not.toContain("rounded-[11px]");
    });

    it("draws the listing name at 500, upright", () => {
      // The app clamps 2 lines, the sdk-ui mirror 3; the clamp is not part of this change.
      const name = SRC.match(/"(line-clamp-[23] min-w-0 font-display[^"]*)"/)?.[1] ?? "";
      expect(name.split(/\s+/)).toEqual(expect.arrayContaining([
        "[font-weight:var(--extension-name-weight,var(--font-weight-medium))]",
        "[font-style:var(--extension-name-style,normal)]",
        "text-listing-title",
      ]));
      expect(name).not.toMatch(/\bfont-extrabold\b|\bitalic\b(?!-)/);
    });

    it("pads the card body 12px 14px", () => {
      expect(SRC).toContain('"flex flex-1 flex-col gap-3 bg-surface px-[var(--extension-body-pad-x,14px)] py-[var(--extension-body-pad-y,12px)]"');
    });

    it("shows the first letter of the name in the tile when there is no logo", () => {
      expect(SRC).toContain('data-slot="extension-card-letter"');
      expect(SRC).toMatch(/name\.trim\(\)\.charAt\(0\)\.toLocaleUpperCase\(\)/);
      expect(SRC).toContain("[display:var(--extension-tile-letter,block)] font-sans [font-style:normal] font-semibold text-[20px] leading-none");
      expect(SRC).toContain("[display:var(--extension-tile-emblem,none)]");
    });
  });
}

describe("the retro pack keeps the retro extension card", () => {
  it("sets the retro values in the one pack rule", () => {
    for (const decl of [
      "--extension-card-border-width: 1px;",
      "--extension-card-ring-width: 0px;",
      "--extension-card-shadow: 0 0 transparent;",
      "--extension-card-hover-shadow: var(--shadow-strong);",
      "--extension-card-hover-lift: 1px;",
      "--extension-tile-radius: 11px;",
      "--extension-name-weight: var(--font-weight-extrabold);",
      "--extension-name-style: italic;",
      "--extension-body-pad-x: calc(var(--spacing) * 4);",
      "--extension-body-pad-y: calc(var(--spacing) * 4);",
      "--extension-tile-letter: none;",
      "--extension-tile-emblem: contents;",
    ]) expect(PACK).toContain(decl);
  });
});
