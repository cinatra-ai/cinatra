import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { logAuditEvent, POLICY_VERSION, type AuditEventInput } from "@/lib/authz";
import {
  AgentAuthPolicySchema, agentTemplateWithinOboCeiling, buildActorContextFromPrimitive, roleAllowsAgentUpdate,
  type AgentAuthPolicy,
} from "./auth-policy";
import { hasBorrowedUserId, isRecordedPlatformAdmin } from "./frame-role-hints";
import {
  changeInOneState, deserializeTemplate, deserializeVersionRow, readAgentRow, readVersionAccessFacts,
  readVersionPage, readVersionsInOneState, type AgentQuery, type VersionQuery, type VersionReadTx,
} from "./store-template-versions";

type Facts = NonNullable<Awaited<ReturnType<typeof readVersionAccessFacts>>>;
type Agent = Facts["agent"];
type Operation = "read" | "update" | "rollback";

const UNREADABLE = "The access setting of this agent cannot be read.";
const NO_ORGANIZATION = "Active organization required.";

function parseSetting(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * May the caller read the agent, or change it? A change follows the two rules
 * of the product together: the one of the access setting's screen (the
 * installer, a co-owner and the creator) and the one for a new version from the
 * chat (`roleAllowsAgentUpdate`). An administrator may do both.
 */
async function decide(
  tx: VersionReadTx,
  actor: PrimitiveActorContext | undefined, orgId: string, admin: boolean,
  { agent, extension, coOwners }: Facts, operation: Operation,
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
  const unset = !extension && agent.agentAuthPolicy === null;
  if (unset && operation === "read") return "allowed";
  // A setting names persons, and only a person changes an agent.
  if (!actor || !ownUserId) return "denied";

  const owners = agent.creatorId ? [...coOwners, agent.creatorId] : coOwners;
  if (operation !== "read" && [...owners, extension?.installed_by_user_id].includes(ownUserId)) return "allowed";
  let setting: AgentAuthPolicy | null = null;
  if (!unset) {
    const stored = AgentAuthPolicySchema.safeParse(extension ? extension.policy : parseSetting(agent.agentAuthPolicy ?? ""));
    if (!stored.success) return "unreadable";
    setting = stored.data;
  }

  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const standing = await resolveActorGrantsForUserInOrg(ownUserId, orgId, tx);
  const person = buildActorContextFromPrimitive(
    { ...actor, actorType: "human", platformRole: "member" }, orgId,
    { ...standing, actorOrganizationId: orgId, platformRole: "member" },
  );
  if (operation !== "read" || !setting) {
    const { readRoleGrantsForUser } = await import("@/lib/authz/role-grant-store");
    const grants = await readRoleGrantsForUser(ownUserId, orgId, tx);
    return roleAllowsAgentUpdate(person, orgId, agent, setting, grants) ? "allowed" : "denied";
  }
  const { evaluateExtensionAccess } = await import("@cinatra-ai/extensions/enforce-extension-access");
  type Owner = Parameters<typeof evaluateExtensionAccess>[0]["owner"];
  const result = evaluateExtensionAccess({
    kind: "agent_template", op: "read", actor: person, policy: setting,
    installedByUserId: extension?.installed_by_user_id ?? null,
    coOwnerUserIds: owners,
    owner: {
      ownerLevel: agent.ownerLevel as Owner["ownerLevel"],
      ownerId: agent.ownerId, organizationId: agent.orgId,
    },
  });
  return result.allowed ? "allowed" : "denied";
}

/**
 * Runs `act` for a caller who may do `operation`, on the ONE transaction the
 * decision was made on: the agent, its setting, the caller's role, memberships
 * and grants, and what `act` reads or writes all belong to the same state of
 * the database. A refusal of an agent that exists is recorded.
 * Nothing here may read on another connection. When the caller's record cannot
 * be read on this one, the read fails and nothing goes out.
 * The organization is the one the call carries. A call without one is refused
 * before any read, an administrator's too, and no session is asked for it.
 */
async function onceAllowed<T>(
  actor: PrimitiveActorContext | undefined, query: AgentQuery | VersionQuery, operation: Operation,
  texts: { missing: string; noOrganization: string },
  act: (tx: VersionReadTx, agent: Agent) => Promise<T>,
): Promise<{ done: T } | { error: string }> {
  const orgId = actor?.orgId;
  if (!orgId) return { error: texts.noOrganization };
  const inOneState = operation === "read" ? readVersionsInOneState : changeInOneState;
  const outcome = await inOneState(async (tx) => {
    const admin = await isRecordedPlatformAdmin(actor, tx);
    const facts = await readVersionAccessFacts(tx, query);
    if (!facts) return null;
    const decision = await decide(tx, actor, orgId, admin, facts, operation);
    return decision === "allowed" ? { done: await act(tx, facts.agent) } : { refused: decision, agentId: facts.agent.id };
  });
  if (!outcome) return { error: texts.missing };
  if (!outcome.refused) return { done: outcome.done as T };
  recordRefusal(actor, outcome.agentId, operation);
  return { error: outcome.refused === "unreadable" ? UNREADABLE : texts.missing };
}

