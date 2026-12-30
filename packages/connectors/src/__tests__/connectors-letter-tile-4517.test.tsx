// @vitest-environment jsdom
//
// The logo tile of /connectors (cinatra#4517): the declared logo as the
// connector gives it, else the first letter of the name. Core's generic plug and
// core's table by connector name no longer stand in.

import "@/components/__tests__/access-picker-jsdom-shims";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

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

  it("shows the letter for a picture that had already failed when the page took over", async () => {
    const proto = HTMLImageElement.prototype;
    const complete = vi.spyOn(proto, "complete", "get").mockReturnValue(true);
    proto.decode = () => Promise.reject(new Error("broken"));
    const tile = tileFor({ slug: "new-connector", name: "Nightly Digest", logo: LOGO });
    await waitFor(() => expect(letterOf(tile)).toBe("N"));
    complete.mockRestore();
    delete (proto as Partial<HTMLImageElement>).decode;
  });

  it("keeps a glyph for a name without a letter, never an empty tile", () => {
    const tile = tileFor({ slug: "new-connector", name: "42" });
    expect(tile.querySelector("svg")).not.toBeNull();
  });
});

/** The declared picture, a direct child of the white tile, with nothing that changes it. */
function expectUnchangedLogo(tile: HTMLElement) {
  const img = tile.querySelector("img")!;
  expect(img.getAttribute("src")).toBe(LOGO);
  expect(img.getAttribute("class")).toBe("size-5 object-contain");
  expect(img.getAttribute("style")).toBeNull();
  expect(img.parentElement).toBe(tile);
  expect(tile.getAttribute("style")).toBeNull();
  expect(tile.className.split(/\s+/)).toContain("bg-logo-tile");
  expect(tile.className).not.toMatch(/filter|mask|blend|grayscale|invert|sepia|hue-rotate|brightness|contrast|saturate|opacity/);
}

describe("/connectors: a connector that declares a paired brand is drawn paired", () => {
  // The name starts with another letter than the brand, so the ordinary tile cannot pass for the pair.
  const brand = "QuillPress";
  const card = { slug: "new-connector", name: "Site Publisher", pairedBrand: brand };

  function expectPair(tile: HTMLElement) {
    expect(tile.getAttribute("role")).toBe("img");
    expect(tile.getAttribute("aria-label")).toBe(`${brand} connects to Cinatra`);
    expect(tile.querySelector("svg.size-5")).not.toBeNull(); // the Cinatra mark
  }

  it("draws the declared logo beside the Cinatra mark", () => {
    const tile = tileFor({ ...card, logo: LOGO });
    expectPair(tile);
    expectUnchangedLogo(tile);
    expect(letterOf(tile)).toBeUndefined();
  });

  it("draws the first letter of the brand name when none is declared", () => {
    const tile = tileFor(card);
    expectPair(tile);
    expect(letterOf(tile)).toBe("Q");
    expect(tile.querySelector("img")).toBeNull();
  });

  it.each(["wordpress-assistant-connector", "drupal-assistant-connector"])(
    "draws %s alone when it declares no brand: its slug says nothing",
    (slug) => {
      const tile = tileFor({ slug, name: "Site Publisher" });
      expect(tile.getAttribute("aria-label")).toBeNull();
      expect(letterOf(tile)).toBe("S");
      expect(tile.querySelector("svg")).toBeNull();
    },
  );
});

describe("/connectors: a vendor logo is shown exactly as the connector gives it", () => {
  it("is drawn as a picture that nothing on the card recolours, masks, blends or reshapes", () => {
    expectUnchangedLogo(tileFor({ slug: "new-connector", name: "Nightly Digest", logo: LOGO }));
  });
});
