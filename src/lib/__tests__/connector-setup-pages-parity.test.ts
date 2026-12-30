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
import { GENERATED_CONNECTOR_SETUP_PAGES } from "@/lib/generated/connector-setup-pages";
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
    const withoutLoader = () =>
      listConnectorDescriptors()
        .filter((d) => slugRequiresSetupPageLoader(d.slug) && !hasConnectorSetupPage(d.slug)) // schema-config: no loader
        .map((d) => d.slug);
    expect(withoutLoader()).toEqual([]);
    // One that the build adds is read too: missed without its loader, fine with it.
    const key = Symbol.for("cinatra.built-in-connector-descriptors");
    const host = globalThis as Record<symbol, unknown>;
    const published = host[key] as unknown[] | undefined;
    host[key] = [...(published ?? []), { packageId: "@example/example-connector", slug: "example-connector", mcpPrimitivePrefixes: [] }];
    try {
      expect(withoutLoader()).toEqual(["example-connector"]);
      GENERATED_CONNECTOR_SETUP_PAGES["example-connector"] = Object.values(GENERATED_CONNECTOR_SETUP_PAGES)[0];
      expect(withoutLoader()).toEqual([]);
    } finally {
      delete GENERATED_CONNECTOR_SETUP_PAGES["example-connector"];
      if (published === undefined) delete host[key];
      else host[key] = published;
    }
  });

  it("the loader map has no entries that are not in the catalog, a connector without a hand entry included", () => {
    // red-first-expect: orphan loader example-connector
    const key = Symbol.for("cinatra.built-in-connector-descriptors");
    const host = globalThis as Record<symbol, unknown>;
    const published = host[key] as unknown[] | undefined;
    host[key] = [...(published ?? []), { packageId: "@example/example-connector", slug: "example-connector", mcpPrimitivePrefixes: [] }];
    GENERATED_CONNECTOR_SETUP_PAGES["example-connector"] = Object.values(GENERATED_CONNECTOR_SETUP_PAGES)[0];
    try {
      const catalogSlugs = new Set(listConnectorDescriptors().map((d) => d.slug));
      expect(listConnectorSetupPageSlugs()).toContain("example-connector");
      for (const loaderSlug of listConnectorSetupPageSlugs()) {
        expect(catalogSlugs.has(loaderSlug), `orphan loader ${loaderSlug}`).toBe(true);
      }
    } finally {
      delete GENERATED_CONNECTOR_SETUP_PAGES["example-connector"];
      if (published === undefined) delete host[key];
      else host[key] = published;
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
