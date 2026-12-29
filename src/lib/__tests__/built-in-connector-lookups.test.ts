// red-first-pin: only hand entries are available without the static map
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_DESCRIPTORS,
  getConnectorDescriptorByPackageId,
  getConnectorDescriptorBySlug,
  listConnectorDescriptors,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import type { NormalizedExtensionRecord } from "@cinatra-ai/sdk-extensions";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";

vi.mock("server-only", () => ({}));

const key = Symbol.for("cinatra.built-in-connector-descriptors");
const host = globalThis as Record<symbol, unknown>;
let previous: unknown;

const LAMP = "@made-up/lamp-connector"; // a setup page
const FORM = "@made-up/form-connector"; // a schema-config surface, uses the connection of the next one
const KEYRING = "@made-up/keyring-connector"; // holds a configuration, no account connection
const PIPE = "@made-up/pipe-connector"; // no setup surface
const STORE_ONLY = "@made-up/store-only-connector"; // installed from a registry, not built in

function record(packageName: string, displayName: string | null, over: Partial<NormalizedExtensionRecord> = {}): NormalizedExtensionRecord {
  return {
    packageName, displayName, scope: "made-up", kind: "connector", version: "1.0.0",
    sourceDir: "", serverEntry: null, hasOas: false, hasMcpModule: false,
    hasSetupPage: true, hasSettingsPage: false, uiSurface: "bundled-react", configSchema: null,
    requestedHostPorts: [], providesExternalMcpToolbox: false, sdkAbiRange: null, dependencies: [], logo: null,
    ...over,
  };
}

const manifest = {
  [LAMP]: record(LAMP, "Lamp"),
  [FORM]: record(FORM, "Form", { hasSetupPage: false, uiSurface: "schema-config" }),
  [KEYRING]: record(KEYRING, "Keyring"),
  [PIPE]: record(PIPE, "Pipe", { hasSetupPage: false, uiSurface: null }),
};
const declarations = {
  [LAMP]: { mcpPrimitivePrefixes: ["lamp_"] },
  [FORM]: { consumesConnectionFrom: KEYRING },
  [KEYRING]: { connectionConfigurationOnly: true },
};

function registryRow(packageName: string, ownerLevel = "organization") {
  const organizationId = ownerLevel === "workspace" ? null : "org-1";
  return {
    id: `row-${packageName}`, packageName, kind: "connector", status: "active", version: "2.0.0",
    ownerLevel, ownerId: organizationId, organizationId, isDefault: true,
    source: { type: "verdaccio", packageName, version: "2.0.0" },
    connectorConnectionDeclaration: { mcpPrimitivePrefixes: ["workspace_"] },
  };
}

const rows: ReturnType<typeof registryRow>[] = [];
const store = {
  listInstalledExtensions: vi.fn(async () => rows),
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => rows.filter((r) => r.packageName === name)),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, rows.filter((r) => r.packageName === name)]))),
};
vi.mock("@cinatra-ai/extensions/canonical-store", () => store);
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  return {
    ...original,
    STATIC_EXTENSION_MANIFEST: { ...original.STATIC_EXTENSION_MANIFEST, ...manifest },
    STATIC_EXTENSION_RECORDS: Object.values(manifest),
  };
});

const runtimeCards: string[] = [];
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "absent" }),
}));
vi.mock("@/lib/extension-install-resolution", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRuntimeConnectorCardRecord: async (packageName: string) => {
    runtimeCards.push(packageName);
    return { packageName, vendor: "made-up", slug: packageName.split("/")[1], displayName: "x", logo: null, uiSurface: null };
  },
}));

const admin = {
  principalType: "HumanUser",
  principalId: "u-admin",
  organizationId: "org-1",
  orgRole: "org_admin",
  authSource: "ui",
  policyVersion: POLICY_VERSION,
} as unknown as ActorContext;

beforeEach(() => {
  previous = host[key];
  delete host[key];
  rows.length = 0;
  runtimeCards.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  if (previous === undefined) delete host[key];
  else host[key] = previous;
});

