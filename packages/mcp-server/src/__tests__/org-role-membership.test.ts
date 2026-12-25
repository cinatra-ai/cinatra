import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// resolveOrgRoleFromMembership / mapMembershipRoleToOrgRole tests
//
// The MCP transport resolves the caller's org-membership role ONCE at
// context-build time and stamps it on mcpRequestContextStorage.orgRole so MCP
// handlers can evaluate org role natively (issue #83). The mapping is the one
// cachedResolveOrgRole in src/lib/auth-session.ts uses:
//   owner → org_owner, admin → org_admin, member → member, else undefined;
//   of several roles in one value the highest known one counts.
//
// RBAC-sensitive invariants covered here:
//   - no membership row, no known role in it → null (read, gives no role)
//   - unknown role strings map to undefined (defensive)
//   - DB error → undefined (fail to "not carried", never to a role)
//   - missing orgId or userId → undefined without querying
// ---------------------------------------------------------------------------

import {
  mapMembershipRoleToOrgRole,
  resolveOrgRoleFromMembership,
} from "../actor-identity";

const queryMock = vi.fn();
const pool = { query: queryMock as never } as Parameters<
  typeof resolveOrgRoleFromMembership
>[0]["pool"];

describe("mapMembershipRoleToOrgRole", () => {
  it("maps better-auth membership roles to kernel org roles", () => {
    expect(mapMembershipRoleToOrgRole("owner")).toBe("org_owner");
    expect(mapMembershipRoleToOrgRole("admin")).toBe("org_admin");
    expect(mapMembershipRoleToOrgRole("member")).toBe("member");
  });

  it.each([
    ["owner,admin", "org_owner"],
    ["admin,owner", "org_owner"],
    ["owner,member", "org_owner"],
    ["member,admin", "org_admin"],
    [" admin , member ", "org_admin"],
    ["guest,member", "member"],
    ["guest,admin", "org_admin"],
    ["member,platform_admin", "member"],
    ["guest,superuser", undefined],
    ["owners", undefined],
    [",", undefined],
  ])("reads the highest known role of the stored value %j", (stored, role) => {
    expect(mapMembershipRoleToOrgRole(stored)).toBe(role);
  });

  it("returns undefined for unknown / null / undefined roles (never synthesizes)", () => {
    expect(mapMembershipRoleToOrgRole("org_admin")).toBeUndefined();
    expect(mapMembershipRoleToOrgRole("superuser")).toBeUndefined();
    expect(mapMembershipRoleToOrgRole("")).toBeUndefined();
    expect(mapMembershipRoleToOrgRole(null)).toBeUndefined();
    expect(mapMembershipRoleToOrgRole(undefined)).toBeUndefined();
  });
});

describe("resolveOrgRoleFromMembership", () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it("resolves the membership row for the exact (orgId, userId) pair", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ role: "admin" }] });
    const role = await resolveOrgRoleFromMembership({
      orgId: "org-1",
      userId: "user-1",
      pool,
    });
    expect(role).toBe("org_admin");
    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('public."member"');
    expect(params).toEqual(["org-1", "user-1"]);
  });

  it.each([
    ["no membership", []],
    ["an unknown role", [{ role: "guest" }]],
    ["only unknown roles", [{ role: "org_owner,platform_admin" }]],
    ["an empty text", [{ role: "" }]],
  ])("returns null for %s", async (_case, rows) => {
    queryMock.mockResolvedValueOnce({ rows });
    const role = await resolveOrgRoleFromMembership({
      orgId: "org-1",
      userId: "stranger",
      pool,
    });
    expect(role).toBeNull();
  });

  it("returns undefined without querying when orgId or userId is missing", async () => {
    expect(
      await resolveOrgRoleFromMembership({ orgId: null, userId: "user-1", pool }),
    ).toBeUndefined();
    expect(
      await resolveOrgRoleFromMembership({ orgId: "org-1", userId: null, pool }),
    ).toBeUndefined();
    expect(
      await resolveOrgRoleFromMembership({ orgId: undefined, userId: undefined, pool }),
    ).toBeUndefined();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("returns undefined (non-fatal) when the lookup throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    queryMock.mockRejectedValueOnce(new Error("connection refused"));
    const role = await resolveOrgRoleFromMembership({
      orgId: "org-1",
      userId: "user-1",
      pool,
    });
    expect(role).toBeUndefined();
    warnSpy.mockRestore();
  });
});
