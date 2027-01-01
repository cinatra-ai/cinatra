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
// THREE OUTCOMES. `assertAgentStartAllowed` allows a start, refuses it, or throws
// `AgentStartAccessUnreadableError` when a fact it asked for could not be read. The
// third is no permission and no refusal: nothing is recorded as denied, and the same
// start may be asked again. The early look of the `agent_run` tool does not have it
// yet: there a failed read admits nobody extra.
//
// AN AGENT WITHOUT A STORED SETTING is not decided by `assertAgentStartAllowed`:
// the install scope alone decides, as before.
//
// The launch imports this module lazily, because the launch is reachable from
// every locked route; the reads below are lazy because most of them are needed
// only for an agent that has a stored setting.
// ---------------------------------------------------------------------------

import { AuthzError, logAuditEvent, POLICY_VERSION, type ActorContext, type AuditEventInput } from "@/lib/authz";
import type { ActorRoleHints } from "@/lib/authz/build-actor-context";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import {
  agentTemplateWithinOboCeiling,
  AgentTemplateScopeError,
  enforceRunAccess,
  OPERATION_PERMISSION,
  policyAllows,
  type AgentAuthPolicy,
} from "./auth-policy";
import { readAgentTemplateById, type AgentTemplateRecord } from "./store";

type StartTemplate = Pick<
  AgentTemplateRecord,
  "id" | "ownerLevel" | "ownerId" | "creatorId" | "agentAuthPolicy" | "agentAuthPolicyUnreadable"
>;

type Grants = NonNullable<ActorContext["projectGrants"]>;
type ProjectReach = { projectId: string; role: string };

export type AgentStartDecision =
  | { allowed: true; viaProject: ProjectReach | null }
  | { allowed: false; refusal: AuthzError };

/** Who may start the agent could not be read: neither allowed nor refused. */
export class AgentStartAccessUnreadableError extends Error {
  readonly code = "AGENT_START_ACCESS_UNREADABLE" as const;
  constructor(options?: { cause?: unknown }) {
    super("Who may start this agent could not be read. Nothing was started. Try again.", options);
    this.name = "AgentStartAccessUnreadableError";
  }
}

/** One fact of the decision. A failed read is the third outcome when `strict`, else it is `missing`. */
async function readFact<T>(strict: boolean, read: () => Promise<T>, missing: T): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    if (strict) throw new AgentStartAccessUnreadableError({ cause });
    return missing;
  }
}

/**
 * The agent's own trusted parties for the start check: the user owner of a
 * user-level agent, its creator, its installer and its co-owners. Mirrors the
 * owner / installer / co-owner parties of the agent's published access. Unless
 * `strict`, a failed read of the install records admits nobody extra (fail
 * closed): those callers still pass when the agent's execute policy admits them.
 */
async function readAgentTemplateTrustedUserIds(template: StartTemplate, strict: boolean): Promise<string[]> {
  const ids = new Set<string>();
  if (template.ownerLevel === "user" && template.ownerId) ids.add(template.ownerId);
  if (template.creatorId) ids.add(template.creatorId);
  const recorded = await readFact(strict, async () => {
    const { readExtensionInstalledBy, readExtensionCoOwners } = await import(
      "@cinatra-ai/extensions/permissions-store"
    );
    const [installedBy, coOwners] = await Promise.all([
      readExtensionInstalledBy("agent_template", template.id),
      readExtensionCoOwners("agent_template", template.id),
    ]);
    return [installedBy, ...coOwners.map((row) => row.userId)];
  }, []);
  for (const userId of recorded) if (userId) ids.add(userId);
  return [...ids];
}

/**
 * ADDITIVE project-scoped access: a write role on a project the agent is bound
 * to (project_agent_template_bindings) lets a person start it. It never takes
 * access away. Unless `strict`, a failed read grants nothing.
 */
