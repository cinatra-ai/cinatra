// `agent_update` and `agent_version_rollback`: the decision whether the caller
// may change the agent, the change and its version row are one transaction.
// Either all of it is stored or the agent stays as it was.

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { changeAgentAsCaller } from "./agent-version-access";
import {
  _rollbackAgentTemplateToVersion, _runAgentTemplateUpdate, mirrorUpdatedAgentTemplate, templateWriteCreatesDependentEdge,
  type AgentTemplateRecord, type CreateAgentTemplateInput,
} from "./store";
import { _createAgentTemplateVersionIfChanged } from "./store-template-versions";

/** An agent keeps the package name it was made with, so a call that names one is refused. */
export async function updateAgentAsCaller(
  actor: PrimitiveActorContext | undefined, templateId: string,
  patch: Partial<CreateAgentTemplateInput>, packageName?: string,
): Promise<{ updated: AgentTemplateRecord } | { error: string }> {
  const change = () => changeAgentAsCaller(actor, templateId, "update", async (tx, agent) => {
    if (packageName) {
      return {
        error: `packageName is immutable once assigned. Current value: '${agent.packageName}'. Create a new template if you need a different package identity.`,
      };
    }
    const record = await _runAgentTemplateUpdate(tx, templateId, patch, undefined);
    if (!record) return { error: `Template not found: ${templateId}` };
    const { version } = await _createAgentTemplateVersionIfChanged(tx, record, { createdBy: actor?.userId ?? null });
    return { updated: { ...record, currentVersionId: version.id } };
  });
  // The lock that `updateAgentTemplate` takes for the same fields, and for the same reason.
  const { withGlobalExtensionLifecycleLock } = await import("./materialize-agent-package");
  const outcome = await (templateWriteCreatesDependentEdge(patch) ? withGlobalExtensionLifecycleLock(change) : change());
  if ("error" in outcome) return outcome;
  if (outcome.done.updated) mirrorUpdatedAgentTemplate(outcome.done.updated);
  return outcome.done;
}

/** Going back to an earlier version is a change of the agent and follows the same setting. */
export async function rollbackAgentAsCaller(
  actor: PrimitiveActorContext | undefined, templateId: string, targetVersionId: string,
): Promise<{ template: AgentTemplateRecord; restoredVersionId: string } | { error: string }> {
  // A version holds the plan and the approval policy, so it always takes the lock of `updateAgentTemplate`.
  const { withGlobalExtensionLifecycleLock } = await import("./materialize-agent-package");
  const outcome = await withGlobalExtensionLifecycleLock(() => changeAgentAsCaller(
    actor, templateId, "rollback", tx => _rollbackAgentTemplateToVersion(tx, templateId, targetVersionId)));
  if ("error" in outcome) return outcome;
  mirrorUpdatedAgentTemplate(outcome.done.template);
  return outcome.done;
}
