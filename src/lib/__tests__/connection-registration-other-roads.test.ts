// Only the declared disconnect of the host action route lets a registration come
// back to its owner. Every other road that ends one gives a clean start: the
// next save writes a new registration with the default sharing. The roads, the
// save and the store of registrations are real; the tables and the connection
// service are stand-ins.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { ID } = vi.hoisted(() => ({ ID: "external-mcp-keyless-made-up" }));
const ORG = "org-1";
const state = vi.hoisted(() => ({
  rows: [] as ConnectionRow[],
  policies: new Map<string, Record<string, unknown>>(),
  sharingFails: false,
}));

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: { text: string }[] }) => [
    /^\s*SELECT/i.test(queries[0].text)
      ? { rows: [{ id: "server-1", label: "Made up", server_url: "https://old.example.com/mcp", nango_connection_id: ID, scope: "workspace", enabled: true, created_at: new Date(0), updated_at: new Date(0) }], rowCount: 1 }
      : { rows: [], rowCount: 1 },
  ],
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "public",
}));
vi.mock("@/lib/nango-system", () => ({
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS: {},
  isNangoConfigured: () => true,
  getNangoSystem: () => null,
  ensureNangoIntegration: async () => {},
  importNangoConnection: async () => {},
  getNangoCredentials: async () => ({ apiKey: "made-up" }),
  deleteNangoConnection: async () => {},
  removeNangoConnectionRecord: async () => {},
  clearNangoConnectionRecords: async () => {},
  listSavedNangoConnections: () => [],
  getPrimarySavedNangoConnection: () => ({ connectionId: ID, providerConfigKey: "made-up" }),
}));
vi.mock("@/lib/connection-use-gate", () => ({
  EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL: "external-mcp",
  enforceConnectionUse: async () => {},
  ConnectionUseDeniedError: class extends Error {},
}));
vi.mock("@cinatra-ai/google-oauth-connection", () => ({
  clearGoogleOAuthNangoSyncMarker: () => {},
  deleteStoredGoogleOAuthSettings: () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => {
  const install = {
    id: "install-1", packageName: "@example/made-up-connector", kind: "connector", status: "active", version: "1.0.0",
    ownerLevel: "platform", ownerId: null, organizationId: null, isDefault: true,
    connectorConnectionDeclaration: { connectionKeys: ["googleOAuth", "madeUp"] },
  };
  return { listInstalledExtensions: async () => [install], readInstalledExtensionsByPackageName: async () => [install] };
});
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: Record<string, unknown>) => {
    if (state.sharingFails) {
      state.sharingFails = false;
      throw new Error("the store is unreachable");
    }
    if (state.policies.has(id)) return false;
    state.policies.set(id, policy);
    return true;
  },
}));

import { softDeleteNangoConnection } from "@cinatra-ai/extensions/connection-identity-store";
import { clearGoogleOAuthConnection, clearUserGoogleOAuthConnection } from "@cinatra-ai/google-oauth-connection/disconnect";
import { registerSavedConnectionIdentity, revokeConnection } from "@/lib/connection-identity-seam";
import {
  devReownRefusedFixtureConnection,
  disconnectExternalMcpServerConnection,
  retireExternalMcpKeylessConnectionIdentityRow,
  revokeExternalMcpApiKeyConnection,
  saveTwentyConnection,
  setDevActorForExternalMcp,
} from "@/lib/external-mcp-registry";
import { queryConnectionTable, type ConnectionRow } from "./connection-identity-table";

const chosen = { runListVisibility: ["team:t-1"], runDataVisibility: ["team:t-1"], runExecuteVisibility: ["team:t-1"] };
const save = (connectorKey: string) =>
  registerSavedConnectionIdentity({ connectorKey, connectionId: ID, ownerUserId: "admin-a", organizationId: ORG, seed: "workspace" });
const live = () => state.rows.filter((row) => !row.deleted_at && row.connection_id === ID);

