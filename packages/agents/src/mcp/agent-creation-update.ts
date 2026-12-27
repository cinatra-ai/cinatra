import "server-only";

import semver from "semver";
import { listAgentCreationRequests } from "@/lib/agent-creation-requests-store";
import { can } from "@/lib/authz";
import type { ResourceRef } from "@/lib/authz";
import { resolveInstanceVendorSegment } from "./agent-source-paths";
import type { AgentAuthPolicy } from "../auth-policy-types";

// ---------------------------------------------------------------------------
// cinatra#6317 — a new version of an installed chat-created agent, proposed
// from the chat (maintainer decisions of 2026-12-18 and 2026-12-19: extensions
// are created from within the chat; every install road follows the same
// install rules).
//
// A proposal whose published name (`@<instance namespace>/<slug>`) is held by
// an agent that is installed and live here, that this organization created
// through the chat (one of its proposals was published under that name), is a
// proposal of a NEW VERSION of that agent, not a name collision. It is filed,
// reviewed, published to the local registry and approved like every proposal;
// the approval installs it as an UPDATE through the shared install pipeline
// (`installPublishedAgentThroughPipeline`: `rootAction: "update"`, the road the
// Extensions screen's update takes), whose rollback keeps the installed
// version when the update fails. Archive and removal are the Extensions
// screen's own actions, as for every installed agent; nothing here adds one.
//
// Who may propose it: a person the authorization kernel grants `agent.update`
// ("Update agents", shown as Edit in the permission matrix) on that agent and
// who is within the agent's access scope; a platform administrator (the role
// that approves) too. The version must be higher than the installed one.
// Anything else under that name stays a collision, as before.
// ---------------------------------------------------------------------------

export const PROPOSAL_UPDATE_NOT_PERMITTED = "proposal_update_not_permitted" as const;
export const PROPOSAL_UPDATE_VERSION_NOT_NEWER = "proposal_update_version_not_newer" as const;
export const PROPOSAL_NAME_TAKEN_SINCE_FILED = "proposal_name_taken_since_filed" as const;
export const PROPOSAL_UPDATE_TARGET_CHANGED = "proposal_update_target_changed" as const;
export const PROPOSAL_UPDATE_CHECK_FAILED = "proposal_update_check_failed" as const;

/** What a proposal records when it is filed as a new version of an installed
 *  agent: that agent's name, template and installed version at the time. */
export type RecordedUpdate = { packageName: string; templateId: string; installedVersion: string };

export function recordedUpdateOf(agent: InstalledChatAgent): RecordedUpdate {
  return { packageName: agent.packageName, templateId: agent.template.id, installedVersion: agent.installedVersion };
}

/** An installed, live agent this organization created through the chat. */
export type InstalledChatAgent = {
  packageName: string;
  installedVersion: string;
  template: {
    id: string;
    orgId: string | null;
    ownerLevel: string | null;
    ownerId: string | null;
    /** The access scope the approval chose (mirrored from the extension access policy). */
    agentAuthPolicy: AgentAuthPolicy | null;
  };
};

type ActorLike = {
  userId?: string | null;
  platformRole?: string | null;
  [key: string]: unknown;
};

// One import promise per module, shared by calls that run at the same time.
// The agent store is reached by a destructured import of its reader, as the
// agent creation handlers do (the org-write boundary gate treats a whole-module
// import of ../store as access to its writers).
let canonicalStoreModule: Promise<typeof import("@cinatra-ai/extensions/canonical-store")> | undefined;
const canonicalStore = () => (canonicalStoreModule ??= import("@cinatra-ai/extensions/canonical-store"));

/** The name a proposal of this slug is published and installed under. */
export function publishedNameOfSlug(packageSlug: string): string {
  return `@${resolveInstanceVendorSegment()}/${packageSlug}`;
}

/**
 * The installed chat-created agent of this organization under `packageName`,
 * or null when the name is free or held by something else (another
 * organization's agent, an agent not created through the chat, an archived
 * install). Read errors propagate: the callers fail closed.
 */
