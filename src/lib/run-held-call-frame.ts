import "server-only";

import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { deriveOboCeilingChain, runPlaceHoldsAgent } from "@cinatra-ai/mcp-server/obo-ceiling";
import type { DelegatedMcpActor, McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import type { AgentRunRecord } from "@cinatra-ai/agents";

import type { ConnectorInstancePendingCallRecord } from "@/lib/connector-instance-pending-call-store";

/** What a held call of an agent run stores for its release (cinatra#6470): the proof of the step that made it. */
export function heldRunCallContext(source: VerifiedExecutedRunSource): Record<string, unknown> {
  return { verifiedExecutedSource: { ...source } };
}

/**
 * Whom a call of a run's step is made for: the person of the run with the roles held now, the run's scope, the step's
 * proof and the one connector instance the run is bound to. The same for a held call (cinatra#6470) and for a step
 * that calls a connector's declared tool without a model (cinatra#3745). The person, the roles, the scope and the
 * instance are read from the run and the person, never from the call.
 *
 * Null: the run has no person, the person has no standing in the organization any more, or the run's scope does not
 * hold.
 */
export async function resolveRunCallActor(
  run: Pick<AgentRunRecord, "id" | "runBy" | "orgId" | "sourceType" | "templateId" | "projectId" | "oboCeiling" | "connectorInstanceBinding">,
  source: VerifiedExecutedRunSource,
  stepCallId?: string,
): Promise<Extract<DelegatedMcpActor, { delegation: "agent_run" }> | null> {
  if (!run.runBy) return null;
  const { resolveAgentRunMcpActor } = await import("@/lib/agent-run-actor-resolve");
  const actor = await resolveAgentRunMcpActor({ runId: run.id, runBy: run.runBy, orgId: run.orgId, sourceType: run.sourceType });
  if (!actor) return null;
  const { readAgentTemplateById } = await import("@cinatra-ai/agents");
  const template = await readAgentTemplateById(run.templateId);
  const scope = deriveOboCeilingChain({ ownerLevel: template?.ownerLevel ?? null, ownerId: template?.ownerId ?? null,
    orgId: run.orgId, projectId: run.projectId });
  if (!run.oboCeiling || !scope || !runPlaceHoldsAgent(run.oboCeiling, scope)) return null;
  return { ...actor, oboCeiling: run.oboCeiling, executionAttemptId: source.executionAttemptId,
    verifiedStepId: source.stepId, verifiedExecutedSource: source, ...(stepCallId ? { verifiedStepCallId: stepCallId } : {}),
    ...(run.connectorInstanceBinding ? { connectorInstancePin: run.connectorInstanceBinding } : {}) };
}

/**
 * The request frame a confirmed held call runs under (cinatra#6470), or null when it may not run now. The stored call
 * gives the step's proof only. Everything else is read again from the run and from the person it runs for, by the
 * same rules as for a call of the run's model: the person's roles on the instance and in the organization, the run's
 * scope and the one connector instance it is bound to. So a right that was taken away after the hold is gone here too.
 *
 * Null: the run is not running, or not under the attempt and generation that made the call; the person has no
 * standing in the organization any more; the run's scope does not hold; or the proof is not the call's own.
 */
export async function buildHeldRunCallFrame(row: ConnectorInstancePendingCallRecord): Promise<McpRequestContext | null> {
  const visit = row.run;
  const source = parseVerifiedExecutedRunSource(row.context?.verifiedExecutedSource);
  if (!visit || !source || source.executionAttemptId !== visit.attemptId || source.stepId !== visit.stepId) return null;

  const { readAgentRunById } = await import("@cinatra-ai/agents");
  const run = await readAgentRunById(visit.runId);
  if (!run || run.orgId !== visit.orgId || row.orgId !== visit.orgId || run.status !== "running" ||
      run.executionAttemptId !== visit.attemptId || (run.resetGeneration ?? 0) !== visit.generation ||
      !run.runBy || run.runBy !== row.userId) return null;

  const actor = await resolveRunCallActor(run, source, visit.stepCallId);
  if (!actor) return null;
  const { mintRunWriteAuthorityForMcp } = await import("@/lib/org-write/run-authority-mint");
  const orgWriteAuthority = await mintRunWriteAuthorityForMcp({ runId: run.id, orgId: visit.orgId, executionAttemptId: visit.attemptId });
  if (!orgWriteAuthority) return null;
  // As for a call of the model: a role that cannot be read is left out, and the tool's own checks go without it.
  const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
  const orgRole = await resolveOrgRoleForUser(visit.orgId, actor.userId).catch(() => undefined);

  return {
    userId: actor.userId, orgId: visit.orgId, runId: run.id, platformRole: actor.platformRole, ...(orgRole ? { orgRole } : {}), userIsCaller: true,
    verifiedStepId: source.stepId, verifiedExecutedSource: source, verifiedStepCallId: visit.stepCallId,
    oboCeiling: actor.oboCeiling, orgWriteAuthority, delegatedActor: actor,
    delegatedRestricted: false,
  };
}
