import { afterEach, expect, it, vi } from "vitest";
import {
  getConnectorDescriptorByPackageId, getConnectorDescriptorBySlug, listConnectorDescriptors,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import "@/lib/generated/extensions.server";

vi.mock("server-only", () => ({}));

const key = Symbol.for("cinatra.built-in-connector-descriptors");
const host = globalThis as Record<symbol, unknown>;
// What the build publishes. The made-up connectors stand beside it, and it is put back after each test.
const published = host[key] as unknown[];
const first = {
  packageId: "@one/first", slug: "first", displayName: "First", setupSubroute: "setup",
  mcpPrimitivePrefixes: ["first_"],
};
const second = {
  packageId: "@two/second", slug: "second", displayName: "Second", setupSubroute: "setup",
  mcpPrimitivePrefixes: ["second_"],
};

afterEach(() => {
  host[key] = published;
});

it("loads the generated descriptors with the server map", async () => {
  vi.resetModules();
  delete host[key];
  await import("@/lib/generated/extensions.server");
  expect(host[key]).toBeInstanceOf(Array);
});

it("includes published descriptors in all three lookups", () => {
  host[key] = [...published, second, first];
  expect(getConnectorDescriptorByPackageId(second.packageId)).toEqual(second);
  expect(getConnectorDescriptorBySlug(first.slug)).toEqual(first);
  const row = listConnectorDescriptors().find((d) => d.packageId === first.packageId)!;
  expect(row).toEqual(first);
  row.mcpPrimitivePrefixes.push("changed_");
  expect(first.mcpPrimitivePrefixes).toEqual(["first_"]);
});

it("checks setup loaders for published connectors", async () => {
  vi.resetModules();
  const { assertSetupPagesParityWithCatalog } = await import("@/lib/connector-setup-pages");
  const { GENERATED_CONNECTOR_SETUP_PAGES: loaders } = await import("@/lib/generated/connector-setup-pages");
  const { slugRequiresSetupPageLoader, getConnectorSetupHref } = await import("@/lib/connectors-registry.server");
  host[key] = [...published, first];
  // Asked for the made-up connector alone: a tree with only the required extensions has no loader for some hand entries.
  const check = () => assertSetupPagesParityWithCatalog((slug) => slug === first.slug && slugRequiresSetupPageLoader(slug));
  expect(check).toThrow('descriptor for "first" has no generated setup-page loader');
  loaders[first.slug] = Object.values(loaders)[0];
  try {
    expect(check).not.toThrow();
    expect(getConnectorSetupHref(first.slug)).toBe("/connectors/one/first/setup");
    const { buildCatalogCapabilityKeyResolver } = await import("@/lib/connector-inventory.server");
    const resolve = await buildCatalogCapabilityKeyResolver();
    expect(resolve("first_list")).toBe(first.slug);
  } finally {
    delete loaders[first.slug];
  }
});

// red-first-pin: has one loader per setup page
it("has one loader per setup page", async () => {
  const { STATIC_EXTENSION_RECORDS } = await import("@/lib/generated/extensions.server");
  const { GENERATED_CONNECTOR_SETUP_PAGES: loaders } = await import("@/lib/generated/connector-setup-pages");
  const pages = STATIC_EXTENSION_RECORDS
    .filter((r) => r.kind === "connector" && r.hasSetupPage)
    .map((r) => [r.packageName.slice(r.packageName.lastIndexOf("/") + 1), `${r.packageName}/setup-page`]);
  // A loader that the image always carries does not name its module.
  const targets = Object.entries(loaders).map(([slug, entry]) => {
    const specifier = (entry.load as { specifier?: string }).specifier;
    return [slug, specifier ?? pages.find(([page]) => page === slug)?.[1]];
  });
  expect(targets.sort()).toEqual(pages.sort());
});
