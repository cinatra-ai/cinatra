// The objects port of an extension inside an agent run. The actor built from the
// request frame carries neither the scope ceiling of the run nor the project the
// ceiling names, and as a model call it is no person who could read back a team,
// project or private record of the run. Both are stated here.

import "server-only";

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { resolveProjectInheritanceForType } from "@/lib/project-inheritance";

/** The scope ceiling of the agent run this call is made in, when it is made in one. */
export function runCeiling(): ActorContext["oboCeiling"] {
  return mcpRequestContextStorage.getStore()?.oboCeiling;
}

/**
 * Runs a save with the project of the run's ceiling, where the frame names none. A type
 * that carries no project would leave the run's project, so nothing is stored then.
 */
export function inProjectOfRun<T>(
  ceiling: ActorContext["oboCeiling"],
  typeId: string,
  save: () => Promise<T>,
): Promise<T> {
  const frame = mcpRequestContextStorage.getStore();
  const projectId = ceiling?.find((entry) => entry.tier === "project")?.id;
  if (projectId && resolveProjectInheritanceForType(projectId, typeId) === null) {
    throw new Error(
      `ctx.objects.write stores nothing: a record of type ${typeId} carries no project, so it cannot stay in the project of the run.`,
    );
  }
  if (!frame || !projectId || frame.projectContext?.projectId) return save();
  return mcpRequestContextStorage.run({ ...frame, projectContext: { projectId } }, save);
}

/**
 * The person of the run, as a reader bounded by the run's ceiling: null outside a
 * run, and for a run whose person is no member of the organisation.
 */
export async function readerOfRun(): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  const { oboCeiling, userId, orgId } = frame ?? {};
  if (!oboCeiling || !userId || !orgId) return null;
  const [{ resolveActorGrantsForUserInOrg }, { betterAuthDb }] = await Promise.all([
    import("@/lib/auth-session"),
    import("@/lib/better-auth-db"),
  ]);
  const grants = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
  if (!grants.orgRole) return null;
  return {
    principalType: "HumanUser",
    principalId: userId,
    organizationId: orgId,
    orgRole: grants.orgRole,
    teamIds: grants.teamIds,
    projectGrants: grants.projectGrants,
    oboCeiling,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
}
