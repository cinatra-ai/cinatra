import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { logAuditEvent, POLICY_VERSION, type AuditEventInput } from "@/lib/authz";
import { AgentAuthPolicySchema, agentTemplateWithinOboCeiling, buildActorContextFromPrimitive } from "./auth-policy";
import { hasBorrowedUserId, isRecordedPlatformAdmin } from "./frame-role-hints";
import {
  deserializeTemplate, deserializeVersionRow, readAgentRow, readVersionAccessFacts, readVersionPage,
  readVersionsInOneState, type AgentQuery, type VersionQuery, type VersionReadTx,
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
  actor: PrimitiveActorContext | undefined, orgId: string, admin: boolean,
  { agent, extension, coOwners }: Facts,
) {
  if (!agentTemplateWithinOboCeiling(actor?.oboCeiling, agent)) return "denied";
  if (admin) return "allowed";
  if (agent.orgId !== orgId) return "denied";
  // A user id that is not the caller's own does not make the caller a person.
  const ownUserId = actor?.userId && !hasBorrowedUserId(actor) ? actor.userId : null;
  if (ownUserId) {
    // A person has to be a current member, with or without a setting.
    // A membership can have a role outside the set recognized by the grants reader.
    const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
    if (!(await listAccessibleOrgIdsForUser(ownUserId, tx)).includes(orgId)) return "denied";
  }
  if (!extension && agent.agentAuthPolicy === null) return "allowed";
  // A setting names persons.
  if (!actor || !ownUserId) return "denied";
  const policy = AgentAuthPolicySchema.safeParse(
    extension ? extension.policy : parseSetting(agent.agentAuthPolicy ?? ""),
  );
  if (!policy.success) return "unreadable";

  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const standing = await resolveActorGrantsForUserInOrg(ownUserId, orgId, tx);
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
 * What `read` gives out, and the decision whether the caller may read it, from ONE
 * read-only transaction: the agent, its setting, the caller's role, memberships
 * and grants, and what is given out all show the same state of the database. It
 * is read only after a yes, so nothing the caller asks for in it can tell a
 * hidden agent from a missing one.
 * Nothing here may read on another connection. When the caller's record cannot
 * be read on this one, the read fails and nothing goes out.
 * The organization is the one the call carries. A call without one is refused
 * before any read, an administrator's too, and no session is asked for it.
 */
async function readForCaller<T>(
  actor: PrimitiveActorContext | undefined, query: AgentQuery | VersionQuery,
  read: (tx: VersionReadTx) => Promise<T>,
): Promise<{ error: string } | { found: T }> {
  const missing = query.kind === "get" ? `agent_version_get: version ${query.versionId} not found`
    : `Template not found: ${query.templateId}`;
  const orgId = actor?.orgId;
  if (!orgId) return { error: query.kind === "get" ? missing : "Active organization required." };
  const result = await readVersionsInOneState(async (
    tx,
  ): Promise<{ found: T } | { decision: "denied" | "unreadable"; agentId: string } | null> => {
    const admin = await isRecordedPlatformAdmin(actor, tx);
    const facts = await readVersionAccessFacts(tx, query);
    if (!facts) return null;
    const decision = await decide(tx, actor, orgId, admin, facts);
    return decision === "allowed" ? { found: await read(tx) } : { decision, agentId: facts.agent.id };
  });
  if (!result) return { error: missing };
  if ("found" in result) return result;
  void logAuditEvent({
    actorPrincipalId: actor?.userId,
    actorPrincipalType: (actor?.actorType as AuditEventInput["actorPrincipalType"]) ?? "human",
    authSource: (actor?.source as AuditEventInput["authSource"]) ?? "mcp",
    resourceType: "agent_template", resourceId: result.agentId, operation: "read",
    decision: "denied", deniedCooldown: "record_every", policyVersion: POLICY_VERSION,
  });
  return { error: result.decision === "unreadable" ? "The access setting of this agent cannot be read." : missing };
}

/** The agent, for a caller who may read it. */
export async function readAgent(actor: PrimitiveActorContext | undefined, templateId: string) {
  const read = await readForCaller(actor, { kind: "agent", templateId }, tx => readAgentRow(tx, templateId));
  return "error" in read ? read : deserializeTemplate(read.found);
}

/** The versions of an agent, for a caller who may read it. */
export async function readVersions(actor: PrimitiveActorContext | undefined, query: VersionQuery) {
  const read = await readForCaller(actor, query, tx => readVersionPage(tx, query));
  if ("error" in read) return read;
  const page = read.found;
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
