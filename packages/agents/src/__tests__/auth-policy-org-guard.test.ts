/**
 * Tests for cross-org guard activation in enforceRunAccess.
 *
 * enforceRunAccess must keep the actor organization and resource organization
 * distinct. The run org belongs on the resource (`organizationId`), while the
 * actor org must come from the session (`activeOrganizationId`) so a member of
 * org-B trying to read a run from org-A is denied even when the run record
 * lives in agent_runs.
 *
 * The bridge routes session.activeOrganizationId into the actor context. These
 * tests wire up the guard via an explicit `actorOrganizationId` hint on
 * ActorRoleHints so the same orgId cannot accidentally flow into both sides of
 * the guard.
 */
import { describe, it, expect, vi } from "vitest";

import { enforceRunAccess } from "../auth-policy";
import type { ActorRoleHints, AgentAuthPolicy } from "../auth-policy";
import { AuthzError } from "@/lib/authz";

const baseRun = {
  id: "run-1",
  runBy: "user-1", // owner
};

// Org-tier policy: any same-org member can read. We use this so the cross-org
// guard is the ONLY thing that can deny a non-owner — without this, the
// default owner-only policy denies independently and masks whether the
// cross-org guard fired.
const ORG_TIER_POLICY: AgentAuthPolicy = {
  runListVisibility: ["org"],
  runDataVisibility: ["org"],
  runExecuteVisibility: ["org"],
  allowRunSharing: false,
};

type ActorOrgRoleHints = ActorRoleHints & {
  // Threads session activeOrganizationId through the actor bridge.
  actorOrganizationId?: string | null;
};

