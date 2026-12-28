import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { logAuditEvent, POLICY_VERSION, type AuditEventInput } from "@/lib/authz";
import { AgentAuthPolicySchema, agentTemplateWithinOboCeiling, buildActorContextFromPrimitive } from "./auth-policy";
import { hasBorrowedUserId, isRecordedPlatformAdmin } from "./frame-role-hints";
import {
  deserializeVersionRow, readVersionAccessFacts, readVersionPage, readVersionsInOneState,
  type VersionQuery, type VersionReadTx,
} from "./store-template-versions";

type Facts = NonNullable<Awaited<ReturnType<typeof readVersionAccessFacts>>>;

function parseSetting(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function decide(
  tx: VersionReadTx,
  actor: PrimitiveActorContext | undefined, orgId: string | undefined, admin: boolean,
  { agent, extension, coOwners }: Facts,
) {
  if (!agentTemplateWithinOboCeiling(actor?.oboCeiling, agent)) return "denied";
  if (admin) return "allowed";
  if (!orgId || agent.orgId !== orgId) return "denied";
  if (!extension && agent.agentAuthPolicy === null) return "allowed";
  // A setting names persons. A user id that is not the caller's own does not make it one.
  if (!actor?.userId || hasBorrowedUserId(actor)) return "denied";

  // A membership can have a role outside the set recognized by the grants reader.
  const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
  if (!(await listAccessibleOrgIdsForUser(actor.userId, tx)).includes(orgId)) return "denied";
  const policy = AgentAuthPolicySchema.safeParse(
    extension ? extension.policy : parseSetting(agent.agentAuthPolicy ?? ""),
  );
  if (!policy.success) return "unreadable";

  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const standing = await resolveActorGrantsForUserInOrg(actor.userId, orgId, tx);
  const person = buildActorContextFromPrimitive(
    { ...actor, actorType: "human", platformRole: "member" }, orgId,
    { ...standing, actorOrganizationId: orgId, platformRole: "member" },
  );
  const { evaluateExtensionAccess } = await import("@cinatra-ai/extensions/enforce-extension-access");
  type Owner = Parameters<typeof evaluateExtensionAccess>[0]["owner"];
  const result = evaluateExtensionAccess({
    kind: "agent_template", op: "read", actor: person, policy: policy.data,
    installedByUserId: extension?.installed_by_user_id ?? null,
    coOwnerUserIds: agent.creatorId ? [...coOwners, agent.creatorId] : coOwners,
    owner: {
      ownerLevel: agent.ownerLevel as Owner["ownerLevel"],
      ownerId: agent.ownerId, organizationId: agent.orgId,
    },
  });
  return result.allowed ? "allowed" : "denied";
}

/**
 * The versions, and the decision whether the caller may read them, from ONE
 * read-only transaction: the agent, its setting, the caller's role, memberships
 * and grants, and the version rows all show the same state of the database. The
 * versions are read only after a yes, so nothing the caller asks for in them can
 * tell a hidden agent from a missing one.
 * Nothing here may read on another connection. When the caller's record cannot
 * be read on this one, the read fails and nothing goes out.
 */
export async function readVersions(
  actor: PrimitiveActorContext | undefined, orgId: string | undefined, query: VersionQuery,
) {
  const missing = query.kind === "get" ? `agent_version_get: version ${query.versionId} not found`
    : `Template not found: ${query.templateId}`;
  const read = await readVersionsInOneState(async (tx) => {
    const admin = await isRecordedPlatformAdmin(actor, tx);
    // As agent_get: an administrator reads without an organization.
    if (query.kind !== "get" && !orgId && !admin) return "no organization";
    const facts = await readVersionAccessFacts(tx, query);
    if (!facts) return null;
    const decision = await decide(tx, actor, orgId, admin, facts);
    return decision === "allowed" ? { page: await readVersionPage(tx, query) } : { decision, agentId: facts.agent.id };
  });
  if (read === "no organization") return { error: "Active organization required." };
  if (!read) return { error: missing };
  if (!read.page) {
    void logAuditEvent({
      actorPrincipalId: actor?.userId,
      actorPrincipalType: (actor?.actorType as AuditEventInput["actorPrincipalType"]) ?? "human",
      authSource: (actor?.source as AuditEventInput["authSource"]) ?? "mcp",
      resourceType: "agent_template", resourceId: read.agentId, operation: "read",
      decision: "denied", deniedCooldown: "record_every", policyVersion: POLICY_VERSION,
    });
    return { error: read.decision === "unreadable" ? "The access setting of this agent cannot be read." : missing };
  }

  const { page } = read;
  let rows = page.items;
  if (query.kind === "diff") {
    rows = (["from", "to"] as const).map(side => {
      const id = side === "from" ? query.fromVersionId : query.toVersionId;
      const row = page.items.find(item => item.id === id);
      if (!row) throw new Error(`agent_version_diff: ${side} version not found for template ${query.templateId}`);
      return row;
    });
  }
  return { ...page, items: rows.map(deserializeVersionRow) };
}
