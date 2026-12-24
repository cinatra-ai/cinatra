// @vitest-environment jsdom
/**
 * ExtensionCardIconImage + MarketplaceCardIcon — the runtime half of the §IV
 * card icon fallback chain (cinatra#1003, cinatra#1325).
 *
 * The tile must never go blank: a resolved URL that is present but fails to
 * LOAD (dead asset, network hiccup) has to degrade to the next candidate, and
 * finally the emblem node — never sit as a broken/invisible image. These tests
 * fire real `error` events on the `<img>` (needs jsdom), the half the pure
 * `resolveCardIconChain` unit tests can't exercise (they cover URL PRESENCE +
 * order, not load success).
 *
 * cinatra#1325: `MarketplaceCardIcon` ties the pure order to the two NODE tiers
 * — the client-icon-map brand mark and the first letter of the name — resolving the same
 * connector identity `/connectors` does.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExtensionCardIconImage,
  MarketplaceCardIcon,
} from "../extension-card-icon-image";
import type { MarketplaceCardData } from "@cinatra-ai/extensions/screens/marketplace-card-model";

const Emblem = () => <svg data-testid="kind-emblem" />;

const LOGO_DATA_URI =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function failCurrentImage() {
  const img = container.querySelector("img")!;
  act(() => {
    img.dispatchEvent(new Event("error"));
  });
}

/** The letter the tile draws, or null when it draws a picture or a brand mark. */
function letter(): string | null {
  return container.querySelector('[data-slot="extension-card-letter"]')?.textContent ?? null;
}

/** A minimal card for MarketplaceCardIcon (Pick of the icon-chain fields). */
function iconCard(
  over: Partial<
    Pick<
      MarketplaceCardData,
      "displayName" | "manifestLogoUrl" | "iconUrl" | "vendorLogoUrl" | "iconSlug" | "kindSlug"
    >
  > = {},
) {
  return {
    displayName: "Nightly Digest",
    manifestLogoUrl: null,
    iconUrl: null,
    vendorLogoUrl: null,
    iconSlug: null,
    kindSlug: "connector" as const,
    ...over,
  };
}

describe("ExtensionCardIconImage — single src (legacy callers)", () => {
  it("renders the hosted image by default", () => {
    act(() => {
      root.render(<ExtensionCardIconImage src="https://assets.example/icon.png" emblem={<Emblem />} />);
    });
    const img = container.querySelector("img");
    expect(img!.getAttribute("src")).toBe("https://assets.example/icon.png");
    expect(container.querySelector('[data-testid="kind-emblem"]')).toBeNull();
  });

  it("degrades to the emblem glyph when the image fails to load — never a blank tile", () => {
    act(() => {
      root.render(<ExtensionCardIconImage src="https://assets.example/dead.png" emblem={<Emblem />} />);
    });
    failCurrentImage();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="kind-emblem"]')).not.toBeNull();
  });
});

describe("ExtensionCardIconImage — ordered srcs (cinatra#1325 progressive fallback)", () => {
  it("walks the chain first→last on each load failure, then renders the emblem", () => {
    act(() => {
      root.render(
        <ExtensionCardIconImage
          srcs={["https://a/1.png", "https://a/2.png", "https://a/3.png"]}
          emblem={<Emblem />}
        />,
      );
    });
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/1.png");
    failCurrentImage();
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/2.png");
    failCurrentImage();
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/3.png");
    failCurrentImage();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="kind-emblem"]')).not.toBeNull();
  });

  it("renders the emblem directly for an empty chain (no candidates)", () => {
    act(() => {
      root.render(<ExtensionCardIconImage srcs={[]} emblem={<Emblem />} />);
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="kind-emblem"]')).not.toBeNull();
  });

  it("restarts at the first candidate when the chain CONTENTS change (index reset)", () => {
    act(() => {
      root.render(<ExtensionCardIconImage srcs={["https://a/1.png", "https://a/2.png"]} emblem={<Emblem />} />);
    });
    failCurrentImage(); // now on 2.png
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/2.png");
    // A different card re-resolves to a different chain → restart at index 0.
    act(() => {
      root.render(<ExtensionCardIconImage srcs={["https://b/9.png", "https://b/8.png"]} emblem={<Emblem />} />);
    });
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://b/9.png");
  });
});

