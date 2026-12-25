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
  "ring-card-ring",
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
      const name = SRC.match(/"(line-clamp-(?:2|\[var\(--extension-sdk-name-lines,2\)\]) min-w-0 font-display[^"]*)"/)?.[1] ?? "";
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

    it("draws the listing banner at 88px with a 2-line name clamp (sdk-ui: retro keeps 96px and 3 lines)", () => {
      if (which === "app") {
        expect(SRC).toContain('"relative flex min-h-[88px] items-center gap-3 p-[14px]"');
        expect(SRC).toMatch(/"line-clamp-2 min-w-0 font-display/);
      } else {
        expect(SRC).toContain('"relative flex min-h-[var(--extension-sdk-banner-min-h,88px)] items-center gap-3 p-[14px]"');
        expect(SRC).toMatch(/"line-clamp-\[var\(--extension-sdk-name-lines,2\)\] min-w-0 font-display/);
        // The shortened name carries the full name as a title.
        expect(SRC).toMatch(/data-slot="extension-card-name"[\s\S]{0,600}title=\{name\}/);
      }
      expect(SRC).not.toContain("min-h-[96px]");
    });

    it("draws the status badge at the 12px badge size of the primitive", () => {
      expect(SRC).toContain("[font-size:var(--extension-badge-size,var(--text-xs))] [letter-spacing:var(--extension-badge-tracking,normal)]");
      expect(SRC).not.toContain("text-badge-2xs");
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
      "--extension-card-button-height: calc(var(--spacing) * 7);",
      "--extension-card-button-gap: calc(var(--spacing) * 1);",
      "--extension-card-button-icon-pad: calc(var(--spacing) * 1.5);",
      "--extension-card-button-radius: min(var(--radius-md), 12px);",
      "--extension-card-button-text: 0.8rem;",
      "--extension-card-button-icon-size: calc(var(--spacing) * 3.5);",
      "--extension-sdk-banner-min-h: 96px;",
      "--extension-sdk-name-lines: 3;",
      "--extension-actions-top: calc(var(--spacing) * 3);",
      "--extension-actions-gap: calc(var(--spacing) * 2);",
      "--extension-cta-gap: calc(var(--spacing) * 2);",
      "--extension-byline-gap: calc(var(--spacing) * 1.5);",
      "--extension-byline-leading: var(--leading-tight);",
      "--extension-vendor-weight: var(--font-weight-semibold);",
      "--extension-badge-size: var(--text-badge-2xs);",
      "--extension-badge-tracking: var(--badge-tracking);",
      "--extension-actions-pad-y: calc(var(--spacing) * 4);",
      "--extension-strip-size: var(--text-xs);",
      "--extension-strip-pad-y: calc(var(--spacing) * 2.5);",
      "--extension-eyebrow-font: var(--font-mono);",
      "--extension-eyebrow-size: var(--text-badge-xs);",
      "--extension-eyebrow-weight: var(--font-weight-bold);",
      "--extension-eyebrow-case: uppercase;",
      "--extension-eyebrow-tracking: var(--tracking-wider);",
      "--extension-picker-ground: var(--color-background);",
      "--extension-picker-ground-dark: color-mix(in oklab, var(--input-fill) 30%, transparent);",
      "--extension-picker-edge: var(--color-line);",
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

  it("draws every card button at 32px (retro 28px through the variables)", () => {
    // Every button and link-button that P22 named on the cards and their
    // install, update and detail controls carries the card button height and
    // gap; none keeps size sm.
    const CB = "h-[var(--extension-card-button-height,calc(var(--spacing)*8))] gap-[var(--extension-card-button-gap,calc(var(--spacing)*1.5))] rounded-[var(--extension-card-button-radius,var(--radius-2xl))] [font-size:var(--extension-card-button-text,var(--text-sm))] has-data-[icon=inline-start]:pl-[var(--extension-card-button-icon-pad,calc(var(--spacing)*2.5))] has-data-[icon=inline-end]:pr-[var(--extension-card-button-icon-pad,calc(var(--spacing)*2.5))] [&_svg:not([class*='size-'])]:size-[var(--extension-card-button-icon-size,calc(var(--spacing)*4))]";
    const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
    const SCREENS = ["packages", "extensions", "src", "screens"];
    const sites: [string, number][] = [
      [NODES, 4],
      [SWITCHER, 2],
      [FORM, 1],
      [MODAL, 2],
      [read(...SCREENS, "extension-install-scope-panel.tsx"), 1],
      [read(...SCREENS, "registry-catalog-screen.tsx"), 1],
      [read(...SCREENS, "update-plan-flow.tsx"), 1],
      [read("src", "components", "extensions", "agent-all-card.tsx"), 3],
    ];
    for (const [src, n] of sites) expect(src.split("CARD_BUTTON").length - 1 + (src.split(CB).length - 1)).toBeGreaterThanOrEqual(n);
    for (const f of [NODES, SWITCHER, FORM]) expect(f).not.toContain('size="sm"');
    expect(MODAL).not.toContain('<Button size="sm" variant="link"');
    expect(MODAL).not.toContain('buttonVariants({ variant: linkTrigger.variant, size: "sm" })');
    expect(read(...SCREENS, "extension-install-scope-panel.tsx").match(/function InstallPanelSubmitButton[\s\S]*?<\/Button>/)?.[0]).not.toContain('size="sm"');
    expect(read(...SCREENS, "update-plan-flow.tsx").match(/function CancelPlanButton[\s\S]*?<\/Button>/)?.[0]).not.toContain('size="sm"');
    expect(read("src", "components", "extensions", "agent-all-card.tsx")).not.toMatch(/size="sm"|size: "sm"/);
    const regRow = read(...SCREENS, "registry-catalog-screen.tsx").match(/const renderCardActions[\s\S]*?<\/Button>/)?.[0] ?? "";
    expect(regRow).not.toContain('size="sm"');
    for (const f of [NODES, SWITCHER, FORM, MODAL]) expect(f).toContain(CB);
  });

  it("draws the card body gaps of the card page", () => {
    expect(LISTING).toContain('"mt-[var(--extension-actions-top,11px)] flex flex-col items-center gap-[var(--extension-actions-gap,9px)]"');
    expect(LISTING).toContain("flex min-w-0 flex-row flex-wrap items-center justify-center gap-[var(--extension-cta-gap,10px)]");
    for (const f of [LISTING, INSTALLED]) expect(f).toContain("gap-[var(--extension-byline-gap,5px)] overflow-hidden whitespace-nowrap text-xs [line-height:var(--extension-byline-leading,1.2)] text-current");
  });

  it("draws the vendor link at weight 500", () => {
    expect(LISTING.match(/\[font-weight:var\(--extension-vendor-weight,var\(--font-weight-medium\)\)\]/g)?.length).toBe(2);
  });

  it("draws the installed right panel 176px with 14px 16px padding and the needs-review strip at 14px", () => {
    // The installed card's panel is 176px; the agent card's panel is 208px
    // (the extensions drawing, section IV).
    expect(INSTALLED).toContain('actionsPanel === "agent" ? "md:w-[208px]" : "md:w-[176px]"');
    const AGENT = readFileSync(join(ROOT, "src", "components", "extensions", "agent-all-card.tsx"), "utf8");
    expect(AGENT).toMatch(/<InstalledExtensionCard[\s\S]*?actionsPanel="agent"/);
    expect(INSTALLED).toContain("px-4 py-[var(--extension-actions-pad-y,14px)]");
    expect(INSTALLED).toContain("[font-size:var(--extension-strip-size,var(--text-sm))]");
    expect(INSTALLED).toContain("py-[var(--extension-strip-pad-y,9px)]");
  });

  it("draws the status indicator at the 12px badge size", () => {
    const IND = readFileSync(join(ROOT, "src", "components", "extensions", "installed-status-indicator.tsx"), "utf8");
    expect(IND).toContain("[font-size:var(--extension-badge-size,var(--text-xs))] [letter-spacing:var(--extension-badge-tracking,normal)]");
    expect(IND).not.toMatch(/"[^"]*text-badge-2xs[^"]*"/);
  });

  it("draws the install side: the eyebrow is 12px sans, the picker is a filled field without an edge", () => {
    const PANEL = readFileSync(join(ROOT, "packages", "extensions", "src", "screens", "extension-install-scope-panel.tsx"), "utf8");
    expect(PANEL).toContain("[font-family:var(--extension-eyebrow-font,var(--font-sans))] [font-size:var(--extension-eyebrow-size,var(--text-xs))] [font-weight:var(--extension-eyebrow-weight,var(--font-weight-medium))] [text-transform:var(--extension-eyebrow-case,none)] [letter-spacing:var(--extension-eyebrow-tracking,normal)]");
    // The field fill of the Input and Select primitives (bg-input/50) in both
    // modes. The dark: ground replaces the outline Button's dark:bg-transparent,
    // which would otherwise win in dark mode.
    expect(PANEL).toContain('triggerClassName="bg-[var(--extension-picker-ground,color-mix(in_oklab,var(--input)_50%,transparent))] dark:bg-[var(--extension-picker-ground-dark,color-mix(in_oklab,var(--input)_50%,transparent))] border-[var(--extension-picker-edge,transparent)]"');
    const COMBO = readFileSync(join(ROOT, "packages", "sdk-ui", "src", "access-combobox.tsx"), "utf8");
    expect(COMBO).toContain('className={cn("w-full justify-between rounded-control border-line font-normal", triggerClassName)}');
  });


  it("the installed card draws the ring and keeps shadow-sm, no border", () => {
    const roots = [...INSTALLED.matchAll(/"(flex flex-col overflow-hidden rounded-card[^"]*)"/g)].map((m) => m[1].split(/\s+/));
    expect(roots.length).toBe(2);
    for (const r of roots) {
      expect(r).toEqual(expect.arrayContaining(["border-[length:var(--extension-card-border-width,0px)]", "border-line", "ring-[length:var(--extension-card-ring-width,1px)]", "ring-card-ring", "shadow-sm"]));
      expect(r).not.toContain("border");
    }
    expect(INSTALLED).toContain("[line-height:var(--extension-desc-leading,1.45)] [color:var(--extension-desc-ink,var(--color-foreground))]");
  });
});

describe("the card ring in dark mode", () => {
  it("is the foreground at 5% in light and 10% in dark, through a mode token", () => {
    const TOKENS = readFileSync(join(ROOT, "packages", "design", "src", "tokens.css"), "utf8");
    const THEME = readFileSync(join(ROOT, "packages", "design", "src", "theme.css"), "utf8");
    expect(TOKENS).toMatch(/:where\(:root\),\s*\[data-mode="light"\] \{\s*--card-ring-alpha: 5%;/);
    expect(TOKENS).toMatch(/:where\(\.dark\),\s*\[data-mode="dark"\] \{\s*--card-ring-alpha: 10%;/);
    expect(THEME).toContain("--color-card-ring: color-mix(in oklab, var(--foreground) var(--card-ring-alpha), transparent);");
  });
});

describe("the update chip of the installed card", () => {
  it("draws the 12px badge size, as the other status labels", () => {
    const INST = readFileSync(join(ROOT, "src", "components", "extensions", "installed-extension-card.tsx"), "utf8");
    const chip = INST.match(/export function UpdateAvailableChip[\s\S]*?<\/span>/)?.[0] ?? "";
    expect(chip).toContain("[font-size:var(--extension-badge-size,var(--text-xs))] [letter-spacing:var(--extension-badge-tracking,normal)]");
    expect(chip).not.toContain("text-badge-2xs");
  });
});