it("only hand entries are available without the static map", () => {
  expect(listConnectorDescriptors()).toEqual(CONNECTOR_DESCRIPTORS);
  expect(getConnectorDescriptorByPackageId(LAMP)).toBeUndefined();
  expect(getConnectorDescriptorBySlug("lamp-connector")).toBeUndefined();
});

it("the server map publishes every built-in connector with a setup surface when loaded", async () => {
  vi.resetModules();
  const { STATIC_EXTENSION_MANIFEST, GENERATED_CONNECTOR_CONNECTION_DECLARATIONS } =
    await vi.importActual<typeof import("@/lib/generated/extensions.server")>("@/lib/generated/extensions.server");
  const expected = Object.values(STATIC_EXTENSION_MANIFEST)
    .filter((r) => r.kind === "connector" && (r.hasSetupPage || r.uiSurface === "schema-config"))
    .map((r) => r.packageName);
  const published = host[key] as ReturnType<typeof listConnectorDescriptors>;
  expect(published).toBeDefined();
  expect(published.map((d: { packageId: string }) => d.packageId)).toEqual(expected);
  for (const d of published) {
    const declaration = GENERATED_CONNECTOR_CONNECTION_DECLARATIONS[d.packageId];
    expect(d.mcpPrimitivePrefixes).toEqual(declaration?.mcpPrimitivePrefixes ?? []);
    expect(d.consumesConnectionFrom).toBe(declaration?.consumesConnectionFrom);
    expect(d.connectionConfigurationOnly).toBe(declaration?.connectionConfigurationOnly || undefined);
  }
});

it("the connection check loads the server map itself", async () => {
  vi.resetModules();
  const { hasRequiredConnectorConnectionForUse } = await import("@/lib/connection-use-gate");
  delete host[key];
  await hasRequiredConnectorConnectionForUse({ packageId: "@made-up/unknown-connector", actor: admin }).catch(() => undefined);
  expect(host[key]).toBeDefined();
});

