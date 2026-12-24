import { describe, it, expect } from "vitest";
import type { MarketplaceCatalogEntry } from "@cinatra-ai/marketplace-mcp-client";
import { carryManifestDisplayName } from "@cinatra-ai/agents/verdaccio/client";
// cinatra#2944: the RUN GATE's own verdict function — the card's install truth
// is proven against the same rule the gate refuses runs with, never a restated copy.
import {
  resolveAgentRunAvailability,
  type AgentCatalogView,
} from "@cinatra-ai/agents/runtime-install-gate";
import {
  catalogEntryToCardData,
  resolveCardDisplayName,
  normalizeCardDescription,
  CARD_DESCRIPTION_NAMED_ENTITIES,
  resolveMarketplaceCardCta,
  applyRunGateInstallTruth,
  workspaceReachLabel,
  resolveCardPriceLabel,
  resolveCardIconChain,
  safeManifestLogoSrc,
  deriveIconSlug,
  marketplaceDetailHref,
  type MarketplaceCardData,
} from "../screens/marketplace-card-model";

// A representative sanitized inline-SVG logo data URI — the EXACT form the
// manifest generator emits for `cinatra.logo`.
const LOGO_DATA_URI =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";

function catalogEntry(over: Partial<MarketplaceCatalogEntry> = {}): MarketplaceCatalogEntry {
  return {
    package_name: "@cinatra-ai/blog-skills",
    scope: "cinatra-ai",
    extension_name: "blog-skills",
    version: "0.1.0",
    kind_slug: "skill",
    kind_label: "Skill",
    display_name: "Blog Skills",
    description: "Blog authoring skills",
    badge: { text: "Open source", variant: "oss", license: "Apache-2.0" },
    freshness_at: "2026-06-01T00:00:00Z",
    rating: { average: 4, count: 12 },
    vendor_logo_key: null,
    permalink: "https://marketplace.cinatra.ai/product/blog-skills",
    ...over,
  };
}

describe("catalogEntryToCardData — listing-card fields (install count, icon/vendor URLs, ABI range)", () => {
  it("maps a clean install count, icon URL, vendor-logo URL (WP-media descriptor shape), and ABI range", () => {
    // The LIVE storefront catalog serves icon_url/vendor_logo_url as a
    // {url, width, height} descriptor — the same WP-media shape the public
    // detail endpoint's icon_url already carries (cinatra#1003) — not a bare
    // string. A prior bare-string-only mapping silently discarded every real
    // asset on every listing.
    const card = catalogEntryToCardData(
      catalogEntry({
        install_count: 2147,
        icon_url: { url: "https://assets.example/icon.png", width: 256, height: 256 },
        vendor_logo_url: { url: "https://assets.example/vendor.png", width: 256, height: 256 },
        sdk_abi_range: "^2",
      }),
    );
    expect(card!.installCount).toBe(2147);
    expect(card!.iconUrl).toBe("https://assets.example/icon.png");
    expect(card!.vendorLogoUrl).toBe("https://assets.example/vendor.png");
    expect(card!.sdkAbiRange).toBe("^2");
  });

  it("still accepts a bare string icon/vendor-logo URL (a pre-descriptor catalog build)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        icon_url: "https://assets.example/icon.png",
        vendor_logo_url: "https://assets.example/vendor.png",
      }),
    );
    expect(card!.iconUrl).toBe("https://assets.example/icon.png");
    expect(card!.vendorLogoUrl).toBe("https://assets.example/vendor.png");
  });

  it("degrades a descriptor with a blank/absent `url` field to null (never a broken-image placeholder)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        icon_url: { url: null, width: 256, height: 256 },
        vendor_logo_url: { width: 256, height: 256 },
      }),
    );
    expect(card!.iconUrl).toBeNull();
    expect(card!.vendorLogoUrl).toBeNull();
  });

  it("degrades every new field to null when the marketplace omits them (older catalog)", () => {
    // No new fields on the fixture → all optional, all null. Tolerant of an
    // L4-backend that has not shipped the catalog fields yet.
    const card = catalogEntryToCardData(catalogEntry());
    expect(card!.installCount).toBeNull();
    expect(card!.iconUrl).toBeNull();
    expect(card!.vendorLogoUrl).toBeNull();
    expect(card!.sdkAbiRange).toBeNull();
  });

  it("rejects a garbage install count (negative / non-number / NaN / Infinity → null)", () => {
    expect(
      catalogEntryToCardData(catalogEntry({ install_count: -5 }))!.installCount,
    ).toBeNull();
    expect(
      catalogEntryToCardData(catalogEntry({ install_count: NaN }))!.installCount,
    ).toBeNull();
    expect(
      catalogEntryToCardData(catalogEntry({ install_count: Infinity }))!.installCount,
    ).toBeNull();
    expect(
      catalogEntryToCardData(catalogEntry({ install_count: "12" as never }))!.installCount,
    ).toBeNull();
    // A fractional count floors to a whole installation.
    expect(
      catalogEntryToCardData(catalogEntry({ install_count: 3.9 }))!.installCount,
    ).toBe(3);
  });

  it("trims/blank-collapses the optional URL + ABI fields to null", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        icon_url: "  ",
        vendor_logo_url: "  https://v.example/logo.png  ",
        sdk_abi_range: "",
      }),
    );
    expect(card!.iconUrl).toBeNull();
    expect(card!.vendorLogoUrl).toBe("https://v.example/logo.png");
    expect(card!.sdkAbiRange).toBeNull();
  });
});

