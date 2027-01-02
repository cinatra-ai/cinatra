// The connector list reads a connection for the person who asks: the role in the
// organization, the teams and the projects, as they are now (cinatra#7169). The
// frame, the person built from it and the `use` decision are real here; the
// memberships, the connections and their settings are stubbed.
import { beforeEach, describe, expect, it, vi } from "vitest";

const readExtensionAccessPolicy = vi.fn();
const readExtensionCoOwners = vi.fn();
vi.mock("@cinatra-ai/extensions/permissions-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/permissions-store")>()),
  readExtensionAccessPolicy: (...args: unknown[]) => readExtensionAccessPolicy(...args),
  readExtensionCoOwners: (...args: unknown[]) => readExtensionCoOwners(...args),
  readExtensionInstalledBy: async () => null,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>()),
  listInstalledExtensions: async () => [],
  readEffectiveStatusByPackageNames: async () => new Map(),
  readInstalledExtensionsByPackageName: async () => [
    { organizationId: "org-1", accessDeclaration: { formatVersion: 1, mode: "default", scope: "admin", source: "declared" } },
  ],
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/better-auth-db")>()), betterAuthDb: {},
}));
const resolveActorGrantsForUserInOrg = vi.fn();
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getActorContext: async () => undefined,
  resolveActorGrantsForUserInOrg: (...args: unknown[]) => resolveActorGrantsForUserInOrg(...args),
}));

const PACKAGE = "@example/notes-connector";
vi.mock("@/lib/connectors-registry.server", () => ({
  listConnectorRegistryEntries: () => [{ packageId: PACKAGE, slug: "notes-connector", displayName: "Notes", mcpPrimitivePrefixes: ["notes_"] }],
}));
const saved = {
  id: "connection-1", organizationId: "org-1", connectorPackageId: PACKAGE, connectorKey: "notes",
  connectionId: "address-1", ownerUserId: "user-owner", createdAt: new Date(0), deletedAt: null,
};
const listNangoConnectionsForScopeFilter = vi.fn();
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: (...args: unknown[]) => listNangoConnectionsForScopeFilter(...args),
}));
vi.mock("@/lib/mcp-server", () => ({ buildDelegatedChatCapabilityPlan: async () => ({ servable: [] }) }));

import { readChatMcpCatalogState } from "@/lib/assistant-runtime/runtime";
import type { ActorContext } from "@/lib/authz/actor-context";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { buildConnectorInventoryForCurrentActor } from "@/lib/connector-inventory.server";

type PlatformRole = "platform_admin" | "member";

/** The connections the list tool gives one person. The one connection belongs to `user-owner`. */
async function listedFor(userId: string, platformRole: PlatformRole = "member") {
  const { connectors } = await mcpRequestContextStorage.run(
    { userId, orgId: "org-1", orgRole: "member", platformRole }, buildConnectorInventoryForCurrentActor);
  return connectors[0].authorizedConnectionIds;
}

/** Whether a chat turn of one person offers the connector. */
async function offeredTo(userId: string, platformRole: PlatformRole = "member") {
  const actorContext = {
    principalType: "HumanUser", principalId: userId, organizationId: "org-1", orgRole: "member", platformRole,
    authSource: "ui", policyVersion: "test",
  } as ActorContext;
  const state = await readChatMcpCatalogState({ actorContext, userId, sessionOrgId: "org-1" });
  return state.isCapabilityAvailable("notes-connector");
}

const shareWith = (audience: string) =>
  readExtensionAccessPolicy.mockResolvedValue({
    runListVisibility: [audience], runDataVisibility: [audience], runExecuteVisibility: [audience], allowRunSharing: false,
  });

beforeEach(() => {
  listNangoConnectionsForScopeFilter.mockReset().mockResolvedValue([saved]);
  readExtensionAccessPolicy.mockReset().mockResolvedValue(null);
  readExtensionCoOwners.mockReset().mockResolvedValue([]);
  resolveActorGrantsForUserInOrg.mockReset().mockResolvedValue({
    orgRole: "member", teamIds: ["team-1"], projectGrants: [{ projectId: "project-1", role: "read" }],
  });
});

describe("the connector list follows the sharing setting of a connection", () => {
  it("lists one shared with a team of the person", async () => {
    shareWith("team:team-1");
    expect(await listedFor("user-other")).toEqual(["connection-1"]);
    shareWith("team:team-2");
    expect(await listedFor("user-other")).toEqual([]);
  });

  it("lists one shared with a project of the person", async () => {
    shareWith("project:project-1");
    expect(await listedFor("user-other")).toEqual(["connection-1"]);
    shareWith("project:project-2");
    expect(await listedFor("user-other")).toEqual([]);
  });

  it("lists one the person was added to", async () => {
    readExtensionCoOwners.mockResolvedValue([{ userId: "user-other" }]);
    expect(await listedFor("user-other")).toEqual(["connection-1"]);
    expect(await listedFor("user-third")).toEqual([]);
  });

  it("gives the same answer for every platform role", async () => {
    for (const role of ["member", "platform_admin"] as const) {
      readExtensionAccessPolicy.mockResolvedValue(null);
      expect(await listedFor("user-owner", role)).toEqual(["connection-1"]);
      expect(await listedFor("user-other", role)).toEqual([]);
      shareWith("workspace");
      expect(await listedFor("user-other", role)).toEqual(["connection-1"]);
    }
  });

  it("counts the server a person saved in another organization only there", async () => {
    const server = { ...saved, connectorKey: "externalMcp" };
    listNangoConnectionsForScopeFilter.mockResolvedValue([server]);
    expect(await listedFor("user-owner")).toEqual(["connection-1"]);
    expect(await offeredTo("user-owner")).toBe(true);
    listNangoConnectionsForScopeFilter.mockResolvedValue([{ ...server, organizationId: "org-2" }]);
    expect(await listedFor("user-owner")).toEqual([]);
    expect(await offeredTo("user-owner")).toBe(false);
  });

  it("is the same in a chat turn", async () => {
    for (const role of ["member", "platform_admin"] as const) {
      readExtensionAccessPolicy.mockResolvedValue(null);
      expect([await offeredTo("user-owner", role), await offeredTo("user-other", role)]).toEqual([true, false]);
      shareWith("team:team-1");
      expect(await offeredTo("user-other", role)).toBe(true);
    }
  });

  it("gives a person who is no longer a member nothing, their own connection included", async () => {
    resolveActorGrantsForUserInOrg.mockResolvedValue({ teamIds: [], projectGrants: [] });
    shareWith("workspace");
    for (const userId of ["user-other", "user-owner"]) {
      const { connectors } = await mcpRequestContextStorage.run(
        { userId, orgId: "org-1", orgRole: "member", platformRole: "member" }, buildConnectorInventoryForCurrentActor);
      expect(connectors.flatMap((row) => row.authorizedConnectionIds)).toEqual([]);
      expect(await offeredTo(userId)).toBe(false);
    }
  });
});
