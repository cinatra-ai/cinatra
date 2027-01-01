// A `schema-config` connector (model B) ships NO React setup page — the host
// renders it from `cinatra.configSchema`. This test locks that such a connector
// is LISTABLE / REGISTERABLE through the server registry WITHOUT a setup-page
// loader entry, while bundled-react connectors still resolve their loader.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Two real catalog connectors that ship a React setup page, taken from the
// generated map of page loaders (the parity assertion below reads the same map),
// so this file names none itself. FORM is marked as schema-config in the static
// manifest: its loader exists, and the registry must leave it out all the same.
// PAGE stays bundled-react. The registry reads `uiSurface` from this manifest to
// decide whether a loader is required. All other connectors are read as the build
// recorded them.
const { FORM, PAGE } = await vi.hoisted(async () => {
  const { GENERATED_CONNECTOR_SETUP_PAGES } = await import("@/lib/generated/connector-setup-pages");
  const { getConnectorDescriptorBySlug } = await import("@cinatra-ai/connectors-catalog/descriptors.mjs");
  const [form, page] = Object.keys(GENERATED_CONNECTOR_SETUP_PAGES).map((slug) => ({
    slug,
    packageId: getConnectorDescriptorBySlug(slug)?.packageId ?? "",
  }));
  const none = { slug: "", packageId: "" };
  return { FORM: form ?? none, PAGE: page ?? none };
});

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  STATIC_EXTENSION_MANIFEST: {
    ...(await importOriginal<typeof import("@/lib/generated/extensions.server")>()).STATIC_EXTENSION_MANIFEST,
    "@example/example-form-connector": {
      packageName: "@example/example-form-connector",
      uiSurface: "schema-config",
      configSchema: {
        fields: [{ kind: "secret", key: "apiKey", label: "API key" }],
      },
      requestedHostPorts: ["ui", "secrets"],
    },
    [FORM.packageId]: {
      packageName: FORM.packageId,
      uiSurface: "schema-config",
      configSchema: {
        fields: [{ kind: "secret", key: "apiKey", label: "API key" }],
      },
      requestedHostPorts: ["ui", "secrets"],
    },
    [PAGE.packageId]: {
      packageName: PAGE.packageId,
      uiSurface: "bundled-react",
      configSchema: null,
      requestedHostPorts: [],
    },
  },
}));

import {
  connectorRequiresSetupPageLoader,
  slugRequiresSetupPageLoader,
  getConnectorRegistryEntryBySlug,
  getConnectorRegistryEntryByPackageId,
  listConnectorRegistryEntries,
} from "@/lib/connectors-registry.server";
import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { assertSetupPagesParityWithCatalog, hasConnectorSetupPage } from "@/lib/connector-setup-pages";

describe("schema-config connectors are listable without a setup-page loader", () => {
  it("the build ships a React setup page for both connectors this file takes", () => {
    expect(FORM.packageId).toContain("/");
    expect(PAGE.packageId).toContain("/");
    expect(hasConnectorSetupPage(FORM.slug)).toBe(true);
    expect(hasConnectorSetupPage(PAGE.slug)).toBe(true);
  });

  it("a schema-config descriptor reports it needs no React loader", () => {
    expect(connectorRequiresSetupPageLoader(FORM.packageId)).toBe(false);
    expect(slugRequiresSetupPageLoader(FORM.slug)).toBe(false);
  });

  it("a bundled-react descriptor still reports it needs a React loader", () => {
    expect(connectorRequiresSetupPageLoader(PAGE.packageId)).toBe(true);
    expect(slugRequiresSetupPageLoader(PAGE.slug)).toBe(true);
  });

  it("a connector the static manifest does not cover defaults to needing a loader", () => {
    expect(connectorRequiresSetupPageLoader("@cinatra-ai/unmapped-connector")).toBe(true);
  });

  it("registers a schema-config connector with loadSetupPage === null (no throw)", () => {
    const bySlug = getConnectorRegistryEntryBySlug(FORM.slug);
    expect(bySlug).toBeDefined();
    expect(bySlug?.loadSetupPage).toBeNull();

    const byPackageId = getConnectorRegistryEntryByPackageId(FORM.packageId);
    expect(byPackageId).toBeDefined();
    expect(byPackageId?.loadSetupPage).toBeNull();
  });

  it("still resolves a real loader for a bundled-react connector", () => {
    const entry = getConnectorRegistryEntryBySlug(PAGE.slug);
    expect(entry).toBeDefined();
    expect(typeof entry?.loadSetupPage).toBe("function");
  });

  it("lists the full catalog without throwing on the schema-config connector", () => {
    const entries = listConnectorRegistryEntries();
    const form = entries.find((e) => e.slug === FORM.slug);
    expect(form, "the schema-config connector is listed").toBeDefined();
    expect(form?.loadSetupPage).toBeNull();
    // The loaderless schema-config connector does not break listing the rest.
    expect(entries.map((e) => e.slug)).toEqual(listConnectorDescriptors().map((d) => d.slug));
    expect(entries.length).toBeGreaterThan(1);
  });

  it("registers a schema-config connector that the build publishes without a hand entry", () => {
    // red-first-expect: expected undefined to be defined
    const host = globalThis as Record<symbol, unknown>;
    const key = Symbol.for("cinatra.built-in-connector-descriptors");
    const published = host[key] as unknown[] | undefined;
    host[key] = [...(published ?? []), {
      packageId: "@example/example-form-connector", slug: "example-form-connector", displayName: "Example form",
      setupSubroute: "setup", mcpPrimitivePrefixes: [],
    }];
    try {
      const entry = getConnectorRegistryEntryBySlug("example-form-connector");
      expect(entry).toBeDefined();
      expect(entry?.loadSetupPage).toBeNull();
      // It has no loader in the generated map, unlike FORM: listing keeps it all the same.
      const listed = listConnectorRegistryEntries().find((e) => e.slug === "example-form-connector");
      expect(listed, "the connector without a loader is listed").toBeDefined();
      expect(listed?.loadSetupPage).toBeNull();
      expect(() => assertSetupPagesParityWithCatalog(slugRequiresSetupPageLoader)).not.toThrow();
    } finally {
      if (published === undefined) delete host[key];
      else host[key] = published;
    }
  });

  it("setup-page parity is satisfied when the schema-config connector is exempt", () => {
    // With FORM marked schema-config, removing its loader entry would still
    // pass parity because the predicate exempts it.
    expect(() =>
      assertSetupPagesParityWithCatalog(slugRequiresSetupPageLoader),
    ).not.toThrow();
  });
});
