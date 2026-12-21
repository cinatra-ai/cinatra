import "server-only";

import semver from "semver";
import { listAgentCreationRequests } from "@/lib/agent-creation-requests-store";
import { can } from "@/lib/authz";
import type { ResourceRef } from "@/lib/authz";
import { resolveInstanceVendorSegment } from "./agent-source-paths";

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

/** An installed, live agent this organization created through the chat. */
export type InstalledChatAgent = {
  packageName: string;
  installedVersion: string;
  template: { id: string; orgId: string | null; ownerLevel: string | null; ownerId: string | null };
};

type ActorLike = {
  userId?: string | null;
  platformRole?: string | null;
  [key: string]: unknown;
};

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
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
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
    template: { id: template.id, orgId: template.orgId, ownerLevel: template.ownerLevel, ownerId: template.ownerId },
  };
}

/** Whether `version` may install over the installed chat-created agent. */
export function isNewerVersion(version: string, agent: InstalledChatAgent): boolean {
  return semver.valid(version) !== null && semver.valid(agent.installedVersion) !== null && semver.gt(version, agent.installedVersion);
}

/**
 * Whether the actor may change the installed agent: `agent.update` on it (the
 * existing permission; held by organization owners and administrators and by
 * the developer role), within the agent's access scope. A platform
 * administrator may.
 */
export async function mayEditInstalledAgent(actor: ActorLike, orgId: string, agent: InstalledChatAgent): Promise<boolean> {
  if (actor.platformRole === "platform_admin") return true;
  if (!actor.userId) return false;
  const { actorContextFromMcpRequest, evaluateActorWithinAgentTemplateScope } = await import("../auth-policy");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctx = (await actorContextFromMcpRequest(actor as any, orgId)) as Awaited<ReturnType<typeof actorContextFromMcpRequest>> & {
    roles?: string[];
  };
  if (!ctx.orgRole) {
    const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
    ctx.orgRole = await resolveOrgRoleForUser(orgId, actor.userId);
  }
  const { resolveEffectiveRoleNamesForUser } = await import("@/lib/authz/role-grant-store");
  ctx.roles = [...(ctx.roles ?? []), ...(await resolveEffectiveRoleNamesForUser(actor.userId, orgId))];
  const { template } = agent;
  const ref: ResourceRef = {
    resourceType: "agent",
    resourceId: template.id,
    organizationId: template.orgId ?? undefined,
    ownerType: template.ownerLevel === "team" ? "team" : template.ownerLevel === "user" ? "user" : "organization",
    ownerId: template.ownerId ?? template.orgId ?? undefined,
  };
  return can(ctx, "agent.update", ref) && evaluateActorWithinAgentTemplateScope(template, ctx).allowed;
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
    // Not an update as far as can be told; the build's collision check reads again and fails closed.
    console.warn(`[agent_creation_request] reading the installed agent ${packageName} failed:`, err);
    return null;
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