describe("catalogEntryToCardData", () => {
  it("maps every parity field and the install identifiers", () => {
    const card = catalogEntryToCardData(catalogEntry());
    expect(card).not.toBeNull();
    expect(card!.packageName).toBe("@cinatra-ai/blog-skills");
    expect(card!.packageVersion).toBe("0.1.0");
    expect(card!.displayName).toBe("Blog Skills");
    expect(card!.description).toBe("Blog authoring skills");
    expect(card!.kindSlug).toBe("skill");
    expect(card!.kindLabel).toBe("Skill");
    expect(card!.badge).toEqual({ text: "Open source", variant: "oss" });
    expect(card!.freshnessAt).toBe("2026-06-01T00:00:00Z");
    expect(card!.rating).toEqual({ average: 4, count: 12 });
    expect(card!.detailHref).toBe("/configuration/marketplace/cinatra-ai/blog-skills");
  });

  it("normalizes unmapped kinds to unknown/Extension and DOES NOT trust the wire kind_label", () => {
    // A NON-EMPTY wire label must NOT reintroduce an unmapped kind's label:
    // an unknown kind forces the neutral "Extension" regardless of the wire.
    const card = catalogEntryToCardData(
      catalogEntry({ kind_slug: "context" as never, kind_label: "Context" }),
    );
    expect(card!.kindSlug).toBe("unknown");
    expect(card!.kindLabel).toBe("Extension");
  });

  it("tolerates a catalog entry unexpectedly carrying the removed 'workflow' kind — degrades to unknown, never renders a 'Workflow' label, never crashes (cinatra#1035)", () => {
    // The producer stopped emitting workflow entries (Slice C+D), but the
    // storefront may still serve one until the Slice B delist. A stray workflow
    // entry must normalize to the neutral "unknown" card (shown only under
    // "All") and NEVER render a "Workflow" label — even when the wire ships a
    // non-empty kind_label "Workflow" (the wire label is not trusted for an
    // unknown kind), and never throw.
    const card = catalogEntryToCardData(
      catalogEntry({ kind_slug: "workflow" as never, kind_label: "Workflow" }),
    );
    expect(card).not.toBeNull();
    expect(card!.kindSlug).toBe("unknown");
    expect(card!.kindLabel).toBe("Extension");
  });

  it("fails closed (returns null) when the install version is missing — install-identifier guard", () => {
    expect(catalogEntryToCardData(catalogEntry({ version: "" }))).toBeNull();
    expect(catalogEntryToCardData(catalogEntry({ version: "  " }))).toBeNull();
  });

  it("fails closed (returns null) when the package_name is missing", () => {
    expect(catalogEntryToCardData(catalogEntry({ package_name: "" }))).toBeNull();
  });

  it("keeps a null commerce badge / rating when the ability omits them", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ badge: null as never, rating: null as never, freshness_at: null }),
    );
    expect(card!.badge).toBeNull();
    expect(card!.rating).toBeNull();
    expect(card!.freshnessAt).toBeNull();
  });

  it("strips the leading markdown heading marker from the card description (cinatra#205)", () => {
    // Storefront flattens each README into a single-line description that still
    // carries the leading H1; the card renders it raw, so the `#` must be
    // stripped at the mapper layer (once), never reach the <p>.
    const card = catalogEntryToCardData(
      catalogEntry({
        description: "# Email Outreach Agent Run an outbound email campaign from scratch.",
      }),
    );
    expect(card!.description).toBe(
      "Email Outreach Agent Run an outbound email campaign from scratch.",
    );
  });
});

describe("resolveCardDisplayName — human-name fallback order (cinatra#1605)", () => {
  // Anti-lookalike (cinatra#1528 / conformance seed-data discipline): the
  // manifest display name shares NO token with the package name OR its slug, so
  // a resolver that leaks / prettifies the package name can NEVER coincidentally
  // produce the expected value — the assertion is a genuine RED, not a lookalike
  // pass. (A shared-token pair like "@…/default-artifact" ↔ "Default Artifact"
  // would let a slug-prettifier pass, so it is deliberately avoided here.)
  const PKG = "@cinatra-ai/quill-scribe"; // tokens: cinatra, ai, quill, scribe
  const SLUG = "quill-scribe";
  const MANIFEST_NAME = "Ledger Beacon"; // tokens: ledger, beacon — disjoint
  // Every plausible prettification of the package name / slug. The resolved
  // human name must equal NONE of these (it is the manifest name, not a
  // derived-from-package-name string).
  const PRETTIFY_CANDIDATES = [
    SLUG,
    "Quill Scribe",
    "Quill-Scribe",
    "quill scribe",
    "Cinatra Ai Quill Scribe",
    PKG,
  ];

  it("prefers a non-empty trimmed catalog display_name (current marketplace data wins)", () => {
    // Catalog name present AND a different manifest name present → catalog wins.
    expect(resolveCardDisplayName("Blog Skills", MANIFEST_NAME, PKG)).toBe("Blog Skills");
    expect(resolveCardDisplayName("  Blog Skills  ", MANIFEST_NAME, PKG)).toBe("Blog Skills");
  });

  it("falls back to the static manifest displayName when the catalog omits display_name (bundled rescue)", () => {
    // display_name absent/blank/whitespace → the manifest human name resolves,
    // NOT the raw package name (the #1605 symptom). MANIFEST_NAME shares no
    // token with PKG, so this proves the manifest tier was chosen — not a
    // prettified package name that happens to look like it.
    for (const absent of [undefined, null, "", "   "]) {
      const resolved = resolveCardDisplayName(absent, MANIFEST_NAME, PKG);
      expect(resolved).toBe(MANIFEST_NAME);
      for (const pretty of PRETTIFY_CANDIDATES) expect(resolved).not.toBe(pretty);
    }
  });

  it("uses the raw package name ONLY as a true last resort (neither catalog nor manifest supplied a name)", () => {
    expect(resolveCardDisplayName(undefined, undefined, PKG)).toBe(PKG);
    expect(resolveCardDisplayName("", null, PKG)).toBe(PKG);
    expect(resolveCardDisplayName("  ", "  ", PKG)).toBe(PKG);
  });

  it("never prettifies or substitutes the slug for the package name at the last resort (anti-lookalike)", () => {
    // Last-resort output is the package name VERBATIM — no derived pretty name.
    const resolved = resolveCardDisplayName(undefined, undefined, PKG);
    expect(resolved).toBe(PKG);
    expect(resolved).not.toBe(MANIFEST_NAME);
    // It is the untouched scoped npm name: no space-separated prettification.
    expect(resolved).toBe("@cinatra-ai/quill-scribe");
    expect(resolved).not.toContain(" ");
  });
});

