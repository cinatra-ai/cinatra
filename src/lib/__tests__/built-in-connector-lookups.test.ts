import { afterEach, expect, it, vi } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";
import {
  getConnectorDescriptorByPackageId, getConnectorDescriptorBySlug, listConnectorDescriptors,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: vi.fn(),
}));

const key = Symbol.for("cinatra.built-in-connector-descriptors");
const host = globalThis as Record<symbol, unknown>;
const previous = host[key];
const owner = {
  packageId: "@one/owner", slug: "owner", displayName: "Owner", setupSubroute: "setup",
  mcpPrimitivePrefixes: ["owner_"], connectionConfigurationOnly: true,
};
const consumer = {
  packageId: "@two/consumer", slug: "consumer", displayName: "Consumer", setupSubroute: "setup",
  mcpPrimitivePrefixes: ["consumer_"], consumesConnectionFrom: owner.packageId,
};

afterEach(() => {
  if (previous === undefined) delete host[key];
  else host[key] = previous;
  vi.doUnmock("@/lib/generated/extensions.server");
});

it("loads the generated descriptors with the server map", async () => {
  vi.resetModules();
  delete host[key];
  await import("@/lib/generated/extensions.server");
  expect(host[key]).toBeInstanceOf(Array);
});

it("includes published descriptors in all three lookups", () => {
  host[key] = [consumer, owner];
  expect(getConnectorDescriptorByPackageId(consumer.packageId)).toEqual(consumer);
  expect(getConnectorDescriptorBySlug(owner.slug)).toEqual(owner);
  const row = listConnectorDescriptors().find((d) => d.packageId === owner.packageId)!;
  expect(row).toEqual(owner);
  row.mcpPrimitivePrefixes.push("changed_");
  expect(owner.mcpPrimitivePrefixes).toEqual(["owner_"]);
});

it("resolves the declared package on the first connection check", async () => {
  vi.resetModules();
  delete host[key];
  vi.doMock("@/lib/generated/extensions.server", () => {
    host[key] = [consumer, owner];
    return {};
  });
  const { hasRequiredConnectorConnectionForUse, ConnectionAvailabilityUnknownError } = await import("@/lib/connection-use-gate");
  const { registerCapabilityProvider, invalidateProvidersForPackage } = await import("@/lib/extension-capabilities-registry");
  const readPresence = vi.fn(async () => ({ state: "present" }));
  registerCapabilityProvider("connection-configuration-presence", { packageName: owner.packageId, impl: { readPresence } });
  try {
    expect(getConnectorDescriptorBySlug(consumer.slug)).toBeUndefined();
    const actor = { principalType: "HumanUser", principalId: "user", organizationId: "org" } as ActorContext;
    await expect(hasRequiredConnectorConnectionForUse({ packageId: consumer.packageId, actor })).resolves.toBe(true);
    host[key] = [{ ...consumer, consumesConnectionFrom: "@other/owner" }, owner];
    await expect(hasRequiredConnectorConnectionForUse({ packageId: consumer.packageId, actor }))
      .rejects.toBeInstanceOf(ConnectionAvailabilityUnknownError);
    expect(readPresence).toHaveBeenCalledOnce();
  } finally {
    invalidateProvidersForPackage(owner.packageId);
  }
});

it("checks setup loaders for published connectors", async () => {
  vi.resetModules();
  const { assertSetupPagesParityWithCatalog } = await import("@/lib/connector-setup-pages");
  const { GENERATED_CONNECTOR_SETUP_PAGES: loaders } = await import("@/lib/generated/connector-setup-pages");
  const { slugRequiresSetupPageLoader, getConnectorSetupHref } = await import("@/lib/connectors-registry.server");
  host[key] = [owner];
  const check = () => assertSetupPagesParityWithCatalog(slugRequiresSetupPageLoader);
  expect(check).toThrow('descriptor for "owner" has no generated setup-page loader');
  loaders[owner.slug] = Object.values(loaders)[0];
  try {
    expect(check).not.toThrow();
    expect(getConnectorSetupHref(owner.slug)).toBe("/connectors/one/owner/setup");
    const { buildCatalogCapabilityKeyResolver } = await import("@/lib/connector-inventory.server");
    const resolve = await buildCatalogCapabilityKeyResolver();
    expect(resolve("owner_list")).toBe(owner.slug);
  } finally {
    delete loaders[owner.slug];
  }
});
