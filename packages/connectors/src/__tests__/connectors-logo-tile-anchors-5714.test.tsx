// @vitest-environment jsdom
/**
 * The /connectors logo tile is white in both palettes, and the page carries
 * the anchors spec §I names (cinatra#5714).
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage packages/connectors/src/__tests__/connectors-logo-tile-anchors-5714.test.tsx
 *
 * Spec app-connectors §I: "Cards keep the --surface ground of the current page
 * and show each connector's real brand logo on a white tile." The tile used to
 * draw on `--surface-strong`, which the dark palette turns dark, so a logo
 * declared in a fixed black could not be seen. The tile now draws on
 * `--logo-tile`, declared white in every pack block, with the navy ink so a
 * `currentColor` mark stays legible on it. This test mounts the real
 * <ConnectorsClient> and reads the rendered class lists (Tailwind is not
 * compiled under jsdom, so the class list that reaches the DOM is the
 * reading), then reads the token sources for the token's value.
 */
import "@/components/__tests__/access-picker-jsdom-shims";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => "/connectors",
  useSearchParams: () => new URLSearchParams(""),
}));

import { ConnectorsClient, type ConnectorCardData } from "../connectors-client";

afterEach(cleanup);

const LOGO = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";

const CARDS: ConnectorCardData[] = [
  { slug: "self-logo-connector", name: "Self Logo", logo: LOGO, connected: true, href: "/c/a" },
  { slug: "github-connector", name: "GitHub", logo: null, connected: false, href: "/c/b" },
  { slug: "unmapped-connector", name: "Unmapped", logo: null, connected: false, href: "/c/c" },
  { slug: "wordpress-assistant-connector", name: "WordPress", logo: null, connected: true, href: "/c/d" },
];

function renderPage(): HTMLElement {
  const { container } = render(
    <ConnectorsClient
      cards={CARDS}
      scopeValue={[]}
      scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      canReachMarketplace
    />,
  );
  return container;
}

function tileOf(container: HTMLElement, slug: string): HTMLElement {
  const card = container.querySelector<HTMLElement>(`[data-testid="connector-card"][data-connector-slug="${slug}"]`);
  if (!card) throw new Error(`no card rendered for ${slug}`);
  const tile = card.querySelector<HTMLElement>('[data-slot="connector-logo-tile"]');
  expect(tile, `the ${slug} card renders a logo tile`).not.toBeNull();
  return tile as HTMLElement;
}

describe("cinatra#5714 — /connectors: the logo tile is white in both palettes", () => {
  it("every card's logo tile, single or paired, draws on the logo-tile token with the navy ink", () => {
    const container = renderPage();
    for (const card of CARDS) {
      const classes = tileOf(container, card.slug).className.split(/\s+/);
      expect(classes).toContain("bg-logo-tile");
      expect(classes).toContain("text-brand-navy");
      expect(classes).not.toContain("bg-surface-strong");
      expect(classes).not.toContain("text-foreground");
    }
  });

  it("no mark inside a tile carries a palette-following muted ink", () => {
    const container = renderPage();
    for (const card of CARDS) {
      expect(tileOf(container, card.slug).querySelector(".text-muted-foreground")).toBeNull();
    }
  });

  it("the token is white in every pack block and registered as a utility", () => {
    const root = process.cwd();
    const tokens = readFileSync(path.join(root, "packages/design/src/tokens.css"), "utf8");
    const theme = readFileSync(path.join(root, "packages/design/src/theme.css"), "utf8");
    const values = [...tokens.matchAll(/--logo-tile:\s*([^;]+);/g)].map((m) => m[1].trim());
    // The retro blocks write the white as a hex value, the default blocks as the shadcn value (cinatra#5902).
    expect(values).toEqual(["#ffffff", "#ffffff", "oklch(1 0 0)", "oklch(1 0 0)"]);
    expect(theme).toMatch(/--color-logo-tile:\s*var\(--logo-tile\);/);
  });
});

describe("cinatra#5714 — the paired tile's Cinatra mark stays visible on the white tile", () => {
  // The neutral packs set `--brand-mustard` to the page foreground (near-white in
  // dark mode) while `--logo-tile` stays white, so a mark inked with the
  // unconditional mustard token disappears on the tile. The mark's own ink must
  // be the tile's navy; mustard is allowed only behind the retro pack's scope.
  function markClasses(): string[] {
    const container = renderPage();
    const mark = tileOf(container, "wordpress-assistant-connector").querySelector<SVGElement>('svg[aria-label="Cinatra logo"]');
    expect(mark, "the paired tile draws the Cinatra mark").not.toBeNull();
    return (mark!.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }

  it("under the neutral palettes (no variant applies) the mark inks the tile's navy, not mustard or the foreground", () => {
    const base = markClasses().filter((c) => !c.includes(":"));
    expect(base).toContain("text-brand-navy");
    expect(base).not.toContain("text-brand-mustard");
    expect(base).not.toContain("text-foreground");
  });

  it("keeps the brand mustard behind the retro pack's scope only", () => {
    const scoped = markClasses().filter((c) => c.includes(":"));
    expect(scoped).toEqual(["[[data-theme=retro]_&]:text-brand-mustard"]);
  });

  it("the ink resolves to a dark value in the neutral dark palette, where mustard is the near-white foreground", () => {
    const tokens = readFileSync(path.join(process.cwd(), "packages/design/src/tokens.css"), "utf8");
    const start = tokens.indexOf('\n:root[data-theme="neutral"][data-mode="dark"],');
    expect(start).toBeGreaterThan(-1);
    const block = tokens.slice(start, tokens.indexOf("\n}", start));
    expect(block).toMatch(/--foreground:\s*oklch\(0\.985 0 0\)/);
    expect(block).toMatch(/--brand-mustard:\s*var\(--foreground\)/);
    expect(block).toMatch(/--brand-navy:\s*oklch\(0\.145 0 0\)/);
    expect(block).toMatch(/--logo-tile:\s*oklch\(1 0 0\)/);
  });
});

describe("cinatra#5714 — /connectors carries the anchors spec §I names", () => {
  it("the connection filter's All segment carries connector-connection-filter", () => {
    const container = renderPage();
    const anchored = container.querySelectorAll('[data-conformance-id="connector-connection-filter"]');
    expect(anchored).toHaveLength(1);
    expect(anchored[0].textContent?.trim()).toBe("All");
    expect(anchored[0].closest('[data-slot="toggle-group"]')).not.toBeNull();
  });

  it("the card list carries connector-grid", () => {
    const container = renderPage();
    const anchored = container.querySelectorAll('[data-conformance-id="connector-grid"]');
    expect(anchored).toHaveLength(1);
    expect(anchored[0].tagName).toBe("UL");
    expect(anchored[0].getAttribute("data-testid")).toBe("connectors-grid-list");
  });
});
