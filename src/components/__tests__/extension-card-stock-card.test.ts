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
      const name = SRC.match(/"(line-clamp-2 min-w-0 font-display[^"]*)"/)?.[1] ?? "";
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

    it("keeps the kind emblem in a tile without a logo (no first letter here)", () => {
      expect(SRC).not.toContain('data-slot="extension-card-letter"');
      expect(SRC).not.toContain("--extension-tile-letter");
      expect(SRC).toMatch(/\) : \(\s*emblem\s*\)\}/);
    });

    it("draws the description in the foreground at line height 1.45", () => {
      expect(SRC).toContain("[line-height:var(--extension-desc-leading,1.45)] [color:var(--extension-desc-ink,var(--color-foreground))]");
      expect(SRC).not.toContain("text-sm leading-relaxed text-muted-foreground");
    });

    it("draws the listing banner at 88px with a 2-line name clamp", () => {
      expect(SRC).toContain('"relative flex min-h-[88px] items-center gap-3 p-[14px]"');
      expect(SRC).not.toContain("min-h-[96px]");
      expect(SRC).toMatch(/"line-clamp-2 min-w-0 font-display/);
    });

    it("falls back to the kind emblem when the logo image fails to load", () => {
      expect(SRC).toMatch(/<ExtensionCardIconImage key=\{iconUrl\} src=\{iconUrl\} emblem=\{emblem\} \/>/);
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
      "--extension-desc-leading: var(--leading-relaxed);",
      "--extension-desc-ink: var(--color-muted-foreground);",
      "--extension-listing-desc-leading: var(--leading-normal);",
      "--extension-price-weight: var(--font-weight-bold);",
      "--extension-meta-size: var(--text-badge-xs);",
    ]) expect(PACK).toContain(decl);
  });
});

// The card people see in the marketplace (marketplace-listing-card.tsx), the
// installed card and their controls draw the same Card values: no border, the
// ring and shadow-sm, the description in the foreground at 1.45, the price at
// 500, no text below 12px, 32px buttons.
describe("the marketplace listing card and the installed card", () => {
  const LISTING = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "marketplace-listing-card.tsx"), "utf8");
  const INSTALLED = readFileSync(join(ROOT, "src", "components", "extensions", "installed-extension-card.tsx"), "utf8");
  const NODES = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "marketplace-card-nodes.tsx"), "utf8");
  const SWITCHER = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "card-face-switcher.tsx"), "utf8");
  const FORM = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "marketplace-install-form.tsx"), "utf8");
  const MODAL = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "marketplace-detail-modal.tsx"), "utf8");

  it("both faces of the listing card draw the ring and shadow-sm, no border", () => {
    const roots = [...LISTING.matchAll(/"(flex h-full[^"]*rounded-card[^"]*)"/g)].map((m) => m[1].split(/\s+/));
    expect(roots.length).toBe(2);
    for (const r of roots) {
      expect(r).toEqual(expect.arrayContaining(EDGE));
      expect(r).not.toContain("border");
    }
  });

  it("draws the listing description in the foreground at 1.45", () => {
    expect(LISTING).toContain('"line-clamp-3 text-sm [line-height:var(--extension-listing-desc-leading,1.45)] [color:var(--extension-desc-ink,var(--color-foreground))]"');
  });

  it("draws the price at weight 500", () => {
    expect(LISTING).toContain("[font-weight:var(--extension-price-weight,var(--font-weight-medium))]");
    expect(LISTING).not.toMatch(/extension-card-price[\s\S]{0,80}font-bold/);
  });

  it("draws no text below 12px: the meta lines take the 12px size", () => {
    expect(LISTING).not.toContain("text-badge-xs");
    expect(LISTING.match(/\[font-size:var\(--extension-meta-size,var\(--text-xs\)\)\]/g)?.length).toBe(5);
  });

  it("draws the card buttons at the default 32px size", () => {
    expect(NODES).not.toContain('size="sm"');
    expect(SWITCHER.match(/export function InstallPanelOpenButton[\s\S]*?<\/Button>/)?.[0]).not.toContain('size="sm"');
    expect(FORM).not.toContain('size="sm"');
    expect(MODAL).not.toContain('<Button size="sm" variant="link" className="underline">');
  });

  it("the installed card draws the ring and keeps shadow-sm, no border", () => {
    const roots = [...INSTALLED.matchAll(/"(flex flex-col overflow-hidden rounded-card[^"]*)"/g)].map((m) => m[1].split(/\s+/));
    expect(roots.length).toBe(2);
    for (const r of roots) {
      expect(r).toEqual(expect.arrayContaining(["border-[length:var(--extension-card-border-width,0px)]", "border-line", "ring-[length:var(--extension-card-ring-width,1px)]", "ring-foreground/5", "shadow-sm"]));
      expect(r).not.toContain("border");
    }
    expect(INSTALLED).toContain("[line-height:var(--extension-desc-leading,1.45)] [color:var(--extension-desc-ink,var(--color-foreground))]");
  });
});

