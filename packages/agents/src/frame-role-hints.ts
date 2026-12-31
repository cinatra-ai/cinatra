// ---------------------------------------------------------------------------
// THE FRAME'S OWN STANDING (cinatra#2935, lifecycle-b W5d).
//
// A delegated frame — the site widget's OBO credential, or the chat bearer —
// carries the acting person's standing already RESOLVED and transport-verified.
// This leaf turns that envelope into the `ActorRoleHints` the kernel reads.
//
// WHY IT IS PREFERRED OVER THE COOKIE, and why that is a correctness fix rather
// than an optimisation. The widget's embed frame is same-origin to the Cinatra
// app, so a cookie-borne lookup made while serving it answers as WHOEVER ELSE is
// signed in on that browser. A run's execute gate evaluated against those hints
// is evaluated against the wrong person's teams and project grants. The envelope
// is server-only and unforgeable — only upstream server-only code stamps these
// axes — exactly as `resolveOrgIdFromSession` and
// `resolveIsPlatformAdminFromSession` already document for `orgId` and
// `platformRole`. This makes all three read ONE identity per frame.
//
// AN ORG ALONE IS NOT ENOUGH, and getting that wrong would have been a
// REGRESSION rather than a fix (convergence round 1, finding 4). `orgId` is the
// axis that makes the rest meaningful — teams and project grants are resolved
// inside one organization — but the ordinary model/chat MCP envelope carries
// `orgId`, `orgRole` and `platformRole` and forwards NEITHER `teamIds` NOR
// `projectGrants` (`./mcp/registry.ts`, `buildActorFromMcpContext`, the model
// branch). Treating that envelope as authoritative would have handed the kernel
// two empty arrays where the cookie session resolves the caller's real teams and
// project grants — silently denying a person whose access to an agent comes
// through a team or a project.
//
// So the envelope wins ONLY when it carries a RESOLVED standing: both membership
// axes present, which is what a caller that did the live resolution itself
// supplies. Everything else falls back to the session lookup, unchanged.
// ---------------------------------------------------------------------------

import type { ActorRoleHints } from "@/lib/authz/build-actor-context";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { mcpRequestContextStorage, type PersonOfCall } from "@cinatra-ai/mcp-server/request-context";

/** The transport-verified axes an in-process primitive actor envelope carries. */
export type FrameRoleHintsEnvelope = {
  orgId?: string | null;
  platformRole?: string;
  orgRole?: "org_owner" | "org_admin" | "member";
  teamIds?: string[];
  projectGrants?: unknown[];
};

/** The frame's standing, or null when the frame carries no RESOLVED standing. */
export function roleHintsFromActorEnvelope(
  actor?: FrameRoleHintsEnvelope | null | undefined,
): ActorRoleHints | null {
  const orgId =
    typeof actor?.orgId === "string" && actor.orgId.length > 0 ? actor.orgId : null;
  if (!orgId) return null;
  // A RESOLVED standing, not merely an org. See the header: an envelope missing
  // either membership axis is one whose axes were never resolved, and answering
  // with empty arrays would be NARROWER than the session lookup it displaced.
  if (!Array.isArray(actor?.teamIds) || !Array.isArray(actor?.projectGrants)) {
    return null;
  }
  return {
    platformRole: actor?.platformRole === "platform_admin" ? "platform_admin" : "member",
    ...(actor?.orgRole ? { orgRole: actor.orgRole } : {}),
    actorOrganizationId: orgId,
    teamIds: actor?.teamIds ?? [],
    projectGrants: (actor?.projectGrants ?? []) as ActorRoleHints["projectGrants"],
  };
}

/** What an actor envelope says about its caller, as far as the platform role needs it. */
export type CallerEnvelope = {
  actorType?: string;
  userId?: string | null;
  platformRole?: string | null;
  tokenScopes?: unknown;
  oboCeiling?: unknown;
};

/** Whether a person calls for themselves, directly or in the chat: no agent, no run, no bounded or borrowed identity. */
function isPersonalCall(actor: CallerEnvelope): boolean {
  const frame = mcpRequestContextStorage.getStore();
  return actor.actorType !== "a2a" &&
    actor.tokenScopes === undefined &&
    actor.oboCeiling === undefined &&
    !frame?.runId && !frame?.runAttempt && !frame?.oboCeiling &&
    !frame?.a2aActorContext && frame?.userIsCaller !== false &&
    (!frame?.delegatedActor || frame.delegatedActor.delegation === "chat");
}

