// Single-tenant owner of an instance connection that names none.
//
// Asserts the resolver picks the oldest org (resolveDefaultOrgId) + the oldest
// owner/admin MEMBER of that org, and fails soft (null) when no org or no
// admin-capable member exists.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- module boundary mocks ---------------------------------------------------

const resolveDefaultOrgId = vi.fn<() => Promise<string | null>>();
vi.mock("@cinatra-ai/agents", () => ({
  resolveDefaultOrgId: () => resolveDefaultOrgId(),
}));

type MemberRow = { userId: string; role: string | null; createdAt: Date };
let memberRows: MemberRow[] = [];
const whereSpy = vi.fn();

// Drizzle chain stub for betterAuthDb.select().from().where().orderBy().
// orderBy resolves to the (already createdAt-ASC-ordered) memberRows fixture.
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: {
    select: () => ({
      from: () => ({
        where: (...args: unknown[]) => {
          whereSpy(...args);
          return {
            orderBy: () => Promise.resolve(memberRows),
          };
        },
      }),
    }),
  },
  betterAuthMembers: {
    userId: "userId",
    role: "role",
    createdAt: "createdAt",
    organizationId: "organizationId",
  },
}));

import * as identity from "@/lib/content-editor-run-identity";

const { resolveSingleTenantContentEditorIdentity } = identity;

beforeEach(() => {
  resolveDefaultOrgId.mockReset();
  whereSpy.mockReset();
  memberRows = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("resolveSingleTenantContentEditorIdentity", () => {
  it("returns null when there is no default org", async () => {
    resolveDefaultOrgId.mockResolvedValue(null);
    expect(await resolveSingleTenantContentEditorIdentity()).toBeNull();
  });

  it("returns null when the default org has no owner/admin member", async () => {
    resolveDefaultOrgId.mockResolvedValue("org_1");
    memberRows = [
      { userId: "u_member", role: "member", createdAt: new Date("2026-01-01") },
    ];
    expect(await resolveSingleTenantContentEditorIdentity()).toBeNull();
  });

  it("picks the oldest org and its oldest admin-capable member", async () => {
    resolveDefaultOrgId.mockResolvedValue("org_1");
    // Fixture is ordered createdAt ASC (mirrors the orderBy the query issues).
    memberRows = [
      { userId: "u_member", role: "member", createdAt: new Date("2026-01-01") },
      { userId: "u_admin_first", role: "admin", createdAt: new Date("2026-02-01") },
      { userId: "u_admin_second", role: "owner", createdAt: new Date("2026-03-01") },
    ];
    const out = await resolveSingleTenantContentEditorIdentity();
    expect(out).toEqual({ orgId: "org_1", runBy: "u_admin_first" });
  });

  it("treats comma-joined 'owner,admin' role as admin-capable", async () => {
    resolveDefaultOrgId.mockResolvedValue("org_1");
    memberRows = [
      { userId: "u_combo", role: "owner,admin", createdAt: new Date("2026-01-01") },
    ];
    const out = await resolveSingleTenantContentEditorIdentity();
    expect(out).toEqual({ orgId: "org_1", runBy: "u_combo" });
  });

  it("recognizes a plain 'owner' as admin-capable", async () => {
    resolveDefaultOrgId.mockResolvedValue("org_1");
    memberRows = [
      { userId: "u_owner", role: "owner", createdAt: new Date("2026-01-01") },
    ];
    const out = await resolveSingleTenantContentEditorIdentity();
    expect(out).toEqual({ orgId: "org_1", runBy: "u_owner" });
  });
});

// cinatra#7789: the connection of a website is not read to say for whom an edit runs.
describe("the reader of a website connection's stored person and organization", () => {
  it("is gone", () => {
    expect(Object.keys(identity)).toEqual(["resolveSingleTenantContentEditorIdentity"]);
  });
});