describe("MarketplaceCardIcon — the /connectors-aligned chain (cinatra#1325)", () => {
  it("TIER 2: a connector with a client-icon-map slug renders the brand mark, not the first letter", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({ kindSlug: "connector", iconSlug: "mcp-server-connector" })}
        />,
      );
    });
    // No <img> (no manifest.logo), a brand SVG rendered, and NOT the first letter.
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(letter()).toBeNull();
  });

  it("TIER 1→2: manifest.logo renders first; on load-failure it degrades to the brand mark (never catalog/letter)", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({
            kindSlug: "connector",
            iconSlug: "mcp-server-connector",
            manifestLogoUrl: LOGO_DATA_URI,
            iconUrl: "https://a/catalog.png",
          })}
        />,
      );
    });
    expect(container.querySelector("img")!.getAttribute("src")).toBe(LOGO_DATA_URI);
    failCurrentImage();
    // Falls to the brand mark — NOT the catalog img, NOT the first letter.
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("TIER 3→4→5: a connector with NO mapped brand walks catalog → vendor → first letter", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({
            kindSlug: "connector",
            iconSlug: "unmapped-connector",
            iconUrl: "https://a/catalog.png",
            vendorLogoUrl: "https://a/vendor.png",
          })}
        />,
      );
    });
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/catalog.png");
    failCurrentImage();
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://a/vendor.png");
    failCurrentImage();
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBe("N");
  });

  it("gates the brand mark to kind==connector: a NON-connector sharing a slug never borrows a brand", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          // A skill that happens to share the mcp-server-connector slug basename.
          card={iconCard({ kindSlug: "skill", iconSlug: "mcp-server-connector" })}
        />,
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBe("N");
  });

  // -------------------------------------------------------------------------
  // cinatra#1482 — glyph vs. product artwork inside the 46×46 tile.
  //
  // A self-declared `cinatra.logo` is a bare brand GLYPH (the same mark
  // `/connectors` insets in its tile), while the catalog `icon_url` / vendor
  // logo are square product ARTWORK authored to fill. Rendering the glyph with
  // the artwork's full-bleed `object-cover` would blow a 20px brand mark up to
  // an edge-to-edge 46px image and deviate from design `specs/app-extensions.html`
  // §I (a 46×46 `place-items-center` tile carrying a 24×24 mark) on every card
  // the rollout touches.
  // -------------------------------------------------------------------------
  it("presents manifest.logo as an INSET GLYPH (24px, object-contain), not full-bleed artwork", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({
            kindSlug: "connector",
            iconSlug: "unmapped-connector",
            manifestLogoUrl: LOGO_DATA_URI,
          })}
        />,
      );
    });
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(LOGO_DATA_URI);
    expect(img.className).toContain("object-contain");
    expect(img.className).toContain("size-6");
    expect(img.className).not.toContain("object-cover");
  });

  it("keeps the catalog / vendor tiers FULL-BLEED (object-cover) — only the own-logo tier is inset", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({
            kindSlug: "connector",
            iconSlug: "unmapped-connector",
            manifestLogoUrl: LOGO_DATA_URI,
            iconUrl: "https://a/catalog.png",
            vendorLogoUrl: "https://a/vendor.png",
          })}
        />,
      );
    });
    // Tier 1 — inset glyph.
    expect(container.querySelector("img")!.className).toContain("object-contain");
    failCurrentImage();
    // Tier 3 — marketplace artwork, unchanged full-bleed presentation.
    let img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://a/catalog.png");
    expect(img.className).toContain("h-full w-full object-cover");
    failCurrentImage();
    // Tier 4 — same.
    img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://a/vendor.png");
    expect(img.className).toContain("h-full w-full object-cover");
  });

  it("the legacy single-src callers (§V installed card) keep full-bleed presentation — no glyphSrc, no change", () => {
    act(() => {
      root.render(
        <ExtensionCardIconImage src="https://a/catalog.png" emblem={<Emblem />} />,
      );
    });
    expect(container.querySelector("img")!.className).toContain("h-full w-full object-cover");
  });

  it("AC#4: a connector with no logo, no brand, no catalog/vendor still degrades to the first letter — never blank", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({ kindSlug: "connector", iconSlug: "unmapped-connector" })}
        />,
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBe("N");
  });
});

/**
 * cinatra#2469 — the 24×24 glyph presentation is KIND-AGNOSTIC.
 *
 * The maintainer decision ("every extension kind must be able to self-define
 * `cinatra.logo`") only makes sense if the host card actually RENDERS a
 * non-connector kind's declared logo the same way it renders a connector's.
 * #1482 measured this path as kind-agnostic; these cases PIN it, so a future
 * kind-specific branch in the tier resolution breaks a test instead of silently
 * dropping an artifact's/agent's/skill's self-declared brand mark.
 *
 * The ONE deliberate kind branch stays: the `client-icon` brand-map tier is
 * gated to `kind === "connector"` so a non-connector package sharing a slug
 * basename can never borrow a connector brand mark (#1325 codex round-0). That
 * gate sits BELOW the manifest-logo tier and is asserted intact below.
 */
