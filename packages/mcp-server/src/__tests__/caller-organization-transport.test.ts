import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpServerMount } from "../index";
import { mcpRequestContextStorage } from "../request-context";
import { coreDelegatedChatAdmissionSnapshot, coreDelegatedChatAdmittedNames } from "../core-delegated-chat-surface";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/better-auth-db", () => ({ betterAuthPool: { query } }));
vi.mock("@/lib/mcp-logging", () => ({ writeMcpServerLogFile: async () => {} }));
// Let the probe report even an org-less frame.
vi.mock("@/lib/authz/mcp-boundary", () => ({ enforceMcpBoundary: async () => ({ allowed: true }) }));
vi.mock("@/lib/extension-host-context", () => ({
  prepareDeclaredRunToolArguments: async (_name: string, args: unknown) => args,
}));
vi.mock("better-auth/client", () => ({
  createAuthClient: () => ({ verifyAccessToken: async () => true }),
}));
vi.mock("@better-auth/oauth-provider/resource-client", () => ({ oauthProviderResourceClient: () => ({}) }));
vi.mock("@better-auth/oauth-provider", () => ({
  oauthProvider: vi.fn(), oauthProviderAuthServerMetadata: vi.fn(), oauthProviderOpenIdConfigMetadata: vi.fn(),
}));
vi.mock("../llm-credentials", () => ({
  DEFAULT_MCP_AUTH_SCOPES: ["mcp:connect"],
  getTrustedTokenOrigins: () => ["https://cinatra.test"],
  createMcpServerAuthPlugins: vi.fn(),
}));

// The mount also exports the admin pages.
vi.mock("@daveyplate/better-auth-ui", () => ({}));
vi.mock("@daveyplate/better-auth-ui/server", () => ({}));
vi.mock("@/components/ui/button", () => ({}));
vi.mock("@/components/ui/card", () => ({}));
vi.mock("@/components/ui/input", () => ({}));
vi.mock("@/components/ui/native-select", () => ({}));
vi.mock("@/components/ui/input-group", () => ({}));
vi.mock("@/components/ui/field", () => ({}));
vi.mock("@/components/ui/label", () => ({}));
vi.mock("@/components/page-header", () => ({}));
vi.mock("@/components/password-toggle-a11y", () => ({}));
vi.mock("../components/mcp-auth-flow-bridge", () => ({}));
vi.mock("../components/mcp-auth-ui-provider", () => ({}));
vi.mock("../components/mcp-client-manager", () => ({}));
vi.mock("../components/mcp-check-result-modal", () => ({}));
vi.mock("../components/mcp-consent-screen", () => ({}));

it.each([
  ["live membership", "studio", true, undefined, "studio"],
  ["the token of a run beside the session", "studio", true, undefined, null],
  ["membership gone", "studio", false, undefined, null],
  ["no active organization", null, true, undefined, null],
  ["delegated without organization", "studio", true, null, null],
  ["delegated with organization", "studio", true, "office", "office"],
] as const)("POST tools/call with %s", async (label, activeOrganizationId, member, delegatedOrg, orgId) => {
  const run = label.includes("a run") ? { runId: "run-1" } : null;
  const name = coreDelegatedChatAdmittedNames()[0]!;
  query.mockReset().mockImplementation((sql: string, [org, user]: string[]) => {
    if (!member || user !== "bea") return { rows: [] };
    if (sql.includes("SELECT 1 AS one") && org === "studio") return { rows: [{ one: 1 }] };
    return { rows: org === orgId ? [{ role: "admin" }] : [] };
  });
  const mount = createMcpServerMount({
    auth: { api: {} },
    getSession: async () => ({
      user: { id: "bea", role: "member", image: "avatar" },
      session: { activeOrganizationId },
    }),
    verifyDelegatedActorToken: () => delegatedOrg === undefined ? null : {
      delegation: "chat", userId: "bea", platformRole: "member", orgId: delegatedOrg,
    },
    ...(run && { resolveDurableRunContext: async () => ({ outcome: "resolved" as const, ctx: run }) }),
    loadDelegatedChatAdmissionSnapshot: async () => coreDelegatedChatAdmissionSnapshot(),
    registerCapabilities(srv) {
      srv.registerTool(name, { title: name, description: name, inputSchema: z.object({}) }, async () => {
        const frame = mcpRequestContextStorage.getStore()!;
        return {
          content: [{ type: "text", text: "frame" }],
          structuredContent: { userId: frame.userId, orgId: frame.orgId, orgRole: frame.orgRole ?? null, runId: frame.runId ?? null },
        };
      });
    },
  });
  const response = await mount.TransportHandlers.POST(new Request("https://cinatra.test/api/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer test", "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    result: { structuredContent: { userId: "bea", orgId, orgRole: orgId ? "org_admin" : null, runId: run?.runId ?? null } },
  });
  if (delegatedOrg !== undefined || run) expect(query).not.toHaveBeenCalledWith(expect.anything(), ["studio", "bea"]);
});