beforeEach(() => {
  state.rows = [];
  state.policies.clear();
  state.sharingFails = false;
  vi.stubGlobal("__cinatraConnectionIdentityPool", {
    query: (sql: string, values: unknown[]) => queryConnectionTable(state.rows, sql, values, state.policies),
  });
  vi.stubGlobal("fetch", async () => ({ ok: true, status: 200 }));
});
afterEach(() => {
  setDevActorForExternalMcp(null);
  vi.unstubAllGlobals();
});

it.each<[string, string, (id: string) => Promise<unknown>]>([
  ["the central revocation", "madeUp", () =>
    revokeConnection({ connectorKey: "madeUp", connectionId: ID, providerConfigKey: "made-up" })],
  ["the removal of an external server", "externalMcp", () => disconnectExternalMcpServerConnection("server-1")],
  ["the removal of an external server's key", "externalMcp", () => revokeExternalMcpApiKeyConnection(ID)],
  ["the removal of an external server without a key", "externalMcp", (id) => retireExternalMcpKeylessConnectionIdentityRow(id)],
  ["a new address of the workspace server", "externalMcp", () =>
    saveTwentyConnection({ instanceUrl: "https://new.example.com", apiKey: "made-up", owner: { userId: "admin-a", organizationId: ORG } })],
  ["the hand-over from the development account", "externalMcp", async () => {
    setDevActorForExternalMcp({ userId: "admin-b", organizationId: ORG });
    expect(
      await devReownRefusedFixtureConnection({ serverId: "server-1", refusedFixtureUserId: "admin-a", checkKey: async () => "ok" }),
    ).toBe("reowned");
    expect(live()).toMatchObject([{ owner_user_id: "admin-b" }]);
    await disconnectExternalMcpServerConnection("server-1");
  }],
  ["the sign-in connection's removal", "googleOAuth", () => clearGoogleOAuthConnection()],
  ["the removal of a person's own sign-in connection", "googleOAuth", () => clearUserGoogleOAuthConnection("admin-a")],
])("gives a new registration after %s", async (_, connectorKey, end) => {
  const former = await save(connectorKey);
  state.policies.set(former.id, chosen);
  await end(former.id);
  expect(live()).toEqual([]);

  const next = await save(connectorKey);
  expect(next).toMatchObject({ created: true, ownerUserId: "admin-a" });
  expect(next.id).not.toBe(former.id);
  expect(state.policies.get(next.id)).toMatchObject({ runListVisibility: ["workspace"], seededDefault: true });
});

it("gives the former registration back after the declared disconnect, and only once for it", async () => {
  const former = await save("madeUp");
  state.policies.set(former.id, chosen);
  await softDeleteNangoConnection(former.id, undefined, { byDisconnect: true });
  expect((await save("madeUp")).id).toBe(former.id);

  // The same registration, ended by another road the next time.
  await revokeConnection({ connectorKey: "madeUp", connectionId: ID, providerConfigKey: "made-up" });
  expect((await save("madeUp")).id).not.toBe(former.id);
});

it("gives new registrations after a hand-over that failed half-way", async () => {
  const former = await save("externalMcp");
  setDevActorForExternalMcp({ userId: "admin-b", organizationId: ORG });
  state.sharingFails = true;
  expect(
    await devReownRefusedFixtureConnection({ serverId: "server-1", refusedFixtureUserId: "admin-a", checkKey: async () => "ok" }),
  ).toBe("deferred");
  const [restored] = live();
  expect(restored).toMatchObject({ owner_user_id: "admin-a" });
  expect(restored.id).not.toBe(former.id);
  const attempt = state.rows.find((row) => row.owner_user_id === "admin-b")!;
  await disconnectExternalMcpServerConnection("server-1");
  const next = await registerSavedConnectionIdentity({
    connectorKey: "externalMcp", connectionId: ID, ownerUserId: "admin-b", organizationId: ORG, seed: "workspace",
  });
  expect(next.id).not.toBe(attempt.id);
});
