// Coverage for the Twenty connect flow that lives in external-mcp-registry.ts
// (issue cinatra-ai/twenty-connector#39): the URL/SSRF guard, the MANDATORY live
// probe before any persistence (fail-closed), the Nango import under the SHARED
// external-MCP provider + readback-verify, and the row write. The key
// must never reach persistence when the probe fails, must never appear in a
// failure message, and the row must carry only the connection id (no key column).

import { describe, it, expect, beforeEach, vi } from "vitest";
// red-first-expect: Cannot find package '@/lib/test-support/connector-servers-in-memory'
import { answerForConnectorServers } from "@/lib/test-support/connector-servers-in-memory";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  servers: new Map<string, Record<string, unknown>>(),
  identities: [] as never[],
  grants: new Set<string>(),
}));
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: async (input: { queries: { text: string; values?: unknown[] }[] }) =>
    input.queries.map((query) => answerForConnectorServers(state, query)),
}));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: () => [{ rows: [], rowCount: 0 }] }));
vi.mock("@/lib/connection-identity-seam", () => ({ SHARED_CONNECTION_SEED: {} }));
vi.mock("@/lib/connection-use-gate", () => ({ EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL: "@unit/external-mcp" }));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "public",
}));
vi.mock("@/lib/url-policy", () => ({ isPrivateUrl: () => false }));
vi.mock("@cinatra-ai/mcp-server/credentials", () => ({ getMcpPublicBaseUrl: () => ({ publicBaseUrl: null }) }));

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

import {
  normalizeTwentyInstanceUrl,
  saveTwentyConnection,
  TwentyConnectionError,
} from "@/lib/external-mcp-registry";
import * as externalMcpRegistry from "@/lib/external-mcp-registry";

const SECRET = "sk-twenty-super-secret-key";

function mockFetch(status: number, ok = status >= 200 && status < 300) {
  const f = vi.fn().mockResolvedValue({ ok, status });
  vi.stubGlobal("fetch", f);
  return f;
}

const HOLDER = { packageName: "@unit/connector", userId: "person-1", organizationId: "org-1" };
const save = (instanceUrl: string, apiKey = SECRET) => saveTwentyConnection({ instanceUrl, apiKey, holder: HOLDER });
/** The stored servers, without the key anywhere in them. */
function storedServers() {
  const rows = [...state.servers.values()];
  expect(JSON.stringify(rows)).not.toContain(SECRET);
  return rows;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  state.servers.clear();
  state.identities.length = 0;
  isNangoConfigured.mockReturnValue(true);
  getNangoCredentials.mockResolvedValue({ apiKey: SECRET });
});

describe("normalizeTwentyInstanceUrl", () => {
  it("accepts https and derives the /mcp endpoint; strips trailing slash + pasted /mcp", () => {
    expect(normalizeTwentyInstanceUrl("https://crm.example.com")).toEqual({
      restBase: "https://crm.example.com",
      mcpUrl: "https://crm.example.com/mcp",
    });
    expect(normalizeTwentyInstanceUrl("https://crm.example.com/mcp/")).toEqual({
      restBase: "https://crm.example.com",
      mcpUrl: "https://crm.example.com/mcp",
    });
  });
  it("allows http only for localhost", () => {
    expect(normalizeTwentyInstanceUrl("http://localhost:3300").mcpUrl).toBe("http://localhost:3300/mcp");
    expect(() => normalizeTwentyInstanceUrl("http://crm.example.com")).toThrow(TwentyConnectionError);
  });
  it("rejects empty / non-URL input", () => {
    expect(() => normalizeTwentyInstanceUrl("")).toThrow(TwentyConnectionError);
    expect(() => normalizeTwentyInstanceUrl("not a url")).toThrow(TwentyConnectionError);
  });
  it("rejects private / link-local / metadata hosts (SSRF guard)", () => {
    for (const bad of [
      "https://10.0.0.5:8443",
      "https://192.168.1.10",
      "https://172.16.0.9",
      "https://169.254.169.254",
      "https://crm.internal",
      "https://box.local",
    ]) {
      expect(() => normalizeTwentyInstanceUrl(bad), bad).toThrow(TwentyConnectionError);
    }
    expect(normalizeTwentyInstanceUrl("https://crm.example.com").mcpUrl).toBe("https://crm.example.com/mcp");
  });
});

describe("saveTwentyConnection", () => {
  it("requires an API key", async () => {
    await expect(save("https://x.example", "")).rejects.toThrow(
      TwentyConnectionError,
    );
    expect(importNangoConnection).not.toHaveBeenCalled();
  });

  it("fails closed when Nango is not configured (no probe, no import)", async () => {
    isNangoConfigured.mockReturnValue(false);
    const f = mockFetch(200);
    await expect(
      save("https://crm.example.com"),
    ).rejects.toThrow(TwentyConnectionError);
    expect(f).not.toHaveBeenCalled();
    expect(importNangoConnection).not.toHaveBeenCalled();
  });

  it("rejects an unauthorized key WITHOUT importing or writing the row", async () => {
    mockFetch(401);
    await expect(
      save("https://crm.example.com"),
    ).rejects.toThrow(/rejected/i);
    expect(importNangoConnection).not.toHaveBeenCalled();
    expect(storedServers()).toEqual([]);
  });

  it("rejects an unreachable instance WITHOUT importing or writing the row", async () => {
    mockFetch(500);
    await expect(
      save("https://crm.example.com"),
    ).rejects.toThrow(/reach/i);
    expect(importNangoConnection).not.toHaveBeenCalled();
    expect(storedServers()).toEqual([]);
  });

  it("imports under the shared provider and writes the server of the person on a good probe", async () => {
    mockFetch(200);
    await save("https://crm.example.com/");

    expect(ensureNangoIntegration).toHaveBeenCalledWith(
      expect.objectContaining({ providerConfigKey: "cinatra-external-mcp", provider: "private-api-bearer" }),
    );
    const importArgs = importNangoConnection.mock.calls[0][0];
    expect(importArgs.providerConfigKey).toBe("cinatra-external-mcp");
    expect(importArgs.credentials).toEqual({ type: "API_KEY", apiKey: SECRET });
    expect(storedServers()).toEqual([
      expect.objectContaining({
        org_id: "org-1",
        server_url: "https://crm.example.com/mcp",
        nango_connection_id: importArgs.connectionId,
        allowed_catalog_tools: ["find_companies", "find_people", "find_one_company", "find_one_person", "get_views"],
      }),
    ]);
  });

  it("fails closed on a readback mismatch and never leaks the key in the message", async () => {
    mockFetch(200);
    getNangoCredentials.mockResolvedValue({ apiKey: "DIFFERENT" });
    const err = await save("https://crm.example.com").catch((e) => e);
    expect(err.message).toMatch(/readback mismatch/);
    expect(String(err.message)).not.toContain(SECRET);
    expect(storedServers()).toEqual([]);
  });

});

describe("the exports of the registry", () => {
  it("hold no reader of the connection state", () => {
    expect(Object.keys(externalMcpRegistry)).toContain("saveTwentyConnection");
    expect(Object.keys(externalMcpRegistry)).not.toContain("getTwentyConnectionState");
  });
});
