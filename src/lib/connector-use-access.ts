import "server-only";

// ---------------------------------------------------------------------------
// May a person, or everyone in an area, use this connector? (cinatra#7121)
//
// The one place that answers it for callers that have no session actor at hand:
// a run, a tool call, a category connector that picks a provider. For a person
// it is the rule of the installed record (`evaluateExtensionAccess`, op `use`),
// with the person's standing read from the database now. For an area
// (organization, team, project) it reads the stored access rule alone. Only a
// live installed record counts: a removed connector is not installed.
//
// It answers for the CONNECTOR. Whether one saved connection may be used is the
// connection use-gate's question (`connection-use-gate.ts`).
//
// The ids come from the caller's trusted context (a run, a session), never from
// tool input. That the organization exists, and that a team or project belongs
// to it, is read here, not taken from the caller.
// ---------------------------------------------------------------------------

import { and, eq } from "drizzle-orm";
import { evaluateExtensionAccess } from "@cinatra-ai/extensions/enforce-extension-access";
import type {
  ConnectorUseSubject,
  HostConnectorAccessService,
} from "@cinatra-ai/sdk-extensions";
import {
  connectorAccessVisibilityTier,
  type ResolvedConnectorAccessDeclaration,
} from "@cinatra-ai/sdk-extensions/access-config";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildActorContext } from "@/lib/authz/enforce";
import {
  betterAuthDb,
  betterAuthMembers,
  betterAuthOrganizations,
  betterAuthUsers,
  readProjectGrantsForUser,
  readProjectOrganizationFacts,
  readTeamForOrg,
  readTeamsForUser,
} from "@/lib/better-auth-db";
import { requireReadableCatalogAccessDeclaration } from "@/lib/connector-access-config-host";
import { isOrgAdmin } from "@/lib/connector-policy";
import { readLiveConnectorRecord, type LiveConnectorRecord } from "@/lib/live-connector-record";

type Area = Exclude<ConnectorUseSubject, { kind: "person" }>;

const ORGANIZATION_ROLES: Record<string, ActorContext["orgRole"]> = {
  owner: "org_owner",
  admin: "org_admin",
  member: "member",
};

/**
 * The person as they stand in the organization now, or `null` when they are
 * neither a member of it nor a platform administrator.
 *
 * The membership is read here and not through `auth-session.ts`: the role there
 * is kept for the length of a page render, and an actor without a role is given
 * the role "member", so neither could tell that a person has left.
 */
