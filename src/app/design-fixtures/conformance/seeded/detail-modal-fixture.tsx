"use client";

// ---------------------------------------------------------------------------
// extension-detail-modal conformance fixture (cinatra#986).
//
// Mounts the REAL §V MarketplaceDetailModal (same deep-import convention as
// the §V fixture route, cinatra#989) with an injected detail loader resolving
// the deterministic seed (the same substitution the §V fixture route
// documents — the storefront fetch is the only replaced binding).
//
// cinatra#2406 (owner ruling): the modal renders no footer anywhere in the
// app — details-only. The fixture no longer drives an install action or
// tracks an installed-state transition (there is no more footer CTA to
// re-derive through resolveMarketplaceCardCta).
//
// Anti-lookalike: SEEDED_MODAL_FIXTURE.displayName shares no token with its
// packageName, so a title bound to the package slug is a RED.
// ---------------------------------------------------------------------------

import { MarketplaceDetailModal } from "@cinatra-ai/extensions/screens/marketplace-detail-modal";
import type { MarketplaceCardData } from "@cinatra-ai/extensions/screens/marketplace-card-model";
import type {
  MarketplaceDetailLoadResult,
  MarketplaceDetailView,
} from "@/lib/marketplace-detail-view";
import { emptyRatingSummary } from "@/lib/marketplace-detail-view";

import { SEEDED_MODAL_FIXTURE } from "../seed-data";

const CARD: MarketplaceCardData = {
  packageName: SEEDED_MODAL_FIXTURE.packageName,
  packageVersion: SEEDED_MODAL_FIXTURE.packageVersion,
  displayName: SEEDED_MODAL_FIXTURE.displayName,
  description: SEEDED_MODAL_FIXTURE.description,
  kindSlug: SEEDED_MODAL_FIXTURE.kindSlug,
  kindLabel: SEEDED_MODAL_FIXTURE.kindLabel,
  badge: { text: "Free", variant: "free" },
  freshnessAt: null,
  rating: null,
  detailHref: "#",
  installCount: null,
  manifestLogoUrl: null,
  iconSlug: null,
  iconUrl: null,
  vendorLogoUrl: null,
  sdkAbiRange: "*",
  vendor: { name: SEEDED_MODAL_FIXTURE.vendorName, storeUrl: null },
};

const DETAIL: MarketplaceDetailView = {
  packageName: SEEDED_MODAL_FIXTURE.packageName,
  displayName: SEEDED_MODAL_FIXTURE.displayName,
  kindLabel: SEEDED_MODAL_FIXTURE.kindLabel,
  cost: "Free",
  license: "Apache-2.0",
  latestVersion: SEEDED_MODAL_FIXTURE.packageVersion,
  freshnessAt: "2026-06-30T12:00:00.000Z",
  installCount: 120,
  permalink: null,
  sdkAbiRange: null,
  readmeMarkdown: null,
  longDescription: null,
  description: SEEDED_MODAL_FIXTURE.description,
  iconUrl: null,
  compatibleUpTo: null,
  changelog: [],
  dependencies: [],
  ratingSummary: emptyRatingSummary(),
  reviews: [],
  vendor: { name: SEEDED_MODAL_FIXTURE.vendorName, slug: "cinatra-fixtures", storeUrl: null },
};

/** The same listing with five reviews, for the stars, the average and the bars of the Reviews tab. */
const DETAIL_WITH_REVIEWS: MarketplaceDetailView = {
  ...DETAIL,
  ratingSummary: { average: 4.4, total: 5, counts: { "1": 0, "2": 0, "3": 1, "4": 1, "5": 3 } },
  reviews: [
    { author: "Dana Weber", verifiedOwner: true, date: "2026-06-24T09:00:00.000Z", rating: 5, text: "Sends each signal to the right agent. The setup took ten minutes." },
    { author: "Priya Nair", verifiedOwner: true, date: "2026-06-18T09:00:00.000Z", rating: 5, text: "Reliable, and the log shows where a signal went." },
    { author: "Jonas Keller", verifiedOwner: false, date: "2026-06-11T09:00:00.000Z", rating: 4, text: "Works well. More filters would help." },
    { author: "Amara Osei", verifiedOwner: false, date: "2026-05-30T09:00:00.000Z", rating: 5, text: "It replaced three scripts of ours." },
    { author: "Luis Romero", verifiedOwner: true, date: "2026-05-12T09:00:00.000Z", rating: 3, text: "Good for simple routes. Long chains need care." },
  ],
};

export function DetailModalConformanceFixture() {
  return (
    <div data-surface-id="extension-detail-modal" className="w-40">
      <DetailModal detail={DETAIL} />
    </div>
  );
}

/** Opens on the Reviews tab. No surface of its own: the drawn surface is the mount above. */
export function DetailModalWithReviewsFixture() {
  return (
    <div data-fixture="extension-detail-modal-reviews" className="w-40">
      <DetailModal detail={DETAIL_WITH_REVIEWS} defaultTab="reviews" />
    </div>
  );
}

function DetailModal({ detail, defaultTab }: { detail: MarketplaceDetailView; defaultTab?: "reviews" }) {
  return (
    <MarketplaceDetailModal
      card={CARD}
      defaultTab={defaultTab}
      loadDetail={async (): Promise<MarketplaceDetailLoadResult> => ({ ok: true, detail })}
    />
  );
}
