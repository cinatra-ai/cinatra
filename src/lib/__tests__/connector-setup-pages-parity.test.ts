// Host-side parity test between the generated extension records and the
// server-only loader map at src/lib/connector-setup-pages.ts. If a connector
// ships a setup page without a loader entry (or vice versa), this test fires
// fast at typecheck/test time instead of waiting for a runtime 404. The hand
// catalog is not a side of it: a new connector has no entry there (cinatra#5317).

import { describe, expect, it } from "vitest";
import {
  CONNECTOR_DESCRIPTORS,
  packageIdForSlug,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import {
  assertSetupPagesParityWithRecords,
  hasConnectorSetupPage,
  listConnectorSetupPageSlugs,
} from "@/lib/connector-setup-pages";
import { slugRequiresSetupPageLoader } from "@/lib/connectors-registry.server";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

describe("connector setup-page loader map parity", () => {
  it("assertSetupPagesParityWithRecords() does not throw (schema-config exempt)", () => {
    // The parity check is schema-config-aware: a connector whose static manifest
    // declares `uiSurface: "schema-config"` ships NO React page and is exempt.
    expect(() =>
      assertSetupPagesParityWithRecords(slugRequiresSetupPageLoader),
    ).not.toThrow();
  });

  it("names both packages when setup pages share a loader slug", () => {
    const first = "@one/twin-connector";
    const second = "@two/twin-connector";
    const page = Object.values(STATIC_EXTENSION_MANIFEST).find((r) => r.kind === "connector" && r.hasSetupPage)!;
    STATIC_EXTENSION_MANIFEST[first] = { ...page, packageName: first };
    STATIC_EXTENSION_MANIFEST[second] = { ...page, packageName: second };
    try {
      expect(() => assertSetupPagesParityWithRecords()).toThrow(
        `Connector setup-page drift: "${first}" and "${second}"`,
      );
    } finally {
      delete STATIC_EXTENSION_MANIFEST[first];
      delete STATIC_EXTENSION_MANIFEST[second];
    }
  });

  it("every catalog descriptor that needs a React page has a loader entry", () => {
    for (const d of CONNECTOR_DESCRIPTORS) {
      if (!slugRequiresSetupPageLoader(d.slug)) continue; // schema-config: no loader
      expect(hasConnectorSetupPage(d.slug), `loader for ${d.slug}`).toBe(true);
    }
  });

  it("the loader map holds exactly the connectors whose generated record ships a setup page", () => {
    const recordSlugs = Object.values(STATIC_EXTENSION_MANIFEST)
      .filter((r) => r.kind === "connector" && r.hasSetupPage)
      .map((r) => r.packageName.slice(r.packageName.lastIndexOf("/") + 1));
    expect([...listConnectorSetupPageSlugs()].sort()).toEqual(recordSlugs.sort());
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
