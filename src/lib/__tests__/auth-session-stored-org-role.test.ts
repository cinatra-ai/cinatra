// cinatra#7169: a stored membership may hold several roles in one value
// ("owner,admin"). Every reader of a person's role in an organization gets the
// highest known one.

import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({ role: null as string | null }));

// React's per-render cache, which here never forgets.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cache: (read: (...args: unknown[]) => unknown) => {
    const answers = new Map<string, unknown>();
    return (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (!answers.has(key)) answers.set(key, read(...args));
      return answers.get(key);
    };
  },
}));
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
    ["guest", undefined],
    [null, undefined],
  ])("stored as %j", async (role, expected) => {
    stored.role = role;
    const session = { user: { id: "user-1" }, session: { activeOrganizationId: ORG } };
    expect(await resolveOrgRoleForUser(ORG, "user-1")).toBe(expected);
    expect(await resolveOrgRoleForSession(session)).toBe(expected);
    expect((await resolveActorGrantsForUserInOrg("user-1", ORG)).orgRole).toBe(expected);
  });

  it("is read again for a decision that asks for the membership as it is now", async () => {
    stored.role = "admin";
    expect(await resolveOrgRoleForUser(ORG, "user-1")).toBe("org_admin");
    stored.role = null;
    expect(await resolveOrgRoleForUser(ORG, "user-1")).toBe("org_admin");
    expect((await resolveActorGrantsForUserInOrg("user-1", ORG, { uncached: true })).orgRole).toBeUndefined();
  });
});
