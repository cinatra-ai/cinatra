// red-first-expect: enforceConnectionUseForCurrentCall is not a function
import { beforeEach, expect, it, vi } from "vitest";
import * as gate from "@/lib/connection-use-gate";
import { enforceConnectionUseForCurrentCall, isConnectionUseDeniedError } from "@/lib/instance-connection-actor";

const frame = { userId: "owner", orgId: "other", userIsCaller: true };
const storage = { getStore: () => frame };
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: storage }));
vi.mock("@cinatra-ai/mcp-server/request-context", () => ({ mcpRequestContextStorage: storage }));
vi.mock("@cinatra-ai/llm", () => ({ getActorContext: () => undefined }));
const grants = vi.hoisted(() => vi.fn());
const identity = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-session", () => ({ resolveActorGrantsForUserInOrg: grants }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: identity,
}));
const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz/audit", () => ({ logDeniedAuditEventStrictWithCooldown: audit }));

const member = { orgRole: "member", projectGrants: [], teamIds: [] };
const stored = { id: "record", connectorKey: "key", organizationId: "home", ownerUserId: "owner" };
const question = { connectorKey: "key", connectionId: "connection", source: "test" };
const reasons = () => audit.mock.calls.map(([event]) => event.metadata.reason);

beforeEach(() => {
  audit.mockReset();
  grants.mockReset().mockResolvedValue(member);
  identity.mockReset().mockResolvedValue(stored);
  frame.orgId = "other";
});

it("refuses where the membership is gone when the grants are read", async () => {
  frame.orgId = "home";
  grants.mockReset().mockResolvedValueOnce(member).mockResolvedValue({ ...member, orgRole: undefined });
  await expect(enforceConnectionUseForCurrentCall(question)).rejects.toMatchObject({ connectionUseDenied: true });
  expect(reasons()).toEqual(["not_a_member"]);
});

it.each([
  ["has ended", null],
  ["belongs to another identity", { ...stored, id: "successor" }],
  ["belongs to another person", { ...stored, ownerUserId: "successor" }],
])("refuses where the connection %s by the time of the answer", async (_name, later) => {
  frame.orgId = "home";
  vi.spyOn(gate, "enforceConnectionUseForCall").mockResolvedValueOnce({ allowed: true, asOwner: true });
  identity.mockReset().mockResolvedValueOnce(stored).mockResolvedValue(later);
  await expect(enforceConnectionUseForCurrentCall(question)).rejects.toMatchObject({ connectionUseDenied: true });
  expect(reasons()).toEqual(["connection_changed"]);
});

it("records a failure that calls itself a recorded refusal", async () => {
  const input = {
    ...question,
    get source(): string {
      throw Object.assign(new Error("made-up failure"), { connectionUseDenied: true });
    },
  };
  await expect(enforceConnectionUseForCurrentCall(input)).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
  expect(reasons()).toEqual(["decision_failed"]);
});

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