// red-first-expect: Cannot find package '@/lib/built-in-connector-descriptors'
describe("built-in connector lookups", () => {
  let publish: typeof import("@/lib/built-in-connector-descriptors").publishBuiltInConnectorDescriptors;

  beforeEach(async () => {
    publish = (await import("@/lib/built-in-connector-descriptors")).publishBuiltInConnectorDescriptors;
  });

  it("skips other kinds and connectors without a setup surface", () => {
    const agent = "@made-up/reader-agent";
    publish({ ...manifest, [agent]: record(agent, "Reader", { kind: "agent" }) }, declarations);
    expect(getConnectorDescriptorByPackageId(PIPE)).toBeUndefined();
    expect(getConnectorDescriptorByPackageId(agent)).toBeUndefined();
    expect(getConnectorDescriptorBySlug("form-connector")).toStrictEqual({
      packageId: FORM, slug: "form-connector", displayName: "Form", setupSubroute: "setup",
      mcpPrimitivePrefixes: [], consumesConnectionFrom: KEYRING,
    });
  });

  it("uses the build's prefixes without reading workspace installs", () => {
    rows.push(registryRow(LAMP, "workspace"));
    publish(manifest, declarations);
    const lamp = {
      packageId: LAMP, slug: "lamp-connector", displayName: "Lamp", setupSubroute: "setup",
      mcpPrimitivePrefixes: ["lamp_"],
    };
    expect(getConnectorDescriptorByPackageId(LAMP)).toStrictEqual(lamp);
    expect(getConnectorDescriptorBySlug("lamp-connector")).toStrictEqual(lamp);
    expect(listConnectorDescriptors()).toContainEqual(lamp);
    for (const read of Object.values(store)) expect(read).not.toHaveBeenCalled();
  });

  it("copies prefixes on publication and when listing connectors", () => {
    const prefixes = ["lamp_"];
    publish({ [LAMP]: record(LAMP, null) }, { [LAMP]: { mcpPrimitivePrefixes: prefixes } });
    prefixes.push("changed_");
    listConnectorDescriptors().at(-1)!.mcpPrimitivePrefixes.push("changed_");
    expect(getConnectorDescriptorByPackageId(LAMP)).toMatchObject({
      displayName: "lamp-connector", mcpPrimitivePrefixes: ["lamp_"],
    });
  });

  it("omits new connectors with shared slugs", () => {
    const ids = ["@one/twin-connector", "@two/twin-connector"];
    publish(Object.fromEntries(ids.map((id) => [id, record(id, "Twin")])), {});
    expect(listConnectorDescriptors()).toEqual(CONNECTOR_DESCRIPTORS);
    expect(getConnectorDescriptorBySlug("twin-connector")).toBeUndefined();
    for (const id of ids) expect(getConnectorDescriptorByPackageId(id)).toBeUndefined();
  });

  it("gives a hand entry's short name to no connector of another vendor", () => {
    const hand = CONNECTOR_DESCRIPTORS[0];
    const namesake = `@other/${hand.slug}`;
    // Published alone: only the rule for a hand entry's short name can leave it out.
    publish({ [namesake]: record(namesake, "Namesake") }, {});
    expect(listConnectorDescriptors()).toEqual(CONNECTOR_DESCRIPTORS);
    expect(getConnectorDescriptorByPackageId(namesake)).toBeUndefined();
    expect(getConnectorDescriptorBySlug(hand.slug)).toEqual(hand);
  });

  it("the registry gives the setup address and chat lists the tool prefixes", async () => {
    const registry = await import("@/lib/connectors-registry.server");
    const { DEFAULT_CONNECTOR_INVENTORY_DEPS } = await import("@/lib/connector-inventory.server");
    publish(manifest, declarations);
    expect(registry.getConnectorSetupHref("lamp-connector")).toBe("/connectors/made-up/lamp-connector/setup");
    expect(registry.getConnectorRegistryEntryByPackageId(LAMP)).toMatchObject({ slug: "lamp-connector", vendor: "made-up" });
    expect(registry.getConnectorRegistryEntryBySlug("form-connector")?.loadSetupPage).toBeNull();
    expect(registry.listConnectorRegistryEntries().map((e) => e.packageId)).toContain(LAMP);
    expect((await DEFAULT_CONNECTOR_INVENTORY_DEPS.listCatalog()).find((e) => e.packageId === LAMP)).toMatchObject({
      connectorKey: "lamp-connector",
      mcpPrimitivePrefixes: ["lamp_"],
    });
  });

  it("the policy check recognizes the connector", async () => {
    const { enforceConnectorPolicy } = await import("@/lib/connector-policy");
    publish(manifest, declarations);
    expect(enforceConnectorPolicy(LAMP, admin, "manage")).toMatchObject({ allowed: true });
    expect(enforceConnectorPolicy(PIPE, admin, "read")).toMatchObject({ allowed: false, reason: "unknown_connector" });
  });

  it("the connection check follows the declared connection to its configuration", async () => {
    // Cache the map before publishing so the connection check reuses it.
    await import("@/lib/generated/extensions.server");
    const { hasRequiredConnectorConnectionForUse } = await import("@/lib/connection-use-gate");
    const { registerCapabilityProvider, invalidateProvidersForPackage } = await import("@/lib/extension-capabilities-registry");
    publish(manifest, declarations);
    registerCapabilityProvider("connection-configuration-presence", {
      packageName: KEYRING,
      impl: { readPresence: async () => ({ state: "present" }) },
    });
    try {
      await expect(hasRequiredConnectorConnectionForUse({ packageId: FORM, actor: admin })).resolves.toBe(true);
    } finally {
      invalidateProvidersForPackage(KEYRING);
    }
  });

  it("requires the declared vendor in the connection check and inventory", async () => {
    const hand = CONNECTOR_DESCRIPTORS.find((d: { connectionConfigurationOnly?: boolean }) => d.connectionConfigurationOnly)!;
    const other = `@other/${hand.slug}`;
    // Cache the map before publishing so the connection check reuses it.
    await import("@/lib/generated/extensions.server");
    const { hasRequiredConnectorConnectionForUse, ConnectionAvailabilityUnknownError } = await import("@/lib/connection-use-gate");
    const { registerCapabilityProvider, invalidateProvidersForPackage } = await import("@/lib/extension-capabilities-registry");
    const { buildConnectorInventory, DEFAULT_CONNECTOR_INVENTORY_DEPS } = await import("@/lib/connector-inventory.server");
    const readPresence = vi.fn(async () => ({ state: "present" }));
    const check = () => hasRequiredConnectorConnectionForUse({ packageId: FORM, actor: admin });
    const inventoryRow = async (consumesConnectionFrom: string) => {
      publish(manifest, { ...declarations, [FORM]: { consumesConnectionFrom } });
      const { connectors } = await buildConnectorInventory({
        listCatalog: DEFAULT_CONNECTOR_INVENTORY_DEPS.listCatalog,
        resolveActor: async () => ({ actor: admin, subjectUserId: "u-admin", organizationId: "org-1" }),
        listConnectionRows: async () => [{
          id: "row-1", connectorPackageId: hand.packageId, connectorKey: hand.slug,
          organizationId: "org-1", ownerUserId: "u-admin", connectionId: "connection-1",
          createdAt: new Date(), deletedAt: null,
        }],
        decideUse: async () => ({ allowed: true }),
      });
      return connectors.find((entry) => entry.connectorKey === "form-connector");
    };
    registerCapabilityProvider("connection-configuration-presence", { packageName: hand.packageId, impl: { readPresence } });
    try {
      expect(await inventoryRow(other)).toMatchObject({ consumesConnectionFrom: other, hasAuthorizedConnection: false });
      await expect(check()).rejects.toBeInstanceOf(ConnectionAvailabilityUnknownError);
      expect(readPresence).not.toHaveBeenCalled();

      expect(await inventoryRow(hand.packageId)).toMatchObject({ consumesConnectionFrom: hand.slug, hasAuthorizedConnection: true });
      await expect(check()).resolves.toBe(true);
      expect(readPresence).toHaveBeenCalledOnce();
    } finally {
      invalidateProvidersForPackage(hand.packageId);
    }
  });

  it("an agent is told to set up its required connector", async () => {
    const { resolveAgentConfigurationNeeds } = await import("@/lib/configuration-needs.server");
    publish(manifest, declarations);
    const needs = await resolveAgentConfigurationNeeds({
      packageName: "@made-up/reader-agent",
      kind: "agent",
      dependencies: [
        { packageName: LAMP, kind: "connector", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" } },
      ],
    } as never, { userId: null });
    expect(JSON.stringify(needs)).toContain("/connectors/made-up/lamp-connector/setup");
  });

  it("the extension list shows live and archived connectors", async () => {
    const { createConnectorExtensionHandler } = await import("../../../packages/extensions/src/connector-handler");
    publish(manifest, declarations);
    const handler = createConnectorExtensionHandler();
    const input = (status: "active" | "archived") => ({
      actor: { userId: "u1", actorType: "human", source: "ui" },
      scope: { userId: "u1", organizationId: "org-1", teamIds: [] },
      manifests: [{ id: "m", packageName: LAMP, kind: "connector", ownerLevel: "platform", ownerId: null, organizationId: null, status }],
    }) as never;
    await expect(handler.listActive!(input("active"))).resolves.toMatchObject([{ packageId: LAMP }]);
    await expect(handler.listArchived!(input("archived"))).resolves.toMatchObject([{ packageId: LAMP }]);
  });

  it("only the store connector gets a runtime-only card", async () => {
    rows.push(registryRow(LAMP), registryRow(STORE_ONLY));
    const { listRuntimeOnlyConnectorCards } = await import("@/lib/installed-connectors.server");
    publish(manifest, declarations);
    expect((await listRuntimeOnlyConnectorCards(admin)).map((c) => c.packageName)).toEqual([STORE_ONLY]);
    expect(runtimeCards).toEqual([STORE_ONLY]);
  });
});