function recordRefusal(actor: PrimitiveActorContext | undefined, agentId: string, operation: Operation) {
  void logAuditEvent({
    actorPrincipalId: actor?.userId,
    actorPrincipalType: (actor?.actorType as AuditEventInput["actorPrincipalType"]) ?? "human",
    authSource: (actor?.source as AuditEventInput["authSource"]) ?? "mcp",
    resourceType: "agent_template", resourceId: agentId, operation,
    decision: "denied", deniedCooldown: "record_every", policyVersion: POLICY_VERSION,
  });
}

const agentTexts = (templateId: string) =>
  ({ missing: `Template not found: ${templateId}`, noOrganization: NO_ORGANIZATION });

function versionTexts(versionId: string) {
  const missing = `agent_version_get: version ${versionId} not found`;
  return { missing, noOrganization: missing };
}

/** The agent, for a caller who may read it. */
export async function readAgent(actor: PrimitiveActorContext | undefined, templateId: string) {
  const read = await onceAllowed(
    actor, { kind: "agent", templateId }, "read", agentTexts(templateId), tx => readAgentRow(tx, templateId));
  return "error" in read ? read : deserializeTemplate(read.done);
}

/** Only the few columns that decide on the agent, for a caller who may read it. */
export async function readAgentAsCaller(actor: PrimitiveActorContext | undefined, templateId: string) {
  return onceAllowed(actor, { kind: "agent", templateId }, "read", agentTexts(templateId), async (_tx, agent) => agent);
}

/**
 * May the caller see the source of each of these packages? The agent that
 * belongs to the package decides, by the same check as reading the agent, all
 * on one transaction. A package without an agent is for a caller who may write
 * every source (`writesSources`): a platform administrator, not one of whose
 * runs that is limited to a scope. An `error` is the answer for that package.
 *
 * `named` says that the caller asked for these packages: when none of them is
 * allowed, each refusal of an agent is recorded. A list records none.
 */
export async function readSourceAccess(
  actor: PrimitiveActorContext | undefined, packageNames: readonly string[], { named }: { named: boolean },
) {
  const read = await readVersionsInOneState(async (tx) => {
    const admin = await isRecordedPlatformAdmin(actor, tx);
    const writesSources = admin && !actor?.oboCeiling;
    const answers = new Map<string, "allowed" | "missing" | { error: string }>();
    const refused: string[] = [];
    for (const packageName of packageNames) {
      const facts = await readVersionAccessFacts(tx, { kind: "package", packageName });
      if (!facts) {
        answers.set(packageName, writesSources ? "allowed" : "missing");
      } else if (!actor?.orgId) {
        // Only an administrator is told that the organization is what is missing.
        answers.set(packageName, writesSources ? { error: NO_ORGANIZATION } : "missing");
      } else {
        const decision = await decide(tx, actor, actor.orgId, admin, facts, "read");
        if (decision !== "allowed") refused.push(facts.agent.id);
        answers.set(packageName, decision === "allowed" ? "allowed" : decision === "unreadable" ? { error: UNREADABLE } : "missing");
      }
    }
    return { writesSources, answers, refused };
  });
  if (named && ![...read.answers.values()].includes("allowed")) {
    for (const agentId of read.refused) recordRefusal(actor, agentId, "read");
  }
  return { writesSources: read.writesSources, answers: read.answers };
}

/**
 * Changes the agent for a caller who may change it. `change` writes on the
 * transaction it is given and nowhere else: it runs again when another writer
 * changed the agent at the same time.
 */
export async function changeAgentAsCaller<T>(
  actor: PrimitiveActorContext | undefined, templateId: string, operation: Exclude<Operation, "read">,
  change: (tx: VersionReadTx, agent: Agent) => Promise<T>,
) {
  return onceAllowed(actor, { kind: "agent", templateId }, operation, agentTexts(templateId), change);
}

/**
 * The versions, for a caller who may read the agent. They are read only after a
 * yes, so nothing the caller asks for in them can tell a hidden agent from a
 * missing one.
 */
export async function readVersions(actor: PrimitiveActorContext | undefined, query: VersionQuery) {
  const texts = query.kind === "get" ? versionTexts(query.versionId) : agentTexts(query.templateId);
  const read = await onceAllowed(actor, query, "read", texts, (tx) => readVersionPage(tx, query));
  if ("error" in read) return read;

  const page = read.done;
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
