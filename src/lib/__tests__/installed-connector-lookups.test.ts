// cinatra#5317: a built-in connector needs no entry in the hand catalog. The three
// lookups of the catalog also answer for an INSTALLED built-in connector whose
// generated record has a setup page or a schema-config surface, so every reader of
// the catalog knows it. Every package here is made up; the install records and the
// generated records are doubles.
//
// red-first-pin: missing anchor with no workspace rows
// red-first-pin: missing anchor with one workspace default
// red-first-pin: missing anchor with one non-default workspace version
// red-first-pin: missing anchor with a workspace default and a non-default version
// red-first-pin: missing anchor with two non-default workspace versions
// red-first-pin: do not answer for a connector without a setup surface
// red-first-pin: refuses it where no boot ran (a command of its own process)
// red-first-pin: refuses it when the install records could not be read at boot
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_DESCRIPTORS,
  getConnectorDescriptorByPackageId,
  getConnectorDescriptorBySlug,
  listConnectorDescriptors,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import type { ActorContext } from "@/lib/authz/actor-context";
import { POLICY_VERSION } from "@/lib/authz/actor-context";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown>;

const LAMP = "@made-up/lamp-connector"; // a setup page
const FORM = "@made-up/form-connector"; // a schema-config surface, uses the connection of the next one
const KEYRING = "@made-up/keyring-connector"; // holds a configuration, no account connection
const PIPE = "@made-up/pipe-connector"; // no setup surface
const STORE_ONLY = "@made-up/store-only-connector"; // installed from a registry, not built in

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  readable: true,
  runtimeCards: [] as string[],
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async (f: { kind?: string } = {}) => {
    if (!h.readable) throw new Error("the install records cannot be read");
    return h.rows.filter((r) => !f.kind || r.kind === f.kind);
  },
  readInstalledExtensionsByPackageName: async (name: string) => h.rows.filter((r) => r.packageName === name),
  readInstalledExtensionsByPackageNames: async (names: readonly string[]) =>
    new Map(names.map((n) => [n, h.rows.filter((r) => r.packageName === n)])),
}));

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  const record = (packageName: string, displayName: string, over: Record<string, unknown>) => ({
    packageName,
    displayName,
    scope: "made-up",
    kind: "connector",
    version: "1.0.0",
    serverEntry: null,
    hasSetupPage: false,
    uiSurface: null,
    requestedHostPorts: [],
    dependencies: [],
    ...over,
  });
  const made = [
    record("@made-up/lamp-connector", "Lamp", { hasSetupPage: true, uiSurface: "bundled-react" }),
    record("@made-up/form-connector", "Form", { uiSurface: "schema-config" }),
    record("@made-up/keyring-connector", "Keyring", { hasSetupPage: true, uiSurface: "bundled-react" }),
    record("@made-up/pipe-connector", "Pipe", {}),
  ];
  return {
    ...original,
    STATIC_EXTENSION_MANIFEST: {
      ...original.STATIC_EXTENSION_MANIFEST,
      ...Object.fromEntries(made.map((r) => [r.packageName, r])),
    },
    STATIC_EXTENSION_RECORDS: made,
  };
});

// The boot pass itself: no made-up package has code to activate.
vi.mock("@cinatra-ai/extensions", () => ({ readEffectiveStatusByPackageNames: async () => new Map() }));
vi.mock("@cinatra-ai/sdk-extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/sdk-extensions")>()),
  runStaticBundleActivation: async () => [],
}));
// The org has no migrated access row, so the shipped default decides.
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "absent" }),
}));
vi.mock("@/lib/extension-install-resolution", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRuntimeConnectorCardRecord: async (packageName: string) => {
    h.runtimeCards.push(packageName);
    return { packageName, vendor: "made-up", slug: packageName.split("/")[1], displayName: "x", logo: null, uiSurface: null };
  },
}));

function row(packageName: string, over: Row = {}): Row {
  return {
    id: `row-${packageName}`,
    packageName,
    kind: "connector",
    status: "active",
    version: "1.0.0",
    ownerLevel: "platform",
    ownerId: "__platform__",
    organizationId: null,
    isDefault: true,
    source: { type: "bundled", packageName, version: "1.0.0" },
    connectorConnectionDeclaration: null,
    ...over,
  };
}

