import { expect, it, vi } from "vitest";

const agents = vi.hoisted(() => ({
  roleHintsFromActorEnvelope: vi.fn(),
  resolveStartProbeRoleHints: vi.fn(),
  readReadableRunIds: vi.fn(),
}));
vi.mock("@cinatra-ai/agents", () => agents);

it("uses each organization's standing and adds personal runs once", async () => {
  await expect(import("../readable-run-ids")).resolves.toHaveProperty("readRunIdsForDashboard");
  const { readRunIdsForDashboard } = await import("../readable-run-ids");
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
  agents.roleHintsFromActorEnvelope.mockReturnValue(active);
  agents.resolveStartProbeRoleHints.mockResolvedValue(other);
  agents.readReadableRunIds.mockImplementation(async ({ organizationId }) =>
    organizationId ? [organizationId] : ["a", "former"]);

  const ids = await readRunIdsForDashboard({ actor, organizationIds: ["a", "b"] });
  expect(ids.sort()).toEqual(["a", "b", "former"]);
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
