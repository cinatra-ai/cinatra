// A stored membership may hold several roles in one value ("owner,admin").
// Every reader of a person's role in an organization gets the
// highest known one.

import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({ role: null as string | null }));

vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  betterAuthDb: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (stored.role === null ? [] : [{ role: stored.role }]) }) }),
    }),
  },
  readTeamsForUser: async () => [],
  readOrgsWithTeamsForUser: async () => [],
  readUserIsPlatformAdmin: async () => false,
  readProjectGrantsForUser: async () => [],
}));

import {
  buildCanDoOptsFromSession,
  resolveActorGrantsForUserInOrg,
  resolveOrgRoleForSession,
  resolveOrgRoleForUser,
} from "@/lib/auth-session";
import { buildActorContextFromRun } from "@/lib/authz/build-actor-context-from-run";
import { can, canDo } from "@/lib/authz/enforce";

let organization = 0;
let ORG = "";
beforeEach(() => {
  stored.role = null;
  ORG = `org-${++organization}`;
});

describe("the role of a person in an organization", () => {
  it.each([
    ["owner", "org_owner"],
    ["admin", "org_admin"],
    ["member", "member"],
    ["owner,admin", "org_owner"],
    ["admin,owner", "org_owner"],
    ["member, admin", "org_admin"],
    ["guest,member", "member"],
    ["member,platform_admin", "member"],
    ["guest", undefined],
    ["org_owner,platform_admin", undefined],
    ["", undefined],
    [null, undefined],
  ])("stored as %j", async (role, expected) => {
    stored.role = role;
    const session = { user: { id: "user-1" }, session: { activeOrganizationId: ORG } };
    expect(await resolveOrgRoleForUser(ORG, "user-1")).toBe(expected);
    expect(await resolveOrgRoleForSession(session)).toBe(expected);
    expect((await resolveActorGrantsForUserInOrg("user-1", ORG)).orgRole).toBe(expected);
    // The person's own actor and the actor of a run of this person: without a
    // known role there is no role, and what a member may do is refused.
    const opts = await buildCanDoOptsFromSession(session);
    expect(canDo(session, "project.create", undefined, opts)).toBe(expected !== undefined);
    expect(opts).toEqual({ orgRole: expected ?? null });
    const run = await buildActorContextFromRun({ id: "run-1", runBy: "user-1", orgId: ORG });
    expect(run.orgRole).toBe(expected);
    const project = { resourceType: "project" as const, resourceId: "*", organizationId: ORG };
    expect(can(run, "project.create", project)).toBe(expected !== undefined);
  });
});
