// Plain-Node smoke test — exercises the import path that
// the @cinatra-ai/cinatra CLI's agents-install will use. Runs under vitest but
// MUST NOT transitively pull anything that requires bundler/Next.js
// resolution. If this test starts failing because some dependency leaked in,
// the catalog has been broken by the change you just made.

import { describe, expect, it } from "vitest";
import {
  CONNECTOR_DESCRIPTORS,
  getConnectorDescriptorByPackageId,
  getConnectorDescriptorBySlug,
  listConnectorDescriptors,
} from "../src/descriptors.mjs";

// Connectors that legitimately expose NO outbound MCP primitives, so their
// mcpPrimitivePrefixes array is intentionally empty: the inbound MCP-client
// registry (it registers external clients, it does not call out) and the
// embeddable assistant chat-widget connectors (no server-side primitives).
const MCP_LESS_CONNECTOR_SLUGS = new Set([
  "mcp-client-connector",
  "wordpress-assistant-connector",
  "drupal-assistant-connector",
  // LinkedIn OAuth is a pure admin credentials form (Client ID / secret); it
  // exposes no outbound MCP primitives — the per-user connect + publish
  // primitives live on @cinatra-ai/linkedin-connector.
  "linkedin-oauth-connector",
  // MCP Servers (cinatra#612) carries the external-MCP management UI as its
  // setup page — the registered external servers ARE the MCP; the connector
  // itself ships no primitives of its own (see the descriptor's comment).
  "mcp-server-connector",
]);

describe("connector descriptors (CLI-safe surface)", () => {
  it("ships the canonical 23-entry catalog", () => {
    expect(CONNECTOR_DESCRIPTORS).toHaveLength(23);
  });

  it("every descriptor has the required fields with non-empty values", () => {
    for (const d of CONNECTOR_DESCRIPTORS) {
      expect(d.packageId, `packageId for ${d.slug}`).toMatch(/^@cinatra-ai\//);
      expect(d.slug, `slug for ${d.packageId}`).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      expect(d.displayName.length).toBeGreaterThan(0);
      // cinatra#955: the catalog carries NO visibility tier — a connector's
      // scope is declared solely in its shipped cinatra/config.json. (Token
      // assembled from fragments: the completeness proof greps the tree.)
      expect(Object.hasOwn(d, "default" + "Visibility")).toBe(false);
      if (!MCP_LESS_CONNECTOR_SLUGS.has(d.slug)) {
        // Every MCP-bearing connector must ship at least one prefix; an empty
        // array here for a non-exempt slug is a real catalog regression.
        expect(
          d.mcpPrimitivePrefixes.length,
          `mcpPrimitivePrefixes for ${d.slug}`,
        ).toBeGreaterThan(0);
      }
      for (const prefix of d.mcpPrimitivePrefixes) {
        expect(prefix, `prefix for ${d.slug}`).toMatch(/_$/);
      }
      expect(d.setupSubroute).toBe("setup");
    }
  });

  it("packageId is unique across the catalog", () => {
    const ids = CONNECTOR_DESCRIPTORS.map((d) => d.packageId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("slug is unique across the catalog", () => {
    const slugs = CONNECTOR_DESCRIPTORS.map((d) => d.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it("listConnectorDescriptors returns a defensive copy", () => {
    const a = listConnectorDescriptors();
    a[0].displayName = "MUTATED";
    a[0].mcpPrimitivePrefixes.push("hacked_");
    const b = listConnectorDescriptors();
    expect(b[0].displayName).not.toBe("MUTATED");
    expect(b[0].mcpPrimitivePrefixes).not.toContain("hacked_");
  });

  it("a connector that holds no connection of its own declares the one it consumes", () => {
    // cinatra#3108. The declaration is DATA the connector ships, and the host
    // reads it generically — no connector is special-cased by name in the host,
    // so the only thing to assert here is that the data is well formed.
    const consuming = CONNECTOR_DESCRIPTORS.filter(
      (d) => d.consumesConnectionFrom !== undefined,
    );
    expect(consuming.length, "the catalog declares at least one such connector").toBeGreaterThan(0);
    const packageIds = new Set(CONNECTOR_DESCRIPTORS.map((d) => d.packageId));
    for (const d of consuming) {
      expect(typeof d.consumesConnectionFrom, `consumesConnectionFrom for ${d.slug}`).toBe("string");
      expect(packageIds.has(d.consumesConnectionFrom), `${d.slug} names a catalog connector`).toBe(true);
      expect(d.consumesConnectionFrom, `${d.slug} may not name itself`).not.toBe(d.packageId);
    }
  });

  it("lookups by packageId and slug round-trip", () => {
    for (const d of CONNECTOR_DESCRIPTORS) {
      expect(getConnectorDescriptorByPackageId(d.packageId)).toEqual(d);
      expect(getConnectorDescriptorBySlug(d.slug)).toEqual(d);
    }
    expect(getConnectorDescriptorByPackageId("@cinatra-ai/missing")).toBeUndefined();
    expect(getConnectorDescriptorBySlug("missing")).toBeUndefined();
  });
});

// Facade-primitive overrides moved OUT of the catalog (cinatra#151 Stage 4):
// the owning connector declares `cinatra.facadePrimitives` in its own
// manifest and `scripts/extensions/inventory.mjs` derives the override map
// from the extension manifests (deriveFacadePrimitiveOverrides — unit-tested
// in scripts/extensions/__tests__). The catalog names no concrete package.