function registryRow(packageName: string, ownerLevel: string, declaration: Row = {}, version = "2.0.0"): Row {
  return row(packageName, {
    id: `${ownerLevel}-${packageName}-${version}`,
    version,
    ownerLevel,
    ownerId: ownerLevel === "workspace" ? null : ownerLevel === "organization" ? "org-1" : `${ownerLevel}-1`,
    organizationId: ownerLevel === "organization" ? "org-1" : null,
    source: { type: "verdaccio", packageName, version },
    connectorConnectionDeclaration: declaration,
  });
}

const admin = {
  principalType: "HumanUser",
  principalId: "u-admin",
  organizationId: "org-1",
  orgRole: "org_admin",
  authSource: "ui",
  policyVersion: POLICY_VERSION,
} as unknown as ActorContext;

const everyBuiltIn = () => [
  row(LAMP, { connectorConnectionDeclaration: { mcpPrimitivePrefixes: ["lamp_"] } }),
  row(FORM, { connectorConnectionDeclaration: { mcpPrimitivePrefixes: [], consumesConnectionFrom: KEYRING } }),
  row(KEYRING, { connectorConnectionDeclaration: { mcpPrimitivePrefixes: [], connectionConfigurationOnly: true } }),
  row(PIPE),
];

const load = async () => (await import("@/lib/static-bundle-lifecycle")).loadInstalledConnectorView();
const newPackages = () =>
  listConnectorDescriptors()
    .map((d: { packageId: string }) => d.packageId)
    .filter((p: string) => !CONNECTOR_DESCRIPTORS.some((d: { packageId: string }) => d.packageId === p));

async function signal(packageName: string) {
  const { notifyInstalledExtensionChanged } = await import("@cinatra-ai/extensions/lifecycle-primitive");
  notifyInstalledExtensionChanged({ packageName });
}

beforeEach(() => {
  h.rows = [];
  h.readable = true;
  h.runtimeCards = [];
});
afterEach(async () => {
  (await import("@/lib/static-bundle-lifecycle")).__resetInstalledConnectorViewForTests();
});

