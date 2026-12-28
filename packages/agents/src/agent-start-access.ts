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
//     (`readAgentStart`), and hands the permit it got to the launch.
//
// ONE START, ONE DECISION. A road that asks before it launches (the tool above, a
// message to another system) hands its permit on, and the launch does not ask
// again: what was sent keeps its record here.
//
// It stands BESIDE the install-scope gate (`assertAgentRunScopeAuthorized`), not
// in its place: a start needs both.
//
// THREE OUTCOMES. A start is allowed, refused, or the facts could not be read. The
// third is thrown (`AgentStartAccessUnreadableError`): it is no permission and no
// refusal, nothing is recorded as denied, and the same start may be asked again. A
// fact that was asked for and could not be read gives it whatever the other facts say.
//
// AN AGENT WITHOUT A STORED SETTING is left to its install scope, as before. No fact
// about people is read for it. The `agent_run` tool still keeps to the limits of the
// credential it is called with.
//
// The launch imports this module lazily, because the launch is reachable from
// every locked route; the reads below are lazy because most of them are needed
// only for an agent that has a stored setting.
// ---------------------------------------------------------------------------

import { AuthzError, logAuditEvent, POLICY_VERSION, type ActorContext } from "@/lib/authz";
import type { ActorRoleHints } from "@/lib/authz/build-actor-context";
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
  "id" | "ownerLevel" | "ownerId" | "creatorId" | "agentAuthPolicy" | "agentAuthPolicyUnreadable"
>;

type Grants = NonNullable<ActorContext["projectGrants"]>;
type ProjectReach = { projectId: string; role: string };

type AgentStartDecision =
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

/** Every fact of the decision is read through here, the agent itself included. */
export async function readFact<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw new AgentStartAccessUnreadableError({ cause });
  }
}

/** The stored setting, or null for an agent that has none. */
function settingOf(template: StartTemplate): AgentAuthPolicy | null {
  if (template.agentAuthPolicyUnreadable) throw new AgentStartAccessUnreadableError();
  return template.agentAuthPolicy ?? null;
}

/** The standing of the actor's own user, read from the store for a start. */
async function readStartStanding(actor: PrimitiveActorContext, orgId: string): Promise<ActorRoleHints> {
  return readFact(async () => {
    const { resolveStartProbeRoleHints } = await import("./frame-role-hints");
    return resolveStartProbeRoleHints(actor, orgId, { throwOnReadError: true });
  });
}

/**
 * The agent's own trusted parties for the start check: the user owner of a
 * user-level agent, its creator, its installer and its co-owners. Mirrors the
 * owner / installer / co-owner parties of the agent's published access.
 */
async function readAgentTemplateTrustedUserIds(template: StartTemplate): Promise<string[]> {
  const ids = new Set<string>();
  if (template.ownerLevel === "user" && template.ownerId) ids.add(template.ownerId);
  if (template.creatorId) ids.add(template.creatorId);
  const [installedBy, coOwners] = await readFact(async () => {
    const { readExtensionInstalledBy, readExtensionCoOwners } = await import(
      "@cinatra-ai/extensions/permissions-store"
    );
    return Promise.all([
      readExtensionInstalledBy("agent_template", template.id),
      readExtensionCoOwners("agent_template", template.id),
    ]);
  });
  if (installedBy) ids.add(installedBy);
  for (const row of coOwners) if (row.userId) ids.add(row.userId);
  return [...ids];
}

/**
 * ADDITIVE project-scoped access: a write role on a project the agent is bound
 * to (project_agent_template_bindings) lets a person start it. It never takes
 * access away.
 */