async function reachThroughProject(templateId: string, grants: Grants, strict: boolean): Promise<ProjectReach | null> {
  if (grants.length === 0) return null;
  return readFact(strict, async () => {
    const { resolveAgentProjectAccess } = await import("@/lib/authz/agent-project-access");
    const reach = await resolveAgentProjectAccess(templateId, { projectGrants: grants }, { minRole: "write", throwOnReadError: strict });
    return reach.granted ? { projectId: reach.viaProjectId, role: reach.role } : null;
  }, null);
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
 * The agent's own setting for one caller, without the projects the agent is
 * bound to: the refusal, or null for a caller it lets start the agent.
 *
 * The probe stands for a run that does not exist yet, so the caller is not its
 * owner for this check: `templateExecuteProbe` makes enforceRunAccess apply the
 * agent's own execute policy and admit directly only the agent's trusted
 * parties. An error that is not a decision is thrown on; under `strict` it is a
 * fact that could not be read (`enforceRunAccess` reads the role of a person who
 * has none once more).
 */
async function refusalOfSetting(
  template: StartTemplate, actor: PrimitiveActorContext, standing: ActorRoleHints, orgId: string, strict: boolean,
): Promise<AuthzError | null> {
  try {
    await enforceRunAccess(
      {
        id: "probe",
        runBy: actor.userId ?? null,
        orgId,
        effectivePolicy: template.agentAuthPolicy ?? null,
        coOwnerUserIds: [],
        templateExecuteProbe: { trustedUserIds: await readAgentTemplateTrustedUserIds(template, strict) },
      },
      actor,
      "execute",
      standing,
    );
    return null;
  } catch (err) {
    if (err instanceof AuthzError) return err;
    if (!strict || err instanceof AgentStartAccessUnreadableError) throw err;
    throw new AgentStartAccessUnreadableError({ cause: err });
  }
}

/**
 * Decide a start for one caller. `roles` is the standing of the caller's OWN
 * user, read from the store (`resolveStartProbeRoleHints`), never a cookie. A
 * project counts by the role the person has in it NOW.
 *
 * `carried`: the project grants the call itself states. When they are given, a
 * project admits only if they reach the agent too (the agent_run tool's own rule).
 *
 * `strict`: a fact that cannot be read is the third outcome (the launch asks so).
 */
export async function decideAgentStart(input: {
  template: StartTemplate;
  actor: PrimitiveActorContext;
  roles: ActorRoleHints;
  orgId: string;
  carried?: Grants;
  strict?: boolean;
}): Promise<AgentStartDecision> {
  const { template, actor, roles, orgId, carried, strict = false } = input;
  const bounded = actor.tokenScopes !== undefined || actor.oboCeiling !== undefined;
  const home = (actor as { orgId?: string | null }).orgId;
  if (bounded && home && home !== orgId) {
    // A credential of one organization starts nothing in another, whoever holds it.
    return { allowed: false, refusal: new AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }) };
  }
  const standing = standingInsideTheRun(actor, roles);
  const refusal = await refusalOfSetting(template, actor, standing, orgId, strict);
  if (!refusal) return { allowed: true, viaProject: null };
  // A project answers who a person is, never what a credential may do.
  if (credentialCarries(actor, OPERATION_PERMISSION.execute) && actor.platformRole !== "platform_admin") {
    // A caller without a person has no current grants to read: its own count.
    const current = actor.userId ? ((standing.projectGrants ?? []) as Grants) : (carried ?? []);
    const viaProject = await reachThroughProject(template.id, current, strict);
    if (viaProject && (!carried || (await reachThroughProject(template.id, carried, strict)))) {
      return { allowed: true, viaProject };
    }
  }
  return { allowed: false, refusal };
}

/**
 * BINDING AN AGENT TO A PROJECT follows the agent's own access: a person binds an
 * agent they may start themselves, by its setting and inside its install scope,
 * as for a start, in the organization of the project. Access through a project
 * the agent is bound to (`reachThroughProject`) does not count here. A platform
 * administrator may bind any agent.
 *
 * A refusal is recorded, and it reads the same as for an agent that does not exist.
 */