describe("resolveCardDisplayName — a package-name lookalike catalog value falls through to the manifest (cinatra#1605 live finding)", () => {
  // The live finding: the production storefront stores the package name AS
  // `display_name` for 54/83 entries, so a plain "non-empty catalog wins" tier-1
  // leaked the raw package name and the tier-2 manifest rescue never fired. A
  // catalog value that merely echoes the package IDENTITY (the exact scoped
  // name, or a machine-identifier form the app itself derives from it) is treated
  // as ABSENT so the manifest rescue can fire. The DURABLE fix is the catalog
  // backfill (mkt#217 / mkt#229, on the release wave); this is the app-side
  // defensive resolution.
  const PKG = "@cinatra-ai/mcp-client-connector"; // the live-finding example
  const SLUG = "mcp-client-connector"; // unscoped slug (deriveIconSlug form)
  const DEAT = "cinatra-ai/mcp-client-connector"; // detail-route form (leading "@" dropped)
  const MANIFEST_NAME = "MCP Clients"; // the real bundled manifest name

  it("EQUAL-NAME FALLTHROUGH: a catalog display_name equal to the package name is treated as absent → the manifest name wins", () => {
    expect(resolveCardDisplayName(PKG, MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
    expect(resolveCardDisplayName(PKG, MANIFEST_NAME, PKG)).not.toBe(PKG);
    // Trim + case are folded before comparison (npm names are lowercase, but a
    // catalog lookalike value may carry surrounding space / case variation).
    expect(resolveCardDisplayName(`  ${PKG}  `, MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
    expect(resolveCardDisplayName(PKG.toUpperCase(), MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
  });

  it("ANTI-LOOKALIKE: each machine-identifier form the app derives (unscoped slug, detail-route form) is treated as absent → the manifest name wins", () => {
    for (const lookalike of [SLUG, DEAT, SLUG.toUpperCase(), `  ${SLUG}  `, `  ${DEAT}  `]) {
      expect(resolveCardDisplayName(lookalike, MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
    }
  });

  it("DISTINCT-NAME PRECEDENCE: a genuinely distinct catalog name still wins tier-1 (the lookalike guard does not over-match)", () => {
    // A real human name never coincides with any derived identity form.
    expect(resolveCardDisplayName(MANIFEST_NAME, "Ignored Manifest Name", PKG)).toBe(
      MANIFEST_NAME,
    );
    // Crucially: a human name that merely DE-HYPHENATES the slug is NOT a
    // lookalike — the fold is case-only (no hyphen/underscore→space rewrite), so
    // "Blog Skills" ≠ the slug "blog-skills" and the catalog name still wins.
    const PKG2 = "@cinatra-ai/blog-skills";
    expect(resolveCardDisplayName("Blog Skills", "Ignored Manifest Name", PKG2)).toBe(
      "Blog Skills",
    );
  });

  it("EQUAL-NAME + NO MANIFEST: still shows the package name VERBATIM as the true last resort (no change to the visible output, never prettified)", () => {
    // When the catalog echoes the package name and no manifest name exists, the
    // resolution degrades to the package name shown verbatim — the equal-name
    // treatment does not alter this final visible result.
    expect(resolveCardDisplayName(PKG, undefined, PKG)).toBe(PKG);
    expect(resolveCardDisplayName(SLUG, null, PKG)).toBe(PKG);
    expect(resolveCardDisplayName(PKG, undefined, PKG)).not.toContain(" ");
  });

  it("ABSENT-NAME (existing invariant preserved): a blank / whitespace catalog value still falls through — manifest, then package name", () => {
    expect(resolveCardDisplayName("", MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
    expect(resolveCardDisplayName("   ", MANIFEST_NAME, PKG)).toBe(MANIFEST_NAME);
    expect(resolveCardDisplayName(undefined, undefined, PKG)).toBe(PKG);
  });
});

describe("catalogEntryToCardData — display-name resolution (cinatra#1605)", () => {
  // The install popup title, the listing-card title, and the detail modal all
  // consume `card.displayName`; fixing it at the model covers all three (AC5).
  // Anti-lookalike pair (shares no token with the package name/slug), so binding
  // MANIFEST_NAME proves the manifest tier was chosen — never a prettified
  // package name that merely resembles it.
  const PKG = "@cinatra-ai/quill-scribe";
  const MANIFEST_NAME = "Ledger Beacon";

  it("keeps the catalog display_name when present, even if a manifest name is injected", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: PKG, display_name: "Catalog Name" }),
      { manifestDisplayName: MANIFEST_NAME },
    );
    expect(card!.displayName).toBe("Catalog Name");
  });

  it("resolves the injected manifest displayName when the catalog entry lacks display_name (the popup no longer shows the package name)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: PKG, display_name: "" as never }),
      { manifestDisplayName: MANIFEST_NAME },
    );
    expect(card!.displayName).toBe(MANIFEST_NAME);
    expect(card!.displayName).not.toBe(PKG);
    // Not a prettified slug either (anti-lookalike): shares no token with PKG.
    expect(card!.displayName).not.toBe("Quill Scribe");
    expect(card!.displayName).not.toBe("quill-scribe");
  });

  it("a bundled extension (present in the static manifest) NEVER falls through to the package name (AC3)", () => {
    // The manifest tier is the guarantee for a bundled package with no catalog
    // display_name — the package name must not appear as the title.
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: PKG, display_name: undefined as never }),
      { manifestDisplayName: MANIFEST_NAME },
    );
    expect(card!.displayName).not.toBe(card!.packageName);
    expect(card!.displayName).toBe(MANIFEST_NAME);
  });

  it("falls to the package name only when neither the catalog nor the manifest supplies a name (data gap, not a routine state)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: PKG, display_name: "" as never }),
      { manifestDisplayName: null },
    );
    expect(card!.displayName).toBe(PKG);
  });

  it("un-enriched call (no manifest injected) still resolves the catalog display_name", () => {
    const card = catalogEntryToCardData(catalogEntry({ display_name: "Blog Skills" }));
    expect(card!.displayName).toBe("Blog Skills");
  });

  it("a catalog display_name that ECHOES the package name resolves the injected manifest name end-to-end (cinatra#1605 live finding)", () => {
    // The production symptom: the storefront stores the package name AS
    // display_name. The model must treat that as absent and bind the manifest
    // name, so the card title + install popup show the human name — not the pkg.
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: PKG, display_name: PKG }),
      { manifestDisplayName: MANIFEST_NAME },
    );
    expect(card!.displayName).toBe(MANIFEST_NAME);
    expect(card!.displayName).not.toBe(card!.packageName);
  });
});

