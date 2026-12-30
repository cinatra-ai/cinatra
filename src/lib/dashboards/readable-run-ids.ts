import "server-only";

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

type DashboardActor = PrimitiveActorContext & {
  teamIds?: string[];
  projectGrants?: unknown[];
};

export async function readRunIdsForDashboard({
  actor: caller,
  organizationIds,
}: {
  actor: DashboardActor;
  organizationIds: readonly string[];
}): Promise<string[]> {
  const { userId } = caller;
  if (!userId) return [];

  const { readReadableRunIds, resolveCallerPlatformRole, roleHintsFromActorEnvelope, resolveStartProbeRoleHints } =
    await import("@cinatra-ai/agents");
  const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
  const memberships = new Set(await listAccessibleOrgIdsForUser(userId));
  const ids = new Set<string>();
  const actor = { ...caller, platformRole: await resolveCallerPlatformRole(caller) };
  const carried = roleHintsFromActorEnvelope(actor);
  const ownReader = { actor, op: "read" as const, roles: carried ?? undefined };
  for (const organizationId of new Set(organizationIds)) {
    const standing = organizationId === actor.orgId ? carried : null;
    const scoped = { ...actor, orgId: organizationId };
    if (!standing) {
      delete scoped.teamIds;
      delete scoped.projectGrants;
      delete scoped.orgRole;
    }
    const roles = standing ?? await resolveStartProbeRoleHints(scoped, organizationId);
    if (organizationId === actor.orgId) ownReader.roles = roles;
    // Callers include the active organization even without a current membership.
    if (!memberships.has(organizationId)) continue;
    const readable = await readReadableRunIds({ organizationId }, { actor: scoped, op: "read", roles });
    for (const id of readable) ids.add(id);
  }
  for (const id of await readReadableRunIds({ runBy: userId }, ownReader)) ids.add(id);
  return [...ids];
}
