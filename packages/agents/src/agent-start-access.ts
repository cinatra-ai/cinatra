import "server-only";

// ---------------------------------------------------------------------------
// WHO MAY START AN AGENT (cinatra#7093): the one decision.
//
// The access a person sets on an agent (`agent_templates.agent_auth_policy`,
// field `runExecuteVisibility`) decides who starts it. Every way of starting an
// agent asks here:
//
//   - `launchAgentRun` (./lifecycle-coordinator), the only creator of runs, asks
//     before the run is written (`assertAgentStartAllowed`);
//   - the Run button on a run that already exists asks when it is pressed
//     (./run-dispatch-core);
//   - the `agent_run` tool asks early, for its own order of answers
//     (`decideAgentStart`), and the launch asks again.
//
// ONE START, ONE DECISION. A road that does something outside before it launches
// (a message to another system) asks first and hands the permit it got to the
// launch, which then does not ask again: what was sent keeps its record here.
//
// It stands BESIDE the install-scope gate (`assertAgentRunScopeAuthorized`), not
// in its place: a start needs both.
//
// AN AGENT WITHOUT A STORED SETTING is not decided by `assertAgentStartAllowed`:
// the install scope alone decides, as before.
//
// The launch imports this module lazily, because the launch is reachable from
// every locked route; the reads below are lazy because most of them are needed
// only for an agent that has a stored setting.
// ---------------------------------------------------------------------------

import { AuthzError, logAuditEvent, POLICY_VERSION, type ActorContext } from "@/lib/authz";
import { parseLaunchScopeAnchor, type LaunchScopeAnchorV1 } from "@/lib/launch-scope-anchor";
import type { ActorRoleHints } from "@/lib/authz/build-actor-context";
import type { StartProbeRoleHints } from "./frame-role-hints";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import {
  AgentTemplateScopeError,
  enforceRunAccess,
  OPERATION_PERMISSION,
  policyAllows,
  type AgentAuthPolicy,
} from "./auth-policy";
import { readAgentTemplateById, type AgentTemplateRecord } from "./store";

type StartTemplate = Pick<
  AgentTemplateRecord,
  "id" | "ownerLevel" | "ownerId" | "creatorId" | "agentAuthPolicy"
>;

type Grants = NonNullable<ActorContext["projectGrants"]>;
type ProjectReach = { projectId: string; role: string };

export type AgentStartDecision =
  | { allowed: true; viaProject: ProjectReach | null }
  | { allowed: false; refusal: AuthzError };

/**
 * The agent's own trusted parties for the start check: the user owner of a
 * user-level agent, its creator, its installer and its co-owners. Mirrors the
 * owner / installer / co-owner parties of the agent's published access. A
 * failed read of the install records admits nobody extra (fail closed): those
 * callers still pass when the agent's execute policy admits them.
 */
async function readAgentTemplateTrustedUserIds(template: StartTemplate): Promise<string[]> {
  const ids = new Set<string>();
  if (template.ownerLevel === "user" && template.ownerId) ids.add(template.ownerId);
  if (template.creatorId) ids.add(template.creatorId);
  try {
    const { readExtensionInstalledBy, readExtensionCoOwners } = await import(
      "@cinatra-ai/extensions/permissions-store"
    );
    const [installedBy, coOwners] = await Promise.all([
      readExtensionInstalledBy("agent_template", template.id),
      readExtensionCoOwners("agent_template", template.id),
    ]);
    if (installedBy) ids.add(installedBy);
    for (const row of coOwners) if (row.userId) ids.add(row.userId);
  } catch {
    // Fail closed: no extra trusted parties.
  }
  return [...ids];
}

/**
 * ADDITIVE project-scoped access: a write role on a project the agent is bound
 * to (project_agent_template_bindings) lets a person start it. It never takes
 * access away. Propagate read errors so a start can be retried.
 */