export async function assertMayBindAgent(
  actor: PrimitiveActorContext, templateId: string, projectOrgId: string | null,
): Promise<void> {
  const template = await readAgentTemplateById(templateId);
  if (template) {
    if (await mayBind(actor, template, projectOrgId)) return;
    void logAuditEvent({
      ...(projectOrgId ? { organizationId: projectOrgId } : {}),
      actorPrincipalId: actor.userId,
      actorPrincipalType: actor.actorType as AuditEventInput["actorPrincipalType"],
      authSource: actor.source as AuditEventInput["authSource"],
      resourceType: "agent_template",
      resourceId: templateId,
      operation: "bind_to_project",
      decision: "denied",
      deniedCooldown: "record_every",
      policyVersion: POLICY_VERSION,
    });
  }
  throw new AuthzError({ statusCode: 404, reason: "hidden", message: `Template not found: ${templateId}` });
}

async function mayBind(
  actor: PrimitiveActorContext, template: AgentTemplateRecord, projectOrgId: string | null,
): Promise<boolean> {
  const { hasBorrowedUserId, isRecordedPlatformAdmin, resolveStartProbeRoleHints } = await import("./frame-role-hints");
  const { userId } = actor;
  if (!userId || hasBorrowedUserId(actor) || !agentTemplateWithinOboCeiling(actor.oboCeiling, template)) return false;
  const { betterAuthDb } = await import("@/lib/better-auth-db");
  if (await isRecordedPlatformAdmin(actor, betterAuthDb)) return true;

  // The organization the caller acts in is the one of the project.
  const orgId = (actor as { orgId?: string | null }).orgId;
  if (!orgId || orgId !== (projectOrgId ?? orgId)) return false;
  const person: PrimitiveActorContext = { ...actor, platformRole: "member" };
  const standing = standingInsideTheRun(person, await resolveStartProbeRoleHints(person, orgId));
  if (await refusalOfSetting(template, person, standing, orgId, false)) return false;
  try {
    const { assertAgentRunScopeAuthorized } = await import("./agent-run-serde");
    await assertAgentRunScopeAuthorized({ stage: "create", templateId: template.id, orgId, runBy: userId });
    return true;
  } catch (err) {
    if (err instanceof AgentTemplateScopeError) return false;
    throw err;
  }
}

export type AgentStartRequest = {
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
 * party the start names has to pass, as in the install-scope gate. Throws the
 * refusal every start road already translates for its reader
 * (`agentStartRefusalSentence`), or `AgentStartAccessUnreadableError` when a fact
 * could not be read; else answers with the permit of this start.
 */
export async function assertAgentStartAllowed(request: AgentStartRequest): Promise<AgentStartPermit> {
  await askTheSetting(request);
  const permit = { templateId: request.templateId, orgId: request.orgId, userId: request.userId ?? null };
  unspent.add(permit);
  return permit;
}

async function askTheSetting(request: AgentStartRequest): Promise<void> {
  const template = request.template ?? (await readFact(true, () => readAgentTemplateById(request.templateId), null));
  if (template?.agentAuthPolicyUnreadable) throw new AgentStartAccessUnreadableError();
  // No agent: the creation's own gate answers. No stored setting: see the header.
  if (!template?.agentAuthPolicy) return;
  const policy = template.agentAuthPolicy;
  const { orgId, scopeActor } = request;
  const envelope = request.caller as PrimitiveActorContext | null | undefined;
  const caller = typeof envelope?.actorType === "string" ? envelope : null;

  const { resolveStartProbeRoleHints } = await import("./frame-role-hints");
  const ask = async (actor: PrimitiveActorContext): Promise<boolean> => {
    const roles = await readFact(true, () => resolveStartProbeRoleHints(actor, orgId, { throwOnReadError: true }), {});
    return (await decideAgentStart({ template, actor, roles, orgId, strict: true })).allowed;
  };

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
        (await reachThroughProject(template.id, scopeActor.projectGrants ?? [], true)) !== null);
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

/** Read live. A failed read is the third outcome. */
async function isPlatformAdminUser(userId: string): Promise<boolean> {
  return readFact(true, async () => {
    const { readUserIsPlatformAdminStrict } = await import("@/lib/better-auth-db");
    return readUserIsPlatformAdminStrict(userId);
  }, false);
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
