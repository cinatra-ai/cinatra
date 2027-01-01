/**
 * The License row of the extension details window (cinatra#7026): where it
 * stands, what it says and which words of it are links.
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

const at = (id: string) => `https://spdx.org/licenses/${id}.html`;
const LONG = `Acme ${"VeryLongLicenseName".repeat(10)}`;

/** The labels of the right column and, for the License row, its value and links. */
function column(license: string | null) {
  const html = renderToStaticMarkup(
    <MarketplaceDetailModal card={CARD} defaultOpen initialLoad={{ status: "loaded", detail: { ...DETAIL, license } }} />,
  );
  const doc: Document = new JSDOM(html).window.document;
  const list = doc.querySelector('[data-tab="details"] dl')!;
  const labels = Array.from(list.querySelectorAll("dt"), (dt) => dt.textContent);
  const value = Array.from(list.querySelectorAll("dt")).find((dt) => dt.textContent === "License")?.nextElementSibling;
  const links = Array.from(value?.querySelectorAll("a") ?? [], (a) => [
    a.textContent,
    a.getAttribute("href"),
    a.getAttribute("target"),
    a.getAttribute("rel"),
  ]);
  return { labels, value, links };
}

const outside = (text: string, id: string) => [text, at(id), "_blank", "noopener noreferrer"];

describe("the License row of the extension details window", () => {
  it.each([
    ["MIT", [outside("MIT", "MIT")]],
    ["mit", [outside("mit", "MIT")]],
    ["Apache-2.0+", [outside("Apache-2.0+", "Apache-2.0")]],
    [
      "GPL-3.0-or-later WITH Classpath-exception-2.0",
      [outside("GPL-3.0-or-later WITH Classpath-exception-2.0", "GPL-3.0-or-later")],
    ],
    ["(MIT OR Apache-2.0)", [outside("MIT", "MIT"), outside("Apache-2.0", "Apache-2.0")]],
    ["MIT AND Acme-1.0", [outside("MIT", "MIT")]],
    ["BUSL-1.1", [outside("BUSL-1.1", "BUSL-1.1")]],
    ["Acme Commercial License", []],
    ["SEE LICENSE IN LICENSE.txt", []],
    ["UNLICENSED", []],
    ["Acme-1.0", []],
    ["MIT WITH Acme-exception", []],
    ["MIT WITH", []],
    ["MIT OR", []],
    ['<a href="https://evil.example">MIT</a> & <b>', []],
    ["GPL-2.0+", [outside("GPL-2.0+", "GPL-2.0+")]],
    ["gpl-2.0+", [outside("gpl-2.0+", "GPL-2.0+")]],
    ["GPL-2.0++", []],
    ["gpl-2.0++", []],
    ["mit+", [outside("mit+", "MIT")]],
    ["MIT+", [outside("MIT+", "MIT")]],
    ["MIT++", []],
    ["mit++", []],
    ["+", []],
    ["++", []],
    [
      "GPL-2.0+ WITH Classpath-exception-2.0",
      [outside("GPL-2.0+ WITH Classpath-exception-2.0", "GPL-2.0+")],
    ],
    [
      "gpl-2.0+ WITH classpath-exception-2.0",
      [outside("gpl-2.0+ WITH classpath-exception-2.0", "GPL-2.0+")],
    ],
    ["MIT WITH Classpath-exception-2.0+", []],
    ["mit WITH classpath-exception-2.0+", []],
    [LONG, []],
    [`${"(".repeat(100_000)}MIT${")".repeat(100_000)}`, []],
  ])("shows %s as declared, with its links", (license, links) => {
    const row = column(license);
    expect(row.labels).toEqual(["Version", "Last updated", "Compatible up to", "License", "Installations"]);
    expect(row.value!.textContent).toBe(license);
    expect(row.links).toEqual(links);
    expect(row.value!.querySelectorAll("*")).toHaveLength(links.length);
    expect(row.value!.className).toContain("wrap-anywhere");
  });

  it("underlines a license link on hover only", () => {
    const link = column("MIT").value!.querySelector("a")!;
    expect(link.className.split(" ")).toEqual(["text-primary", "underline-offset-4", "hover:underline"]);
  });

  it("has no row when no license is declared", () => {
    expect(column(null).labels).toEqual(["Version", "Last updated", "Compatible up to", "Installations"]);
  });
});

describe("a vendor's own license with the address of its text", () => {
  const TEXT = "https://vendor.example/license";

  /** The value of the License row, as text and links, for a license and its address. */
  function own(license: string | null, licenseUrl: string | null) {
    const html = renderToStaticMarkup(
      <MarketplaceDetailModal
        card={CARD}
        defaultOpen
        initialLoad={{ status: "loaded", detail: { ...DETAIL, license, licenseUrl } }}
      />,
    );
    const doc: Document = new JSDOM(html).window.document;
    const label = Array.from(doc.querySelectorAll('[data-tab="details"] dl dt')).find((dt) => dt.textContent === "License");
    const value = label?.nextElementSibling;
    if (!value) return null;
    return {
      text: value.textContent,
      elements: value.querySelectorAll("*").length,
      links: Array.from(value.querySelectorAll("a"), (a) => [
        a.textContent,
        a.getAttribute("href"),
        a.getAttribute("target"),
        a.getAttribute("rel"),
        a.getAttribute("aria-label"),
        a.getAttribute("class"),
      ]),
    };
  }

  const link = (text: string, href: string) => [
    text,
    href,
    "_blank",
    "noopener noreferrer",
    null,
    "text-primary underline-offset-4 hover:underline",
  ];

  it.each([
    "Acme Commercial License",
    "SEE LICENSE IN LICENSE.txt",
    "Acme-1.0",
    "MIT WITH Acme-exception",
    "UNLICENSED",
    LONG,
  ])("links the whole of %s to the address, and shows it plain without one", (license) => {
    expect(own(license, TEXT)).toEqual({ text: license, elements: 1, links: [link(license, TEXT)] });
    expect(own(license, null)).toEqual({ text: license, elements: 0, links: [] });
  });

  // red-first-pin: keeps the SPDX link of a listed identifier
  it("keeps the SPDX link of a listed identifier and adds nothing beside a stray address", () => {
    for (const [license, links] of [
      ["MIT", [link("MIT", at("MIT"))]],
      ["(MIT OR Apache-2.0)", [link("MIT", at("MIT")), link("Apache-2.0", at("Apache-2.0"))]],
      ["MIT AND Acme-1.0", [link("MIT", at("MIT"))]],
    ] as const) {
      expect(own(license, TEXT)).toEqual({ text: license, elements: links.length, links });
    }
    expect(own(null, TEXT)).toBeNull();
  });
});