async function reachThroughProject(
  templateId: string,
  grants: Pick<Grants[number], "projectId" | "effectiveRole">[],
): Promise<ProjectReach | null> {
  if (grants.length === 0) return null;
  const { resolveAgentProjectAccess } = await import("@/lib/authz/agent-project-access");
  const reach = await resolveAgentProjectAccess(templateId, { projectGrants: grants }, {
    minRole: "write",
    throwOnReadError: true,
  });
  return reach.granted ? { projectId: reach.viaProjectId, role: reach.role } : null;
}

/** Does the credential itself carry this permission? One without scopes is not limited by them. */
function credentialCarries(caller: { tokenScopes?: string[] }, permission: string): boolean {
  return caller.tokenScopes === undefined || caller.tokenScopes.includes(permission);
}

/**
 * The person's current standing inside the ceiling of the run that acts for them:
 * a team or a project the ceiling names is the only one that counts, and an axis
 * it does not name stays the person's own.
 */
function standingInsideTheRun(actor: PrimitiveActorContext, roles: ActorRoleHints): ActorRoleHints {
  const inside = (tier: "team" | "project") => {
    const named = (actor.oboCeiling ?? []).filter((one) => one.tier === tier).map((one) => one.id);
    return (id: string) => named.length === 0 || named.includes(id);
  };
  const [team, project] = [inside("team"), inside("project")];
  return {
    ...roles,
    teamIds: (roles.teamIds ?? []).filter(team),
    ...(roles.teamRoles
      ? { teamRoles: Object.fromEntries(Object.entries(roles.teamRoles).filter(([id]) => team(id))) }
      : {}),
    projectGrants: (roles.projectGrants ?? []).filter((one) => project(one.projectId)),
  };
}

/**
 * Decide a start for one caller. `roles` is the standing of the caller's OWN
 * user, read from the store (`resolveStartProbeRoleHints`), never a cookie. A
 * project counts by the role the person has in it NOW.
 *
 * `carried`: the project grants the call itself states. When they are given, a
 * project admits only if they reach the agent too (the agent_run tool's own rule).
 *
 * The probe stands for a run that does not exist yet, so the caller is not its
 * owner for this check: `templateExecuteProbe` makes enforceRunAccess apply the
 * agent's own execute policy and admit directly only the agent's trusted
 * parties. An error that is not a decision is thrown on.
 */
export async function decideAgentStart(input: {
  template: StartTemplate;
  actor: PrimitiveActorContext;
  roles: StartProbeRoleHints;
  orgId: string;
  carried?: Grants;
}): Promise<AgentStartDecision> {
  const { template, actor, roles, orgId, carried } = input;
  const policy = template.agentAuthPolicy ?? null;
  const bounded = actor.tokenScopes !== undefined || actor.oboCeiling !== undefined;
  const home = (actor as { orgId?: string | null }).orgId;
  if (bounded && home && home !== orgId) {
    // A credential of one organization starts nothing in another, whoever holds it.
    return { allowed: false, refusal: new AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }) };
  }
  const standing = standingInsideTheRun(actor, roles);
  try {
    await enforceRunAccess(
      {
        id: "probe",
        runBy: actor.userId ?? null,
        orgId,
        effectivePolicy: policy,
        coOwnerUserIds: [],
        templateExecuteProbe: { trustedUserIds: await readAgentTemplateTrustedUserIds(template) },
      },
      actor,
      "execute",
      standing,
    );
    return { allowed: true, viaProject: null };
  } catch (err) {
    if (!(err instanceof AuthzError)) throw err;
    // A project answers who a person is, never what a credential may do.
    if (credentialCarries(actor, OPERATION_PERMISSION.execute) && actor.platformRole !== "platform_admin") {
      // A caller without a person has no current grants to read: its own count.
      const current = actor.userId ? ((standing.projectGrants ?? []) as Grants) : (carried ?? []);
      const viaProject = await reachThroughProject(template.id, current);
      if (viaProject && (!carried || (await reachThroughProject(template.id, carried)))) {
        return { allowed: true, viaProject };
      }
    }
    // Direct access (including workspace and trusted users) needs no grants.
    // An incomplete membership read cannot establish a refusal.
    if (roles.membershipError) throw roles.membershipError;
    return { allowed: false, refusal: err };
  }
}

