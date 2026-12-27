// Undoing a set of changes and going back to a version: which right is asked,
// about which scope of the object. The decision itself runs unmocked; only the
// stored rows are supplied.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readObjectScopeById: vi.fn(),
  listEventsForObject: vi.fn(),
  assertProjectWritable: vi.fn(),
}));
vi.mock("@/lib/object-history", () => ({
  readObjectScopeById: mocks.readObjectScopeById,
  listEventsForObject: mocks.listEventsForObject,
}));
vi.mock("@/lib/project-writable", () => ({ assertProjectWritable: mocks.assertProjectWritable }));

// Loaded inside the tests, because the earlier code has no such module.
// red-first-expect: Cannot find module
type RestoreAccess = typeof import("../restore-access");
const enforceUndoAccess = async (...args: Parameters<RestoreAccess["enforceUndoAccess"]>) =>
  (await import("../restore-access")).enforceUndoAccess(...args);
const enforceVersionRestoreAccess = async (...args: Parameters<RestoreAccess["enforceVersionRestoreAccess"]>) =>
  (await import("../restore-access")).enforceVersionRestoreAccess(...args);

const org = { orgId: "org_1", ownerLevel: "organization", ownerId: "org_1", visibility: "organization", projectId: null };
const team = { ...org, ownerLevel: "team", ownerId: "team_1", visibility: "team" };
const mine = { ...org, ownerLevel: "user", ownerId: "u1", visibility: "private" };
const actor = (userId: string, more = {}) =>
  ({ actorType: "human", source: "ui", userId, orgId: "org_1", orgRole: "member", ...more }) as never;
const admin = actor("a1", { orgRole: "org_admin" });
const row = (scope: typeof org | typeof mine, more = {}) => ({
  payload: {
    owner_level: scope.ownerLevel, owner_id: scope.ownerId, visibility: scope.visibility, project_id: scope.projectId,
    ...more,
  },
});
const event = (operation: string, before: object | null = null, objectId = "obj_1") =>
  ({ objectId, operation, ...org, beforeSnapshot: before }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.readObjectScopeById.mockReturnValue(org);
});

