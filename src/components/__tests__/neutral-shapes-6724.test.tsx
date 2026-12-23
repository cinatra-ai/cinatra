// cinatra#6724: PageHeader and the ExtensionCard listing head draw the default
// (shadcn neutral) pack in their files. retro.css draws the retro shapes
// (italic 800 titles, the 11px icon corner, the line-bordered listing frame)
// under the retro pack only (decision B).
//
// The values come from the neutral app drawing (the page title: sans,
// upright, 600, 28px) and the neutral extensions drawing (the
// listing card: the head on --surface-muted with a muted-foreground name,
// sans 500, the icon tile on --radius-xl, the frame with no border and the
// card shadow). The pictures of /design-fixtures hold the result.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-header-title-sync", () => ({
  PageHeaderTitleSync: () => null,
}));

import { PageHeader, pageTitleVariants } from "@/components/page-header";
import { ExtensionCard } from "@/components/extension-card";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const RETRO = read("packages/design/src/retro.css").replace(/\/\*[\s\S]*?\*\//g, "");

function hostRule(selector: string): string {
  const at = RETRO.indexOf(`${selector} {`);
  expect(at, `retro.css holds a rule for ${selector}`).toBeGreaterThan(-1);
  return RETRO.slice(at, RETRO.indexOf("}", at));
}

const classesOf = (html: string, slot: string) =>
  (new RegExp(`data-slot="${slot}"[^>]*class="([^"]*)"`).exec(html)?.[1] ?? "").split(/\s+/);

describe("PageHeader: the neutral title in the file, the retro title in retro.css", () => {
  const html = renderToStaticMarkup(<PageHeader title="Workspace" />);

  it("draws the neutral h1: sans, weight 600, upright, no tracking, on the page-title slot", () => {
    const classes = classesOf(html, "page-title");
    for (const token of ["font-sans", "font-semibold", "tracking-normal", "text-page-title-lg"]) {
      expect(classes, `the title carries ${token}`).toContain(token);
    }
    for (const token of ["font-display", "italic", "font-extrabold"]) {
      expect(classes, `the title does not carry ${token}`).not.toContain(token);
    }
  });

  it("the sdk-ui copy draws the same title", () => {
    expect(pageTitleVariants({ size: "lg" })).toContain("font-semibold");
    const sdk = read("packages/sdk-ui/src/page-header.tsx");
    expect(sdk).toContain('"font-sans font-semibold tracking-normal text-balance"');
    expect(sdk).toContain('data-slot="page-title"');
    expect(sdk).not.toMatch(/font-display italic font-extrabold/);
  });

  it("retro.css gives the retro pack the display face, italic 800, tight tracking", () => {
    const rule = hostRule('[data-theme="retro"] [data-slot="page-title"]');
    expect(rule).toContain("font-family: var(--font-display);");
    expect(rule).toContain("font-style: italic;");
    expect(rule).toContain("font-weight: 800;");
    expect(rule).toContain("letter-spacing: var(--title-tracking-tight);");
  });
});

describe("ExtensionCard listing: the neutral head and frame in the file, the retro shapes in retro.css", () => {
  const html = renderToStaticMarkup(
    <ExtensionCard name="Research Assistant" accentColor="clay" emblem={<span />} description="Body" variant="listing" />,
  );

  it("draws the neutral name (sans 500, upright) and the rounded-xl icon tile", () => {
    const name = classesOf(html, "extension-card-name");
    expect(name).toEqual(expect.arrayContaining(["font-sans", "font-medium", "text-listing-title"]));
    for (const token of ["font-display", "italic", "font-extrabold"]) expect(name).not.toContain(token);
    expect(classesOf(html, "extension-card-icon")).toContain("rounded-xl");
  });

  it("draws the neutral listing frame: surface-strong, no border, the card shadow", () => {
    expect(html).toContain('data-variant="listing"');
    const frame = classesOf(html, "extension-card");
    expect(frame).toEqual(expect.arrayContaining(["bg-surface-strong", "shadow-sm", "ring-1", "ring-foreground/5"]));
    expect(frame).not.toContain("border");
  });

  it("keeps the chip frame as it was", () => {
    const chip = renderToStaticMarkup(<ExtensionCard name="Chip" accentColor="clay" emblem={<span />} description="Body" />);
    expect(chip).not.toContain("data-variant=");
    expect(classesOf(chip, "extension-card")).toEqual(expect.arrayContaining(["border", "border-line", "bg-surface"]));
  });

  it("the sdk-ui copy draws the same listing head and frame", () => {
    const sdk = read("packages/sdk-ui/src/extension-card.tsx");
    expect(sdk).toContain("font-sans text-listing-title font-medium");
    expect(sdk).toContain("rounded-xl bg-surface-strong shadow-sm");
    expect(sdk).toContain('"bg-surface-strong shadow-sm ring-1 ring-foreground/5"');
    expect(sdk).not.toContain("rounded-[11px]");
  });

  it("retro.css gives the retro pack the italic 800 name, the 11px tile and the line frame", () => {
    const name = hostRule('[data-theme="retro"] [data-slot="extension-card-name"]');
    expect(name).toContain("font-style: italic;");
    expect(name).toContain("font-weight: 800;");
    expect(hostRule('[data-theme="retro"] [data-slot="extension-card-icon"]')).toContain("border-radius: 11px;");
    const frame = hostRule('[data-theme="retro"] [data-slot="extension-card"][data-variant="listing"]');
    expect(frame).toContain("border: 1px solid var(--line);");
    expect(frame).toContain("background-color: var(--surface);");
    expect(frame).toContain("box-shadow: none;");
  });
});

describe("cinatra#6724 follow-up: the lift, the chip name, the listing body and the self-drawn frames", () => {
  it("PageHeader marks the lift for retro.css and draws no top margin of its own", () => {
    const html = renderToStaticMarkup(<PageHeader title="Workspace" />);
    expect(html).toContain('data-optical-lift=""');
    expect(html).not.toContain("-mt-2");
    expect(renderToStaticMarkup(<PageHeader title="Workspace" label="Area" />)).not.toContain("data-optical-lift");
    expect(read("packages/sdk-ui/src/page-header.tsx")).not.toContain('"-mt-2"');
    expect(hostRule('[data-theme="retro"] [data-slot="page-title"][data-optical-lift]')).toContain("margin-top: -0.5rem;");
  });

  it("the chip name is sans 500 upright, and retro.css draws the italic 800 name", () => {
    const chip = renderToStaticMarkup(<ExtensionCard name="Chip" accentColor="clay" emblem={<span />} description="Body" />);
    const name = classesOf(chip, "extension-card-chip-name");
    expect(name).toEqual(expect.arrayContaining(["font-sans", "font-medium"]));
    for (const token of ["font-display", "italic", "font-extrabold"]) expect(name).not.toContain(token);
    expect(read("packages/sdk-ui/src/extension-card.tsx")).toContain('data-slot="extension-card-chip-name"');
    const rule = hostRule('[data-theme="retro"] [data-slot="extension-card-chip-name"]');
    expect(rule).toContain("font-style: italic;");
    expect(rule).toContain("font-weight: 800;");
  });

  it("the listing body is 12px by 14px, and retro.css gives the retro body 16px", () => {
    const html = renderToStaticMarkup(
      <ExtensionCard name="Research Assistant" accentColor="clay" emblem={<span />} description="Body" variant="listing" />,
    );
    expect(classesOf(html, "extension-card-body")).toEqual(expect.arrayContaining(["px-[14px]", "py-3"]));
    expect(
      hostRule('[data-theme="retro"] [data-slot="extension-card"][data-variant="listing"] > [data-slot="extension-card-body"]'),
    ).toContain("padding: 16px;");
  });

  it("the marketplace and installed frames draw the neutral frame, and retro.css keeps the line border", () => {
    const market = read("packages/extensions/src/screens/marketplace-listing-card.tsx");
    expect(market).not.toContain("border border-line bg-surface-strong");
    expect(market.match(/data-variant="marketplace"/g)?.length).toBe(2);
    const installed = read("src/components/extensions/installed-extension-card.tsx");
    expect(installed).not.toContain("border border-line bg-surface-strong");
    expect(installed).toContain("bg-surface-strong shadow-sm ring-1 ring-foreground/5");
    expect(hostRule('[data-theme="retro"] [data-slot="extension-card"][data-variant="marketplace"]')).toContain("border: 1px solid var(--line);");
    expect(hostRule('[data-theme="retro"] [data-slot="installed-extension-card"]')).toContain("box-shadow: var(--tw-shadow);");
  });
});

describe("cinatra#6724 follow-up: the byline of the listing head", () => {
  it("draws the neutral byline (5px gap, 1.2 line height, vendor 500), and retro.css keeps the retro byline", () => {
    const market = read("packages/extensions/src/screens/marketplace-listing-card.tsx");
    const installed = read("src/components/extensions/installed-extension-card.tsx");
    for (const source of [market, installed]) {
      expect(source).toContain("gap-[5px] overflow-hidden whitespace-nowrap text-xs leading-[1.2] text-current");
    }
    expect(market).not.toContain('className="font-semibold text-current');
    expect(market.match(/className="font-medium text-current/g)?.length).toBe(2);
    const byline = hostRule('[data-theme="retro"] [data-slot="extension-card-publisher"],\n[data-theme="retro"] [data-slot="installed-extension-byline"]');
    expect(byline).toContain("gap: 6px;");
    expect(byline).toContain("line-height: 1.25;");
    expect(hostRule('[data-theme="retro"] [data-slot="extension-card-vendor-label"]')).toContain("font-weight: 600;");
  });
});
