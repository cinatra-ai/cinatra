import "server-only";

import { resolveEffectivePolicy } from "./auth-policy";
import { readAgentTemplateById, readRunCoOwners, type AgentRunRecord, type AgentTemplateRecord } from "./store";

/**
 * A run with the access that counts for it, as `enforceRunAccess` takes it (cinatra#6964): the
 * access set on the run itself, else its agent's, else owner-only, and the run's co-owners.
 *
 * Every place that hands a run, a list of runs or a run's events to a person reads the access
 * here. A caller that builds it itself can forget the run's own setting, and a missing policy makes
 * `enforceRunAccess` skip the access a person set.
 */
export async function withRunAccess<T extends Pick<AgentRunRecord, "id" | "templateId" | "authPolicy">>(
  run: T,
  /** The run's agent, when the caller has read it already. */
  agent?: Pick<AgentTemplateRecord, "agentAuthPolicy"> | null,
  /** The run's co-owners, when the caller has read them already. */
  knownCoOwners?: readonly { userId: string }[],
) {
  const template = agent === undefined ? await readAgentTemplateById(run.templateId) : agent;
  const coOwners = knownCoOwners ?? (await readRunCoOwners(run.id));
  return {
    ...run,
    effectivePolicy: resolveEffectivePolicy(run, template),
    coOwnerUserIds: coOwners.map((coOwner) => coOwner.userId),
  };
}
