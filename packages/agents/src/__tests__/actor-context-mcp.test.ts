// actorContextFromMcpRequest adapts MCP request actor context.
// These tests verify the adapter is exported from auth-policy.ts.
//
// A person's own call takes teams, team roles, project grants and
// the organization role from `resolveActorGrantsForUserInOrg`, the reader the pages use. projectIds is
// DERIVED from the project grants. The two roads are compared with the real
// readers in src/lib/__tests__/tool-call-team-roles-7765.test.ts.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { readProjectGrantsForUserInOrg, readTeamsForUser } from "@/lib/better-auth-db";
import { actorContextFromMcpRequest } from "../auth-policy";

// ---------------------------------------------------------------------------
// Module mock — intercept DB calls
// ---------------------------------------------------------------------------

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => [{ id: "team-1", name: "Team One" }]),
  readProjectGrantsForUserInOrg: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn().mockResolvedValue(false),
}));

const GRANTS = {
  orgRole: "member" as const,
  teamIds: ["team-1"],
  teamRoles: { "team-1": "team_admin" as const },
  projectGrants: [{ projectId: "proj-1", effectiveRole: "admin" as const, accessSource: "team" as const }],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("actorContextFromMcpRequest", () => {
  const inStore = async <T,>(
    store: Record<string, unknown>,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    return (mcpRequestContextStorage as {
      run: (s: unknown, cb: () => Promise<T>) => Promise<T>;
    }).run(store, fn);
  };

  /** The person's own call, with the organization its request states. */
  const ownCall = (actor: PrimitiveActorContext) =>
    inStore({ orgId: "org-1", userId: "user-1" }, () => actorContextFromMcpRequest(actor, "org-1"));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveActorGrantsForUserInOrg).mockResolvedValue(GRANTS);
  });

  it("takes teams, team roles, project grants and the organization role from the shared reader when userId and orgId are both present", async () => {
    const actor = { userId: "user-1", source: "ui" } as unknown as PrimitiveActorContext;
    const result = await ownCall(actor);

    expect(resolveActorGrantsForUserInOrg).toHaveBeenCalledWith("user-1", "org-1", undefined, readProjectGrantsForUserInOrg);
    expect(result).toMatchObject({ ...GRANTS, organizationId: "org-1", projectIds: ["proj-1"] });
  });

  it("does NOT call DB and leaves teamIds/projectIds undefined when userId is missing", async () => {
    // No userId on actor
    const actor = { source: "ui" } as unknown as PrimitiveActorContext;
    const result = await actorContextFromMcpRequest(actor, "org-1");

    expect(resolveActorGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(readTeamsForUser).not.toHaveBeenCalled();
    expect(readProjectGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(result.teamIds).toBeUndefined();
    expect(result.projectIds).toBeUndefined();
  });

  it("does NOT call DB and leaves teamIds/projectIds undefined when orgId is null", async () => {
    const actor = { userId: "user-1", source: "ui" } as unknown as PrimitiveActorContext;
    const result = await actorContextFromMcpRequest(actor, null);

    expect(resolveActorGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(readTeamsForUser).not.toHaveBeenCalled();
    expect(readProjectGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(result.teamIds).toBeUndefined();
    expect(result.projectIds).toBeUndefined();
  });

  it("returns empty teamIds/projectIds arrays when DB returns empty results", async () => {
    vi.mocked(resolveActorGrantsForUserInOrg).mockResolvedValueOnce({ teamIds: [], projectGrants: [] });

    const actor = { userId: "user-1", source: "ui" } as unknown as PrimitiveActorContext;
    const result = await ownCall(actor);

    expect(resolveActorGrantsForUserInOrg).toHaveBeenCalled();
    expect(result.teamIds).toEqual([]);
    expect(result.projectIds).toEqual([]);
  });

  it("stops when the shared reader fails", async () => {
    vi.mocked(resolveActorGrantsForUserInOrg).mockRejectedValueOnce(new Error("no answer"));
    const actor = { userId: "user-1", source: "ui" } as unknown as PrimitiveActorContext;
    await expect(ownCall(actor)).rejects.toThrow("no answer");
  });

  // -------------------------------------------------------------------------
  // orgRole carried natively on the MCP request context (issue #83).
  // A person's own call takes the role that was read. A call from a run takes
  // the store's orgRole, only when the store's (orgId, userId) pair matches the
  // org being attached AND the envelope's actor — otherwise it must stay
  // undefined (fail closed; on-demand per-gate resolution still covers).
  // -------------------------------------------------------------------------

  it("attaches store orgRole when store org and user BOTH match (org-match guard pass)", async () => {
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore(
      { orgId: "org-1", userId: "user-1", orgRole: "org_admin", runId: "run-1" },
      () => actorContextFromMcpRequest(actor, "org-1"),
    );
    expect(result.orgRole).toBe("org_admin");
  });

  it("does NOT attach store orgRole when the orgId param is a DIFFERENT (resource) org", async () => {
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore(
      { orgId: "org-1", userId: "user-1", orgRole: "org_admin", runId: "run-1" },
      () => actorContextFromMcpRequest(actor, "other-org"),
    );
    expect(result.orgRole).toBeUndefined();
  });

  it("does NOT attach store orgRole when the envelope userId differs from the store userId", async () => {
    const actor = { userId: "someone-else", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore(
      { orgId: "org-1", userId: "user-1", orgRole: "org_owner" },
      () => actorContextFromMcpRequest(actor, "org-1"),
    );
    expect(result.orgRole).toBeUndefined();
  });

  it("a person's own call has the role that was read, not the one the store carries", async () => {
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const own = () => actorContextFromMcpRequest(actor, "org-1");
    expect((await inStore({ orgId: "org-1", userId: "user-1", orgRole: "org_admin" }, own)).orgRole).toBe("member");
  });

  it("a call without a request has the memberships of the person and no role", async () => {
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await actorContextFromMcpRequest(actor, "org-1");
    expect(result.teamIds).toEqual(["team-1"]);
    expect(result.orgRole).toBeUndefined();
    expect(result.teamRoles).toBeUndefined();
  });

  it("a run takes its memberships without the shared reader", async () => {
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore({ orgId: "org-1", userId: "user-1", runId: "run-1" }, () =>
      actorContextFromMcpRequest(actor, "org-1"));
    expect(resolveActorGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(readTeamsForUser).toHaveBeenCalledWith("user-1", "org-1");
    expect(readProjectGrantsForUserInOrg).toHaveBeenCalledWith("user-1", "org-1", { teamIds: ["team-1"] });
    expect(result.teamRoles).toBeUndefined();
  });
});
