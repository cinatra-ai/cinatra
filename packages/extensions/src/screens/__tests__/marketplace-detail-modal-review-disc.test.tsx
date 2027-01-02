/**
 * The review-author disc of the extension-detail modal on the rose ground
 * (cinatra#2851).
 *
 * The modal's Reviews tab draws each review author as a round disc of
 * initials on the author's stable accent ground
 * (`ACCENT_PALETTE[deriveExtensionAccent(review.author)]`, background and ink
 * together). The rose (clay) ground moved to the 4.5 contrast floor with
 * opaque white ink, and every other surface that draws it already pins that
 * pair and its ratio (src/components/__tests__/extension-card.test.tsx and
 * src/lib/__tests__/extension-accent-guard.test.ts). This file pins the same
 * pair and the same floor on this disc. The initials are 17.5px text, the stock
 * size in a circle of 40px: still ordinary text by the contrast rule, also in
 * bold, so the floor is 4.5 in the retro pack. The default pack draws the stock grey pair; the palette guard records
 * its ratio. The disc is the shared Avatar with its own two marks, so its size,
 * its ring and, in the retro pack, its corners and its type are the ones of
 * each other avatar.
 *
 * This package's vitest environment is `node` and its component tests read
 * server markup (marketplace-installed-anchor-recognition.test.tsx). The
 * dialog and tab primitives draw their content only in a browser (a portal,
 * the active tab), so they are stood in as same-named passthroughs, with the
 * modal's other client-only leaves; every assertion lands on the real modal
 * body, the real review row, the real accent palette and the real initials.
 * The markup is read through jsdom's style declaration, as the card tests do.
 */
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ACCENT_PALETTE, deriveExtensionAccent } from "@/lib/extension-accent";
import { PACK_MODES, seenAccent } from "../../../../../src/lib/__tests__/accent-in-pack";
import type { MarketplaceDetailView } from "@/lib/marketplace-detail-view";
import { contrastAgainst } from "../../../../../src/lib/color-contrast";
import type { MarketplaceCardData } from "../marketplace-card-model";
import { MarketplaceDetailModal } from "../marketplace-detail-modal";
import { MarketplaceListingCard } from "../marketplace-listing-card";

vi.mock("@/components/ui/dialog", () => {
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Dialog: Passthrough,
    DialogTrigger: Passthrough,
    DialogClose: Passthrough,
    DialogTitle: Passthrough,
    DialogContent: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
  };
});
vi.mock("@/components/ui/tabs", () => {
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Tabs: Passthrough,
    TabsList: Passthrough,
    TabsTrigger: Passthrough,
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => (
      <section data-tab={value}>{children}</section>
    ),
  };
});
vi.mock("@/components/ui/separator", () => ({ Separator: () => <hr /> }));
vi.mock("@/components/marketplace-readme-section", () => ({
  MarketplaceReadmeMarkdownBody: () => null,
  hasRenderableReadmeMarkdown: () => false,
}));
vi.mock("@/components/svg-icons/share-network-icons", () => ({ shareNetworkGlyph: () => null }));
// The default loader is the admin-gated server action; a pinned load never calls it.
vi.mock("@/lib/marketplace-detail-actions", () => ({
  getPublicMarketplaceDetailAction: async () => ({ ok: false, reason: "error" }),
}));

/** A review author whose stable accent is the rose (clay) ground. */
const AUTHOR = "Rose Park";

const CARD: MarketplaceCardData = {
  packageName: "@example-vendor/research-agent",
  packageVersion: "0.1.0",
  displayName: "Research Agent",
  description: null,
  kindSlug: "agent",
  kindLabel: "Agent",
  badge: null,
  freshnessAt: null,
  rating: null,
  detailHref: "/configuration/marketplace/example-vendor/research-agent",
  installCount: null,
  manifestLogoUrl: null,
  iconSlug: null,
  iconUrl: null,
  vendorLogoUrl: null,
  sdkAbiRange: null,
  vendor: { name: "Example Vendor", storeUrl: null },
};

