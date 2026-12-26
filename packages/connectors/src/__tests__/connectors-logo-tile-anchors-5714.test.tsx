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
import SiGithub from "@icons-pack/react-simple-icons/icons/SiGithub.mjs";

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
  // unconditional mustard token disappears on the tile. The mark is ink only
  // (`currentColor`): it sits directly in the tile, carries no text colour of
  // its own, and so takes the tile's navy, one token for every palette.
  // red-first-pin: the mark takes the tile's navy in every palette
  it("the mark takes the tile's navy in every palette: no text colour and no variant of its own", () => {
    const tile = tileOf(renderPage(), "wordpress-assistant-connector");
    const mark = tile.querySelector<SVGElement>('svg[aria-label="Cinatra logo"]');
    expect(mark, "the paired tile draws the Cinatra mark").not.toBeNull();
    expect(mark!.getAttribute("fill")).toBe("currentColor");
    expect(mark!.parentElement).toBe(tile);
    expect(tile.className.split(/\s+/)).toContain("text-brand-navy");
    const classes = (mark!.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    expect(classes.filter((c) => c.startsWith("text-") || c.includes(":"))).toEqual([]);
  });

  // red-first-pin: the ink resolves to a dark value in the neutral dark palette
  it("the ink resolves to a dark value in the neutral dark palette, where mustard is the near-white foreground", () => {
    const tokens = readFileSync(path.join(process.cwd(), "packages/design/src/tokens.css"), "utf8");
    const start = tokens.indexOf('\n:root[data-theme="neutral"][data-mode="dark"],');
    expect(start).toBeGreaterThan(-1);
    const block = tokens.slice(start, tokens.indexOf("\n}", start));
    expect(block).toMatch(/--foreground:\s*oklch\(0\.985 0 0\)/);
    expect(block).toMatch(/--brand-mustard:\s*var\(--foreground\)/);
    expect(block).toMatch(/--brand-navy:\s*oklch\(0\.145 0 0\)/);
    expect(block).toMatch(/--logo-tile:\s*oklch\(1 0 0\)/);
    // Every declaration of the ink, in any block, is a dark value, so a later
    // block cannot turn it light unseen; and the utility reads that token.
    expect([...tokens.matchAll(/--brand-navy:\s*([^;]+);/g)].map((m) => m[1].trim())).toEqual([
      "#15213a",
      "#15213a",
      "oklch(0.145 0 0)",
      "oklch(0.145 0 0)",
    ]);
    const theme = readFileSync(path.join(process.cwd(), "packages/design/src/theme.css"), "utf8");
    expect(theme).toMatch(/--color-brand-navy:\s*var\(--brand-navy\);/);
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

describe("cinatra#4517 — /connectors: a declared logo suppresses the host icon map's fallback", () => {
  // The same mapped slug is mounted without and with a declared logo: without
  // one the tile draws the GitHub mark itself (not the generic plug an unmapped
  // slug gets), so there is a mark for the logo to suppress. main already draws
  // one or the other, never both.
  // red-first-pin: the card of a mapped slug draws only the declared logo
  it("the card of a mapped slug draws only the declared logo", () => {
    const mapped = { slug: "github-connector", name: "GitHub", connected: false, href: "/c/b" };
    const tileWith = (logo: string | null) =>
      tileOf(
        render(
          <ConnectorsClient
            cards={[{ ...mapped, logo }]}
            scopeValue={[]}
            scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
            canReachMarketplace
          />,
        ).container,
        mapped.slug,
      );
    const githubPath = render(<SiGithub />).container.querySelector("path")?.getAttribute("d");
    expect(githubPath).toBeTruthy();
    const fallback = tileWith(null);
    expect(fallback.children).toHaveLength(1);
    expect(fallback.querySelector("svg path")?.getAttribute("d")).toBe(githubPath);
    const declared = tileWith(LOGO);
    expect(declared.children).toHaveLength(1);
    expect(declared.firstElementChild?.tagName).toBe("IMG");
    expect(declared.firstElementChild?.getAttribute("src")).toBe(LOGO);
    expect(declared.querySelector("svg")).toBeNull();
  });

  // The card's side of the shared tile: which size and element it asks for.
  // red-first-pin: the card keeps the 40px tile on a div
  it("the card keeps the 40px tile on a div", () => {
    const { container } = render(
      <ConnectorsClient
        cards={[{ slug: "github-connector", name: "GitHub", connected: false, href: "/c/b", logo: LOGO }]}
        scopeValue={[]}
        scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
        canReachMarketplace
      />,
    );
    const tile = tileOf(container, "github-connector");
    expect(tile.tagName).toBe("DIV");
    expect(Array.from(tile.classList)).toEqual(expect.arrayContaining(["h-10", "w-10"]));
  });
});
