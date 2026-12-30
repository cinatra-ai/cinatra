import { expect, it, vi } from "vitest";
import { enforceConnectionUseForCurrentCall, isConnectionUseDeniedError } from "@/lib/instance-connection-actor";

const frame = {
  userId: "owner", orgId: "home",
  a2aActorContext: { userId: "owner", orgId: "other" },
};
const storage = { getStore: () => frame };
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: storage }));
vi.mock("@cinatra-ai/mcp-server/request-context", () => ({ mcpRequestContextStorage: storage }));
vi.mock("@cinatra-ai/llm", () => ({ getActorContext: () => undefined }));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ orgRole: "member", projectGrants: [], teamIds: [] }),
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: async () => ({
    id: "record", connectorKey: "key", organizationId: "home", ownerUserId: "owner",
  }),
}));
const audit = vi.fn();
vi.mock("@/lib/authz/audit", () => ({ logDeniedAuditEventStrictWithCooldown: audit }));

it("returns a generic refusal when the cross-organization audit fails", async () => {
  audit.mockRejectedValueOnce(new Error("audit failed", { cause: "query parameters" }));
  const error = await enforceConnectionUseForCurrentCall({
    connectorKey: "key", connectionId: "connection", source: "test",
  }).catch((failure: unknown) => failure);
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({
    metadata: expect.objectContaining({ reason: "cross_org", callOrganizationId: "other" }),
  }));
  expect(isConnectionUseDeniedError(error)).toBe(true);
  expect(error).toMatchObject({
    statusCode: 403, reason: "forbidden",
    message: "This connection is not open to this call. Its owner or an administrator of the organization can give access.",
  });
  expect(error).not.toHaveProperty("cause");
});
