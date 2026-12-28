import { isDeepStrictEqual } from "node:util";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { logAuditEvent, POLICY_VERSION, type AuditEventInput } from "@/lib/authz";
import { AgentAuthPolicySchema, agentTemplateWithinOboCeiling, buildActorContextFromPrimitive } from "./auth-policy";
import { resolveCallerPlatformRoleStrict } from "./frame-role-hints";
import { deserializeVersionRow, readVersionSnapshot, type VersionQuery } from "./store-template-versions";

type Snapshot = NonNullable<Awaited<ReturnType<typeof readVersionSnapshot>>>;

function parseSetting(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function decide(
  actor: PrimitiveActorContext | undefined, orgId: string | undefined, admin: boolean,
  { agent, extension, coOwners }: Snapshot,
) {
  if (!agentTemplateWithinOboCeiling(actor?.oboCeiling, agent)) return "denied";
  if (admin) return "allowed";
  if (!orgId || agent.orgId !== orgId) return "denied";
  if (!extension && agent.agentAuthPolicy === null) return "allowed";
  if (!actor?.userId) return "denied";

  // A membership can have a role outside the set recognized by the grants reader.
  const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
  if (!(await listAccessibleOrgIdsForUser(actor.userId)).includes(orgId)) return "denied";
  const policy = AgentAuthPolicySchema.safeParse(
    extension ? extension.policy : parseSetting(agent.agentAuthPolicy ?? ""),
  );
  if (!policy.success) return "unreadable";

  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const standing = await resolveActorGrantsForUserInOrg(actor.userId, orgId);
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
 * The versions and the decision on them. The caller's memberships are read after
 * the setting, on another connection. So before the content goes out the setting
 * is read again: when it is still the same, the memberships were read while it
 * was in force. When it has changed, the new one is decided on.
 */
async function readDecided(
  actor: PrimitiveActorContext | undefined, orgId: string | undefined, admin: boolean, query: VersionQuery,
) {
  let snapshot = await readVersionSnapshot(query);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!snapshot) return null;
    const decision = await decide(actor, orgId, admin, snapshot);
    if (admin || decision !== "allowed") return { snapshot, decision };
    const { page: _seen, ...decidedOn } = snapshot;
    snapshot = await readVersionSnapshot(query);
    if (!snapshot) return null;
    const { page: _current, ...current } = snapshot;
    if (isDeepStrictEqual(decidedOn, current)) return { snapshot, decision };
  }
  throw new Error("The access setting of this agent keeps changing. Try again.");
}

export async function readVersions(
  actor: PrimitiveActorContext | undefined, orgId: string | undefined, query: VersionQuery,
) {
  const admin = (await resolveCallerPlatformRoleStrict(actor)) === "platform_admin";
  if (query.kind !== "get" && !orgId && !admin) return { error: "Active organization required." };
  const missing = query.kind === "get" ? `agent_version_get: version ${query.versionId} not found`
    : `Template not found: ${query.templateId}`;
  const decided = await readDecided(actor, orgId, admin, query);
  if (!decided) return { error: missing };
  const { snapshot, decision } = decided;
  if (decision !== "allowed") {
    void logAuditEvent({
      actorPrincipalId: actor?.userId,
      actorPrincipalType: (actor?.actorType as AuditEventInput["actorPrincipalType"]) ?? "human",
      authSource: (actor?.source as AuditEventInput["authSource"]) ?? "mcp",
      resourceType: "agent_template", resourceId: snapshot.agent.id, operation: "read",
      decision: "denied", deniedCooldown: "record_every", policyVersion: POLICY_VERSION,
    });
    return { error: decision === "unreadable" ? "The access setting of this agent cannot be read." : missing };
  }

  const { page } = snapshot;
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
