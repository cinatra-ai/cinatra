import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({
    user: { id: "user-1" },
    session: { activeOrganizationId: "org-active" },
  })),
  getActorContext: vi.fn(),
  resolveOrgRoleForSession: vi.fn(async () => "org_owner"),
  resolveOrgRoleForUser: vi.fn(async (orgId: string, userId: string) =>
    orgId === "org-context" && userId === "user-1" ? "member" : "org_owner",
  ),
}));
vi.mock("@/lib/better-auth-db", () => ({
  listTeamsForOrg: vi.fn(),
  readTeamsForUser: vi.fn(async () => [{ id: "team-1" }]),
  readProjectGrantsForUser: vi.fn(async () => []),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ listArtifacts: vi.fn() }));

import { readProjectGrantsForUser } from "@/lib/better-auth-db";
import { DASHBOARD_VISIBILITY_RESOLVERS } from "../auth/dashboard-visibility-resolvers";

describe("DASHBOARD_VISIBILITY_RESOLVERS.getVisibleProjectIds", () => {
  it("reads project grants with the user's member role in the context organization", async () => {
    await DASHBOARD_VISIBILITY_RESOLVERS.getVisibleProjectIds!({
      userId: "user-1",
      organizationId: "org-context",
      workspaceId: "workspace-1",
      teamIds: ["team-1"],
      ownerLevel: "user",
      accessibleOrgIds: ["org-context", "org-active"],
    });

    expect(readProjectGrantsForUser).toHaveBeenCalledWith("user-1", "org-context", {
      teamIds: ["team-1"],
      orgRole: "member",
    });
  });
});