export type AgentStartRequest = {
  /** Raw launch_scope_anchor of the stored run at schedule fire. */
  scheduleScopeAnchor?: unknown;
  templateId: string;
  orgId: string;
  /** The agent, when the caller has just read it. */
  template?: StartTemplate | null;
  /** The person the run is started for. */
  userId?: string | null;
  /** The verified actor of the start, when the road carries one. */
  scopeActor?: ActorContext | null;
  /** The verified envelope the start came with, when the road carries one. */
  caller?: unknown;
};

/** The answer to ONE start that may go on. Only this module issues it, and it is spent once. */
export type AgentStartPermit = {
  readonly templateId: string;
  readonly orgId: string;
  readonly userId: string | null;
};
const unspent = new WeakSet<AgentStartPermit>();

/** Is this the unspent answer to exactly this start? Asking spends it. */
export function spendAgentStartPermit(permit: AgentStartPermit | null | undefined, start: AgentStartPermit): boolean {
  return (
    permit != null &&
    unspent.delete(permit) &&
    permit.templateId === start.templateId &&
    permit.orgId === start.orgId &&
    permit.userId === start.userId
  );
}

/**
 * Refuse a start that the agent's stored access setting does not allow. Every
 * party must pass unless the schedule's scope is admitted. Throws the
 * refusal every start road already translates for its reader
 * (`agentStartRefusalSentence`); else answers with the permit of this start.
 */
export async function assertAgentStartAllowed(request: AgentStartRequest): Promise<AgentStartPermit> {
  await askTheSetting(request);
  const permit = { templateId: request.templateId, orgId: request.orgId, userId: request.userId ?? null };
  unspent.add(permit);
  return permit;
}

async function admitsScheduleScope(
  anchor: LaunchScopeAnchorV1,
  policy: AgentAuthPolicy,
  templateId: string,
  orgId: string,
): Promise<boolean> {
  if (anchor.kind === "user") return false;
  if (anchor.kind === "workspace") return policy.runExecuteVisibility.includes("workspace");
  if (settingNames(policy, {
    principalType: "InternalWorker",
    principalId: "schedule",
    organizationId: orgId,
    orgRole: "member",
    authSource: "worker",
    policyVersion: POLICY_VERSION,
    teamIds: anchor.kind === "team" ? [anchor.id] : [],
    projectIds: anchor.kind === "project" ? [anchor.id] : [],
  })) return true;
  return anchor.kind === "project" &&
    (await reachThroughProject(templateId, [{ projectId: anchor.id, effectiveRole: "write" }])) !== null;
}