describe("the three catalog lookups", () => {
  it("answer for an installed built-in connector with a setup page or a schema-config surface", async () => {
    h.rows = everyBuiltIn();
    await load();
    const lamp = {
      packageId: LAMP,
      slug: "lamp-connector",
      displayName: "Lamp",
      mcpPrimitivePrefixes: ["lamp_"],
      setupSubroute: "setup",
    };
    expect(newPackages()).toEqual([LAMP, FORM, KEYRING]);
    expect(getConnectorDescriptorByPackageId(LAMP)).toEqual(lamp);
    expect(getConnectorDescriptorBySlug("lamp-connector")).toEqual(lamp);
    expect(getConnectorDescriptorBySlug("form-connector")).toMatchObject({
      displayName: "Form",
      consumesConnectionFrom: KEYRING,
    });
    expect(getConnectorDescriptorBySlug("keyring-connector")).toMatchObject({ connectionConfigurationOnly: true });
  });

  const bundled = { mcpPrimitivePrefixes: ["image_"], consumesConnectionFrom: KEYRING };
  const shared = { mcpPrimitivePrefixes: ["shared_"], connectionConfigurationOnly: true };
  const privateDeclaration = { mcpPrimitivePrefixes: ["private_"], consumesConnectionFrom: FORM };
  const anchor = row(LAMP, { connectorConnectionDeclaration: bundled });
  const archived = { ...anchor, status: "archived" };
  const workspace = registryRow(LAMP, "workspace", shared);
  const legacyWorkspace = { ...workspace };
  delete legacyWorkspace.isDefault;
  const third = {
    ...registryRow(LAMP, "workspace", { mcpPrimitivePrefixes: ["third_"], consumesConnectionFrom: FORM }, "3.0.0"),
    isDefault: false,
  };
  const fourth = {
    ...registryRow(LAMP, "workspace", { mcpPrimitivePrefixes: ["fourth_"], connectionConfigurationOnly: true }, "4.0.0"),
    isDefault: false,
  };
  const organization = registryRow(LAMP, "organization", privateDeclaration);

  for (const { name, rows, expected } of [
    { name: "live anchor with no workspace rows", rows: [anchor], expected: bundled },
    { name: "live anchor with one workspace default", rows: [anchor, workspace], expected: shared },
    { name: "live anchor with one non-default workspace version", rows: [anchor, third], expected: bundled },
    { name: "live anchor with a workspace default and a non-default version", rows: [anchor, workspace, third], expected: shared },
    { name: "live anchor with two non-default workspace versions", rows: [anchor, third, fourth], expected: bundled },
    { name: "archived anchor with no workspace rows", rows: [archived], expected: bundled },
    { name: "archived anchor with one workspace default", rows: [archived, workspace], expected: shared },
    { name: "archived anchor with one non-default workspace version", rows: [archived, third], expected: bundled },
    { name: "archived anchor with a workspace default and a non-default version", rows: [archived, legacyWorkspace, third], expected: shared },
    { name: "archived anchor with two non-default workspace versions", rows: [archived, third, fourth], expected: bundled },
    { name: "missing anchor with no workspace rows", rows: [], expected: undefined },
    { name: "missing anchor with one workspace default", rows: [workspace], expected: undefined },
    { name: "missing anchor with one non-default workspace version", rows: [third], expected: undefined },
    { name: "missing anchor with a workspace default and a non-default version", rows: [workspace, third], expected: undefined },
    { name: "missing anchor with two non-default workspace versions", rows: [third, fourth], expected: undefined },
  ]) {
    it(name, async () => {
      for (const order of [rows, [...rows].reverse()]) {
        h.rows = order;
        await load();
        expect(getConnectorDescriptorByPackageId(LAMP)).toStrictEqual(
          expected && { packageId: LAMP, slug: "lamp-connector", displayName: "Lamp", setupSubroute: "setup", ...expected },
        );
      }
    });
  }

  it("prefer the workspace declaration beside a locked organization install in either order", async () => {
    const locked = { ...organization, status: "locked" };
    for (const rows of [[locked, workspace, anchor], [anchor, workspace, locked]]) {
      h.rows = rows;
      await load();
      const descriptor = getConnectorDescriptorByPackageId(LAMP);
      expect(descriptor).toMatchObject(shared);
      expect(descriptor?.consumesConnectionFrom).toBeUndefined();
    }
  });

  it("keep the anchor declaration beside an organization install", async () => {
    h.rows = [organization, anchor];
    await load();
    const descriptor = getConnectorDescriptorByPackageId(LAMP);
    expect(descriptor).toMatchObject(bundled);
    expect(descriptor?.connectionConfigurationOnly).toBeUndefined();
  });

  it("keep the archived anchor declaration beside a live organization install", async () => {
    for (const rows of [[organization, archived], [archived, organization]]) {
      h.rows = rows;
      await load();
      const descriptor = getConnectorDescriptorByPackageId(LAMP);
      expect(descriptor).toMatchObject(bundled);
      expect(descriptor).not.toHaveProperty("connectionConfigurationOnly");
    }
  });

  it("ignore user and team installs without an organization", async () => {
    for (const owner of ["user", "team"]) {
      h.rows = [registryRow(LAMP, owner, privateDeclaration), anchor];
      await load();
      expect(getConnectorDescriptorByPackageId(LAMP)).toMatchObject(bundled);
    }
  });

  it("keep every hand entry first and unchanged, and hand out copies", async () => {
    h.rows = [...everyBuiltIn(), row(CONNECTOR_DESCRIPTORS[0].packageId)];
    await load();
    expect(listConnectorDescriptors().slice(0, CONNECTOR_DESCRIPTORS.length)).toEqual(CONNECTOR_DESCRIPTORS);
    listConnectorDescriptors().at(-3)!.mcpPrimitivePrefixes.push("changed_");
    expect(getConnectorDescriptorByPackageId(LAMP)?.mcpPrimitivePrefixes).toEqual(["lamp_"]);
  });

  it("do not answer for a connector without a setup surface", async () => {
    h.rows = everyBuiltIn();
    await load();
    expect(getConnectorDescriptorByPackageId(PIPE)).toBeUndefined();
  });

  it("do not answer for a built-in connector that is not installed", async () => {
    h.rows = [row(KEYRING)];
    await load();
    expect(newPackages()).toEqual([KEYRING]);
    expect(getConnectorDescriptorByPackageId(LAMP)).toBeUndefined();
  });

  it("do not answer for a connector that was only installed from a registry or an upload", async () => {
    h.rows = [
      row(KEYRING),
      row(STORE_ONLY, { source: { type: "verdaccio", packageName: STORE_ONLY, version: "1.0.0" } }),
      // The image ships a record of this one, but no install record is the image's own.
      row(LAMP, { source: { type: "local", path: "/made/up" } }),
    ];
    await load();
    expect(newPackages()).toEqual([KEYRING]);
  });

  it("keep an archived built-in connector, and drop it when its record is gone", async () => {
    h.rows = everyBuiltIn();
    await load();
    h.rows = [row(LAMP, { status: "archived", connectorConnectionDeclaration: bundled })];
    await signal(LAMP);
    await vi.waitFor(() => expect(getConnectorDescriptorByPackageId(LAMP)).toMatchObject(bundled));
    h.rows = [];
    await signal(LAMP);
    await vi.waitFor(() => expect(getConnectorDescriptorByPackageId(LAMP)).toBeUndefined());
  });

  it("give a slug that two connectors share, or that a hand entry has, to none of the new ones", async () => {
    const key = Symbol.for("cinatra.installed-connector-descriptors");
    const hand = CONNECTOR_DESCRIPTORS[0];
    const made = (packageId: string, slug: string) => ({ ...hand, packageId, slug });
    (globalThis as Record<symbol, unknown>)[key] = () => [
      made("@one/twin-connector", "twin-connector"),
      made("@two/twin-connector", "twin-connector"),
      made(`@one/${hand.slug}`, hand.slug),
      made("@one/sole-connector", "sole-connector"),
    ];
    expect(newPackages()).toEqual(["@one/sole-connector"]);
    expect(getConnectorDescriptorBySlug("twin-connector")).toBeUndefined();
    expect(getConnectorDescriptorBySlug(hand.slug)?.packageId).toBe(hand.packageId);
  });
});

