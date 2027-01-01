import "server-only";

// ---------------------------------------------------------------------------
// The access of an approved agent-creation request (cinatra#1327, cinatra#6315).
//
// ONE implementation for both roads that publish a proposed agent: the
// approval decision (src/lib/approvals/decision-helpers.ts) and an
// administrator's proposal from a client other than the chat, which is
// published at once (agent_creation_request_propose). Both check the chosen
// target with the install rules before anything is published, and both write
// the access through the install path once the agent is published.
//
// The write runs here, behind a lazy import, so the agents package's static
// import graph does not take in @cinatra-ai/extensions (which depends on this
// package).
// ---------------------------------------------------------------------------

import { agentApprovalAccessPolicy, type AgentApprovalAccessTarget } from "./auth-policy-types";

export type AgentApprovalAccessRefusal = { code: string; message: string };

/**
 * Check the access target before anything is published, with the SAME gates
 * the install flow uses (install-target-authz): tenant membership (refuses a
 * team or project of another organization) and install authority of the actor.
 * Fail-closed: any error refuses.
 */
export async function agentApprovalAccessTargetRefusal(input: {
  userId: string;
  orgId: string;
  isAdmin: boolean;
  target: AgentApprovalAccessTarget;
}): Promise<AgentApprovalAccessRefusal | null> {
  const actor = {
    principalId: input.userId,
    organizationId: input.orgId,
    platformRole: (input.isAdmin ? "platform_admin" : "member") as "platform_admin" | "member",
  };
  try {
    const { assertTargetBelongsToActiveOrg, assertCanInstallAtTarget } = await import("./install-target-authz");
    const { projectOwnership } = await assertTargetBelongsToActiveOrg(actor, input.target, input.orgId);
    await assertCanInstallAtTarget(actor, input.target, projectOwnership);
    return null;
  } catch (err) {
    return {
      code: "target_forbidden",
      message: err instanceof Error ? err.message : "You cannot grant access at the selected scope.",
    };
  }
}

/**
 * Write the chosen access onto the published agent through the install path
 * the marketplace uses: setExtensionInstallAccess(kind "agent_template") writes
 * extension_access_policy in the same transaction as
 * agent_templates.agent_auth_policy, which run enforcement reads. Until it
 * lands the agent stays at its restrictive default (fail-closed).
 *
 * cinatra#2597 — both failures come after the request is `published`, where no
 * retry route exists, so the answer points to the agent's own Permissions page.
 */
export async function applyAgentApprovalAccess(input: {
  agentTemplateId: string | null | undefined;
  target: AgentApprovalAccessTarget;
  userId: string;
}): Promise<AgentApprovalAccessRefusal | null> {
  if (!input.agentTemplateId) {
    return {
      code: "template_unresolved",
      message:
        "The agent was published, but its record could not be resolved, so the access scope was not applied. It stays at its restrictive default — set access on the agent's own Permissions page.",
    };
  }
  try {
    const { setExtensionInstallAccess } = await import("@cinatra-ai/extensions/install-access-contract");
    await setExtensionInstallAccess({
      kind: "agent_template",
      resourceId: input.agentTemplateId,
      policy: agentApprovalAccessPolicy(input.target),
      installedFor: input.target,
      installedByUserId: input.userId,
    });
    return null;
  } catch {
    return {
      code: "access_persist_failed",
      message:
        "The agent was published, but applying the access scope failed, so the scope was not applied. It stays at its restrictive default — set access on the agent's own Permissions page.",
    };
  }
}