export async function readInstalledChatAgent(packageName: string, orgId: string): Promise<InstalledChatAgent | null> {
  const { readInstalledExtensionsByPackageName } = await canonicalStore();
  const live = (await readInstalledExtensionsByPackageName(packageName)).filter(
    (row) => (row.status === "active" || row.status === "locked") && row.kind === "agent",
  );
  if (live.length === 0) return null;
  const { readAgentTemplateByPackageName } = await import("../store");
  const template = await readAgentTemplateByPackageName(packageName);
  if (!template || template.orgId !== orgId) return null;
  const createdHere = listAgentCreationRequests({ orgId, status: "published", limit: 10_000 }).some(
    (row) => (row.publishResult as { packageName?: unknown } | null)?.packageName === packageName,
  );
  if (!createdHere) return null;
  const versions = live
    .map((row) => (row.source as { version?: unknown } | null)?.version)
    .filter((v): v is string => typeof v === "string" && semver.valid(v) !== null);
  const installedVersion =
    versions.sort(semver.rcompare)[0] ?? (typeof template.packageVersion === "string" ? template.packageVersion : null);
  if (!installedVersion) return null;
  return {
    packageName,
    installedVersion,
    template: {
      id: template.id,
      orgId: template.orgId,
      ownerLevel: template.ownerLevel,
      ownerId: template.ownerId,
      agentAuthPolicy: template.agentAuthPolicy ?? null,
    },
  };
}

/** Whether `version` may install over the installed chat-created agent. */
export function isNewerVersion(version: string, agent: InstalledChatAgent): boolean {
  return semver.valid(version) !== null && semver.valid(agent.installedVersion) !== null && semver.gt(version, agent.installedVersion);
}

/**
 * Whether the actor may change the installed agent: `agent.update` on it (the
 * existing permission; held by organization owners and administrators, and by
 * the developer role where a grant of it covers the agent: a grant for the
 * whole organization, or for the team or project the agent's access scope
 * names), and the actor is inside the access scope the approval chose for the
 * agent (who may use it). A platform administrator may.
 */
export async function mayEditInstalledAgent(
  actor: ActorLike,
  orgId: string,
  agent: { template: Pick<InstalledChatAgent["template"], "id" | "orgId" | "ownerLevel" | "ownerId" | "agentAuthPolicy"> },
): Promise<boolean> {
  if (actor.platformRole === "platform_admin") return true;
  if (!actor.userId) return false;
  const { actorContextFromMcpRequest, evaluateActorWithinAgentTemplateScope, policyAllows, resolveEffectivePolicy } =
    await import("../auth-policy");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctx = (await actorContextFromMcpRequest(actor as any, orgId)) as Awaited<ReturnType<typeof actorContextFromMcpRequest>> & {
    roles?: string[];
  };
  // The person asked about, not the session that asks (an approving
  // administrator's session must not lend its standing to the author).
  ctx.platformRole = undefined;
  if (!ctx.orgRole) {
    const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
    ctx.orgRole = await resolveOrgRoleForUser(orgId, actor.userId);
  }
  const { template } = agent;
  const policy = resolveEffectivePolicy(null, { agentAuthPolicy: template.agentAuthPolicy });
  const scopeTokens = new Set<string>([
    ...policy.runListVisibility,
    ...policy.runDataVisibility,
    ...policy.runExecuteVisibility,
  ].map(String));
  // A role grant names its scope; the developer role counts only where its scope covers this agent.
  const { readRoleGrantsForUser } = await import("@/lib/authz/role-grant-store");
  const developerHere = (await readRoleGrantsForUser(actor.userId, orgId)).some(
    (grant) =>
      grant.role === "developer"
      && ((grant.scopeLevel === "organization" && grant.scopeRecordId === orgId)
        || scopeTokens.has(`${grant.scopeLevel}:${grant.scopeRecordId}`)),
  );
  ctx.roles = developerHere ? ["developer"] : [];
  const ref: ResourceRef = {
    resourceType: "agent",
    resourceId: template.id,
    organizationId: template.orgId ?? undefined,
    ownerType: template.ownerLevel === "team" ? "team" : template.ownerLevel === "user" ? "user" : "organization",
    ownerId: template.ownerId ?? template.orgId ?? undefined,
  };
  return (
    can(ctx, "agent.update", ref)
    && evaluateActorWithinAgentTemplateScope(template, ctx).allowed
    && policyAllows(policy, "execute", ctx)
  );
}

/**
 * The proposal-time answer for a proposal (or an edit) of `packageSlug` at
 * `version` by `actor`: `update` when it is a new version of an installed
 * chat-created agent the actor may change, a refusal when it names one but may
 * not install over it, and `null` when the name is not one (a new agent, or a
 * collision the build refuses as before).
 */
