// @vitest-environment node
//
// The cleaning step of a declared logo (cinatra#4517): a vendor mark keeps its
// colours and its shape.
//
// The cleaning did this before the letter tile: the case holds it, it does not
// prove a fix.
// red-first-pin: keeps gradients, definitions, clip paths and own fills, byte for byte

import { describe, expect, it } from "vitest";
import { sanitizeSvgToDataUri } from "../../../../scripts/extensions/generate-extension-manifest.mjs";

/** A vendor mark in several colours, with a gradient, a clip path and own fills. */
const VENDOR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs>' +
  '<linearGradient id="g"><stop offset="0" stop-color="#e01e5a"/><stop offset="1" stop-color="#ecb22e"/></linearGradient>' +
  '<clipPath id="c"><circle cx="12" cy="12" r="11"/></clipPath></defs>' +
  '<g clip-path="url(#c)"><rect width="24" height="24" fill="url(#g)"/><path d="M4 4h8v8H4z" fill="#36c5f0"/>' +
  '<path d="M12 12h8v8h-8z" fill="#2eb67d"/></g></svg>';

describe("the cleaning of a declared logo", () => {
  it("keeps gradients, definitions, clip paths and own fills, byte for byte", () => {
    const uri = sanitizeSvgToDataUri(VENDOR_SVG) as string;
    expect(Buffer.from(uri.split(",")[1], "base64").toString("utf8")).toBe(VENDOR_SVG);
  });
});
