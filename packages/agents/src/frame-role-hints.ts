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
// supplies. Everything else is resolved from the store for the actor's own user
// id; the cookie session is read only when it is the actor's own (cinatra#6964).
// ---------------------------------------------------------------------------

import { getAuthSession, isPlatformAdmin, resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import type { ActorRoleHints } from "@/lib/authz/build-actor-context";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

/** The transport-verified axes an in-process primitive actor envelope carries. */
export type FrameRoleHintsEnvelope = {
  orgId?: string | null;
  platformRole?: string;
  orgRole?: "org_owner" | "org_admin" | "member";
  teamIds?: string[];
  projectGrants?: unknown[];
};

/** The envelope as a request carries it: whoever is acting, by user id. */
export type RoleHintsActor = (FrameRoleHintsEnvelope & { userId?: string }) | null | undefined;

/**
 * The signed-in session, only when it is the ACTOR'S OWN; else null. A delegated caller can come
 * beside another person's cookie, and that person's organization, role, teams and projects are not
 * the caller's (cinatra#6964). An actor without a user id has no session. A failed read is null.
 */
export async function readOwnSession(actor: { userId?: string } | null | undefined) {
  if (!actor?.userId) return null;
  try {
    const session = await getAuthSession();
    return session?.user?.id === actor.userId ? session : null;
  } catch {
    return null;
  }
}

/**
 * The platform role of the ACTOR: what the verified request says, else the actor's own signed-in
 * session, else the store for the actor's own user id (cinatra#6964). Another person's session never
 * gives a role, and never takes one: beside it an administrator stays one. A role the request states
 * as `member` is not raised from the store (a widget credential states it on purpose). Without a user
 * id, or after a failed read, there is no role: nobody becomes an administrator by an error.
 */
export async function resolveOwnPlatformRole(
  actor: { platformRole?: string; userId?: string } | null | undefined,
): Promise<"platform_admin" | "member" | undefined> {
  if (actor?.platformRole === "platform_admin") return "platform_admin";
  if (!actor?.userId) return actor?.platformRole === "member" ? "member" : undefined;
  const session = await readOwnSession(actor);
  if (session) return isPlatformAdmin(session) ? "platform_admin" : "member";
  if (actor.platformRole === "member") return "member";
  try {
    const { readUserIsPlatformAdmin } = await import("@/lib/better-auth-db");
    return (await readUserIsPlatformAdmin(actor.userId)) ? "platform_admin" : undefined;
  } catch {
    return undefined;
  }
}

/** The frame's standing, or null when the frame carries no RESOLVED standing. */
export function roleHintsFromActorEnvelope(
  actor?: FrameRoleHintsEnvelope | null | undefined,
): ActorRoleHints | null {
  const orgId =
    typeof actor?.orgId === "string" && actor.orgId.length > 0 ? actor.orgId : null;
  if (!orgId) return null;
  // A RESOLVED standing, not merely an org. See the header: an envelope missing
  // either membership axis is one whose axes were never resolved, and answering
  // with empty arrays would be NARROWER than the person's own memberships.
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

/**
 * The caller's standing where the envelope carries none, read from the store for the
 * ACTOR'S OWN user id in one organization. Never the cookie session: on a
 * same-origin frame that may belong to another signed-in person, and a model
 * envelope carries no memberships. An actor without a user id, or a failed
 * read, has no team or project memberships (fail closed).
 */
export async function resolveStartProbeRoleHints(
  actor: PrimitiveActorContext,
  organizationId: string,
): Promise<ActorRoleHints> {
  const standing: ActorRoleHints = {
    platformRole: actor.platformRole === "platform_admin" ? "platform_admin" : "member",
    actorOrganizationId: organizationId,
    teamIds: [],
    projectGrants: [],
  };
  if (!actor.userId) return standing;
  try {
    const grants = await resolveActorGrantsForUserInOrg(actor.userId, organizationId);
    return {
      ...standing,
      teamIds: grants.teamIds,
      projectGrants: grants.projectGrants,
      ...(grants.teamRoles ? { teamRoles: grants.teamRoles } : {}),
      ...(grants.orgRole ? { orgRole: grants.orgRole } : {}),
    };
  } catch {
    return standing;
  }
}