export async function chatAgentUpdateOf(input: {
  actor: ActorLike;
  orgId: string;
  packageSlug: string;
  version: string;
}): Promise<{ update: InstalledChatAgent } | { error: string; code: string } | null> {
  const packageName = publishedNameOfSlug(input.packageSlug);
  let agent: InstalledChatAgent | null;
  try {
    agent = await readInstalledChatAgent(packageName, input.orgId);
  } catch (err) {
    // Fail closed: whether this would change an installed agent is unknown.
    console.warn(`[agent_creation_request] reading the installed agent ${packageName} failed:`, err);
    return {
      error: `Whether ${packageName} is an installed agent could not be read, so the proposal was not saved. Try again later.`,
      code: PROPOSAL_UPDATE_CHECK_FAILED,
    };
  }
  if (!agent) return null;
  if (!(await mayEditInstalledAgent(input.actor, input.orgId, agent))) {
    return {
      error:
        `${packageName} is an installed agent, and this proposal would change it. Only a person who may edit that ` +
        "agent can propose a new version of it. The proposal was not saved.",
      code: PROPOSAL_UPDATE_NOT_PERMITTED,
    };
  }
  if (!isNewerVersion(input.version, agent)) {
    return {
      error:
        `${packageName} is installed at ${agent.installedVersion}. A new version of it must have a higher version ` +
        `than that (this proposal: ${input.version}). The proposal was not saved.`,
      code: PROPOSAL_UPDATE_VERSION_NOT_NEWER,
    };
  }
  return { update: agent };
}

/**
 * Asked again where a proposal is installed (the approval and the retry of a
 * failed install), with what is installed NOW: a name held by an installed
 * agent is installed over only when the proposal was filed as a new version of
 * exactly that agent (the same template), its version is still higher, and its
 * author still may edit that agent (read fresh). A proposal filed while the
 * name was free is never installed over an agent that holds the name since.
 * Null when the install may go on; read errors refuse.
 */
export async function installTargetRefusal(input: {
  packageName: string;
  version: string;
  orgId: string;
  authorId: string;
  updateOf: RecordedUpdate | null | undefined;
}): Promise<{ error: string; code: string } | null> {
  const { packageName, version, orgId, updateOf } = input;
  const nothing = " Nothing was installed.";
  try {
    const { readInstalledExtensionsByPackageName } = await canonicalStore();
    const live = (await readInstalledExtensionsByPackageName(packageName)).some(
      (row) => row.status === "active" || row.status === "locked",
    );
    const { readAgentTemplateByPackageName } = await import("../store");
    if (!live && !(await readAgentTemplateByPackageName(packageName))) return null;
    if (!updateOf) {
      return {
        error:
          `${packageName} was free when this proposal was filed and is now held by an installed agent. A proposal ` +
          "for a new agent is never installed over another agent; propose a new version of that agent instead." + nothing,
        code: PROPOSAL_NAME_TAKEN_SINCE_FILED,
      };
    }
    const agent = await readInstalledChatAgent(packageName, orgId);
    if (!agent || agent.packageName !== updateOf.packageName || agent.template.id !== updateOf.templateId) {
      return {
        error:
          `This proposal is a new version of ${updateOf.packageName} as it was installed at ${updateOf.installedVersion}, ` +
          "and that agent is not installed here any more (it was archived, removed or replaced)." + nothing,
        code: PROPOSAL_UPDATE_TARGET_CHANGED,
      };
    }
    if (!isNewerVersion(version, agent)) {
      return {
        error: `${packageName} is installed at ${agent.installedVersion} now; this proposal's version ${version} is not higher.` + nothing,
        code: PROPOSAL_UPDATE_VERSION_NOT_NEWER,
      };
    }
    const { readUserIsPlatformAdmin } = await import("@/lib/better-auth-db");
    const author: ActorLike = {
      userId: input.authorId,
      platformRole: (await readUserIsPlatformAdmin(input.authorId)) ? "platform_admin" : null,
    };
    if (!(await mayEditInstalledAgent(author, orgId, agent))) {
      return {
        error: `The author of this proposal may no longer edit ${packageName}, so it is not installed as a new version of it.` + nothing,
        code: PROPOSAL_UPDATE_NOT_PERMITTED,
      };
    }
    return null;
  } catch (err) {
    console.warn(`[agent_creation_request] the install target check for ${packageName} failed:`, err);
    return { error: `What holds the name ${packageName} could not be read, so nothing was installed.`, code: PROPOSAL_UPDATE_CHECK_FAILED };
  }
}
