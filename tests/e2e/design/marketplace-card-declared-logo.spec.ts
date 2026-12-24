/**
 * A declared `cinatra.logo` renders for the three kinds cinatra#2469 newly
 * admitted — agent, skill, artifact — the live-browser half of that issue.
 * (The connector kind could always declare one and its glyph render shipped
 * with cinatra#1482; this suite spends its connector card on the brand gate
 * instead. See the SCOPE note below.)
 *
 * #2469 admitted `cinatra.logo` on the non-connector kinds. The unit/jsdom
 * layer proves the resolver and the class list; what nothing proved was the
 * thing the issue's acceptance criterion actually names — that a real browser,
 * over the real card component at real grid density, DECODES the sanitized
 * inline SVG and paints it at the spec's 24×24 contained glyph size inside the
 * 46×46 tile (design `specs/app-extensions.html` §I ListingCard).
 *
 * Surface: the seeded production-density harness (cinatra#986) — the REAL
 * `ExtensionsMarketplaceClient` grid over REAL `MarketplaceListingCard` nodes,
 * whose icon tile walks the REAL `resolveCardIconChain` /
 * `safeManifestLogoSrc` / `MarketplaceCardIcon` path. The only thing the
 * harness supplies is the DATA a declaring package would supply: the sanitized
 * data URI the manifest generator emits (provenance pinned in
 * src/app/design-fixtures/conformance/__tests__/seeded-declared-logo.test.ts).
 *
 * Four proof cells, all on ONE render (no card added — the seeded cardinality
 * invariant is untouched):
 *
 *   DECLARED    agent / skill / artifact — each paints ITS OWN glyph, 24×24,
 *               computed `object-fit: contain`, actually decoded.
 *   CONTROL     agent with no declared logo — the first letter of its name
 *               (cinatra#4517), in the type of each theme.
 *   GATE-ALLOW  connector whose package basename DERIVES a brand-mapped slug —
 *               still gets its brand mark.
 *   GATE-DENY   skill whose basename likewise derives a mapped slug — must NOT
 *               borrow it (the cinatra#1325 connector-only gate), shows the
 *               first letter of its own name.
 *
 * SCOPE — the DECLARED cells are the three kinds #2469 newly admitted. The
 * connector kind is deliberately NOT a declared-logo cell here: a connector
 * could always declare `cinatra.logo` structurally and its 24×24 glyph render
 * shipped with cinatra#1482, so it is not #2469's gap — and one card cannot be
 * both a declared-logo cell and a brand-gate cell (tier 1 wins, hiding the mark
 * the gate is about). The connector card is spent on the gate, which nothing
 * else proves in a browser.
 *
 * `decode()` + a computed-style read are the load-bearing assertions. A
 * rejected data URI still yields an `<img>` carrying the right class names, and
 * every glyph here is square — so class names and a 24×24 box alone could
 * photograph a blank or stretched tile and call it a pass.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";

import { SEEDED_HARNESS_PATH } from "./conformance/contract";
import {
  SEEDED_AGENT_LOGO_DATA_URI,
  SEEDED_ARTIFACT_LOGO_DATA_URI,
  SEEDED_BRAND_GATE_CONNECTOR_BASENAME,
  SEEDED_BRAND_GATE_NON_CONNECTOR_BASENAME,
  SEEDED_GRID_CARDS,
  SEEDED_SKILL_LOGO_DATA_URI,
} from "../../../src/app/design-fixtures/conformance/seed-data";
import { openInPack } from "./pack-state";

// Graded in the retro pack before the suite switched to the default pack; it
// keeps that pack until it has a reading in the default pack (cinatra#5614).
openInPack(test, "retro");

/** The seeded card whose package basename derives the given mapped slug. */
function seedByBasename(basename: string) {
  const seed = SEEDED_GRID_CARDS.find((c) => c.packageName.endsWith(`/${basename}`));
  if (!seed) throw new Error(`seeded grid card missing for basename "${basename}"`);
  return seed;
}

/** The spec's glyph size for a self-declared logo (`size-6` = 24px). */
const GLYPH_PX = 24;
/** The §I ListingCard icon tile the glyph is centred inside. */
const TILE_PX = 46;

function card(page: Page, displayName: string): Locator {
  return page
    .locator('[data-surface-id="extension-listing-grid"][data-variant="populated"]')
    .locator('[data-testid="marketplace-grid-item"]')
    .filter({ hasText: displayName });
}