describe("catalogEntryToCardData — displayName for an agent published through the FIXED publisher rebuild (cinatra#2494 AC3)", () => {
  // cinatra#2494: the agent publisher's manifest rebuild
  // (`publishAgentPackageFromGitDir` in `@cinatra-ai/agents/verdaccio/client`)
  // used to BUILD A FRESH `cinatra` block and drop a declared `displayName`
  // the same way `logo` was dropped before #2469 fixed it for that key. This
  // pins the value one hop past the carry: what
  // `carryManifestDisplayName` PRODUCES for a real source package.json is fed
  // to the card model exactly as the generator (`resolveDisplayName` in
  // `scripts/extensions/generate-extension-manifest.mjs`) would inject it —
  // `STATIC_EXTENSION_MANIFEST[pkg].displayName` → `manifestDisplayName` — and
  // asserts the card renders THAT value, never the raw package name.
  //
  // Anti-lookalike pair (shares no token with the package name/slug — see the
  // `resolveCardDisplayName` describe block above), so a resolver that leaked
  // or prettified the package name could never coincidentally pass.
  const PKG = "@cinatra-fixtures/ledger-beacon-agent";

  it("renders the carried displayName, never the package name, for a catalog entry that echoes the package identity (the live #1605 symptom)", () => {
    // A source package.json shaped exactly like an agent author's git
    // checkout — the input `publishAgentPackageFromGitDir` reads.
    const sourcePkgJson = {
      name: PKG,
      version: "1.0.0",
      cinatra: { kind: "agent", displayName: "Ledger Beacon" },
    };
    const carriedDisplayName = carryManifestDisplayName(sourcePkgJson);
    expect(carriedDisplayName).toBe("Ledger Beacon"); // the publish-side carry survived

    // The production symptom #1605 documents: the storefront catalog stores
    // the package name AS display_name for the majority of entries. The
    // manifest tier (fed by the now-fixed rebuild) is the rescue.
    const card = catalogEntryToCardData(catalogEntry({ package_name: PKG, display_name: PKG }), {
      manifestDisplayName: carriedDisplayName ?? null,
    });

    expect(card!.displayName).toBe("Ledger Beacon");
    expect(card!.displayName).not.toBe(PKG);
    expect(card!.displayName).not.toBe(card!.packageName);
  });

  it("a NEGATIVE CONTROL proves the assertion is real: reverting to the pre-fix (undropped-to-dropped) manifestDisplayName falls through to the package name", () => {
    // Simulates the bug this issue fixes: the rebuild dropped displayName, so
    // the generator would have emitted `null` for this package — exactly
    // `STATIC_EXTENSION_MANIFEST[pkg].displayName` before cinatra#2494.
    const card = catalogEntryToCardData(catalogEntry({ package_name: PKG, display_name: PKG }), {
      manifestDisplayName: null,
    });
    expect(card!.displayName).toBe(PKG);
  });
});

describe("normalizeCardDescription", () => {
  it("strips a leading ATX heading marker (#…######) and trims", () => {
    expect(normalizeCardDescription("# Title rest of prose")).toBe("Title rest of prose");
    expect(normalizeCardDescription("###### Deep heading then text")).toBe(
      "Deep heading then text",
    );
    expect(normalizeCardDescription("   #   Padded heading")).toBe("Padded heading");
  });

  it("leaves a description with no leading heading untouched (aside from trimming)", () => {
    expect(normalizeCardDescription("Plain prose description")).toBe(
      "Plain prose description",
    );
    expect(normalizeCardDescription("  spaced prose  ")).toBe("spaced prose");
  });

  it("preserves a legitimate mid-text or no-space '#' (no false heading strip)", () => {
    // Requires whitespace after the hashes, so "#1 ranked" / "#hashtag" are NOT
    // ATX headings and survive intact.
    expect(normalizeCardDescription("#1 ranked outreach tool")).toBe(
      "#1 ranked outreach tool",
    );
    expect(normalizeCardDescription("Rated #1 by users")).toBe("Rated #1 by users");
    expect(normalizeCardDescription("#hashtag heavy copy")).toBe("#hashtag heavy copy");
  });

  it("collapses a heading-only / blank / non-string description to null", () => {
    expect(normalizeCardDescription("# ")).toBeNull();
    expect(normalizeCardDescription("   ")).toBeNull();
    expect(normalizeCardDescription("")).toBeNull();
    expect(normalizeCardDescription(null)).toBeNull();
    expect(normalizeCardDescription(undefined)).toBeNull();
  });
});

// cinatra#3560: the storefront flattens each README into a single-line card
// summary and emits the CUT as an HTML entity, so the raw seven-character text
// of the entity reached the card's paragraph — the framework escapes text, so
// the card drew the token's own characters and looked broken.
// normalizeCardDescription now DECODES the entities the storefront emits
// (ampersand LAST), THEN removes any markup tag, and only THEN runs its
// existing leading-heading strip and trim.
//
// ONE table enumerates every form the pipeline handles. The LAST assertion of
// the block below compares this table's named-form list against the decoder's
// OWN exported table read from the module (never restated), so a form added to
// the decoder and left out of this table fails HERE and never first in a
// picture round.
interface CardDescriptionEntityRow {
  /** The decoder's own table key, for the rows that pin a NAMED form. */
  namedForm?: string;
  what: string;
  raw: string;
  expected: string;
}