async function readPerson(userId: string, orgId: string): Promise<ActorContext | null> {
  const [user] = await betterAuthDb
    .select({ platformRoles: betterAuthUsers.role, organizationRole: betterAuthMembers.role })
    .from(betterAuthUsers)
    .leftJoin(
      betterAuthMembers,
      and(eq(betterAuthMembers.userId, betterAuthUsers.id), eq(betterAuthMembers.organizationId, orgId)),
    )
    .where(eq(betterAuthUsers.id, userId))
    .limit(1);
  if (!user) return null;
  const orgRole = ORGANIZATION_ROLES[user.organizationRole ?? ""];
  const teamIds = (await readTeamsForUser(userId, orgId)).map(({ id }) => id);
  const actor = buildActorContext(
    { user: { id: userId, role: user.platformRoles }, session: { activeOrganizationId: orgId } },
    { teamIds, orgRole, projectGrants: await readProjectGrantsForUser(userId, orgId, { teamIds, orgRole }) },
  );
  return orgRole || actor.platformRole === "platform_admin" ? actor : null;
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

async function requireOrganization(orgId: string): Promise<void> {
  const [organization] = await betterAuthDb
    .select({ id: betterAuthOrganizations.id })
    .from(betterAuthOrganizations)
    .where(eq(betterAuthOrganizations.id, orgId))
    .limit(1);
  if (!organization) throw new Error("mayUseConnector: the organization is not known");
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

type AccessRule = {
  /** The entries that say who the connector is open to. */
  openTo: readonly string[];
  /** Its own declaration fixes it to administrators, whatever is stored. */
  fixedToAdministrators: boolean;
  /** Who can open it further. */
  openedBy: "organization_admin" | "platform_admin";
  admits: (actor: ActorContext) => boolean;
};

/** The rules that govern the connector for the organization, all of which must
 *  admit; none when it is not installed there. Throws when one cannot be read. */
async function readAccessRules(packageName: string, orgId: string): Promise<AccessRule[]> {
  try {
    const { records, olderVisibility } = await readLiveConnectorRecord(orgId, packageName);
    const shipped = requireReadableCatalogAccessDeclaration(packageName);
    if (records === "removed") return [];
    if (records !== "absent") return records.map((record) => accessRuleOf(record, shipped, olderVisibility));
    // No record at all: only a connector that ships with the image is there.
    return shipped ? [accessRuleOf(null, shipped, olderVisibility)] : [];
  } catch (cause) {
    throw new Error(`The access rule of ${packageName} could not be read.`, { cause });
  }
}

function accessRuleOf(
  live: LiveConnectorRecord | null,
  shipped: ResolvedConnectorAccessDeclaration | null,
  olderVisibility: string | null,
): AccessRule {
  // Each source can only narrow. A declaration that fixes the connector to
  // administrators holds, whichever of the two states it and whatever is stored.
  const declarations = [live?.accessDeclaration, shipped].filter((declaration) => declaration != null);
  const fixed = declarations.some(({ mode, scope }) => mode === "only" && scope === "admin");
  const [declaration] = declarations;
  const declared = fixed || !declaration ? "admin" : connectorAccessVisibilityTier(declaration);

  // The older table holds what an organization stored for a connector that ships
  // with the image, and takes no new entries. "admin" there closes the connector
  // on top of its rule; nothing there opens one.
  const ships = !live || live.shipped;
  const closed = ships && olderVisibility !== null && olderVisibility !== "workspace";

  const openTo = live?.policy?.runDataVisibility ?? [declared];
  const admits = (actor: ActorContext): boolean => {
    if ((fixed || closed) && !isOrgAdmin(actor)) return false;
    // A connector that ships with the image and has no rule of its own follows
    // its declaration, and the administrators of each organization may use it.
    if (!live || (ships && !live.policy)) return declared === "workspace" || isOrgAdmin(actor);
    return evaluateExtensionAccess({
      kind: "connector",
      policy: live.policy ?? {
        runListVisibility: [declared],
        runDataVisibility: [declared],
        runExecuteVisibility: [declared],
        allowRunSharing: false,
      },
      coOwnerUserIds: live.coOwnerUserIds,
      installedByUserId: live.installedByUserId,
      owner: live.owner,
      actor,
      op: "use",
    }).allowed;
  };

  return {
    openTo: closed ? ["admin"] : openTo,
    fixedToAdministrators: fixed,
    openedBy: live?.owner.organizationId ? "organization_admin" : "platform_admin",
    admits,
  };
}

/**
 * Whether `subject` may use the connector `packageName` in the organization.
 *
 * Rejects when the access rule cannot be read, when the organization is not
 * known, and when the team or project is not part of it: the caller then does
 * nothing, and must not take it for a "no" that lets another connector step in.
 */
export const mayUseConnector: HostConnectorAccessService["mayUseConnector"] = async ({
  packageName,
  orgId,
  subject,
}) => {
  if (!packageName || !orgId) throw new Error("mayUseConnector: packageName and orgId are required");
  await requireOrganization(orgId);
  if (subject.kind !== "person") await requireAreaInOrganization(subject, orgId);

  const rules = await readAccessRules(packageName, orgId);
  if (rules.length === 0) return { allowed: false, reason: "not_installed", accessGivenBy: "platform_admin" };

  let admits: (rule: AccessRule) => boolean;
  if (subject.kind === "person") {
    const actor = await readPerson(subject.userId, orgId);
    if (!actor) return { allowed: false, reason: "not_a_member", accessGivenBy: "organization_admin" };
    admits = (rule) => rule.admits(actor);
  } else {
    const opening = tokensOpeningArea(subject, orgId);
    admits = ({ fixedToAdministrators, openTo }) =>
      !fixedToAdministrators && openTo.some((token) => opening.includes(token));
  }

  const refusing = rules.find((rule) => !admits(rule));
  if (!refusing) return { allowed: true };
  const { openTo, fixedToAdministrators, openedBy } = refusing;
  return {
    allowed: false,
    reason: fixedToAdministrators || openTo.every((token) => token === "admin") ? "administrators_only" : "not_open",
    accessGivenBy: fixedToAdministrators ? null : openedBy,
  };
};
