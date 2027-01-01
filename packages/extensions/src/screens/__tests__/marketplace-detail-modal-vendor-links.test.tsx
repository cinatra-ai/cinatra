/**
 * The vendor's terms of service and privacy policy in the extension details
 * window (cinatra#7026).
 */
import type { ReactNode } from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { MarketplaceDetailView } from "@/lib/marketplace-detail-view";
import type { MarketplaceCardData } from "../marketplace-card-model";
import { MarketplaceDetailModal } from "../marketplace-detail-modal";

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
  termsUrl: null,
  privacyUrl: null,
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
  reviews: [],
  vendor: { name: "Example Vendor", slug: "example-vendor", storeUrl: null },
};

const TERMS = "https://vendor.example/terms";
const PRIVACY = "https://vendor.example/privacy";

/** The right column, complete: each row with its words and its links. */
function column(detail: Partial<MarketplaceDetailView>) {
  const html = renderToStaticMarkup(
    <MarketplaceDetailModal card={CARD} defaultOpen initialLoad={{ status: "loaded", detail: { ...DETAIL, ...detail } }} />,
  );
  const doc: Document = new JSDOM(html).window.document;
  const list = doc.querySelector('[data-tab="details"] dl')!;
  return Array.from(list.querySelectorAll("dt"), (dt) => ({
    label: dt.textContent,
    value: dt.nextElementSibling!.textContent,
    divider: dt.parentElement!.className.includes("border-b"),
    links: Array.from(dt.nextElementSibling!.querySelectorAll("a"), (a) => ({
      href: a.getAttribute("href"),
      target: a.getAttribute("target"),
      rel: a.getAttribute("rel"),
      name: a.getAttribute("aria-label"),
      className: a.getAttribute("class"),
    })),
  }));
}

const link = (href: string, name: string | null) => ({
  href,
  target: "_blank",
  rel: "noopener noreferrer",
  name,
  className: "text-primary underline-offset-4 hover:underline",
});
const plain = (label: string, value: string, divider = true) => ({ label, value, divider, links: [] });
const START = [plain("Version", "0.1.0"), plain("Last updated", "—"), plain("Compatible up to", "—")];
const LICENSE = { label: "License", value: "MIT", divider: true, links: [link("https://spdx.org/licenses/MIT.html", null)] };
const TERMS_ROW = { label: "Terms of service", value: "View", divider: true, links: [link(TERMS, "View terms of service")] };
const PRIVACY_ROW = { label: "Privacy policy", value: "View", divider: true, links: [link(PRIVACY, "View privacy policy")] };
const END = [plain("Installations", "—", false)];

// Without an address the column is the one of before: a pin, not a new reading.
// red-first-pin: shows neither
describe("the vendor's rows of the extension details window", () => {
  it.each([
    ["both under License", { license: "MIT", termsUrl: TERMS, privacyUrl: PRIVACY }, [LICENSE, TERMS_ROW, PRIVACY_ROW]],
    ["the terms alone", { license: "MIT", termsUrl: TERMS }, [LICENSE, TERMS_ROW]],
    ["the privacy policy alone", { license: "MIT", privacyUrl: PRIVACY }, [LICENSE, PRIVACY_ROW]],
    ["neither", { license: "MIT" }, [LICENSE]],
    ["both without a license", { termsUrl: TERMS, privacyUrl: PRIVACY }, [TERMS_ROW, PRIVACY_ROW]],
  ])("shows %s", (_case, detail, rows) => {
    expect(column(detail)).toEqual([...START, ...rows, ...END]);
  });
});
