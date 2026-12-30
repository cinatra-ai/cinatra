// The objects port of an extension inside an agent run. The actor built from the
// request frame carries neither the scope ceiling of the run nor the project the
// ceiling names, and as a model call it is no person who could read back a team,
// project or private record of the run. Both are stated here.

import "server-only";

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";

/** The scope ceiling of the agent run this call is made in, when it is made in one. */
export function runCeiling(): ActorContext["oboCeiling"] {
  return mcpRequestContextStorage.getStore()?.oboCeiling;
}

/**
 * For a run of a project, the project its save names and the grants of the run's person
 * the objects handlers ask for it; null for every other call. Naming the project makes
 * the save refuse, on the type it would store, a type that carries no project.
 */
export async function projectOfRun(
  ceiling: ActorContext["oboCeiling"],
): Promise<{ projectId: string; projectGrants: ActorContext["projectGrants"] } | null> {
  const projectId = ceiling?.find((entry) => entry.tier === "project")?.id;
  if (!projectId) return null;
  const person = await readerOfRun();
  return { projectId, projectGrants: person?.projectGrants ?? [] };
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
