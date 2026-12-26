// cinatra#1407 defect 1 — direct coverage for the SANCTIONED external-MCP
// API-key credential-path helpers in external-mcp-registry.ts (the
// mcp-server-write-actions test mocks these; this exercises the REAL bodies):
//   - importExternalMcpApiKeyConnection: Nango import + readback-verify + the
//     `externalMcp` identity seam; fail-closed when Nango is unconfigured; a
//     GENERIC error on any vault / readback failure (never the key value); the
//     identity is registered so the use-gate can later mint the bearer.
//   - revokeExternalMcpApiKeyConnection: identity soft-delete FIRST, then the
//     upstream token; never throws; no-op on an empty id.

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

const storedRows: Record<string, unknown>[] = [];
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: () => [{ rows: storedRows, rowCount: storedRows.length }],
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "public",
}));
vi.mock("@/lib/url-policy", () => ({ isPrivateUrl: () => false }));
vi.mock("@cinatra-ai/mcp-server/credentials", () => ({
  getMcpPublicBaseUrl: () => ({ publicBaseUrl: null }),
}));

const preflightSelect = vi.fn();
vi.mock("@/lib/postgres-async",()=>({runPostgresQueriesAsync:(...a:unknown[])=>preflightSelect(...a)}));
const ensureNangoIntegration = vi.fn();
const importNangoConnection = vi.fn();
const deleteNangoConnection = vi.fn();
const getNangoCredentials = vi.fn();
const isNangoConfigured = vi.fn();
vi.mock("@/lib/nango-system", () => ({
  ensureNangoIntegration: (...a: unknown[]) => ensureNangoIntegration(...a),
  importNangoConnection: (...a: unknown[]) => importNangoConnection(...a),
  deleteNangoConnection: (...a: unknown[]) => deleteNangoConnection(...a),
  getNangoCredentials: (...a: unknown[]) => getNangoCredentials(...a),
  isNangoConfigured: (...a: unknown[]) => isNangoConfigured(...a),
}));

const registerSavedConnectionIdentity = vi.fn();
vi.mock("@/lib/connection-identity-seam", () => ({
  registerSavedConnectionIdentity: (...a: unknown[]) => registerSavedConnectionIdentity(...a),
}));

const readNangoConnectionByNaturalKey = vi.fn();
const softDeleteNangoConnection = vi.fn();
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  hasRetiredNangoConnection: async () => false,
  readNangoConnectionByNaturalKey: (...a: unknown[]) => readNangoConnectionByNaturalKey(...a),
  softDeleteNangoConnection: (...a: unknown[]) => softDeleteNangoConnection(...a),
}));

// The use decision itself is tested against a real database
// (connection-use-for-call.integration.test.ts); here only what the resolver
// hands to it and does with its answer.
const enforceConnectionUseForCall = vi.fn();
const requireConnectionCall = vi.fn();
const refuseConnectionForCall = vi.fn();
class ConnectionUseDeniedError extends Error {
  readonly connectionUseDenied = true as const;
}
vi.mock("@/lib/connection-use-gate", () => ({
  enforceConnectionUseForCall: (...a: unknown[]) => enforceConnectionUseForCall(...a),
  requireConnectionCall: (...a: unknown[]) => requireConnectionCall(...a),
  refuseConnectionForCall: (...a: unknown[]) => refuseConnectionForCall(...a),
  // The decision that takes no call: the resolver does not use it.
  enforceConnectionUse: async () => undefined,
  ConnectionUseDeniedError,
}));
vi.mock("@/lib/authz/actor-context", () => ({ POLICY_VERSION: 1 }));

import {
  importExternalMcpApiKeyConnection,
  listExternalMcpServersForPreflight,
  revokeExternalMcpApiKeyConnection,
  resolveExternalMcpServerBearer,
  EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
  type ExternalMcpServerRecord,
} from "@/lib/external-mcp-registry";

const KEY = "sk-external-mcp-super-secret";
const CONN = "external-mcp-abc123";
const IDENTITY = { ownerUserId: "u1", organizationId: null, seed: "owner" as const };

beforeEach(() => {
  storedRows.length = 0;
  vi.clearAllMocks();
  isNangoConfigured.mockReturnValue(true);
  ensureNangoIntegration.mockResolvedValue(undefined);
  importNangoConnection.mockResolvedValue(undefined);
  getNangoCredentials.mockResolvedValue({ apiKey: KEY });
  registerSavedConnectionIdentity.mockResolvedValue({ id: "id-row" });
  readNangoConnectionByNaturalKey.mockResolvedValue({ id: "id-row", ownerUserId: "owner1", organizationId: null });
  softDeleteNangoConnection.mockResolvedValue(undefined);
  deleteNangoConnection.mockResolvedValue(undefined);
  enforceConnectionUseForCall.mockResolvedValue({ allowed: true });
});

