// @vitest-environment jsdom
//
// The logo tile of /connectors (cinatra#4517): the declared logo as the
// connector gives it, else the first letter of the name. Core's generic plug and
// core's table by connector name no longer stand in.

import "@/components/__tests__/access-picker-jsdom-shims";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => "/connectors",
  useSearchParams: () => new URLSearchParams(""),
}));

import { ConnectorsClient, type ConnectorCardData } from "../connectors-client";

afterEach(cleanup);

/** A vendor mark in several colours, with a gradient, a clip path and own fills. */
const VENDOR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs>' +
  '<linearGradient id="g"><stop offset="0" stop-color="#e01e5a"/><stop offset="1" stop-color="#ecb22e"/></linearGradient>' +
  '<clipPath id="c"><circle cx="12" cy="12" r="11"/></clipPath></defs>' +
  '<g clip-path="url(#c)"><rect width="24" height="24" fill="url(#g)"/><path d="M4 4h8v8H4z" fill="#36c5f0"/>' +
  '<path d="M12 12h8v8h-8z" fill="#2eb67d"/></g></svg>';
// The form the manifest generator hands over (see connectors-logo-cleaning-4517).
const LOGO = `data:image/svg+xml;base64,${Buffer.from(VENDOR_SVG, "utf8").toString("base64")}`;

function tileFor(card: Partial<ConnectorCardData> & { slug: string; name: string }): HTMLElement {
  const { container } = render(
    <ConnectorsClient
      cards={[{ logo: null, connected: false, href: "/c", ...card }]}
      scopeValue={[]}
      scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      canReachMarketplace
    />,
  );
  return container.querySelector<HTMLElement>('[data-slot="connector-logo-tile"]')!;
}

const letterOf = (tile: HTMLElement) => tile.querySelector('[data-slot="extension-card-letter"]')?.textContent;

describe("/connectors: a connector without a usable logo shows the first letter of its name", () => {
  it.each([
    ["new-connector", "Nightly Digest", "N"],
    ["github-connector", "GitHub", "G"],
    ["openai-connector", "OpenAI", "O"],
    ["new-connector", "  (beta) \u00e9criture", "B"],
    ["new-connector", "\u00e9criture", "\u00c9"],
  ])("%s named %j draws %j, and no picture and no glyph", (slug, name, letter) => {
    const tile = tileFor({ slug, name });
    expect(letterOf(tile)).toBe(letter);
    expect(tile.querySelector("img, svg")).toBeNull();
  });

  it("shows the letter when the declared logo does not load", () => {
    const tile = tileFor({ slug: "new-connector", name: "Nightly Digest", logo: LOGO });
    fireEvent.error(tile.querySelector("img")!);
    expect(tile.querySelector("img")).toBeNull();
    expect(letterOf(tile)).toBe("N");
  });

  it("keeps a glyph for a name without a letter, never an empty tile", () => {
    const tile = tileFor({ slug: "new-connector", name: "42" });
    expect(tile.querySelector("svg")).not.toBeNull();
  });
});

describe("/connectors: the two assistant connectors are drawn paired with what they declare", () => {
  const card = { slug: "wordpress-assistant-connector", name: "WordPress Assistant" };

  it("draws the declared logo beside the Cinatra mark", () => {
    const tile = tileFor({ ...card, logo: LOGO });
    expect(tile.querySelector("img")!.getAttribute("src")).toBe(LOGO);
    expect(letterOf(tile)).toBeUndefined();
  });

  it("draws the first letter of the brand name when none is declared", () => {
    const tile = tileFor(card);
    expect(letterOf(tile)).toBe("W");
    expect(tile.querySelector("img")).toBeNull();
  });
});

describe("/connectors: a vendor logo is shown exactly as the connector gives it", () => {
  it("the tile draws it as a picture, with no class or style that could recolour or reshape it", () => {
    const img = tileFor({ slug: "new-connector", name: "Nightly Digest", logo: LOGO }).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(LOGO);
    expect(img.getAttribute("class")).toBe("size-5 object-contain");
    expect(img.getAttribute("style")).toBeNull();
  });

  // The default and the retro theme, light and dark, are these stylesheets.
  it("no stylesheet puts a filter, a mask or a blend on a picture in a logo tile", () => {
    const root = path.resolve(__dirname, "../../../..");
    const sheets = [
      "src/app/globals.css",
      ...readdirSync(path.join(root, "packages/design/src"))
        .filter((name) => name.endsWith(".css"))
        .map((name) => `packages/design/src/${name}`),
    ];
    expect(sheets.length).toBeGreaterThan(2);
    for (const sheet of sheets) {
      const rules = readFileSync(path.join(root, sheet), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector, body] of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const onThePicture = /logo-tile/.test(selector) || /(^|[\s,>+~(])img(?![\w-])/.test(selector);
        if (onThePicture) expect(`${sheet} ${selector.trim()} { ${body.trim()} }`).not.toMatch(/(filter|mask|blend-mode)\s*:/);
      }
    }
  });
});
