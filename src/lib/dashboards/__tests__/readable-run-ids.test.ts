import { beforeEach, expect, it, vi } from "vitest";

const agents = vi.hoisted(() => ({
  resolveCallerPlatformRole: vi.fn(),
  roleHintsFromActorEnvelope: vi.fn(),
  resolveStartProbeRoleHints: vi.fn(),
  readReadableRunIds: vi.fn(),
}));
vi.mock("@cinatra-ai/agents", () => agents);
const listAccessibleOrgIdsForUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/better-auth-db", () => ({ listAccessibleOrgIdsForUser }));

beforeEach(() => {
  vi.resetAllMocks();
  agents.resolveCallerPlatformRole.mockImplementation(async actor => actor.platformRole);
});

function reader() {
  const identity = {
    actorType: "a2a", source: "a2a", userId: "reader", platformRole: "member",
    tokenScopes: ["run.read"],
  } as const;
  const actor = {
    ...identity, tokenScopes: [...identity.tokenScopes], orgId: "a", orgRole: "org_admin" as const,
    teamIds: ["team-a"], projectGrants: [{ projectId: "project-a" }],
  };
  const active = { actorOrganizationId: "a", orgRole: "org_admin", teamIds: actor.teamIds };
  const other = { actorOrganizationId: "b", orgRole: "member", teamIds: [] };
  return { identity, actor, active, other };
}

it("uses the caller's resolved platform role for organization and personal runs", async () => {
  const { readRunIdsForDashboard } = await import("../readable-run-ids");
  const actor = { actorType: "model", source: "agent", userId: "reader", orgId: "a" } as const;
  const resolved = { ...actor, platformRole: "platform_admin" };
  listAccessibleOrgIdsForUser.mockResolvedValue(["a", "b"]);
  agents.resolveCallerPlatformRole.mockResolvedValue("platform_admin");
  agents.readReadableRunIds.mockResolvedValue([]);

  await readRunIdsForDashboard({ actor, organizationIds: ["a", "b"] });

  expect(agents.resolveCallerPlatformRole.mock.calls).toEqual([[actor]]);
  expect(agents.roleHintsFromActorEnvelope).toHaveBeenCalledWith(resolved);
  expect(agents.resolveStartProbeRoleHints.mock.calls).toEqual([
    [resolved, "a"], [{ ...resolved, orgId: "b" }, "b"],
  ]);
  expect(agents.readReadableRunIds.mock.calls.map(([, reader]) => reader.actor))
    .toEqual([resolved, { ...resolved, orgId: "b" }, resolved]);
});

it("uses each organization's standing and adds personal runs once", async () => {
  const loaded = await import("../readable-run-ids").catch(() => null);
  expect(loaded).not.toBeNull();
  const { readRunIdsForDashboard } = loaded!;
  const { identity, actor, active, other } = reader();
  listAccessibleOrgIdsForUser.mockResolvedValue(["a", "b"]);
  agents.roleHintsFromActorEnvelope.mockReturnValue(active);
  agents.resolveStartProbeRoleHints.mockResolvedValue(other);
  agents.readReadableRunIds.mockImplementation(async ({ organizationId }) =>
    organizationId ? [organizationId] : ["a", "former"]);

  const ids = await readRunIdsForDashboard({ actor, organizationIds: ["a", "b"] });
  expect(ids.sort()).toEqual(["a", "b", "former"]);
  expect(listAccessibleOrgIdsForUser.mock.calls).toEqual([["reader"]]);
  expect(agents.roleHintsFromActorEnvelope).toHaveBeenCalledWith(actor);
  const scoped = { ...identity, orgId: "b" };
  expect(agents.resolveStartProbeRoleHints.mock.calls).toEqual([[scoped, "b"]]);
  expect(agents.readReadableRunIds).toHaveBeenCalledWith(
    { organizationId: "a" }, { actor, roles: active, op: "read" },
  );
  expect(agents.readReadableRunIds).toHaveBeenCalledWith(
    { organizationId: "b" }, { actor: scoped, roles: other, op: "read" },
  );
  expect(agents.readReadableRunIds).toHaveBeenCalledWith(
    { runBy: "reader" }, expect.objectContaining({ actor, op: "read" }),
  );
});

it("keeps personal runs when the active organization has no current membership", async () => {
  const loaded = await import("../readable-run-ids").catch(() => null);
  expect(loaded).not.toBeNull();
  const { identity, actor, active, other } = reader();
  listAccessibleOrgIdsForUser.mockResolvedValue(["b"]);
  agents.resolveStartProbeRoleHints.mockResolvedValueOnce(active).mockResolvedValueOnce(other);
  agents.readReadableRunIds.mockImplementation(async ({ organizationId }) =>
    organizationId ? [organizationId] : ["own-a", "former"]);

  const ids = await loaded!.readRunIdsForDashboard({ actor, organizationIds: ["a", "b"] });
  expect(ids.sort()).toEqual(["b", "former", "own-a"]);
  expect(agents.readReadableRunIds.mock.calls).toEqual([
    [{ organizationId: "b" }, { actor: { ...identity, orgId: "b" }, roles: other, op: "read" }],
    [{ runBy: "reader" }, { actor, roles: active, op: "read" }],
  ]);
});

it("propagates membership lookup failures before reading runs", async () => {
  const loaded = await import("../readable-run-ids").catch(() => null);
  expect(loaded).not.toBeNull();
  const { actor } = reader();
  const error = new Error("Membership lookup failed");
  listAccessibleOrgIdsForUser.mockRejectedValue(error);

  await expect(loaded!.readRunIdsForDashboard({ actor, organizationIds: ["a", "b"] })).rejects.toBe(error);
  expect(agents.readReadableRunIds).not.toHaveBeenCalled();
});