/** Whether the call is made for a person by something else, the chat's model included. */
function actsOnBehalf(actor: CallerEnvelope): boolean {
  return !isPersonalCall(actor) || Boolean(mcpRequestContextStorage.getStore()?.delegatedActor);
}

/**
 * Whether a package job queued from an agent run makes the call. Its request frame
 * names the person alone; the run stands in the frame of the job's worker
 * (`src/lib/extension-job-dispatch.ts`), read by its key as the MCP boundary does.
 */
function isJobOfRun(): boolean {
  const worker = (globalThis as unknown as Record<symbol, { getStore(): { agentRun?: unknown } | undefined } | undefined>)[
    Symbol.for("@cinatra-ai/host:package-job-worker-frame")
  ];
  return worker?.getStore()?.agentRun !== undefined;
}

/**
 * Whether the roles a person holds in `organizationId` count for this call: the
 * person calls for themselves, not a job that a run queued, never when the request
 * names another person, and only in the organization the request and the chat act
 * in, as on a page. A request without an organization counts in none, and so does
 * a call without a request.
 */
export function ownRolesCountIn(organizationId: string, actor: CallerEnvelope): boolean {
  const frame = mcpRequestContextStorage.getStore();
  const delegated = frame?.delegatedActor;
  return isPersonalCall(actor) &&
    !isJobOfRun() &&
    (!frame?.userId || frame.userId === actor.userId) &&
    frame?.orgId === organizationId &&
    (!delegated || delegated.orgId === organizationId);
}

/**
 * The organization role the request carries, for a call that does not read the
 * roles of a person: only for the user and the organization it was resolved for.
 * A chat has none in an organization it does not act in.
 */
export function carriedOrgRole(organizationId: string, actor: CallerEnvelope): ActorRoleHints["orgRole"] {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame || !actor.userId || frame.userId !== actor.userId || frame.orgId !== organizationId) return undefined;
  const delegated = frame.delegatedActor;
  return delegated?.delegation === "chat" && delegated.orgId !== organizationId ? undefined : frame.orgRole;
}

/**
 * Whether the user id of the call names somebody who is not the caller: the
 * creator of a service account, the first administrator of the local fallback,
 * or the user an agent of another system is recorded under. Such a caller has no
 * access as a person. A run or a chat that a person delegated is that person.
 */
export function hasBorrowedUserId(actor: CallerEnvelope | null | undefined): boolean {
  const frame = mcpRequestContextStorage.getStore();
  return actor?.actorType === "a2a" || Boolean(frame && (frame.a2aActorContext || frame.userIsCaller === false));
}

/**
 * The person who makes the call, or null: the one the transport found, when the
 * envelope is the one of that call. A call without a request has none, and neither has
 * one that another caller makes inside the request.
 */
export function personWhoCalls(actor: CallerEnvelope | null | undefined): PersonOfCall | null {
  const person = mcpRequestContextStorage.getStore()?.personOfCall;
  const isOwnEnvelope = actor?.actorType === "model" || actor?.actorType === "human";
  return person && isOwnEnvelope && actor.userId === person.userId ? person : null;
}

/**
 * THE PLATFORM ROLE OF A CALL. It comes from the caller's own identity:
 *
 *   1. the role the envelope states, `member` included;
 *   2. else the session of the request, only when its user is the caller;
 *   3. else the stored role of the caller's own user id.
 *
 * A caller without a user id has no role (`undefined`), whoever is signed in on
 * the request. A caller that acts on a person's behalf (another agent, a token
 * with bounded scopes, a run) has only the role it states. The request frame is
 * asked for that as well as the envelope, so a caller that forgets to forward
 * the ceiling of its run still gets no more than `member`.
 * A failed read never answers `platform_admin`.
 */
export async function resolveCallerPlatformRole(
  actor?: CallerEnvelope | null,
): Promise<"platform_admin" | "member" | undefined> {
  if (actor?.platformRole) {
    return actor.platformRole === "platform_admin" ? "platform_admin" : "member";
  }
  const userId = actor?.userId;
  if (!userId) return undefined;
  if (actsOnBehalf(actor)) return "member";
  try {
    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    const session = await getAuthSession();
    if (session?.user?.id === userId) return isPlatformAdmin(session) ? "platform_admin" : "member";
  } catch {
    // No request, or a failed session read: the stored role decides.
  }
  try {
    const { readUserIsPlatformAdmin } = await import("@/lib/better-auth-db");
    return (await readUserIsPlatformAdmin(userId)) ? "platform_admin" : "member";
  } catch {
    return undefined;
  }
}