async function askTheSetting(request: AgentStartRequest): Promise<void> {
  const raw = request.scheduleScopeAnchor;
  const anchor = raw == null ? null : parseLaunchScopeAnchor(raw);
  if (raw != null && (!anchor || (anchor.kind === "organization" && anchor.id !== request.orgId))) {
    throw new Error("Schedule scope could not be read.");
  }
  const template = request.template ?? (await readAgentTemplateById(request.templateId));
  // No agent: the creation's own gate answers. No stored setting: see the header.
  if (!template?.agentAuthPolicy) return;
  const policy = template.agentAuthPolicy;
  const { orgId, scopeActor } = request;
  if (anchor && await admitsScheduleScope(anchor, policy, template.id, orgId)) return;
  const envelope = request.caller as PrimitiveActorContext | null | undefined;
  const caller = typeof envelope?.actorType === "string" ? envelope : null;

  const { resolveStartProbeRoleHints } = await import("./frame-role-hints");
  const ask = async (actor: PrimitiveActorContext): Promise<boolean> =>
    (await decideAgentStart({ template, actor, roles: await resolveStartProbeRoleHints(actor, orgId), orgId })).allowed;

  const people = new Set<string>();
  if (request.userId) people.add(request.userId);
  if (scopeActor?.principalType === "HumanUser") people.add(scopeActor.principalId);
  for (const userId of people) {
    // The person is read live; the limits are those of the credential the start
    // came with: its permissions, its organization, the ceiling of its run, and the
    // platform role it states, which is the most it may use.
    const own = scopeActor?.principalType === "HumanUser" && scopeActor.principalId === userId ? scopeActor : null;
    const sent = caller?.userId === userId ? caller : null;
    const platformRole =
      sent?.platformRole ?? own?.platformRole ?? ((await isPlatformAdminUser(userId)) ? "platform_admin" : "member");
    const tokenScopes = sent?.tokenScopes ?? own?.tokenScopes;
    const oboCeiling = sent?.oboCeiling ?? own?.oboCeiling;
    const limited = [sent, own].find((one) => one?.tokenScopes || one?.oboCeiling) as { orgId?: string | null } | null | undefined;
    const home = limited?.orgId ?? (limited === own ? own?.organizationId : undefined);
    const person = {
      actorType: "human",
      source: "ui",
      userId,
      platformRole,
      ...(tokenScopes ? { tokenScopes } : {}),
      ...(oboCeiling ? { oboCeiling } : {}),
      ...(limited && home ? { orgId: home } : {}),
    } as PrimitiveActorContext;
    if (!(await ask(person))) await refuse(request, userId, "human");
  }

  if (scopeActor && scopeActor.principalType !== "HumanUser") {
    // Another system has no memberships to read: its organization, teams and
    // projects are the ones stated by the transport that authenticated it. The
    // scopes of its token do not decide here: the token server issues connect
    // scopes only (src/lib/auth.ts), so the permission list the verifier builds
    // (src/lib/a2a-auth.ts) is empty for every service account.
    const allowed =
      scopeActor.organizationId === orgId &&
      (settingNames(policy, scopeActor) ||
        (await reachThroughProject(template.id, scopeActor.projectGrants ?? [])) !== null);
    if (!allowed) await refuse(request, scopeActor.principalId, "system");
    return;
  }
  if (people.size > 0) return;

  // A tool call without a person is asked as the envelope it came with. A start
  // that names nobody is the organization's own work: it holds no team, no
  // project and no role.
  const nobody: ActorContext = {
    principalType: "InternalWorker",
    principalId: "agent-start",
    organizationId: orgId,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
  if (!(caller ? await ask(caller) : settingNames(policy, nobody))) {
    await refuse(request, nobody.principalId, "system");
  }
}

/** Does the setting itself let this principal start the agent? */
function settingNames(policy: AgentAuthPolicy, actor: ActorContext): boolean {
  return policyAllows(policy, "execute", actor);
}

/** Read live. A failed read is not an administrator. */
async function isPlatformAdminUser(userId: string): Promise<boolean> {
  try {
    const { readUserIsPlatformAdmin } = await import("@/lib/better-auth-db");
    return await readUserIsPlatformAdmin(userId);
  } catch {
    return false;
  }
}

async function refuse(
  request: AgentStartRequest,
  principalId: string,
  principalType: "human" | "system",
): Promise<never> {
  void logAuditEvent({
    organizationId: request.orgId,
    actorPrincipalId: principalId,
    actorPrincipalType: principalType,
    authSource: principalType === "human" ? "ui" : "agent",
    resourceType: "agent_run",
    operation: "create",
    decision: "denied",
    policyVersion: POLICY_VERSION,
    metadata: { templateId: request.templateId },
  });
  throw new AgentTemplateScopeError({
    templateId: request.templateId,
    reason: "not_in_access_setting",
    level: null,
    stage: "start",
  });
}
