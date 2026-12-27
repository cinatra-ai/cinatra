// actorContextFromMcpRequest adapts MCP request actor context.
// These tests verify the adapter is exported from auth-policy.ts.
//
// A person's own call takes teams, team roles, project grants and organization
// role from `resolveActorGrantsForUserInOrg`, the reader the pages use.
// projectIds is DERIVED from the project grants.
// The two roads are compared with the real readers in
// src/lib/__tests__/tool-call-team-roles-7765.test.ts.
//
// red-first-pin: reads no team and no project and leaves teamIds/projectIds undefined when the user id is missing
// red-first-pin: reads no team and no project and leaves teamIds/projectIds undefined when the organization is null
// red-first-pin: a run takes the organization role of the request frame for the frame's own person
// red-first-pin: a run does not take the organization role of the request frame for another person

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { readProjectGrantsForUser, readTeamsForUser } from "@/lib/better-auth-db";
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
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn().mockResolvedValue(false),
}));

const GRANTS = {
  teamIds: ["team-1"],
  teamRoles: { "team-1": "team_admin" as const },
  projectGrants: [{ projectId: "proj-1", effectiveRole: "admin" as const, accessSource: "team" as const }],
  orgRole: "org_admin" as const,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("actorContextFromMcpRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveActorGrantsForUserInOrg).mockResolvedValue(GRANTS);
  });

  // red-first-expect: to be called with arguments
  it("takes teams, team roles, project grants and organization role from the shared reader", async () => {
    const actor = { userId: "user-1", source: "ui" } as unknown as PrimitiveActorContext;
    const result = await actorContextFromMcpRequest(actor, "org-1");

    expect(resolveActorGrantsForUserInOrg).toHaveBeenCalledWith("user-1", "org-1");
    expect(result).toMatchObject({ ...GRANTS, organizationId: "org-1", projectIds: ["proj-1"] });
  });

  it.each([
    ["the user id is missing", {}, "org-1"],
    ["the organization is null", { userId: "user-1" }, null],
  ])("reads no team and no project and leaves teamIds/projectIds undefined when %s", async (_label, who, orgId) => {
    const actor = { ...who, source: "ui" } as unknown as PrimitiveActorContext;
    const result = await actorContextFromMcpRequest(actor, orgId);

    expect(resolveActorGrantsForUserInOrg).not.toHaveBeenCalled();
    expect(readTeamsForUser).not.toHaveBeenCalled();
    expect(readProjectGrantsForUser).not.toHaveBeenCalled();
    expect(result.teamIds).toBeUndefined();
    expect(result.projectIds).toBeUndefined();
  });

  // The organization role the transport resolved is not the source of a person's
  // own call: the reader answers for the organization that was asked for.
  const inStore = async <T,>(
    store: Record<string, unknown>,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    return (mcpRequestContextStorage as {
      run: (s: unknown, cb: () => Promise<T>) => Promise<T>;
    }).run(store, fn);
  };

  // red-first-expect: to be 'member'
  it("does not take the organization role of the request frame", async () => {
    vi.mocked(resolveActorGrantsForUserInOrg).mockResolvedValue({ ...GRANTS, orgRole: "member" });
    const actor = { userId: "user-1", source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore(
      { orgId: "org-1", userId: "user-1", orgRole: "org_admin" },
      () => actorContextFromMcpRequest(actor, "org-1"),
    );
    expect(result.orgRole).toBe("member");
  });

  it.each([
    ["takes the organization role of the request frame for the frame's own person", "user-1", "org_admin"],
    ["does not take the organization role of the request frame for another person", "someone-else", undefined],
  ])("a run %s", async (_label, userId, orgRole) => {
    const actor = { userId, source: "mcp" } as unknown as PrimitiveActorContext;
    const result = await inStore(
      { orgId: "org-1", userId: "user-1", orgRole: "org_admin", runId: "run-1" },
      () => actorContextFromMcpRequest(actor, "org-1"),
    );
    expect(readTeamsForUser).toHaveBeenCalledWith(userId, "org-1");
    expect(result.orgRole).toBe(orgRole);
  });
});