describe("enforceRunAccess cross-org guard", () => {
  // -------------------------------------------------------------------------
  // Same-org member with org-tier policy + orgRole "member" must be allowed.
  // The kernel must receive session-derived org role hints so it grants
  // run.read for org_member when resource.organizationId === actor.organizationId.
  // -------------------------------------------------------------------------
  it("allows a same-org member (orgRole: member) when policy is org-tier", async () => {
    await expect(
      enforceRunAccess(
        {
          ...baseRun,
          orgId: "org-A",
          effectivePolicy: ORG_TIER_POLICY,
        },
        { actorType: "human", userId: "user-2", source: "ui" },
        "read",
        {
          platformRole: "member",
          orgRole: "member",
          actorOrganizationId: "org-A",
        } as ActorOrgRoleHints,
        async () => "member" as const,
      ),
    ).resolves.toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // The cross-org member must be denied even if granted org_member role. The
  // kernel cross-org guard inside `can()` must use actor.organizationId sourced
  // from session (org-B), not from run.orgId (org-A).
  // -------------------------------------------------------------------------
  it("denies a non-admin member in org-B from reading an org-A run (cross-org guard)", async () => {
    await expect(
      enforceRunAccess(
        {
          ...baseRun,
          orgId: "org-A",
          effectivePolicy: ORG_TIER_POLICY,
        },
        { actorType: "human", userId: "user-2", source: "ui" },
        "read",
        {
          platformRole: "member",
          orgRole: "member",
          actorOrganizationId: "org-B",
        } as ActorOrgRoleHints,
      ),
    ).rejects.toBeInstanceOf(AuthzError);
  });

  // -------------------------------------------------------------------------
  // Owner short-circuit must continue to fire regardless of actor org. Pinned
  // so the owner check stays independent from the actor-org pipeline.
  // -------------------------------------------------------------------------
  it("allows the run owner regardless of actor org (owner short-circuit preserved)", async () => {
    await expect(
      enforceRunAccess(
        {
          ...baseRun,
          orgId: "org-A",
          effectivePolicy: ORG_TIER_POLICY,
        },
        { actorType: "human", userId: "user-1", source: "ui" },
        "read",
        {
          platformRole: "member",
          actorOrganizationId: "org-B",
        } as ActorOrgRoleHints,
      ),
    ).resolves.toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // platform_admin bypasses cross-org via the kernel's platform_admin grant.
  // Pinned so admin bypass remains intact.
  // -------------------------------------------------------------------------
  it("allows platform_admin across orgs", async () => {
    await expect(
      enforceRunAccess(
        {
          ...baseRun,
          orgId: "org-A",
          effectivePolicy: ORG_TIER_POLICY,
        },
        { actorType: "human", userId: "user-2", source: "ui" },
        "read",
        {
          platformRole: "platform_admin",
          actorOrganizationId: "org-B",
        } as ActorOrgRoleHints,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("current membership for another person's run", () => {
  const run = { ...baseRun, orgId: "org-A" };
  const person = { actorType: "model", source: "mcp", userId: "reader", orgId: "org-A" } as const;
  const roles = { actorOrganizationId: "org-A", orgRole: "member" } as const;
  const denied = { statusCode: 403, message: "Run access denied." };

  it("limits a verified account to its organization and scopes without reading membership", async () => {
    const actor = { ...person, source: "a2a" as const, serviceAccountId: person.userId, tokenScopes: ["run.read"] };
    const read = vi.fn(async () => undefined);
    await enforceRunAccess(run, actor, "read", { actorOrganizationId: actor.orgId }, read);
    await expect(enforceRunAccess({ ...run, orgId: "org-B" }, actor, "read", undefined, read))
      .rejects.toMatchObject({ statusCode: 404, reason: "hidden" });
    await expect(enforceRunAccess(run, { ...actor, tokenScopes: [] }, "read", undefined, read))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses an account without an organization every organization's run", async () => {
    const actor = { ...person, source: "a2a" as const, serviceAccountId: person.userId, tokenScopes: ["run.read"], orgId: undefined };
    const open = { ...run, effectivePolicy: ORG_TIER_POLICY };
    const read = vi.fn(async () => undefined);
    for (const hints of [undefined, { actorOrganizationId: run.orgId }]) {
      await expect(enforceRunAccess(open, actor, "read", hints, read))
        .rejects.toMatchObject({ statusCode: 404, reason: "hidden" });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["model", "a2a", "human"] as const)("refuses a caller without an identity (%s)", async actorType => {
    const open = { ...run, effectivePolicy: ORG_TIER_POLICY };
    const read = vi.fn(async () => "member" as const);
    await expect(enforceRunAccess(open, { actorType, source: "mcp", orgId: run.orgId }, "read", roles, read))
      .rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });

  it("admits a member calling through a model", async () => {
    const read = vi.fn(async () => "member" as const);
    await enforceRunAccess(run, person, "read", roles, read);
    expect(read.mock.calls).toEqual([[run.orgId, person.userId]]);
  });

  it.each([undefined, "other-account"])("requires membership for a person calling through a model (%s)", async serviceAccountId => {
    const read = vi.fn(async () => undefined);
    await expect(enforceRunAccess(run, { ...person, serviceAccountId, orgRole: "org_admin" }, "read", roles, read))
      .rejects.toMatchObject(denied);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(["admin", "team:t", "project:p"] as const)("requires membership for %s access", async setting => {
    const read = vi.fn(async () => undefined);
    const standing = { ...roles, orgRole: "org_admin" as const, teamIds: ["t"], projectIds: ["p"] };
    const effectivePolicy: AgentAuthPolicy = { ...ORG_TIER_POLICY, runDataVisibility: [setting] };
    await expect(enforceRunAccess({ ...run, effectivePolicy }, person, "read", standing, read))
      .rejects.toMatchObject(denied);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "execute", "approveHitl"] as const)("requires current membership for %s", async op => {
    const read = vi.fn(async () => undefined);
    const actor = { ...person, actorType: "human" as const };
    await expect(enforceRunAccess({ ...run, effectivePolicy: ORG_TIER_POLICY }, actor, op, roles, read))
      .rejects.toMatchObject(denied);
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps ownership, platform access and earlier refusals independent of membership", async () => {
    const read = vi.fn(async () => undefined);
    await enforceRunAccess({ ...run, runBy: person.userId }, person, "read", roles, read);
    await enforceRunAccess({ ...run, coOwnerUserIds: [person.userId] }, person, "read", roles, read);
    await enforceRunAccess(run, { ...person, platformRole: "platform_admin" }, "read", undefined, read);
    await enforceRunAccess(run, person, "read", { platformRole: "platform_admin" }, read);
    const byRoleList = { ...person, roles: ["platform_admin"] };
    await enforceRunAccess({ ...run, effectivePolicy: ORG_TIER_POLICY }, byRoleList, "read", undefined, read);
    await expect(enforceRunAccess(run, { ...person, tokenScopes: [] }, "read", roles, read))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(enforceRunAccess({ ...run, orgId: "org-B" }, person, "read", roles, read))
      .rejects.toMatchObject({ statusCode: 404, reason: "hidden" });
    expect(read).not.toHaveBeenCalled();
  });

  // A person in the app has no role but the one that is read for them, so the kernel admits them only with it.
  it.each(["member", undefined] as const)("uses the role read for the kernel once (%s)", async role => {
    const read = vi.fn(async () => role);
    const actor = { ...person, actorType: "human" as const };
    const result = enforceRunAccess(run, actor, "read", { actorOrganizationId: run.orgId }, read);
    if (role) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ statusCode: 404, reason: "hidden" });
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([
    ["their role", { platformRole: "platform_admin" as const }],
    ["their role list", { roles: ["platform_admin"] }],
  ])("reads the organization role for an administrator of the installation who carries %s", async (_carrier, carried) => {
    const read = vi.fn(async () => "org_admin" as const);
    const effectivePolicy: AgentAuthPolicy = { ...ORG_TIER_POLICY, runDataVisibility: ["admin"] };
    const actor = { ...person, actorType: "human" as const, ...carried };
    await expect(enforceRunAccess({ ...run, effectivePolicy }, actor, "read", { actorOrganizationId: run.orgId }, read))
      .resolves.toBeUndefined();
  });

  it("uses the supplied platform role before the actor's role", async () => {
    const read = vi.fn(async () => undefined);
    await expect(enforceRunAccess(run, { ...person, platformRole: "platform_admin" }, "read",
      { ...roles, platformRole: "member" }, read)).rejects.toMatchObject(denied);
    expect(read).toHaveBeenCalledOnce();
  });

  it("propagates a membership error unchanged", async () => {
    const error = new Error("unavailable");
    await expect(enforceRunAccess(run, person, "read", roles, async () => { throw error; })).rejects.toBe(error);
  });
});
