// Host-side parity test between the CLI-safe catalog descriptors and the
// server-only loader map at src/lib/connector-setup-pages.ts. If a new
// descriptor lands without a loader entry (or vice versa), this test fires
// fast at typecheck/test time instead of waiting for a runtime 404.

import { describe, expect, it } from "vitest";
import {
  CONNECTOR_DESCRIPTORS,
  listConnectorDescriptors,
  packageIdForSlug,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import {
  assertSetupPagesParityWithCatalog,
  hasConnectorSetupPage,
  listConnectorSetupPageSlugs,
} from "@/lib/connector-setup-pages";
import { STATIC_EXTENSION_RECORDS } from "@/lib/generated/extensions.server";
import { slugRequiresSetupPageLoader } from "@/lib/connectors-registry.server";

describe("connector setup-page loader map parity", () => {
  it("assertSetupPagesParityWithCatalog() does not throw (schema-config exempt)", () => {
    // The parity check is schema-config-aware: a connector whose static manifest
    // declares `uiSurface: "schema-config"` ships NO React page and is exempt.
    expect(() =>
      assertSetupPagesParityWithCatalog(slugRequiresSetupPageLoader),
    ).not.toThrow();
  });

  it("every catalog descriptor that needs a React page has a loader entry", () => {
    for (const d of CONNECTOR_DESCRIPTORS) {
      if (!slugRequiresSetupPageLoader(d.slug)) continue; // schema-config: no loader
      expect(hasConnectorSetupPage(d.slug), `loader for ${d.slug}`).toBe(true);
    }
  });

  it("has one loader per setup page", () => {
    const pages = STATIC_EXTENSION_RECORDS
      .filter((r) => r.kind === "connector" && r.hasSetupPage)
      .map((r) => r.packageName.slice(r.packageName.lastIndexOf("/") + 1));
    expect(listConnectorSetupPageSlugs().sort()).toEqual(pages.sort());
  });

  it("the loader map has no entries that are not in the catalog", () => {
    const catalogSlugs = new Set(listConnectorDescriptors().map((d) => d.slug));
    for (const loaderSlug of listConnectorSetupPageSlugs()) {
      expect(catalogSlugs.has(loaderSlug), `orphan loader ${loaderSlug}`).toBe(
        true,
      );
    }
  });

  it("every catalog packageId is slug-derived (no hand-pinned package-name literal)", () => {
    // cinatra#35 / IOC-44: the catalog must never re-pin an extension
    // package-name literal — packageIds are derived from the slug by
    // construction, and this pins the invariant against a future raw entry
    // smuggling its own packageId past the derivation.
    expect(CONNECTOR_DESCRIPTORS.length).toBeGreaterThan(0);
    for (const d of CONNECTOR_DESCRIPTORS) {
      expect(d.packageId, `packageId for ${d.slug}`).toBe(packageIdForSlug(d.slug));
    }
  });
});