function bearerRow(scope: string): ExternalMcpServerRecord {
  return {
    id: "r1",
    label: "L",
    serverUrl: "https://mcp.example.com/sse",
    nangoConnectionId: "external-mcp-x",
    scope: scope as ExternalMcpServerRecord["scope"],
    orgId: null,
    userId: scope === "user" ? "owner1" : null,
    enabled: true,
    // "unknown" despite the /sse URL — transport is never inferred from the URL (#1713).
    transport: "unknown",
    allowedTools: null,
    allowedCatalogTools: null,
    createdAt: "",
    updatedAt: "",
  };
}

describe("resolveExternalMcpServerBearer — the call decides (cinatra#7169)", () => {
  it.each(["user", "workspace", "global"])("asks the use-gate for the current call on a %s row", async (scope) => {
    await expect(resolveExternalMcpServerBearer(bearerRow(scope))).resolves.toBe(KEY);
    expect(enforceConnectionUseForCall).toHaveBeenCalledTimes(1);
    expect(enforceConnectionUseForCall).toHaveBeenCalledWith({
      identity: { id: "id-row", ownerUserId: "owner1", organizationId: null },
      call: undefined,
      source: "external-mcp-registry",
    });
  });

  it("hands on the person and organization a host caller already holds", async () => {
    const call = { userId: "u2", organizationId: "org-2" };
    await resolveExternalMcpServerBearer(bearerRow("global"), call);
    expect(enforceConnectionUseForCall).toHaveBeenCalledWith(expect.objectContaining({ call }));
  });

  it("throws the refusal and reads no key", async () => {
    enforceConnectionUseForCall.mockRejectedValue(new ConnectionUseDeniedError("denied"));
    await expect(resolveExternalMcpServerBearer(bearerRow("user"))).rejects.toMatchObject({
      connectionUseDenied: true,
    });
    expect(getNangoCredentials).not.toHaveBeenCalled();
  });

  it.each<[string, { userId: string; organizationId: string } | undefined]>([
    ["the current call", undefined],
    ["an incomplete call", { userId: "u2", organizationId: "" }],
    ["the supplied call", { userId: "u2", organizationId: "org-2" }],
  ])("refuses a saved connection without an identity for %s", async (_, call) => {
    const current = { userId: "u1", organizationId: "org-1" };
    const row = bearerRow("user");
    const asked = {
      connectorKey: "externalMcp",
      connectionId: row.nangoConnectionId,
      source: "external-mcp-registry",
    };
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    requireConnectionCall.mockResolvedValue(current);
    refuseConnectionForCall.mockRejectedValue(new ConnectionUseDeniedError("denied"));
    await expect(resolveExternalMcpServerBearer(row, call)).rejects.toMatchObject({ connectionUseDenied: true });
    if (call?.organizationId) expect(requireConnectionCall).not.toHaveBeenCalled();
    else expect(requireConnectionCall).toHaveBeenCalledWith(asked);
    expect(refuseConnectionForCall).toHaveBeenCalledWith({
      ...asked,
      call: call?.organizationId ? call : current,
      message: expect.stringMatching(/no recorded owner.*administrator must save it again/i),
    });
    expect(getNangoCredentials).not.toHaveBeenCalled();
  });
});