const DETAIL: MarketplaceDetailView = {
  packageName: CARD.packageName,
  displayName: CARD.displayName,
  kindLabel: CARD.kindLabel,
  cost: null,
  license: null,
  latestVersion: "0.1.0",
  freshnessAt: null,
  installCount: null,
  permalink: null,
  sdkAbiRange: null,
  readmeMarkdown: null,
  longDescription: null,
  description: null,
  iconUrl: null,
  compatibleUpTo: null,
  changelog: [],
  dependencies: [],
  ratingSummary: { average: 5, total: 1, counts: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
  reviews: [{ author: AUTHOR, verifiedOwner: false, date: null, rating: 5, text: "Clear, cited answers." }],
  vendor: { name: "Example Vendor", slug: "example-vendor", storeUrl: null },
};

/** The disc that opens the author's review row, read from the modal's server markup. */
function authorDisc(): HTMLElement {
  const html = renderToStaticMarkup(
    <MarketplaceDetailModal card={CARD} defaultOpen initialLoad={{ status: "loaded", detail: DETAIL }} />,
  );
  const doc: Document = new JSDOM(html).window.document;
  const reviews = doc.querySelector<HTMLElement>('[data-tab="reviews"]');
  expect(reviews, "the Reviews tab body is in the markup").not.toBeNull();
  const row = Array.from(reviews!.querySelectorAll<HTMLLIElement>("li")).find((li) =>
    li.textContent?.includes(AUTHOR),
  );
  expect(row, "the review row names its author").toBeDefined();
  const disc = row!.querySelector<HTMLElement>(
    ':scope > [data-slot="avatar"][aria-hidden="true"] > [data-slot="avatar-fallback"]',
  );
  expect(disc, "the row opens with the author's disc").not.toBeNull();
  return disc!;
}

describe("extension-detail modal review-author disc on the rose ground (cinatra#2851)", () => {
  it("the fixture author's stable accent is the rose (clay) ground", () => {
    expect(deriveExtensionAccent(AUTHOR)).toBe("clay");
  });

  it("draws the author's initials in the approved opaque rose/white pair", () => {
    const disc = authorDisc();
    expect(disc.textContent).toBe("RP");
    // The disc names the two clay tokens (the palette holds no colour value,
    // cinatra#5613). The retro pack gives them the approved rose and white.
    expect(disc.style.background).toBe(ACCENT_PALETTE.clay.bg);
    expect(disc.style.color).toBe(ACCENT_PALETTE.clay.fg);
    for (const mode of PACK_MODES) {
      expect(seenAccent("retro", mode, "clay")).toMatchObject({ bg: "#a2666d", fg: "#ffffff" });
    }
  });

  it("carries the initials at the 4.5 contrast floor for ordinary text in the retro pack", () => {
    const disc = authorDisc();
    expect(disc.style.background).toBe(ACCENT_PALETTE.clay.bg);
    expect(disc.style.color).toBe(ACCENT_PALETTE.clay.fg);
    for (const mode of PACK_MODES) {
      const drawn = seenAccent("retro", mode, "clay");
      expect(contrastAgainst(drawn.fg, drawn.bg), `retro ${mode}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("the logo tile of the extension-detail modal (cinatra#4517)", () => {
  const DECLARED = "data:image/svg+xml;base64,PHN2Zy8+";
  const LISTING = "https://assets.example/listing.svg";
  const PUBLISHER = "https://assets.example/publisher.png";

  function tile(card: Partial<MarketplaceCardData>, iconUrl: string | null = null): HTMLElement {
    const html = renderToStaticMarkup(
      <MarketplaceDetailModal
        card={{ ...CARD, ...card }}
        defaultOpen
        initialLoad={{ status: "loaded", detail: { ...DETAIL, iconUrl } }}
      />,
    );
    return new JSDOM(html).window.document.querySelector<HTMLElement>('[data-slot="marketplace-modal-tile"]')!;
  }

  it.each([
    ["the declared logo before every other", { manifestLogoUrl: DECLARED, iconUrl: LISTING, vendorLogoUrl: PUBLISHER }, LISTING, DECLARED],
    ["the listing icon before the publisher's logo", { vendorLogoUrl: PUBLISHER }, LISTING, LISTING],
    ["the publisher's logo when nothing else is there", { vendorLogoUrl: PUBLISHER }, null, PUBLISHER],
    ["the card's icon when the detail's address is no web address", { iconUrl: LISTING, vendorLogoUrl: PUBLISHER }, "javascript:alert(1)", LISTING],
    ["the publisher's logo when no other address is a web address", { iconUrl: "listing.svg", vendorLogoUrl: PUBLISHER }, "javascript:alert(1)", PUBLISHER],
  ])("draws %s, whole at 34px", (_name, card, iconUrl, src) => {
    const pictures = tile(card, iconUrl).querySelectorAll("img, svg");
    expect(pictures).toHaveLength(1);
    expect(pictures[0]!.getAttribute("src")).toBe(src);
    expect(pictures[0]!.getAttribute("class")).toBe("size-8.5 object-contain");
  });

  it("shows the first letter of the name without a logo, in the accent, and no kind mark", () => {
    const empty = tile({});
    expect(empty.textContent).toBe("R");
    expect(empty.querySelector("img, svg")).toBeNull();
    expect(empty.style.color).toBe(ACCENT_PALETTE[deriveExtensionAccent(CARD.packageName)].mark);
  });

  it("keeps the kind mark for a name without a letter, never an empty tile", () => {
    expect(tile({ displayName: "42" }).querySelector("svg")).not.toBeNull();
  });
});

describe("the number and the stars of a rating have one colour", () => {
  const card = () => (
    <MarketplaceListingCard card={{ ...CARD, rating: { average: 5, count: 1 } }} accentColor="clay" ctaControl={null} detailsControl={null} />
  );
  const details = () => (
    <MarketplaceDetailModal card={CARD} defaultOpen initialLoad={{ status: "loaded", detail: DETAIL }} />
  );
  const styles = (file: string) => readFileSync(new URL(`../../../../design/src/${file}`, import.meta.url), "utf8");

  it.each([
    ["marketplace-rating-value", card],
    ["marketplace-rating-average", details],
  ])("draws %s in the grey of its stars", (slot, draw) => {
    const number = new JSDOM(renderToStaticMarkup(draw())).window.document.querySelector(`[data-slot="${slot}"]`);
    expect(number?.textContent).toBe("5.0");
    const colours = (el: Element) => [...el.classList].filter((name) => /^text-(?:.*-)?(?:foreground|star|muted)$/.test(name));
    expect(colours(number!)).toEqual(["text-muted-foreground"]);
    const stars = [...number!.parentElement!.querySelectorAll("svg.text-rating-star")];
    expect(stars).toHaveLength(5);
  });

  it("gives the stars the token of that grey in the default theme, and keeps the ink of the number in retro", () => {
    expect(styles("tokens.css").match(/--rating-star: [^;]+;/g)).toEqual([
      "--rating-star: #f5a623;",
      "--rating-star: #f5a623;",
      "--rating-star: var(--muted-foreground);",
      "--rating-star: var(--muted-foreground);",
    ]);
    expect(styles("retro.css")).toContain(
      '[data-theme="retro"] :is([data-slot="marketplace-rating-average"], [data-slot="marketplace-rating-value"]) {\n  color: var(--foreground);\n}',
    );
  });
});
