// cinatra#7169: a stored membership may hold several roles in one value
// ("owner,admin"). Every reader of a person's role in an organization gets the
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
  readProjectGrantsForUser: async () => [],
}));

import {
  resolveActorGrantsForUserInOrg,
  resolveOrgRoleForSession,
  resolveOrgRoleForUser,
} from "@/lib/auth-session";

beforeEach(() => {
  stored.role = null;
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
    ["guest", undefined],
    [null, undefined],
  ])("stored as %j", async (role, expected) => {
    stored.role = role;
    const session = { user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } };
    expect(await resolveOrgRoleForUser("org-1", "user-1")).toBe(expected);
    expect(await resolveOrgRoleForSession(session)).toBe(expected);
    expect((await resolveActorGrantsForUserInOrg("user-1", "org-1")).orgRole).toBe(expected);
  });
});