describe("importExternalMcpApiKeyConnection", () => {
  it("imports the key under the shared external-MCP provider, readback-verifies, and seeds the identity", async () => {
    await importExternalMcpApiKeyConnection(CONN, KEY, IDENTITY);
    expect(importNangoConnection).toHaveBeenCalledWith({
      providerConfigKey: EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
      connectionId: CONN,
      credentials: { type: "API_KEY", apiKey: KEY },
    });
    expect(getNangoCredentials).toHaveBeenCalledWith(
      EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
      CONN,
      { forceRefresh: true },
    );
    // Without this identity the resolver mints no bearer.
    expect(registerSavedConnectionIdentity).toHaveBeenCalledWith({
      connectorKey: "externalMcp",
      connectionId: CONN,
      ownerUserId: "u1",
      organizationId: null,
      seed: "owner",
    });
  });

  it("FAIL-CLOSED when Nango is not configured (never imports, never registers an identity)", async () => {
    isNangoConfigured.mockReturnValue(false);
    await expect(importExternalMcpApiKeyConnection(CONN, KEY, IDENTITY)).rejects.toThrow(/not configured/i);
    expect(importNangoConnection).not.toHaveBeenCalled();
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("throws a GENERIC readback-mismatch error carrying NO key value, and skips the identity", async () => {
    getNangoCredentials.mockResolvedValue({ apiKey: "STORED-SOMETHING-ELSE" });
    const err = await importExternalMcpApiKeyConnection(CONN, KEY, IDENTITY).catch((e) => e);
    expect(String((err as Error)?.message)).toMatch(/readback mismatch/i);
    expect(String((err as Error)?.message)).not.toContain(KEY);
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });

  it("maps a vault failure to a GENERIC error that never leaks the key", async () => {
    importNangoConnection.mockRejectedValue(new Error(`nango blew up and echoed ${KEY}`));
    const err = await importExternalMcpApiKeyConnection(CONN, KEY, IDENTITY).catch((e) => e);
    expect(String((err as Error)?.message)).toMatch(/could not store the api key/i);
    expect(String((err as Error)?.message)).not.toContain(KEY);
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
  });
});

describe("revokeExternalMcpApiKeyConnection", () => {
  it("soft-deletes the identity FIRST, then deletes the Nango token", async () => {
    await revokeExternalMcpApiKeyConnection(CONN);
    expect(readNangoConnectionByNaturalKey).toHaveBeenCalledWith("externalMcp", CONN);
    expect(softDeleteNangoConnection).toHaveBeenCalledWith("id-row");
    expect(deleteNangoConnection).toHaveBeenCalledWith(EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, CONN);
  });

  it("is a no-op on an empty id", async () => {
    await revokeExternalMcpApiKeyConnection(null);
    await revokeExternalMcpApiKeyConnection(undefined);
    await revokeExternalMcpApiKeyConnection("");
    expect(readNangoConnectionByNaturalKey).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("never throws even when BOTH teardown steps fail", async () => {
    readNangoConnectionByNaturalKey.mockRejectedValue(new Error("identity store down"));
    deleteNangoConnection.mockRejectedValue(new Error("nango down"));
    await expect(revokeExternalMcpApiKeyConnection(CONN)).resolves.toBeUndefined();
  });

  it("still deletes the Nango token when there is no identity row", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    await revokeExternalMcpApiKeyConnection(CONN);
    expect(softDeleteNangoConnection).not.toHaveBeenCalled();
    expect(deleteNangoConnection).toHaveBeenCalledWith(EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, CONN);
  });
});

// ---------------------------------------------------------------------------
// cinatra#3485 — the KEYLESS half of the same road. A server registered through
// the MCP Servers connector's own Setup form with the API-key field left blank
// registers its `externalMcp` connection IDENTITY (so the connector's Sharing
// tab lists it) and NOTHING else: no integration, no import, no readback, no
// token — the row still advertises no key and mints no bearer.
//
// Loaded here rather than through the import block above so every existing case
// of this file stays exactly where and as it was written.
// ---------------------------------------------------------------------------
const {
  externalMcpKeylessConnectionId,
  readExternalMcpKeylessConnectionIdentity,
  registerExternalMcpKeylessConnectionIdentity,
  retireExternalMcpKeylessConnectionIdentityRow,
} = await import("@/lib/external-mcp-registry");

describe("a KEYLESS external-MCP registration (cinatra#3485)", () => {
  it("registers the `externalMcp` identity WITHOUT importing any credential", async () => {
    await registerExternalMcpKeylessConnectionIdentity(externalMcpKeylessConnectionId("row-1"), {
      ownerUserId: "u1",
      organizationId: null,
      seed: "owner",
    });
    expect(registerSavedConnectionIdentity).toHaveBeenCalledWith({
      connectorKey: "externalMcp",
      connectionId: "external-mcp-keyless-row-1",
      // cinatra#3485 fix leg 5: the caller asks the seam to report whether
      // THIS call inserted the identity row or confirmed a standing one.
      onIdentityRow: expect.any(Function),
      ownerUserId: "u1",
      organizationId: null,
      seed: "owner",
    });
    // The credential half is not travelled at all.
    expect(ensureNangoIntegration).not.toHaveBeenCalled();
    expect(importNangoConnection).not.toHaveBeenCalled();
    expect(getNangoCredentials).not.toHaveBeenCalled();
  });

  it("derives a STABLE id in its own namespace — never the keyed road's credential id", () => {
    expect(externalMcpKeylessConnectionId("row-1")).toBe(externalMcpKeylessConnectionId("row-1"));
    expect(externalMcpKeylessConnectionId("row-1")).not.toBe(
      externalMcpKeylessConnectionId("row-2"),
    );
    expect(externalMcpKeylessConnectionId("row-1")).not.toBe(CONN);
  });

  it("a keyless server is judged by its own identity, mints NO bearer and never fetches a credential", async () => {
    const keyless: ExternalMcpServerRecord = { ...bearerRow("user"), nangoConnectionId: null };
    expect(await resolveExternalMcpServerBearer(keyless)).toBeNull();
    expect(readNangoConnectionByNaturalKey).toHaveBeenCalledWith(
      "externalMcp",
      externalMcpKeylessConnectionId(keyless.id),
    );
    expect(enforceConnectionUseForCall).toHaveBeenCalledTimes(1);
    expect(getNangoCredentials).not.toHaveBeenCalled();
  });

  it("a keyless server without a recorded identity stays usable", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValue(null);
    const keyless = { ...bearerRow("user"), nangoConnectionId: null, createdAt: "2026-01-01T00:00:00Z" };
    storedRows.push({
      id: keyless.id, label: keyless.label, server_url: keyless.serverUrl, nango_connection_id: null,
      scope: keyless.scope, org_id: keyless.orgId, user_id: keyless.userId, enabled: true,
      created_at: new Date(keyless.createdAt), updated_at: keyless.createdAt,
    });
    expect(await resolveExternalMcpServerBearer(keyless)).toBeNull();
    expect(enforceConnectionUseForCall).not.toHaveBeenCalled();
  });

  it("its identity is retired IDENTITY-ONLY, by its own row id, and no credential is ever asked for", async () => {
    await retireExternalMcpKeylessConnectionIdentityRow("id-row");
    // cinatra#3485 fix leg 5: the caller's own condition travels with the id,
    // and a caller that has none passes none.
    expect(softDeleteNangoConnection).toHaveBeenCalledWith("id-row", undefined);
    // A keyless identity addresses NO vault entry: the credential road is not
    // travelled at all, and the natural key is never re-resolved, so a row
    // registered after the caller read cannot be the one retired.
    expect(readNangoConnectionByNaturalKey).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("a retire whose store write fails is logged and swallowed, never thrown at the save", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    softDeleteNangoConnection.mockRejectedValueOnce(new Error("the store was unreachable"));
    await expect(retireExternalMcpKeylessConnectionIdentityRow("id-row")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("reads back the live identity the derived id addresses: its owner and its workspace, and nothing else", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValueOnce({
      id: "id-row",
      ownerUserId: "u2",
      organizationId: "org-1",
      connectorKey: "externalMcp",
      connectionId: "external-mcp-keyless-row-1",
      deletedAt: null,
    });
    expect(
      await readExternalMcpKeylessConnectionIdentity(externalMcpKeylessConnectionId("row-1")),
    ).toEqual({ id: "id-row", ownerUserId: "u2", organizationId: "org-1" });
    expect(readNangoConnectionByNaturalKey).toHaveBeenCalledWith(
      "externalMcp",
      "external-mcp-keyless-row-1",
    );
    // A read only: it retires nothing and asks for no credential.
    expect(softDeleteNangoConnection).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("a row with no live identity reads back as none", async () => {
    readNangoConnectionByNaturalKey.mockResolvedValueOnce(null);
    expect(
      await readExternalMcpKeylessConnectionIdentity(externalMcpKeylessConnectionId("row-9")),
    ).toBeNull();
  });

  it("REFUSES an id outside the derived namespace, so no road here can address a credential-backed connection", async () => {
    await expect(readExternalMcpKeylessConnectionIdentity(CONN)).rejects.toThrow(
      /not a derived keyless/i,
    );
    await expect(
      registerExternalMcpKeylessConnectionIdentity(CONN, {
        ownerUserId: "u1",
        organizationId: null,
        seed: "owner",
      }),
    ).rejects.toThrow(/not a derived keyless/i);
    expect(registerSavedConnectionIdentity).not.toHaveBeenCalled();
    expect(softDeleteNangoConnection).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });
});

describe("external MCP readonly row existence",()=>{
 it("reads complete keyed/keyless rows via one SELECT without vault calls or cache/sweep",async()=>{preflightSelect.mockResolvedValue([{rows:[{id:"s",label:"S",server_url:"https://mcp.invalid",nango_connection_id:null,scope:"user",org_id:null,user_id:"u",enabled:true,created_at:new Date().toISOString(),updated_at:new Date().toISOString()}]}]);const rows=await listExternalMcpServersForPreflight();expect(rows[0]).toMatchObject({id:"s",enabled:true,nangoConnectionId:null,serverUrl:"https://mcp.invalid"});expect(preflightSelect).toHaveBeenCalledTimes(1);expect(preflightSelect.mock.calls[0][0]).toMatchObject({transaction:false,queries:[expect.objectContaining({text:expect.stringMatching(/^SELECT/)})]});expect(getNangoCredentials).not.toHaveBeenCalled();expect(importNangoConnection).not.toHaveBeenCalled();});
 it("never turns transport failure into an empty confirmed row set",async()=>{preflightSelect.mockRejectedValue(new Error("ROW_SECRET_SENTINEL"));await expect(listExternalMcpServersForPreflight()).rejects.toThrow("Connection metadata unavailable");});
});