function tile(page: Page, displayName: string): Locator {
  return card(page, displayName).locator('[data-slot="extension-card-icon"]');
}

async function boxOf(locator: Locator) {
  const b = await locator.boundingBox();
  expect(b, "element must have a layout box").not.toBeNull();
  return b!;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(SEEDED_HARNESS_PATH, { waitUntil: "domcontentloaded" });
});

// ---------------------------------------------------------------------------
// DECLARED — the three non-connector kinds #2469 admitted.
// ---------------------------------------------------------------------------
const DECLARED = [
  { displayName: "Survey Companion", kind: "agent", uri: SEEDED_AGENT_LOGO_DATA_URI },
  { displayName: "Longform Skimmer", kind: "skill", uri: SEEDED_SKILL_LOGO_DATA_URI },
  { displayName: "Voice Guide Bundle", kind: "artifact", uri: SEEDED_ARTIFACT_LOGO_DATA_URI },
] as const;

for (const { displayName, kind, uri } of DECLARED) {
  test(`${kind}: a declared cinatra.logo renders 24x24 object-contain in the card tile`, async ({
    page,
  }, testInfo) => {
    const cardTile = tile(page, displayName);
    await expect(cardTile).toBeVisible();

    const img = cardTile.locator("img");
    await expect(img).toHaveCount(1);
    // The card renders the extension's OWN sanitized logo — not a catalog or
    // vendor asset, and not a hand-made lookalike (the seed literal is pinned
    // to real generator output by the companion unit test).
    await expect(img).toHaveAttribute("src", uri);
    // The glyph treatment (#1482/#2469): contained at the glyph size, NEVER the
    // full-bleed `object-cover` the catalog/vendor artwork tiers get. Asserted
    // as COMPUTED style, not only as a class name — a missing or overridden
    // Tailwind rule leaves the class in the DOM while the paint is `fill`, and
    // with square sources that would be geometrically indistinguishable.
    await expect(img).toHaveClass(/\bsize-6\b/);
    await expect(img).not.toHaveClass(/\bobject-cover\b/);
    await expect
      .poll(() => img.evaluate((el) => getComputedStyle(el).objectFit))
      .toBe("contain");
    // No kind glyph and no letter beside it — the logo takes the tile alone.
    await expect(cardTile.locator("svg")).toHaveCount(0);
    await expect(cardTile).toHaveText("");

    // It actually DECODED. Without this, a rejected payload would still pass
    // every assertion above while the tile rendered blank. `decode()` REJECTS
    // on a failed image, so it is both the wait and the assertion — no sampling
    // race on a slower CI box, and `loading="lazy"` cannot leave it unfetched.
    await img.scrollIntoViewIfNeeded();
    await img.evaluate((el) => (el as HTMLImageElement).decode());
    const decoded = await img.evaluate((el) => {
      const i = el as HTMLImageElement;
      return { complete: i.complete, naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight };
    });
    expect(decoded.complete).toBe(true);
    expect(decoded.naturalWidth).toBeGreaterThan(0);
    expect(decoded.naturalHeight).toBeGreaterThan(0);

    // Painted geometry: a 24×24 glyph centred in the 46×46 tile.
    const glyphBox = await boxOf(img);
    expect(Math.round(glyphBox.width)).toBe(GLYPH_PX);
    expect(Math.round(glyphBox.height)).toBe(GLYPH_PX);
    const tileBox = await boxOf(cardTile);
    expect(Math.round(tileBox.width)).toBe(TILE_PX);
    expect(Math.round(tileBox.height)).toBe(TILE_PX);
    // Centred (≤1px subpixel tolerance on each axis).
    expect(
      Math.abs(glyphBox.x + glyphBox.width / 2 - (tileBox.x + tileBox.width / 2)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(glyphBox.y + glyphBox.height / 2 - (tileBox.y + tileBox.height / 2)),
    ).toBeLessThanOrEqual(1);

    await testInfo.attach(`declared-logo-${kind}-card`, {
      body: await card(page, displayName).screenshot(),
      contentType: "image/png",
    });
  });
}

// ---------------------------------------------------------------------------
// CONTROL — no declared logo: the first letter of the name (cinatra#4517).
// ---------------------------------------------------------------------------
/**
 * Which mark a tile actually PAINTS. A mark that is in the document but hidden (by
 * itself or by a parent), without a size, or outside the tile is "hidden-…"; a
 * picture must also have decoded.
 */
async function paintedMark(cardTile: Locator): Promise<string> {
  await cardTile.scrollIntoViewIfNeeded();
  return cardTile.evaluate(async (el) => {
    const mark = el.querySelector('img, svg, [data-slot="extension-card-letter"]');
    if (!mark) return "empty";
    const name = mark instanceof HTMLImageElement ? "img" : mark instanceof SVGElement ? "svg" : "letter";
    const outer = el.getBoundingClientRect();
    const box = mark.getBoundingClientRect();
    const shown =
      mark.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) &&
      box.width > 0 &&
      box.height > 0 &&
      box.left >= outer.left - 1 &&
      box.right <= outer.right + 1 &&
      box.top >= outer.top - 1 &&
      box.bottom <= outer.bottom + 1;
    if (!shown) return `hidden-${name}`;
    if (mark instanceof HTMLImageElement) {
      try {
        await mark.decode();
      } catch {
        return "broken-img";
      }
      return mark.naturalWidth > 0 ? "img" : "broken-img";
    }
    return name === "letter" && !mark.textContent?.trim() ? "empty" : name;
  });
}

