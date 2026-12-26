// cinatra#5317 — who may use a connection saved under a key that connectors
// declare. A key with two declarers has no owner on every road that reads it
// (the required-connection preflight, the use gate, the resolver, the readiness
// reading), and no connector uses a connection saved for another package. The
// connectors are made up; the stores and the provider are mocked, the gate, the
// resolver and the inventory are the real ones.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/register-connection-ownership-readers";
import { isSharedConnectionKey } from "@/lib/extension-capabilities-registry";
import type { ActorContext } from "@/lib/authz";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";

type InstallRow = { packageName: string; [field: string]: unknown };
const world = vi.hoisted(() => ({
  installed: [] as { packageName: string; [field: string]: unknown }[],
  saved: [] as unknown[],
  denied: [] as Record<string, unknown>[],
  addressReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => world.installed,
  readInstalledExtensionsByPackageName: async (name: string) => world.installed.filter((r) => r.packageName === name),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: async () => null,
  readExtensionCoOwners: async () => [],
  readExtensionInstalledBy: async () => null,
}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: async () => world.saved,
  listNangoConnectionsByConnector: async () => world.saved,
}));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEvent: async () => undefined,
  logDeniedAuditEventStrictWithCooldown: async (event: Record<string, unknown>) => {
    world.denied.push(event);
    return { id: "audit-1" };
  },
}));
vi.mock("@/lib/database-metadata", () => ({
  readConnectorConfigurationForPreflight: async () => ({
    connections: { chat: [{ connectionId: "c-1", providerConfigKey: "chat-config" }] },
  }),
}));
vi.mock("@/lib/nango-system", () => ({
  getNangoSystem: () => ({ providerConfigKeys: {} }),
  listNangoConnectionAddressesForPreflight: async () => {
    world.addressReads += 1;
    return { state: "present", addresses: [{ providerConfigKey: "chat-config", connectionId: "c-1" }] };
  },
  listSavedNangoConnections: () => [
    { connectionId: "c-1", providerConfigKey: "chat-config" },
    { connectionId: "c-2", providerConfigKey: "chat-config" },
  ],
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS: {},
}));

import {
  ConnectionUseDeniedError,
  EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL,
  decideConnectionUse,
  enforceConnectionUse,
  hasRequiredConnectorConnectionForUse,
} from "@/lib/connection-use-gate";
import { NoUsableConnectionError, resolveConnectionForUse } from "@/lib/connection-credential-resolver";
import { buildConnectorInventory } from "@/lib/connector-inventory.server";

const FIRST = "@made-up/chat-connector";
const SECOND = "@other-vendor/chat-connector";
const KEY = "chat" as Parameters<typeof resolveConnectionForUse>[0]["connectorKey"];
const ME = "user-me";
const ORG = "org-1";
const actor = {
  principalType: "HumanUser",
  principalId: ME,
  organizationId: ORG,
  teamIds: [],
  projectIds: [],
  projectGrants: [],
  authSource: "ui",
  policyVersion: "v2",
} as ActorContext;

const connector = (packageName: string, connectionKeys: string[], status = "active"): InstallRow => ({
  id: `row-${packageName}`,
  packageName,
  kind: "connector",
  status,
  version: "1.0.0",
  ownerLevel: "platform",
  organizationId: null,
  isDefault: true,
  accessDeclaration: null,
  connectorConnectionDeclaration: { connectionKeys },
});
/** My own connection, saved for `connectorPackageId`. */
const mine = (connectorPackageId: string, connectionId = "c-1", connectorKey: string = KEY): NangoConnectionIdentity => ({
  id: `id-${connectionId}`,
  organizationId: ORG,
  connectorPackageId,
  connectorKey,
  connectionId,
  ownerUserId: ME,
  createdAt: new Date(0),
  deletedAt: null,
});
/** Whether the readiness reading shows the first connector as connected for me. */
async function firstReadsAsConnected() {
  const { connectors } = await buildConnectorInventory({
    resolveActor: async () => ({ actor, subjectUserId: ME, organizationId: ORG }),
    listCatalog: async () => [{ packageId: FIRST, connectorKey: "chat-connector", displayName: "Chat" }],
    listConnectionRows: async () => [mine(FIRST)],
    decideUse: decideConnectionUse,
  });
  return connectors.map((c) => c.hasAuthorizedConnection);
}