type CallerRights = Pick<ActorRoleHints, "platformRole" | "orgRole" | "teamIds" | "teamRoles" | "projectGrants"> & { roleNames?: string[] };

/**
 * THE CALLER'S OWN RIGHTS, OR NONE. The platform role as above, and the
 * organization role, teams, team roles, project grants and role names of the
 * caller's own user id in the organization the request states, never of another
 * one the person belongs to. A request that states none gets none of these. They
 * are read only for a person's own call, and together: when one read fails, none
 * of them is returned. Another call has only the organization role its request
 * carries (`carriedOrgRole`).
 */
export async function resolveCallerRights(
  actor: CallerEnvelope & { orgId?: string | null },
): Promise<CallerRights> {
  const { userId, orgId } = actor;
  const platformRole = await resolveCallerPlatformRole(actor);
  const rights: CallerRights = platformRole ? { platformRole } : {};
  if (!userId || !orgId) return rights;
  if (!isPersonalCall(actor)) {
    const orgRole = carriedOrgRole(orgId, actor);
    return { ...rights, ...(orgRole ? { orgRole } : {}) };
  }

  try {
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const { readProjectGrantsForUserInOrg } = await import("@/lib/better-auth-db");
    const { resolveEffectiveRoleNamesForUser } = await import("@/lib/authz/role-grant-store");
    const { teamIds, teamRoles, orgRole } = await resolveActorGrantsForUserInOrg(userId, orgId);
    const roles = ownRolesCountIn(orgId, actor)
      ? { ...(teamRoles ? { teamRoles } : {}), ...(orgRole ? { orgRole } : {}) }
      : {};
    // This reader leaves out the projects of the person's other organizations.
    const projectGrants = await readProjectGrantsForUserInOrg(userId, orgId, { teamIds, ...roles });
    const roleNames = await resolveEffectiveRoleNamesForUser(userId, orgId);
    return { ...rights, ...roles, teamIds, projectGrants, roleNames };
  } catch {
    return rights;
  }
}

/**
 * Is the caller a platform administrator on its own user record, read on `tx`?
 * A stated role can only take the right away: an administrator that the record
 * does not confirm is none, and neither is a caller without a user id of its own or one
 * that acts on a person's behalf without stating the role. A failed read throws.
 */
export async function isRecordedPlatformAdmin(
  actor: CallerEnvelope | null | undefined,
  tx: import("@/lib/better-auth-db").AuthReadExecutor,
): Promise<boolean> {
  if (!actor?.userId || hasBorrowedUserId(actor)) return false;
  if (actor.platformRole ? actor.platformRole !== "platform_admin" : actsOnBehalf(actor)) return false;
  const { readUserIsPlatformAdminStrict } = await import("@/lib/better-auth-db");
  return readUserIsPlatformAdminStrict(actor.userId, tx);
}

/**
 * The caller's standing for the start check, read from the store for the
 * ACTOR'S OWN user id in the run's organization. Never the cookie session: on a
 * same-origin frame that may belong to another signed-in person, and a model
 * envelope carries no memberships. An actor without a user id has no team or
 * project memberships. A failed read answers the same for a list (fail closed);
 * a start sets `throwOnReadError`, because a failed read is no answer there.
 */
export async function resolveStartProbeRoleHints(
  actor: PrimitiveActorContext,
  organizationId: string,
  opts: { throwOnReadError?: boolean } = {},
): Promise<ActorRoleHints> {
  const standing: ActorRoleHints = {
    platformRole: actor.platformRole === "platform_admin" ? "platform_admin" : "member",
    actorOrganizationId: organizationId,
    teamIds: [],
    projectGrants: [],
  };
  if (!actor.userId) return standing;
  try {
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const grants = opts.throwOnReadError
      ? await resolveActorGrantsForUserInOrg(actor.userId, organizationId, undefined, undefined, opts)
      : await resolveActorGrantsForUserInOrg(actor.userId, organizationId);
    return {
      ...standing,
      teamIds: grants.teamIds,
      projectGrants: grants.projectGrants,
      ...(grants.teamRoles ? { teamRoles: grants.teamRoles } : {}),
      ...(grants.orgRole ? { orgRole: grants.orgRole } : {}),
    };
  } catch (error) {
    if (opts.throwOnReadError) throw error;
    return standing;
  }
}
