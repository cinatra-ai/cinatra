import "server-only";

// ---------------------------------------------------------------------------
// May a person, or everyone in an area, use this connector? (cinatra#7121)
//
// The one place that answers it for callers that have no session actor at hand:
// a run, a tool call, a category connector that picks a provider. For a person
// it is the same rule the connector pages apply (`decideConnectorPolicy`, op
// `use`), with the person's standing read from the database now. For an area
// (organization, team, project) it reads the stored access rule alone.
//
// It answers for the CONNECTOR. Whether one saved connection may be used is the
// connection use-gate's question (`connection-use-gate.ts`).
//
// The ids come from the caller's trusted context (a run, a session), never from
// tool input. That a team or project belongs to `orgId` is read here, not taken
// from the caller.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";
import type {
  ConnectorUseAnswer,
  ConnectorUseSubject,
  HostConnectorAccessService,
} from "@cinatra-ai/sdk-extensions";
import { connectorAccessVisibilityTier } from "@cinatra-ai/sdk-extensions/access-config";
import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveUserContextForUserId } from "@/lib/auth-session";
import {
  betterAuthDb,
  betterAuthUsers,
  readProjectOrganizationFacts,
  readTeamForOrg,
} from "@/lib/better-auth-db";
import { connectorCatalogAccessDeclaration } from "@/lib/connector-access-config-host";
import { resolveConnectorCanonicalAccessSync } from "@/lib/connector-access-resolver";
import { decideConnectorPolicy } from "@/lib/connector-policy";

type Area = Exclude<ConnectorUseSubject, { kind: "person" }>;
type Refusal = Extract<ConnectorUseAnswer, { allowed: false }>;

/** The person as they stand in the organization now, or `null` when they are
 *  neither a member of it nor a platform administrator. */
async function readPerson(userId: string, orgId: string): Promise<ActorContext | null> {
  const [user] = await betterAuthDb
    .select({ id: betterAuthUsers.id })
    .from(betterAuthUsers)
    .where(eq(betterAuthUsers.id, userId))
    .limit(1);
  if (!user) return null;
  const { actorContext } = await resolveUserContextForUserId(userId, { activeOrganizationId: orgId });
  return actorContext.orgRole || actorContext.platformRole === "platform_admin" ? actorContext : null;
}

/** A project's organization is its stored one; where none is stored, the one its
 *  owner belongs to (the column may be empty on an older row). */
async function projectIsInOrganization(projectId: string, orgId: string): Promise<boolean> {
  const [project] = await readProjectOrganizationFacts([projectId]);
  if (!project) return false;
  if (project.organizationId) return project.organizationId === orgId;
  if (project.ownerLevel === "organization") return project.ownerId === orgId;
  return project.ownerLevel === "team" && (await readTeamForOrg(project.ownerId, orgId)) !== null;
}

/** Rejects an area that is not part of the organization: the question mixes two
 *  organizations, so no answer to it is right. */
async function requireAreaInOrganization(area: Area, orgId: string): Promise<void> {
  if (area.kind === "organization") return;
  const inside =
    area.kind === "team"
      ? (await readTeamForOrg(area.teamId, orgId)) !== null
      : await projectIsInOrganization(area.projectId, orgId);
  if (!inside) throw new Error(`mayUseConnector: the ${area.kind} does not belong to the organization`);
}

/** The entries of an access rule that open a connector to the whole area. The
 *  organization's own entries cover its teams and projects; a team's entry
 *  covers that team only. */
function tokensOpeningArea(
  area: Area,
  orgId: string,
): readonly string[] {
  const organization = ["workspace", "org", `org:${orgId}`];
  switch (area.kind) {
    case "organization":
      return organization;
    case "team":
      return [...organization, `team:${area.teamId}`];
    case "project":
      return [...organization, `project:${area.projectId}`];
    default: {
      const unknown: never = area;
      throw new Error(`mayUseConnector: unknown subject ${JSON.stringify(unknown)}`);
    }
  }
}

/**
 * Whether `subject` may use the connector `packageName` in the organization.
 *
 * Rejects when the access rule cannot be read, and when the team or project is
 * not part of the organization: the caller then does nothing, and must not take
 * it for a "no" that lets another connector step in.
 */
export const mayUseConnector: HostConnectorAccessService["mayUseConnector"] = async ({
  packageName,
  orgId,
  subject,
}) => {
  if (!packageName || !orgId) throw new Error("mayUseConnector: packageName and orgId are required");
  if (subject.kind !== "person") await requireAreaInOrganization(subject, orgId);

  const stored = resolveConnectorCanonicalAccessSync(orgId, packageName);
  if (stored.status === "error") {
    throw new Error(`The access rule of ${packageName} could not be read.`);
  }
  if (stored.status === "absent") {
    return { allowed: false, reason: "not_installed", accessGivenBy: "platform_admin" };
  }

  const { owner, policy } = stored.access;
  const declaration = stored.access.accessDeclaration ?? connectorCatalogAccessDeclaration(packageName);
  const fixedToAdministrators = declaration?.mode === "only" && declaration.scope === "admin";
  const openTo: readonly string[] =
    policy?.runDataVisibility ?? [declaration ? connectorAccessVisibilityTier(declaration) : "admin"];

  const accessGivenBy: Refusal["accessGivenBy"] = fixedToAdministrators
    ? null
    : owner.organizationId
      ? "organization_admin"
      : "platform_admin";
  const refusal: Refusal = {
    allowed: false,
    reason:
      fixedToAdministrators || openTo.every((token) => token === "admin") ? "administrators_only" : "not_open",
    accessGivenBy,
  };

  if (subject.kind === "person") {
    const actor = await readPerson(subject.userId, orgId);
    if (!actor) return { allowed: false, reason: "not_a_member", accessGivenBy: "organization_admin" };
    const decision = decideConnectorPolicy(packageName, actor, "use");
    if (decision.reason === "access_read_error") {
      throw new Error(`The access rule of ${packageName} could not be read.`);
    }
    return decision.allowed ? { allowed: true } : refusal;
  }

  const opening = tokensOpeningArea(subject, orgId);
  return !fixedToAdministrators && openTo.some((token) => opening.includes(token)) ? { allowed: true } : refusal;
};