const CARD_DESCRIPTION_ENTITY_ROWS: CardDescriptionEntityRow[] = [
  {
    namedForm: "hellip",
    what: "the ellipsis the storefront emits where it cut the summary short",
    raw: "Pick a chart type (bar, line, or area),&hellip;",
    expected: "Pick a chart type (bar, line, or area),…",
  },
  {
    namedForm: "lsquo",
    what: "the left single quote",
    raw: "A &lsquo;quick start guide for every workspace",
    expected: "A ‘quick start guide for every workspace",
  },
  {
    namedForm: "rsquo",
    what: "the right single quote (the apostrophe the storefront emits)",
    raw: "Cites answers across your team&rsquo;s docs",
    expected: "Cites answers across your team’s docs",
  },
  {
    namedForm: "ldquo",
    what: "the left double quote",
    raw: "Ships with a &ldquo;batteries included preset",
    expected: "Ships with a “batteries included preset",
  },
  {
    namedForm: "rdquo",
    what: "the right double quote",
    raw: "Ships it&rdquo; and reports back",
    expected: "Ships it” and reports back",
  },
  {
    namedForm: "ndash",
    what: "the en dash",
    raw: "Refreshes every 5&ndash;10 minutes",
    expected: "Refreshes every 5–10 minutes",
  },
  {
    namedForm: "mdash",
    what: "the em dash",
    raw: "Assembles itself each quarter&mdash;export to slides",
    expected: "Assembles itself each quarter—export to slides",
  },
  {
    namedForm: "nbsp",
    what: "the non-breaking space",
    raw: "Indexes up to 10&nbsp;GB of documents",
    expected: "Indexes up to 10 GB of documents",
  },
  {
    namedForm: "lt",
    what: "the less-than, where it forms no markup tag",
    raw: "Latency &lt; 100 ms on every query",
    expected: "Latency < 100 ms on every query",
  },
  {
    namedForm: "gt",
    what: "the greater-than",
    raw: "Uptime &gt; 99.95 percent, measured monthly",
    expected: "Uptime > 99.95 percent, measured monthly",
  },
  {
    namedForm: "quot",
    what: "the quote",
    raw: "The &quot;pro&quot; tier adds audit trails",
    expected: "The \"pro\" tier adds audit trails",
  },
  {
    namedForm: "amp",
    what: "the ampersand",
    raw: "Live revenue, churn &amp; pipeline metrics",
    expected: "Live revenue, churn & pipeline metrics",
  },
  {
    what: "a DECIMAL numeric form",
    raw: "Pick a chart type (bar, line, or area),&#8230;",
    expected: "Pick a chart type (bar, line, or area),…",
  },
  {
    what: "a HEXADECIMAL numeric form",
    raw: "Pick a chart type (bar, line, or area),&#x2026;",
    expected: "Pick a chart type (bar, line, or area),…",
  },
  {
    what:
      "a DOUBLE-ENCODED ampersand sequence — the expectation IS the literal " +
      "text a reader would see, never a character the storefront did not send, " +
      "and the decoded ampersand is never re-read as another entity",
    raw: "Cut short right here&amp;hellip;",
    expected: "Cut short right here&hellip;",
  },
  {
    what: "an OUT-OF-RANGE numeric token — left exactly as it stands, never thrown on",
    raw: "&#1114112; is past the last code point and stays put",
    expected: "&#1114112; is past the last code point and stays put",
  },
  {
    what: "a SURROGATE-RANGE numeric token — left exactly as it stands",
    raw: "&#xD800; is a lone surrogate and stays put",
    expected: "&#xD800; is a lone surrogate and stays put",
  },
  {
    what:
      "an ENCODED markup tag — decoded by the entity step, then removed by the " +
      "markup step, so no markup-rendering road is ever needed on the card",
    raw: "&lt;b&gt;Bold&lt;/b&gt; summary of the tool",
    expected: "Bold summary of the tool",
  },
  {
    what:
      "a DECODED less-than that forms no tag — it survives as the character it is",
    raw: "We &lt;3 clean data pipelines",
    expected: "We <3 clean data pipelines",
  },
  {
    what:
      "a NUMERICALLY ENCODED leading heading marker — decoded first, so the " +
      "existing cinatra#205 strip removes it exactly as it removes a raw one",
    raw: "&#35; Email Outreach Agent Run an outbound email campaign from scratch.",
    expected: "Email Outreach Agent Run an outbound email campaign from scratch.",
  },
  {
    what:
      "a DOUBLE-ENCODED sequence whose ampersand arrived NUMERICALLY — the " +
      "decoded ampersand is never re-read as the start of another entity",
    raw: "Cut short right here&#38;hellip;",
    expected: "Cut short right here&hellip;",
  },
  {
    what:
      "the same, with the ampersand arriving in the HEXADECIMAL numeric shape",
    raw: "Cut short right here&#x26;hellip;",
    expected: "Cut short right here&hellip;",
  },
  {
    what: "a ZERO-PADDED decimal numeric form — a valid code point, decoded",
    raw: "Pick a chart type (bar, line, or area),&#00008230;",
    expected: "Pick a chart type (bar, line, or area),…",
  },
  {
    what:
      "a ZERO-PADDED hexadecimal numeric form — a valid code point, decoded",
    raw: "Pick a chart type (bar, line, or area),&#x0002026;",
    expected: "Pick a chart type (bar, line, or area),…",
  },
];

// Any entity token still standing in a mapped description, in any shape.
const ANY_ENTITY_TOKEN_RE = /&(?:[a-zA-Z]{2,8}|#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6});/;

describe("normalizeCardDescription — entity + markup normalization (cinatra#3560)", () => {
  for (const row of CARD_DESCRIPTION_ENTITY_ROWS) {
    it(`maps ${row.what}`, () => {
      expect(normalizeCardDescription(row.raw)).toBe(row.expected);
    });
  }

  it("enumerates EVERY named form the decoder's own exported table carries — read from the module, never restated", () => {
    const pinnedByThisTable = Array.from(
      new Set(
        CARD_DESCRIPTION_ENTITY_ROWS.flatMap((row) =>
          row.namedForm ? [row.namedForm] : [],
        ),
      ),
    ).sort();
    expect(pinnedByThisTable).toEqual(
      Object.keys(CARD_DESCRIPTION_NAMED_ENTITIES).sort(),
    );
  });
});

describe("catalogEntryToCardData — the mapped listing description holds plain text (cinatra#3560)", () => {
  // The end-to-end reading the issue asks for, taken through the ONE mapper the
  // browse loader actually calls for every storefront listing.
  it("a catalogue description ENDING in the ellipsis entity maps to the character, with no entity token left", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        description:
          "Render any metric as a chart: pick the type (bar, line, or area),&hellip;",
      }),
    );
    expect(card!.description).toBe(
      "Render any metric as a chart: pick the type (bar, line, or area),…",
    );
    expect(card!.description).not.toContain("&hellip;");
    expect(card!.description).not.toMatch(ANY_ENTITY_TOKEN_RE);
  });

  it("a catalogue description carrying the ampersand entity maps to the character, with no entity token left", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        description: "Live revenue, churn &amp; pipeline metrics on one board",
      }),
    );
    expect(card!.description).toBe(
      "Live revenue, churn & pipeline metrics on one board",
    );
    expect(card!.description).not.toContain("&amp;");
    expect(card!.description).not.toMatch(ANY_ENTITY_TOKEN_RE);
  });
});