async function expectLetterTile(
  cardTile: Locator,
  displayName: string,
  type: { fontSize: string; fontWeight: string; fontStyle: string; face: RegExp },
) {
  // No hosted-image tier and no kind glyph: the letter, never a blank tile and
  // never a broken <img>.
  await expect(cardTile.locator("img, svg")).toHaveCount(0);
  const letter = cardTile.locator('[data-slot="extension-card-letter"]');
  await expect(letter).toHaveText(displayName[0].toUpperCase());
  // PAINTED, not only in the document: it is shown, and its box has a size and
  // lies inside the tile.
  expect(await paintedMark(cardTile)).toBe("letter");
  // The type of the avatar tile scaled to 46px, in the colour of the tile.
  for (const [property, value] of Object.entries({
    "font-size": type.fontSize,
    "font-weight": type.fontWeight,
    "font-style": type.fontStyle,
  })) {
    await expect(letter).toHaveCSS(property, value);
  }
  // The face the pack loads, first in the list: a fallback behind it would pass a
  // search of the whole list.
  expect(await letter.evaluate((el) => getComputedStyle(el).fontFamily.split(",")[0])).toMatch(type.face);
  // And that face is LOADED for this letter: the declared list stays the same when the
  // font file does not arrive and a fallback draws the letter.
  expect(
    await letter.evaluate(async (el) => {
      await document.fonts.ready;
      const style = getComputedStyle(el);
      const bare = (family: string) => family.trim().replace(/^["']|["']$/g, "");
      const family = bare(style.fontFamily.split(",")[0]);
      const loaded = [...document.fonts].some(
        (face) => bare(face.family) === family && face.status === "loaded",
      );
      const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} "${family}"`;
      return loaded && document.fonts.check(font, el.textContent ?? "");
    }),
    "the first face of the letter's font list is loaded",
  ).toBe(true);
  const colourOf = (node: Locator) => node.evaluate((el) => getComputedStyle(el).color);
  expect(await colourOf(letter)).toBe(await colourOf(cardTile));
  const tileBox = await boxOf(cardTile);
  expect(Math.round(tileBox.width)).toBe(TILE_PX);
  expect(Math.round(tileBox.height)).toBe(TILE_PX);
}

/** The retro letter: Archivo italic 800, 21px (design §I.2). */
const RETRO_LETTER = { fontSize: "21px", fontWeight: "800", fontStyle: "italic", face: /archivo/i };
/** The default theme's letter: Geist 600, 20px (design §I.2). */
const NEUTRAL_LETTER = { fontSize: "20px", fontWeight: "600", fontStyle: "normal", face: /geist/i };

test("absent-logo control: a card with no declared logo shows the first letter of its name", async ({
  page,
}, testInfo) => {
  // The control card: no declared logo AND no brand-mapped basename, so nothing
  // above the letter can resolve.
  const gateBasenames = new Set([
    SEEDED_BRAND_GATE_CONNECTOR_BASENAME,
    SEEDED_BRAND_GATE_NON_CONNECTOR_BASENAME,
  ]);
  const control = SEEDED_GRID_CARDS.find(
    (c) =>
      c.manifestLogoUrl == null &&
      !gateBasenames.has(c.packageName.split("/").pop() ?? ""),
  );
  expect(control, "the seeded kit must keep an absent-logo control card").toBeTruthy();

  const cardTile = tile(page, control!.displayName);
  await expect(cardTile).toBeVisible();
  await expectLetterTile(cardTile, control!.displayName, RETRO_LETTER);

  await testInfo.attach("absent-logo-control-card", {
    body: await card(page, control!.displayName).screenshot(),
    contentType: "image/png",
  });
});

// ---------------------------------------------------------------------------
// GATE — the connector-only client-icon tier (cinatra#1325),
// proven in BOTH directions on the same render.
// ---------------------------------------------------------------------------
test("connector brand gate ALLOWS a connector: the brand mark still resolves", async ({
  page,
}, testInfo) => {
  const seed = seedByBasename(SEEDED_BRAND_GATE_CONNECTOR_BASENAME);
  expect(seed.kindSlug).toBe("connector");
  const cardTile = tile(page, seed.displayName);
  await expect(cardTile).toBeVisible();
  await expect(cardTile.locator("img")).toHaveCount(0);
  // The host brand mark (react-icons carries an accessible <title>), not the
  // generic connector kind emblem.
  await expect(cardTile.locator("svg title")).toHaveText("GitHub");
  await expect(cardTile.locator("svg.lucide-plug-connector-kind")).toHaveCount(0);

  await testInfo.attach("brand-gate-allow-connector-card", {
    body: await card(page, seed.displayName).screenshot(),
    contentType: "image/png",
  });
});

test("connector brand gate DENIES a non-connector whose basename derives a mapped slug", async ({
  page,
}, testInfo) => {
  const seed = seedByBasename(SEEDED_BRAND_GATE_NON_CONNECTOR_BASENAME);
  expect(seed.kindSlug).not.toBe("connector");
  const cardTile = tile(page, seed.displayName);
  await expect(cardTile).toBeVisible();
  await expect(cardTile.locator("img")).toHaveCount(0);
  // It must NOT borrow a connector brand mark…
  await expect(cardTile.locator("svg title")).toHaveCount(0);
  // …it shows the first letter of its own name.
  await expectLetterTile(cardTile, seed.displayName, RETRO_LETTER);

  await testInfo.attach("brand-gate-deny-skill-card", {
    body: await card(page, seed.displayName).screenshot(),
    contentType: "image/png",
  });
});

// ---------------------------------------------------------------------------
// One frame carrying all four cells side by side — the artifact a reviewer can
// read without reassembling six separate crops.
// ---------------------------------------------------------------------------
test("all four proof cells render together on the seeded grid", async ({ page }, testInfo) => {
  const grid = page.locator(
    '[data-surface-id="extension-listing-grid"][data-variant="populated"]',
  );
  await expect(grid).toBeVisible();
  await expect(grid.locator('[data-testid="marketplace-grid-item"]')).toHaveCount(
    SEEDED_GRID_CARDS.length,
  );
  // Every tile resolved to a mark that is actually PAINTED — an `<img>` that
  // decoded, an inline brand `<svg>`, or the letter of the name. A bare `children.length > 0`
  // would accept a broken `<img>`, which is precisely what the attached
  // screenshot must not be able to hide.
  const tiles = grid.locator('[data-slot="extension-card-icon"]');
  await expect(tiles).toHaveCount(SEEDED_GRID_CARDS.length);
  for (let i = 0; i < SEEDED_GRID_CARDS.length; i += 1) {
    expect(await paintedMark(tiles.nth(i)), `tile ${i} must paint a mark`).toMatch(/^(img|svg|letter)$/);
  }

  await testInfo.attach("seeded-grid-all-kinds-logo", {
    body: await grid.screenshot(),
    contentType: "image/png",
  });
});

// The same rule in the default theme, whose drawing gives the letter its own
// type (cinatra#4517).
test.describe("in the default theme", () => {
  openInPack(test, "neutral");

  test("a card with no declared logo shows the first letter of its name", async ({
    page,
  }, testInfo) => {
    const seed = seedByBasename(SEEDED_BRAND_GATE_NON_CONNECTOR_BASENAME);
    const cardTile = tile(page, seed.displayName);
    await expect(cardTile).toBeVisible();
    await expectLetterTile(cardTile, seed.displayName, NEUTRAL_LETTER);

    await testInfo.attach("absent-logo-default-theme-card", {
      body: await card(page, seed.displayName).screenshot(),
      contentType: "image/png",
    });
  });
});