beforeEach(() => {
  world.installed = [connector(FIRST, ["chat"])];
  world.saved = [mine(FIRST)];
  world.denied = [];
  world.addressReads = 0;
});

describe("one connector declares the key", () => {
  it("it uses its own saved connection on every road", async () => {
    expect(await hasRequiredConnectorConnectionForUse({ packageId: FIRST, actor })).toBe(true);
    expect((await enforceConnectionUse({ identity: mine(FIRST), actor, subjectUserId: ME })).allowed).toBe(true);
    expect((await resolveConnectionForUse({ connectorKey: KEY, actor })).connectionId).toBe("c-1");
    expect(await firstReadsAsConnected()).toEqual([true]);
  });

  it("it does not get the connection saved for an archived connector of the same key", async () => {
    world.installed = [connector(FIRST, ["chat"], "archived"), connector(SECOND, ["chat"])];
    expect(await hasRequiredConnectorConnectionForUse({ packageId: SECOND, actor })).toBe(false);
    await expect(resolveConnectionForUse({ connectorKey: KEY, actor })).rejects.toBeInstanceOf(NoUsableConnectionError);
    // That connection does not stand in front of its own one either.
    world.saved = [mine(FIRST), mine(SECOND, "c-2")];
    expect((await resolveConnectionForUse({ connectorKey: KEY, actor })).connectionId).toBe("c-2");
  });
});

describe("two connectors declare the key", () => {
  beforeEach(() => {
    world.installed = [connector(FIRST, ["chat"]), connector(SECOND, ["chat"])];
  });

  it("the second never passes its preflight with the first one's connection", async () => {
    expect(await hasRequiredConnectorConnectionForUse({ packageId: SECOND, actor })).toBe(false);
    expect(world.addressReads).toBe(0);
  });

  it("the preflight refuses the first one too", async () => {
    expect(await hasRequiredConnectorConnectionForUse({ packageId: FIRST, actor })).toBe(false);
    expect(world.addressReads).toBe(0);
  });

  it("the use gate refuses, says why, and records it", async () => {
    const refused = await enforceConnectionUse({ identity: mine(FIRST), actor, subjectUserId: ME }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ConnectionUseDeniedError);
    expect((refused as Error).message).toContain("another installed connector");
    expect(world.denied).toHaveLength(1);
    expect(world.denied[0]).toMatchObject({ metadata: { connectorKey: "chat", keyConflict: true } });
  });

  it("the resolver finds no usable connection", async () => {
    await expect(resolveConnectionForUse({ connectorKey: KEY, actor })).rejects.toBeInstanceOf(NoUsableConnectionError);
  });

  it("the readiness reading shows no connection", async () => {
    expect(await firstReadsAsConnected()).toEqual([false]);
  });
});

it("an external MCP connection stays the host's, whatever a connector declares", async () => {
  world.installed = [connector(SECOND, ["externalMcp"])];
  const identity = mine(EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL, "c-1", "externalMcp");
  expect((await decideConnectionUse({ identity, actor, subjectUserId: ME })).allowed).toBe(true);
});

// red-first-expect: isSharedConnectionKey is not a function
describe("isSharedConnectionKey", () => {
  const key = "probeDesk";
  const shared = {
    ...connector("@made-up/desk-connector", [key]),
    connectorConnectionDeclaration: { connectionKeys: [key], sharedConnectionKeys: [key] },
  };

  it("reads every live declarer again on each call", async () => {
    const personal = connector("@made-up/other-connector", [key]);
    world.installed = [personal, shared];
    expect(await isSharedConnectionKey(key)).toBe(true);
    world.installed = [personal, { ...shared, status: "locked" }];
    expect(await isSharedConnectionKey(key)).toBe(true);
    world.installed = [personal, { ...shared, status: "archived" }];
    expect(await isSharedConnectionKey(key)).toBe(false);
  });

  it("requires both lists on the same connector", async () => {
    world.installed = [
      connector("@made-up/other-connector", [key]),
      { ...shared, kind: "skill" },
      { ...shared, connectorConnectionDeclaration: { connectionKeys: ["probeElse"], sharedConnectionKeys: [key] } },
    ];
    expect(await isSharedConnectionKey(key)).toBe(false);
  });
});