async function reachThroughProject(templateId: string, grants: Grants): Promise<ProjectReach | null> {
  if (grants.length === 0) return null;
  const reach = await readFact(async () => {
    const { resolveAgentProjectAccess } = await import("@/lib/authz/agent-project-access");
    return resolveAgentProjectAccess(
      templateId,
      { projectGrants: grants },
      { minRole: "write", throwOnReadError: true },
    );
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
 * user, read from the store (`readStartStanding`), never a cookie. A
 * project counts by the role the person has in it NOW.
 *
 * `carried`: the project grants the call itself states. When they are given, a
 * project admits only if they reach the agent too (the agent_run tool's own rule).
 *
 * The probe stands for a run that does not exist yet, so the caller is not its
 * owner for this check: `templateExecuteProbe` makes enforceRunAccess apply the
 * agent's own execute policy and admit directly only the agent's trusted
 * parties. An error that is not a decision is thrown on, as the third outcome.
 */
async function decideAgentStart(input: {
  template: StartTemplate;
  actor: PrimitiveActorContext;
  roles: ActorRoleHints;
  orgId: string;
  carried?: Grants;
}): Promise<AgentStartDecision> {
  const { template, actor, roles, orgId, carried } = input;
  const policy = settingOf(template);
  const bounded = actor.tokenScopes !== undefined || actor.oboCeiling !== undefined;
  const home = (actor as { orgId?: string | null }).orgId;
  if (bounded && home && home !== orgId) {
    // A credential of one organization starts nothing in another, whoever holds it.
    return { allowed: false, refusal: new AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }) };
  }
  const standing = standingInsideTheRun(actor, roles);
  // Only a setting makes a difference between the trusted parties and everybody else.
  const trustedUserIds = policy ? await readAgentTemplateTrustedUserIds(template) : [];
  try {
    await enforceRunAccess(
      {
        id: "probe",
        runBy: actor.userId ?? null,
        orgId,
        effectivePolicy: policy,
        coOwnerUserIds: [],
        templateExecuteProbe: { trustedUserIds },
      },
      actor,
      "execute",
      standing,
    );
    return { allowed: true, viaProject: null };
  } catch (err) {
    if (!(err instanceof AuthzError)) throw new AgentStartAccessUnreadableError({ cause: err });
    // A project answers who a person is, never what a credential may do.
    if (credentialCarries(actor, OPERATION_PERMISSION.execute) && actor.platformRole !== "platform_admin") {
      // A caller without a person has no current grants to read: its own count.
      const current = actor.userId ? ((standing.projectGrants ?? []) as Grants) : (carried ?? []);
      const viaProject = await reachThroughProject(template.id, current);
      if (viaProject && (!carried || (await reachThroughProject(template.id, carried)))) {
        return { allowed: true, viaProject };
      }
    }
    return { allowed: false, refusal: err };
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
  /**
   * The project grants the envelope states: set by the `agent_run` tool only. A
   * project then counts when the call carries the grant too, and an agent without a
   * setting is asked for the limits of the credential.
   */
  carried?: Grants;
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

/** The one reading of a start, with its three outcomes. */
export type AgentStartOutcome =
  | { outcome: "allowed"; permit: AgentStartPermit; viaProject: ProjectReach | null }
  | { outcome: "refused"; refusal: AuthzError; principalId: string; principalType: "human" | "system" }
  | { outcome: "unreadable"; error: AgentStartAccessUnreadableError };

/** Read who may start the agent and answer for this start. Records nothing. */
export async function readAgentStart(request: AgentStartRequest): Promise<AgentStartOutcome> {
  try {
    const answer = await askTheSetting(request);
    if (answer.outcome === "refused") return answer;
    const permit = { templateId: request.templateId, orgId: request.orgId, userId: request.userId ?? null };
    unspent.add(permit);
    return { ...answer, permit };
  } catch (error) {
    if (error instanceof AgentStartAccessUnreadableError) return { outcome: "unreadable", error };
    throw error;
  }
}

/**
 * Refuse a start that the agent's stored access setting does not allow. Every
 * party the start names has to pass, as in the install-scope gate. Throws the
 * refusal every start road already translates for its reader
 * (`agentStartRefusalSentence`), or `AgentStartAccessUnreadableError` when the facts
 * could not be read; else answers with the permit of this start.
 */
export async function assertAgentStartAllowed(request: AgentStartRequest): Promise<AgentStartPermit> {
  const start = await readAgentStart(request);
  if (start.outcome === "unreadable") throw start.error;
  if (start.outcome === "refused") return refuse(request, start.principalId, start.principalType);
  return start.permit;
}

type Answer = Extract<AgentStartOutcome, { outcome: "refused" }> | { outcome: "allowed"; viaProject: ProjectReach | null };

async function askTheSetting(request: AgentStartRequest): Promise<Answer> {
  const template = request.template ?? (await readFact(() => readAgentTemplateById(request.templateId)));
  const { orgId, scopeActor, carried } = request;
  const envelope = request.caller as PrimitiveActorContext | null | undefined;
  const caller = envelope && (carried || typeof envelope.actorType === "string") ? envelope : null;
  const nobodyId = "agent-start";
  const refused = (principalId: string, principalType: "human" | "system", refusal?: AuthzError): Answer => ({
    outcome: "refused",
    principalId,
    principalType,
    refusal: refusal ?? new AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }),
  });

  // No agent: the creation's own gate answers. No stored setting: see the header.
  const policy = template && settingOf(template);
  if (!policy) {
    if (!template || !carried || !caller) return { outcome: "allowed", viaProject: null };
    const platformRole = caller.platformRole === "platform_admin" ? "platform_admin" : "member";
    const roles: ActorRoleHints = { platformRole, teamIds: [], projectGrants: [] };
    const start = await decideAgentStart({ template, actor: caller, roles, orgId, carried });
    return start.allowed
      ? { outcome: "allowed", viaProject: start.viaProject }
      : refused(caller.userId ?? nobodyId, caller.userId ? "human" : "system", start.refusal);
  }

  const ask = async (actor: PrimitiveActorContext): Promise<AgentStartDecision> =>
    decideAgentStart({ template, actor, roles: await readStartStanding(actor, orgId), orgId, carried });
  let viaProject: ProjectReach | null = null;

  const people = new Set<string>();
  if (request.userId) people.add(request.userId);
  if (scopeActor?.principalType === "HumanUser") people.add(scopeActor.principalId);
  for (const userId of people) {
    // The person is read live; the limits are those of the credential the start
    // came with: its permissions, its organization, the ceiling of its run, and the
    // platform role it states, which is the most it may use. A call made on a
    // person's behalf has only the role it states (./frame-role-hints).
    const own = scopeActor?.principalType === "HumanUser" && scopeActor.principalId === userId ? scopeActor : null;
    const sent = caller?.userId === userId ? caller : null;
    const platformRole = sent?.platformRole ?? own?.platformRole ?? (await platformRoleOf(userId, sent));
    const tokenScopes = sent?.tokenScopes ?? own?.tokenScopes;
    const oboCeiling = sent?.oboCeiling ?? own?.oboCeiling;
    const limited = [sent, own].find((one) => one?.tokenScopes || one?.oboCeiling) as { orgId?: string | null } | null | undefined;
    const home = limited?.orgId ?? (limited === own ? own?.organizationId : undefined);
    const person = {
      // The tool call is asked as the kind of caller it is.
      actorType: (carried && sent?.actorType) || "human",
      source: (carried && sent?.source) || "ui",
      userId,
      platformRole,
      ...(tokenScopes ? { tokenScopes } : {}),
      ...(oboCeiling ? { oboCeiling } : {}),
      ...(limited && home ? { orgId: home } : {}),
    } as PrimitiveActorContext;
    const start = await ask(person);
    if (!start.allowed) return refused(userId, "human", start.refusal);
    viaProject = start.viaProject ?? viaProject;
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
    return allowed ? { outcome: "allowed", viaProject } : refused(scopeActor.principalId, "system");
  }
  if (people.size > 0) return { outcome: "allowed", viaProject };

  // A tool call without a person is asked as the envelope it came with. A start
  // that names nobody is the organization's own work: it holds no team, no
  // project and no role.
  if (caller) {
    const start = await ask(caller);
    return start.allowed ? { outcome: "allowed", viaProject: start.viaProject } : refused(nobodyId, "system", start.refusal);
  }
  const nobody: ActorContext = {
    principalType: "InternalWorker",
    principalId: nobodyId,
    organizationId: orgId,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
  return settingNames(policy, nobody) ? { outcome: "allowed", viaProject: null } : refused(nobodyId, "system");
}

/** Does the setting itself let this principal start the agent? */
function settingNames(policy: AgentAuthPolicy, actor: ActorContext): boolean {
  return policyAllows(policy, "execute", actor);
}

/** The role of a person whose start states none: read live, unless the call is made on the person's behalf. */
async function platformRoleOf(userId: string, sent: PrimitiveActorContext | null): Promise<"platform_admin" | "member"> {
  if (sent) {
    const { actsOnBehalf } = await import("./frame-role-hints");
    if (actsOnBehalf(sent)) return "member";
  }
  const isAdmin = await readFact(async () => {
    const { readUserIsPlatformAdmin } = await import("@/lib/better-auth-db");
    return readUserIsPlatformAdmin(userId, { throwOnReadError: true });
  });
  return isAdmin ? "platform_admin" : "member";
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