describe("resolveMarketplaceCardCta (six-state, cinatra#988)", () => {
  const card = { packageVersion: "2.0.0" };

  it("not installed → install (enabled when registry connected, disabled when not)", () => {
    expect(resolveMarketplaceCardCta(card, undefined, true, "compatible")).toEqual({ state: "install", disabled: false });
    expect(resolveMarketplaceCardCta(card, undefined, false, "compatible")).toEqual({ state: "install", disabled: true });
  });

  it("not installed + undeclared ABI (unknown) stays installable — exactly as lenient as the install gate", () => {
    expect(resolveMarketplaceCardCta(card, undefined, true, "unknown")).toEqual({ state: "install", disabled: false });
  });

  it("not installed + incompatible ABI → incompatible install (never softer than the install gate)", () => {
    expect(resolveMarketplaceCardCta(card, undefined, true, "incompatible")).toEqual({
      state: "incompatible",
      blockedAction: "install",
    });
    // Registry state cannot soften/override the ABI refusal.
    expect(resolveMarketplaceCardCta(card, undefined, false, "incompatible")).toEqual({
      state: "incompatible",
      blockedAction: "install",
    });
  });

  it("installed older + incompatible NEWER catalog version → incompatible update (the update gate refusal)", () => {
    // Updating would fetch + activate the incompatible catalog version, so an
    // enabled Update would be softer than the gate — grey it out too.
    expect(resolveMarketplaceCardCta(card, { version: "1.0.0", isArchived: false }, true, "incompatible")).toEqual({
      state: "incompatible",
      blockedAction: "update",
    });
  });

  it("incompatible never gates actionless/no-new-version states — restore + installed keep their state", () => {
    // Restore reactivates the ALREADY-INSTALLED version, so the CATALOG version's
    // ABI verdict is irrelevant to it (#2333: the reactivation is not purely a DB
    // write — a connector restore re-activates its existing finalized digest —
    // but no NEW version is installed, which is what the gate turns on).
    // Installed has no action to gate.
    expect(resolveMarketplaceCardCta(card, { version: "1.0.0", isArchived: true }, true, "incompatible")).toEqual({
      state: "restore",
    });
    expect(resolveMarketplaceCardCta(card, { version: "2.0.0", isArchived: false }, true, "incompatible")).toEqual({
      state: "installed",
    });
  });

  it("archived → restore (registry-independent)", () => {
    expect(resolveMarketplaceCardCta(card, { version: "1.0.0", isArchived: true }, false, "compatible")).toEqual({
      state: "restore",
    });
  });

  it("installed older → update (disabled when registry not connected)", () => {
    expect(resolveMarketplaceCardCta(card, { version: "1.0.0", isArchived: false }, true, "compatible")).toEqual({
      state: "update",
      disabled: false,
    });
    expect(resolveMarketplaceCardCta(card, { version: "1.0.0", isArchived: false }, false, "compatible")).toEqual({
      state: "update",
      disabled: true,
    });
  });

  it("installed current/newer → installed (no spurious update for a prerelease catalog version)", () => {
    expect(resolveMarketplaceCardCta(card, { version: "2.0.0", isArchived: false }, true, "compatible")).toEqual({
      state: "installed",
    });
    // Installed stable 2.0.0; catalog shows 2.0.0-rc.1 (a prerelease) → NOT an update.
    expect(
      resolveMarketplaceCardCta({ packageVersion: "2.0.0-rc.1" }, { version: "2.0.0", isArchived: false }, true, "compatible"),
    ).toEqual({ state: "installed" });
  });
});

describe("catalogEntryToCardData — publisher/vendor block (§IV publisher line, cinatra#988)", () => {
  it("maps a full vendor block (name + store URL)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        vendor: { name: "Foundry", slug: "foundry", store_url: "https://marketplace.cinatra.ai/store/foundry" },
      }),
    );
    expect(card!.vendor).toEqual({
      name: "Foundry",
      storeUrl: "https://marketplace.cinatra.ai/store/foundry",
    });
  });

  it("NEVER substitutes the slug for a blank name — a nameless vendor degrades to null (cinatra#1528)", () => {
    // The retired `name ?? slug` fallback rendered the machine slug as the
    // vendor. A blank name now degrades to null and the §I render resolves that
    // to the explicit missing-vendor placeholder — the slug is never the label.
    const card = catalogEntryToCardData(
      catalogEntry({ vendor: { name: "  ", slug: "machine-slug-sentinel", store_url: null } }),
    );
    expect(card!.vendor).toBeNull();
  });

  it("keeps only the human name (slug ignored) when both are present", () => {
    const card = catalogEntryToCardData(
      catalogEntry({
        vendor: { name: "Foundry", slug: "machine-slug-sentinel", store_url: null },
      }),
    );
    expect(card!.vendor).toEqual({ name: "Foundry", storeUrl: null });
  });

  it("drops the store URL along with the block when the name is absent (a nameless vendor is never linked)", () => {
    expect(
      catalogEntryToCardData(
        catalogEntry({ vendor: { name: " ", slug: "machine-slug-sentinel", store_url: "https://x" } }),
      )!.vendor,
    ).toBeNull();
  });

  it("degrades to null (no publisher line vendor) when the catalog omits or blanks the block", () => {
    expect(catalogEntryToCardData(catalogEntry())!.vendor).toBeNull();
    expect(catalogEntryToCardData(catalogEntry({ vendor: null }))!.vendor).toBeNull();
    expect(
      catalogEntryToCardData(catalogEntry({ vendor: { name: " ", slug: "", store_url: "x" } }))!.vendor,
    ).toBeNull();
  });
});

describe("resolveCardPriceLabel (§IV price row, cinatra#988)", () => {
  it("maps the three commerce variants to the spec price strings", () => {
    expect(resolveCardPriceLabel({ text: "Open source", variant: "oss" })).toBe("Free, Open Source");
    expect(resolveCardPriceLabel({ text: "Free", variant: "free" })).toBe("Free");
    expect(resolveCardPriceLabel({ text: "$9/mo", variant: "price" })).toBe("$9/mo");
  });

  it("renders no price row for a badge-less card (wire defence)", () => {
    expect(resolveCardPriceLabel(null)).toBeNull();
  });
});

describe("marketplaceDetailHref", () => {
  it("drops the leading @ for the detail route", () => {
    expect(marketplaceDetailHref("@cinatra-ai/foo")).toBe("/configuration/marketplace/cinatra-ai/foo");
  });
});

// ---------------------------------------------------------------------------
// cinatra#1325 — the card icon resolves the SAME chain /connectors uses:
//   manifest.logo → client icon map → catalog icon_url → vendor logo → kind emblem
// ---------------------------------------------------------------------------