describe("MarketplaceCardIcon — a declared cinatra.logo renders as a 24×24 glyph for EVERY kind (cinatra#2469)", () => {
  it.each(["artifact", "agent", "skill", "unknown"] as const)(
    "kind=%s renders the manifest logo at size-6 object-contain (the same tier-1 treatment as a connector)",
    (kindSlug) => {
      act(() => {
        root.render(
          <MarketplaceCardIcon
            card={iconCard({ kindSlug, manifestLogoUrl: LOGO_DATA_URI })}
          />,
        );
      });
      const img = container.querySelector("img")!;
      expect(img.getAttribute("src")).toBe(LOGO_DATA_URI);
      expect(img.className).toContain("size-6 object-contain");
      expect(img.className).not.toContain("object-cover");
      expect(letter()).toBeNull();
    },
  );

  it("an ARTIFACT card without a declared logo goes straight to the first letter, never blank", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon card={iconCard({ kindSlug: "artifact" })} />,
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBe("N");
  });

  it("an artifact's declared logo still degrades to the catalog/vendor tiers and then the first letter on load failure", () => {
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({
            kindSlug: "artifact",
            manifestLogoUrl: LOGO_DATA_URI,
            iconUrl: "https://a/catalog.png",
          })}
        />,
      );
    });
    expect(container.querySelector("img")!.className).toContain("size-6 object-contain");
    failCurrentImage();
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://a/catalog.png");
    // Marketplace ARTWORK stays full-bleed for a non-connector kind too.
    expect(img.className).toContain("h-full w-full object-cover");
    failCurrentImage();
    expect(container.querySelector("img")).toBeNull();
    expect(letter()).toBe("N");
  });

  it("the connector-only client-icon-map gate is UNCHANGED — a non-connector kind never borrows a brand mark", () => {
    // `github` is a mapped connector slug. On a kind=artifact card the brand
    // tier must NOT engage: with no other candidate the card falls to the
    // first letter of its name, not the brand mark.
    act(() => {
      root.render(
        <MarketplaceCardIcon
          card={iconCard({ kindSlug: "artifact", iconSlug: "github" })}
        />,
      );
    });
    expect(letter()).toBe("N");
  });
});

/**
 * cinatra#4517 — an extension that declares no logo shows the first letter of
 * its name in the tile (design `specs/app-extensions.html` §I.2). The rule holds
 * for every kind, and core's kind glyph no longer stands in for the logo.
 */
describe("MarketplaceCardIcon — no logo draws the first letter of the name (cinatra#4517)", () => {
  function renderName(displayName: string, kindSlug: MarketplaceCardData["kindSlug"] = "skill") {
    act(() => {
      root.render(<MarketplaceCardIcon card={iconCard({ kindSlug, displayName })} />);
    });
  }
  const letterNode = () => container.querySelector('[data-slot="extension-card-letter"]');

  it.each(["agent", "skill", "connector", "artifact", "unknown"] as const)(
    "kind=%s draws the letter, and no picture and no kind glyph",
    (kindSlug) => {
      renderName("PDF Extractor", kindSlug);
      expect(letter()).toBe("P");
      expect(container.querySelector("img, svg")).toBeNull();
    },
  );

  it.each([
    ["meeting notes", "M"],
    ["  spaced name", "S"],
    ["\u00e9criture", "\u00c9"],
    // The same letter spelled with a separate accent, and one with no composed form.
    ["e\u0301criture", "\u00c9"],
    ["x\u030cylo", "X\u030c"],
    // The capital is two letters.
    ["\u00dfharp", "S"],
    // A mark behind a space belongs to no letter.
    ["a \u0301b", "A"],
    // A letter wins over a digit in front of it; without a letter, the digit.
    ["3D Viewer", "D"],
    ["42 tools", "T"],
    ["42", "4"],
    ["#42", "4"],
    // A fraction or a circled number is a symbol, not a digit.
    ["\u00bd42", "4"],
    ["\u246042", "4"],
    ["\u00bd", "\u00bd"],
    // Something that draws nothing is never the mark, wherever it stands.
    ["\u200b42", "4"],
    ["\u200b\ufeff meeting notes", "M"],
    ["\u3164Notes", "N"],
    ["\u0301\u2060\u280042", "4"],
    // Punctuation in front of a letter is passed over; alone, it is the mark.
    ["(beta) notes", "B"],
    ["\u200b #!", "#"],
    // Nothing visible at all.
    ["", "?"],
    [" \u200b\u3164\u2800\ufe0f", "?"],
  ])("the name %j draws %j", (name, expected) => {
    renderName(name);
    expect(letter()).toBe(expected);
  });

  it("is decoration: the name beside the tile is what a screen reader reads", () => {
    renderName("PDF Extractor");
    expect(letterNode()?.getAttribute("aria-hidden")).toBe("true");
  });

  it("holds the type of the default theme and leaves the colour to the tile", () => {
    renderName("PDF Extractor");
    const classes = (letterNode()?.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["font-sans", "text-xl", "font-semibold"]));
    expect(classes.join(" ")).not.toMatch(/foreground|italic/);
  });

  it("takes the avatar type at 21px under the retro theme, and no colour", () => {
    const css = readFileSync(join(process.cwd(), "packages/design/src/retro.css"), "utf8");
    const rule =
      /:where\(\[data-theme="retro"\]\) \[data-slot="extension-card-letter"\] \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("font-family: var(--font-display);");
    expect(rule).toContain("font-style: italic;");
    expect(rule).toContain("font-weight: var(--font-weight-extrabold);");
    expect(rule).toContain("font-size: 21px;");
    expect(rule).not.toMatch(/color|background/);
  });
});