describe("enforceUndoAccess", () => {
  it.each([
    ["create", 403], ["update", 403], ["soft-delete", null], ["tombstone", null],
  ])("undoing %s asks a member for the right of the opposite step", async (operation, status) => {
    const check = enforceUndoAccess([event(operation, row(org))], actor("u1"));
    if (status) await expect(check).rejects.toMatchObject({ statusCode: status });
    else await expect(check).resolves.toBeDefined();
    await expect(enforceUndoAccess([event(operation, row(org))], admin)).resolves.toBeDefined();
  });

  it("a set without a change is like a missing one", async () => {
    await expect(enforceUndoAccess([], admin)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("returns each present object once, as it was before the undo", async () => {
    const events = [event("update", row(org)), event("update", row(team)), event("create", null, "obj_2")];
    expect(await enforceUndoAccess(events, admin)).toEqual(new Map([["obj_2", org], ["obj_1", org]]));
    mocks.readObjectScopeById.mockReturnValue(null);
    expect((await enforceUndoAccess([event("update", row(org))], admin)).size).toBe(0);
  });

  it("asks about the present owner, not about the owner at the time of the change", async () => {
    mocks.readObjectScopeById.mockReturnValue(team);
    const change = { ...(event("update", row(team)) as object), ...mine } as never;
    await expect(enforceUndoAccess([change], actor("u1"))).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      enforceUndoAccess([change], actor("t1", { teamRoles: { team_1: "team_admin" } })),
    ).resolves.toBeDefined();
  });

  it("refuses to give an object back to a private place of somebody else", async () => {
    await expect(enforceUndoAccess([event("update", row(mine))], admin)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("reads the earlier spelling of a recorded scope", async () => {
    const before = { payload: { visibility: "user:u1" } };
    await expect(enforceUndoAccess([event("update", before)], admin)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("follows the object through every step of the set, last change first", async () => {
    // Undoing the second change puts the object into the private place of u1; undoing
    // the first one is then a change of a personal object.
    const events = [event("update", row(org)), event("update", row(mine))];
    mocks.readObjectScopeById.mockReturnValue({ ...mine, visibility: "organization" });
    await expect(enforceUndoAccess(events, admin)).rejects.toMatchObject({ statusCode: 403 });
    await expect(enforceUndoAccess(events, actor("u1"))).rejects.toMatchObject({ statusCode: 403 });
    await expect(enforceUndoAccess([events[1]], actor("u1"))).resolves.toBeDefined();
  });

  it("asks the project that gets the object back, as a move into it does", async () => {
    const before = row({ ...org, projectId: "p_a" } as never);
    await enforceUndoAccess([event("update", before)], admin);
    expect(mocks.assertProjectWritable).toHaveBeenCalledWith(expect.objectContaining({ userId: "a1" }), "p_a", "write");
    mocks.readObjectScopeById.mockReturnValue({ ...org, projectId: "p_a" });
    mocks.assertProjectWritable.mockClear();
    await enforceUndoAccess([event("update", before), event("update", row(org))], admin);
    expect(mocks.assertProjectWritable).not.toHaveBeenCalled();
  });

  it("keeps a run within its project when the change was made in another one", async () => {
    mocks.readObjectScopeById.mockReturnValue({ ...org, projectId: "p_b" });
    const before = row({ ...org, projectId: "p_a" } as never);
    const run = (id: string) => actor("a1", { orgRole: "org_admin", oboCeiling: [{ tier: "project", id }] });
    await expect(enforceUndoAccess([event("update", before)], run("p_b"))).rejects.toMatchObject({ statusCode: 403 });
    await expect(enforceUndoAccess([event("update", before)], run("p_a"))).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("enforceVersionRestoreAccess", () => {
  const restore = (present: object, who = admin) =>
    enforceVersionRestoreAccess({ objectId: "obj_1", targetVersion: 2, present: present as never }, who);

  it("asks about the owner and the visibility of the version", async () => {
    const live = { ...org, deletedAt: null };
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, afterSnapshot: row(mine) }]);
    await expect(restore(live)).rejects.toMatchObject({ statusCode: 403 });
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, afterSnapshot: row(org) }]);
    await expect(restore(live)).resolves.toBeDefined();
  });

  it("asks the project that the request works in, because the writer stores it", async () => {
    const { mcpRequestContextStorage } = await import("@/lib/mcp-request-context");
    const live = { ...org, projectId: "p_b", deletedAt: null };
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, objectType: "t", afterSnapshot: row(org) }]);
    expect(await restore(live)).toEqual(live);
    expect(mocks.assertProjectWritable).not.toHaveBeenCalled();
    await mcpRequestContextStorage.run({ projectContext: { projectId: "p_a" } } as never, () => restore(live));
    expect(mocks.assertProjectWritable).toHaveBeenCalledWith(expect.objectContaining({ userId: "a1" }), "p_a", "write");
  });

  it("asks the project that an earlier spelling of the visibility names", async () => {
    const version = { payload: { visibility: "project:p_a" } };
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, objectType: "t", afterSnapshot: version }]);
    await restore({ ...org, deletedAt: null });
    expect(mocks.assertProjectWritable).toHaveBeenCalledWith(expect.objectContaining({ userId: "a1" }), "p_a", "write");
  });

  it("a deleted object or version keeps its present scope", async () => {
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, afterSnapshot: row(mine) }]);
    await expect(restore({ ...org, deletedAt: "2026-01-01" })).resolves.toBeDefined();
    mocks.listEventsForObject.mockReturnValue([{ resultVersion: 2, afterSnapshot: row(mine, { deleted_at: "x" }) }]);
    await expect(restore({ ...org, deletedAt: null })).resolves.toBeDefined();
  });
});