describe("safeManifestLogoSrc — the extension's own logo guard (cinatra#1325)", () => {
  it("passes the exact sanitized inline-SVG data URI the manifest generator emits", () => {
    expect(safeManifestLogoSrc(LOGO_DATA_URI)).toBe(LOGO_DATA_URI);
  });

  it("passes a plain http(s) hosted logo URL", () => {
    expect(safeManifestLogoSrc("https://assets.example/logo.svg")).toBe(
      "https://assets.example/logo.svg",
    );
  });

  it("REJECTS a bare/arbitrary data: payload — only the bounded image/svg+xml;base64 form is trusted", () => {
    expect(safeManifestLogoSrc("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeManifestLogoSrc("data:image/svg+xml,<svg/>")).toBeNull(); // not base64-marked
    expect(safeManifestLogoSrc("data:application/octet-stream;base64,AAAA")).toBeNull();
  });

  it("REJECTS an active/dangerous scheme and blank/non-string input", () => {
    expect(safeManifestLogoSrc("javascript:alert(1)")).toBeNull();
    expect(safeManifestLogoSrc("not a url")).toBeNull();
    expect(safeManifestLogoSrc("   ")).toBeNull();
    expect(safeManifestLogoSrc(null)).toBeNull();
    expect(safeManifestLogoSrc(42)).toBeNull();
  });
});

describe("deriveIconSlug — the client-icon-map key (cinatra#1325)", () => {
  it("strips the npm scope to the /connectors + ICON_BY_SLUG slug", () => {
    expect(deriveIconSlug("@cinatra-ai/youtube-connector")).toBe("youtube-connector");
    expect(deriveIconSlug("@cinatra-ai/linkedin-connector")).toBe("linkedin-connector");
  });

  it("returns a bare (unscoped) name as-is and degrades garbage to null", () => {
    expect(deriveIconSlug("plane-connector")).toBe("plane-connector");
    expect(deriveIconSlug("")).toBeNull();
    expect(deriveIconSlug("   ")).toBeNull();
    expect(deriveIconSlug("@cinatra-ai/")).toBeNull();
  });
});

describe("catalogEntryToCardData — cinatra#1325 icon-chain enrichment", () => {
  it("populates manifestLogoUrl from the injected manifest.logo + iconSlug from the package name", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: "@cinatra-ai/youtube-connector", kind_slug: "connector" }),
      { manifestLogo: LOGO_DATA_URI },
    );
    expect(card!.manifestLogoUrl).toBe(LOGO_DATA_URI);
    expect(card!.iconSlug).toBe("youtube-connector");
  });

  it("leaves manifestLogoUrl null when no manifest.logo is injected (un-enriched / storefront-only)", () => {
    const card = catalogEntryToCardData(
      catalogEntry({ package_name: "@cinatra-ai/youtube-connector" }),
    );
    expect(card!.manifestLogoUrl).toBeNull();
    expect(card!.iconSlug).toBe("youtube-connector");
  });

  it("guards an injected manifest.logo through safeManifestLogoSrc (a bad scheme → null)", () => {
    const card = catalogEntryToCardData(catalogEntry(), {
      manifestLogo: "javascript:alert(1)",
    });
    expect(card!.manifestLogoUrl).toBeNull();
  });
});

describe("resolveCardIconChain — the explicit fallback order (cinatra#1325)", () => {
  function card(over: Partial<MarketplaceCardData> = {}): MarketplaceCardData {
    return { ...catalogEntryToCardData(catalogEntry())!, ...over };
  }

  // TIER 1: manifest.logo — first in EVERY branch.
  it("puts manifest.logo first when there is no client icon (tier 1 → catalog → vendor)", () => {
    const chain = resolveCardIconChain(
      card({
        manifestLogoUrl: LOGO_DATA_URI,
        iconUrl: "https://a.example/catalog.png",
        vendorLogoUrl: "https://a.example/vendor.png",
      }),
      { hasClientIcon: false },
    );
    expect(chain.imageSrcs).toEqual([
      LOGO_DATA_URI,
      "https://a.example/catalog.png",
      "https://a.example/vendor.png",
    ]);
    expect(chain.emblem).toBe("first-letter");
  });

  // TIER 2: client icon map — BEATS catalog icon_url + vendor logo.
  it("drops the catalog + vendor <img> tiers when a client icon exists — the client icon wins over catalog", () => {
    const chain = resolveCardIconChain(
      card({
        manifestLogoUrl: null,
        iconUrl: "https://a.example/catalog.png",
        vendorLogoUrl: "https://a.example/vendor.png",
      }),
      { hasClientIcon: true },
    );
    expect(chain.imageSrcs).toEqual([]); // catalog/vendor unreachable behind the client-icon node
    expect(chain.emblem).toBe("client-icon");
  });

  it("keeps manifest.logo above the client icon (tier 1 → tier 2 terminal)", () => {
    const chain = resolveCardIconChain(
      card({ manifestLogoUrl: LOGO_DATA_URI, iconUrl: "https://a.example/catalog.png" }),
      { hasClientIcon: true },
    );
    expect(chain.imageSrcs).toEqual([LOGO_DATA_URI]);
    expect(chain.emblem).toBe("client-icon");
  });

  // TIER 3/4: catalog icon → vendor logo (legacy chain), guarded to http(s).
  it("falls to catalog icon then vendor logo, http(s)-guarded, then the first letter", () => {
    const chain = resolveCardIconChain(
      card({
        manifestLogoUrl: null,
        iconUrl: "https://a.example/catalog.png",
        vendorLogoUrl: "ftp://nope/vendor.png",
      }),
      { hasClientIcon: false },
    );
    expect(chain.imageSrcs).toEqual(["https://a.example/catalog.png"]); // non-http(s) vendor dropped
    expect(chain.emblem).toBe("first-letter");
  });

  // TIER 5: the first letter of the name (cinatra#4517) — the guaranteed tail when nothing else resolves.
  it("degrades to the first letter with no img candidates when every URL tier is empty (AC#4)", () => {
    const chain = resolveCardIconChain(
      card({ manifestLogoUrl: null, iconUrl: null, vendorLogoUrl: null }),
      { hasClientIcon: false },
    );
    expect(chain.imageSrcs).toEqual([]);
    expect(chain.emblem).toBe("first-letter");
  });

  it("re-guards manifest.logo inside the resolver (a fixture-supplied bad value is dropped)", () => {
    const chain = resolveCardIconChain(
      { manifestLogoUrl: "data:text/html;base64,PHN2Zy8+", iconUrl: null, vendorLogoUrl: null },
      { hasClientIcon: false },
    );
    expect(chain.imageSrcs).toEqual([]);
  });

  it("DEDUPES a shared URL across tiers so the progressive fallback can't stall on it (codex round-1)", () => {
    // catalog icon_url === vendor_logo_url (a common storefront shape): a naive
    // chain would be [X, X] and the second onError could never fire (same key +
    // src → node reused), stalling on a dead image. The chain must be [X] so the
    // single failure advances straight to the first letter.
    const chain = resolveCardIconChain(
      card({
        manifestLogoUrl: null,
        iconUrl: "https://a.example/same.png",
        vendorLogoUrl: "https://a.example/same.png",
      }),
      { hasClientIcon: false },
    );
    expect(chain.imageSrcs).toEqual(["https://a.example/same.png"]);
    expect(chain.emblem).toBe("first-letter");
  });
});

