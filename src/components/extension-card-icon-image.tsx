"use client";

import * as React from "react";

// Deep subpath import ON PURPOSE (client-safe): the pure card-icon model, NOT
// the `screens` barrel (which re-exports the server-only marketplace screens).
// Same seam the design fixtures use — keeps server-only code out of this
// "use client" bundle.
import type { MarketplaceCardData } from "@cinatra-ai/extensions/screens/marketplace-card-model";
import {
  resolveCardIconChain,
  safeManifestLogoSrc,
} from "@cinatra-ai/extensions/screens/marketplace-card-model";
import { firstLetterOf } from "@cinatra-ai/sdk-ui/lib/user-avatar";
import { connectorBrandIcon } from "@/components/connector-brand-icons";

/**
 * The ExtensionCardListingBanner icon tile's hosted-image link of the fallback
 * chain (spec §IV): renders the resolved hosted image, but degrades to the
 * emblem the moment the browser fails to LOAD it (a dead/expired asset, a
 * network hiccup) — cinatra#1003. The tile must never show a blank/broken
 * square: presence of a URL string is necessary but not sufficient, the image
 * must actually decode.
 *
 * cinatra#1325: the tile now walks an ORDERED chain of image srcs (`srcs`) —
 * `manifest.logo` → catalog `icon_url` → vendor logo — advancing to the next on
 * each load failure, and only then rendering the terminal `emblem` node (the
 * client-icon-map brand mark or the first letter of the name). The single-`src` form is
 * kept for the existing installed-extension / §V callers (byte-identical).
 */
export function ExtensionCardIconImage({
  src,
  srcs,
  glyphSrc,
  emblem,
}: {
  /** Single hosted URL (legacy callers). Ignored when `srcs` is provided. */
  src?: string;
  /**
   * Ordered hosted-image candidates (cinatra#1325). Tried first→last, advancing
   * on each `<img>` load failure; once exhausted the `emblem` renders. Assumed
   * already de-duplicated + guarded by the caller (`resolveCardIconChain`).
   */
  srcs?: string[];
  /**
   * The one candidate in `srcs` that is the extension's OWN `cinatra.logo`
   * (cinatra#1482), or null/undefined. It is presented DIFFERENTLY from the
   * marketplace-supplied tiers: a self-declared logo is a bare brand GLYPH, so
   * it renders centred + contained at the spec's 24px glyph size inside the
   * 46×46 tile (design `specs/app-extensions.html` §I ListingCard: a 46×46
   * `place-items-center` tile carrying a 24×24 mark) — the same inset treatment
   * the emblem and the `/connectors` tile give it. The catalog `icon_url` /
   * vendor-logo tiers stay full-bleed `object-cover`: those are square product
   * ARTWORK authored to fill the tile, not glyphs.
   *
   * Without this split, adopting `cinatra.logo` would blow a 20px brand mark up
   * to a 46px edge-to-edge image — a visible, spec-deviating change to every
   * card the rollout touches.
   */
  glyphSrc?: string | null;
  emblem: React.ReactNode;
}) {
  const chain = srcs ?? (src != null ? [src] : []);
  // Reset to the first candidate whenever the chain CONTENTS change (a different
  // card, or a re-resolved chain) — keyed on the full joined chain, not array
  // identity or only the first URL (codex round-0). A NUL join keeps distinct
  // chains from colliding on a shared prefix.
  const chainKey = chain.join("\u0000");
  const [state, setState] = React.useState({ key: chainKey, index: 0 });
  const index = state.key === chainKey ? state.index : 0;
  if (state.key !== chainKey) {
    // Render-phase reset (no effect needed): a changed chain restarts at 0.
    setState({ key: chainKey, index: 0 });
  }

  const current = chain[index];
  if (current == null) {
    return <>{emblem}</>;
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- sanitized hosted raster URL / inline-SVG data URI from the marketplace card model; no build-time-known loader/allowlist applies.
    <img
      key={current}
      src={current}
      alt=""
      className={
        glyphSrc != null && current === glyphSrc
          ? "size-6 object-contain"
          : "h-full w-full object-cover"
      }
      loading="lazy"
      decoding="async"
      onError={() => setState({ key: chainKey, index: index + 1 })}
    />
  );
}

/**
 * The tile of an extension that declares no logo (cinatra#4517, design
 * `specs/app-extensions.html` §I.2): the first letter of its name as a capital
 * letter, for every kind. A name without a letter draws its first character, and
 * an empty name a question mark, so the tile is never blank.
 *
 * The colour is the tile's (the one a kind glyph took). The type is that of the
 * avatar tile, scaled to 46px: the classes hold the default theme, and one rule of
 * the retro stylesheet holds the retro type. It is decoration: the name stands
 * beside the tile.
 */
export function ExtensionCardLetter({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      data-slot="extension-card-letter"
      className="font-sans text-xl leading-none font-semibold"
    >
      {firstLetterOf(name) || Array.from(name.trim())[0] || "?"}
    </span>
  );
}

/**
 * Resolve + render the marketplace extension card's icon (cinatra#1325), in the
 * explicit order `/connectors` shares:
 *
 *   manifest.logo → client icon map → catalog icon_url → vendor logo → first letter
 *
 * The pure `resolveCardIconChain` (client-safe model) owns the ORDER; this
 * client component owns the two NODE tiers, which cannot live in the model:
 *   - the client-icon-map brand mark — resolved HERE from the shared
 *     `connectorBrandIcon` leaf (the SAME map `/connectors` reads), gated to
 *     `kind === "connector"` so a non-connector package that happens to share a
 *     slug basename can never borrow a brand mark (codex round-0);
 *   - the first letter of the extension's name (`ExtensionCardLetter`,
 *     cinatra#4517): a card without a logo, of any kind.
 *
 * A connector with a mapped brand mark drops the catalog/vendor `<img>` tiers
 * (the brand node always renders and sits above them in the order), so the card
 * resolves the identical connector identity `/connectors` does — never
 * the letter.
 */
export function MarketplaceCardIcon({
  card,
}: {
  card: Pick<
    MarketplaceCardData,
    "displayName" | "manifestLogoUrl" | "iconUrl" | "vendorLogoUrl" | "iconSlug" | "kindSlug"
  >;
}) {
  const brand =
    card.kindSlug === "connector" && card.iconSlug
      ? connectorBrandIcon(card.iconSlug)
      : null;
  const chain = resolveCardIconChain(card, { hasClientIcon: brand !== null });
  const emblem =
    chain.emblem === "client-icon" ? brand : <ExtensionCardLetter name={card.displayName} />;
  return (
    <ExtensionCardIconImage
      srcs={chain.imageSrcs}
      // cinatra#1482: tier 1 (the extension's OWN cinatra.logo) is a glyph, not
      // square product artwork — resolved through the SAME guard the chain used,
      // so the identity comparison in the render is exact.
      glyphSrc={safeManifestLogoSrc(card.manifestLogoUrl)}
      emblem={emblem}
    />
  );
}