describe("the readers of the catalog know the connector", () => {
  beforeEach(async () => {
    h.rows = everyBuiltIn();
    await load();
  });

  it("the registry lists it with its setup address, and the chat inventory with its tool prefixes", async () => {
    const registry = await import("@/lib/connectors-registry.server");
    expect(registry.getConnectorSetupHref("lamp-connector")).toBe("/connectors/made-up/lamp-connector/setup");
    expect(registry.getConnectorRegistryEntryByPackageId(LAMP)).toMatchObject({ slug: "lamp-connector", vendor: "made-up" });
    expect(registry.getConnectorRegistryEntryBySlug("form-connector")?.loadSetupPage).toBeNull();
    expect(registry.listConnectorRegistryEntries().map((e) => e.packageId)).toContain(LAMP);
    const { DEFAULT_CONNECTOR_INVENTORY_DEPS } = await import("@/lib/connector-inventory.server");
    expect((await DEFAULT_CONNECTOR_INVENTORY_DEPS.listCatalog()).find((e) => e.packageId === LAMP)).toMatchObject({
      connectorKey: "lamp-connector",
      mcpPrimitivePrefixes: ["lamp_"],
    });
  });

  it("the policy check knows it", async () => {
    const { enforceConnectorPolicy } = await import("@/lib/connector-policy");
    expect(enforceConnectorPolicy(LAMP, admin, "manage")).toMatchObject({ allowed: true });
    expect(enforceConnectorPolicy(PIPE, admin, "read")).toMatchObject({ allowed: false, reason: "unknown_connector" });
  });

  it("the connection check follows the connection it consumes to a configuration", async () => {
    const { hasRequiredConnectorConnectionForUse } = await import("@/lib/connection-use-gate");
    const { registerCapabilityProvider } = await import("@/lib/extension-capabilities-registry");
    registerCapabilityProvider("connection-configuration-presence", {
      packageName: KEYRING,
      impl: { readPresence: async () => ({ state: "present" }) },
    });
    await expect(hasRequiredConnectorConnectionForUse({ packageId: FORM, actor: admin })).resolves.toBe(true);
  });

  it("requires the declared vendor in the connection check and inventory", async () => {
    const hand = CONNECTOR_DESCRIPTORS.find((d: { connectionConfigurationOnly?: boolean }) => d.connectionConfigurationOnly)!;
    const other = `@other/${hand.slug}`;
    const { hasRequiredConnectorConnectionForUse, ConnectionAvailabilityUnknownError } = await import("@/lib/connection-use-gate");
    const { registerCapabilityProvider, invalidateProvidersForPackage } = await import("@/lib/extension-capabilities-registry");
    const { buildConnectorInventory, DEFAULT_CONNECTOR_INVENTORY_DEPS } = await import("@/lib/connector-inventory.server");
    const readPresence = vi.fn(async () => ({ state: "present" }));
    const check = () => hasRequiredConnectorConnectionForUse({ packageId: FORM, actor: admin });
    const inventoryRow = async (consumesConnectionFrom: string) => {
      h.rows = [row(FORM, { connectorConnectionDeclaration: { consumesConnectionFrom } })];
      await load();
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

  it("an agent that needs it is told to set it up", async () => {
    const { resolveAgentConfigurationNeeds } = await import("@/lib/configuration-needs.server");
    const needs = await resolveAgentConfigurationNeeds({
      packageName: "@made-up/reader-agent",
      kind: "agent",
      dependencies: [
        { packageName: LAMP, kind: "connector", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" } },
      ],
    } as never, { userId: null });
    expect(JSON.stringify(needs)).toContain("/connectors/made-up/lamp-connector/setup");
  });

  it("the extension list shows it live and archived", async () => {
    const { createConnectorExtensionHandler } = await import("../../../packages/extensions/src/connector-handler");
    const handler = createConnectorExtensionHandler();
    const input = {
      actor: { userId: "u1", actorType: "human", source: "ui" },
      scope: { userId: "u1", organizationId: "org-1", teamIds: [] },
      manifests: [{ id: "m", packageName: LAMP, kind: "connector", ownerLevel: "platform", ownerId: null, organizationId: null, status: "active" }],
    } as never;
    expect(((await handler.listActive!(input)) as { packageId: string }[]).map((d) => d.packageId)).toEqual([LAMP]);
    h.rows = [row(LAMP, { status: "archived" })];
    await load();
    expect(((await handler.listArchived!(input)) as { packageId: string }[]).map((d) => d.packageId)).toEqual([LAMP]);
  });

  it("only a registry or upload install takes the runtime-only road", async () => {
    h.rows = [row(LAMP), registryRow(LAMP, "organization"), registryRow(STORE_ONLY, "organization")];
    await load();
    const { listRuntimeOnlyConnectorCards } = await import("@/lib/installed-connectors.server");
    expect((await listRuntimeOnlyConnectorCards(admin)).map((c) => c.packageName)).toEqual([STORE_ONLY]);
    expect(h.runtimeCards).toEqual([STORE_ONLY]);
  });
});

describe("the synchronous policy check in a process", () => {
  // The app server is the one long-lived process that calls it, and its boot
  // awaits the activation phases before the job worker and the dev setup start
  // (the order is held by boot-orchestrator.test.ts).
  const bootPhase = async () => {
    const { extensionActivationPhases } = await import("@/lib/boot/phases/extension-activation");
    const phase = extensionActivationPhases([]).find((p) => p.name === "static-bundle-loader");
    await phase!.run();
    return (await import("@/lib/connector-policy")).enforceConnectorPolicy(LAMP, admin, "read");
  };

  it("knows the connector after the boot phase that loads the view", async () => {
    h.rows = everyBuiltIn();
    expect(await bootPhase()).toMatchObject({ allowed: true });
  });

  it("refuses it where no boot ran (a command of its own process)", async () => {
    h.rows = everyBuiltIn();
    const { enforceConnectorPolicy } = await import("@/lib/connector-policy");
    expect(enforceConnectorPolicy(LAMP, admin, "read")).toMatchObject({ allowed: false, reason: "unknown_connector" });
  });

  it("refuses it when the install records could not be read at boot", async () => {
    h.rows = everyBuiltIn();
    h.readable = false;
    expect(await bootPhase()).toMatchObject({ allowed: false, reason: "unknown_connector" });
  });
});