// ---------------------------------------------------------------------------
// cinatra#2698 (S4, change 3) — REVERSE INSTALLS ARE REFUSED, so the card never
// offers one. Where the package's EFFECTIVE row is a live workspace row the
// existing disabled "Installed" pill states the reach, and every install /
// update / restore action is withheld from anyone who cannot act on that row.
// No new control and no new CTA state: the drawing (§IV) is untouched.
// ---------------------------------------------------------------------------
describe("cinatra#2698 — the workspace-reach CTA", () => {
  const listing = { packageVersion: "2.0.0" } as const;

  it("labels the reach the install was made at", () => {
    expect(workspaceReachLabel("workspace")).toBe("Installed (Workspace: All)");
    expect(workspaceReachLabel("admin")).toBe("Installed (Workspace: Admins only)");
  });

  it("an organization admin sees Installed with the reach — no install action", () => {
    const cta = resolveMarketplaceCardCta(
      listing,
      { version: "1.0.0", isArchived: false, workspaceReach: "workspace" },
      true,
      "compatible",
      false,
    );
    // A NEWER catalog version is on offer, and it is still NOT an Update: this
    // administrator cannot act on the app-wide row at all.
    expect(cta).toEqual({ state: "installed", workspaceReach: "workspace" });
  });

  it("an organization admin whose OWN row was superseded is not offered Restore", () => {
    // The superseded row is archived, so the template-derived map would have
    // said "restore" — which is exactly the reverse install the server refuses.
    const cta = resolveMarketplaceCardCta(
      listing,
      { version: "1.0.0", isArchived: true, workspaceReach: "admin" },
      true,
      "compatible",
      false,
    );
    expect(cta).toEqual({ state: "installed", workspaceReach: "admin" });
  });

  it("a PLATFORM ADMIN keeps the ordinary states — they can act on the row", () => {
    const cta = resolveMarketplaceCardCta(
      listing,
      { version: "1.0.0", isArchived: false, workspaceReach: "workspace" },
      true,
      "compatible",
      true,
    );
    expect(cta).toEqual({ state: "update", disabled: false });
  });

  it("a platform admin on the current version sees the reach on the Installed pill", () => {
    const cta = resolveMarketplaceCardCta(
      { packageVersion: "1.0.0" },
      { version: "1.0.0", isArchived: false, workspaceReach: "admin" },
      true,
      "compatible",
      true,
    );
    expect(cta).toEqual({ state: "installed", workspaceReach: "admin" });
  });

  it("an ORGANIZATION-anchored install is completely unchanged", () => {
    expect(
      resolveMarketplaceCardCta(listing, { version: "1.0.0", isArchived: false }, true, "compatible"),
    ).toEqual({ state: "update", disabled: false });
    expect(
      resolveMarketplaceCardCta(listing, { version: "1.0.0", isArchived: true }, true, "compatible"),
    ).toEqual({ state: "restore" });
    expect(
      resolveMarketplaceCardCta(listing, undefined, true, "compatible"),
    ).toEqual({ state: "install", disabled: false });
  });
});

// ---------------------------------------------------------------------------
// cinatra#2944 — the browse card's install state follows the run gate's truth.
//
// The template-derived install map grandfathers a catalog package with NO
// canonical installed row to "installed", while the run gate proves the same
// package NOT installed (a `guardedOptional` catalog record with no canonical
// row). The two surfaces are reconciled by feeding the GATE's own verdict —
// `resolveAgentRunAvailability`, imported here rather than restated — into the
// map before the CTA is resolved.
// ---------------------------------------------------------------------------
describe("applyRunGateInstallTruth (cinatra#2944)", () => {
  const PACKAGE = "@cinatra-ai/blog-draft-writer-agent";

  /** The exact record shape from the issue: a catalog-governed opt-in package. */
  const catalog = {
    [PACKAGE]: {
      packageName: PACKAGE,
      kind: "agent",
      version: "0.3.0",
      resolution: "guardedOptional",
      dependencies: [],
      displayName: "Blog Draft Writer",
    },
  } as unknown as AgentCatalogView;

  /** The gate's verdict for this package at a given canonical status. */
  function availability(effectiveStatus: "active" | "archived" | undefined) {
    return new Map([
      [
        PACKAGE,
        resolveAgentRunAvailability({
          packageName: PACKAGE,
          effectiveStatus,
          templateVersion: "0.3.0",
          catalog,
          statusOf: () => undefined,
          isBlockingEdge: () => false,
        }),
      ],
    ]);
  }

  function templateDerivedMap() {
    return new Map<
      string,
      { version: string; isArchived: boolean; workspaceReach?: "workspace" | "admin" }
    >([[PACKAGE, { version: "0.3.0", isArchived: false }]]);
  }

  it("offers the install control for a guardedOptional package with zero installed rows", () => {
    // The gate refuses the run of this package as "not-installed".
    expect(availability(undefined).get(PACKAGE)).toEqual({
      state: "not-installed",
      displayName: "Blog Draft Writer",
    });

    const installedVersionByName = templateDerivedMap();
    applyRunGateInstallTruth(installedVersionByName, availability(undefined));

    expect(installedVersionByName.has(PACKAGE)).toBe(false);
    expect(
      resolveMarketplaceCardCta(
        { packageVersion: "0.3.0" } as MarketplaceCardData,
        installedVersionByName.get(PACKAGE),
        true,
        "compatible",
      ),
    ).toEqual({ state: "install", disabled: false });
  });

  it("keeps Installed when a canonical installed row is present", () => {
    expect(availability("active").get(PACKAGE)).toEqual({ state: "runnable" });

    const installedVersionByName = templateDerivedMap();
    applyRunGateInstallTruth(installedVersionByName, availability("active"));

    expect(installedVersionByName.get(PACKAGE)).toEqual({ version: "0.3.0", isArchived: false });
    expect(
      resolveMarketplaceCardCta(
        { packageVersion: "0.3.0" } as MarketplaceCardData,
        installedVersionByName.get(PACKAGE),
        true,
        "compatible",
      ),
    ).toEqual({ state: "installed" });
  });

  it("leaves an archived row alone (the gate proves archived, not absent)", () => {
    expect(availability("archived").get(PACKAGE)).toEqual({ state: "archived" });

    const installedVersionByName = new Map<
      string,
      { version: string; isArchived: boolean; workspaceReach?: "workspace" | "admin" }
    >([[PACKAGE, { version: "0.3.0", isArchived: true }]]);
    applyRunGateInstallTruth(installedVersionByName, availability("archived"));

    expect(
      resolveMarketplaceCardCta(
        { packageVersion: "0.3.0" } as MarketplaceCardData,
        installedVersionByName.get(PACKAGE),
        true,
        "compatible",
      ),
    ).toEqual({ state: "restore" });
  });
});
