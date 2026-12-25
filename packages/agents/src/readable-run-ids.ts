import "server-only";

import { desc, eq, inArray } from "drizzle-orm";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { parseOboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveOrgRoleForUser } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz";
import { deserializeRun, parseAuthPolicySafe } from "./agent-run-serde";
import { enforceRunAccess, type ActorRoleHints } from "./auth-policy";
import { db } from "./db";
import { withRunAccess } from "./run-access";
import { agentRuns, agentTemplates, runCoOwners } from "./schema";
import { runListWhere, type AgentRunRecord, type ReadAgentRunsOptions } from "./store";

/** Who asks for a list of runs, and for what. */
export type RunListReader = {
  actor: PrimitiveActorContext;
  op: "list" | "read";
  roles: ActorRoleHints | undefined;
};

/**
 * One page of the runs the caller may read, newest first, and how many of them there are
 * (cinatra#6964). The page is cut after the access decision: cut before it, a page of hidden runs
 * comes back empty and ends the list, although readable runs follow.
 *
 * SQL holds no copy of the access rule. Each run is decided by `withRunAccess` and
 * `enforceRunAccess`, on two queries for all runs, whatever their number; only the runs of the page
 * are then read in full. `hidden` names the refused runs passed over for this page, at most one
 * page of them, for the audit and never for the answer.
 */
export async function readReadableRuns(
  filter: Omit<ReadAgentRunsOptions, "limit" | "offset">,
  { actor, op, roles }: RunListReader,
  page: { limit?: number; offset: number },
): Promise<{ items: AgentRunRecord[]; total: number; hidden: string[] }> {
  const limit = Math.min(page.limit ?? 50, 200);
  const candidates = await db
    .select({
      id: agentRuns.id,
      templateId: agentRuns.templateId,
      orgId: agentRuns.orgId,
      runBy: agentRuns.runBy,
      authPolicy: agentRuns.authPolicy,
      oboCeiling: agentRuns.oboCeiling,
      agentAuthPolicy: agentTemplates.agentAuthPolicy,
    })
    .from(agentRuns)
    .leftJoin(agentTemplates, eq(agentRuns.templateId, agentTemplates.id))
    .where(runListWhere(filter))
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id));
  const userId = actor.userId;
  const shared = userId
    ? await db.select({ runId: runCoOwners.runId }).from(runCoOwners).where(eq(runCoOwners.userId, userId))
    : [];
  const coOwned = new Set(shared.map(({ runId }) => runId));
  // Else the access decision asks for this role again for every run.
  const organizationId = roles?.actorOrganizationId;
  const orgRole = roles?.orgRole ?? (userId && organizationId ? await resolveOrgRoleForUser(organizationId, userId) : null);
  const standing = orgRole ? { ...roles, orgRole } : roles;

  const readable: string[] = [];
  const hidden: string[] = [];
  for (const { agentAuthPolicy, ...row } of candidates) {
    const run = await withRunAccess(
      { ...row, authPolicy: parseAuthPolicySafe(row.authPolicy), oboCeiling: parseOboCeilingChain(row.oboCeiling) },
      { agentAuthPolicy: parseAuthPolicySafe(agentAuthPolicy) },
      userId && coOwned.has(row.id) ? [{ userId }] : [],
    );
    try {
      await enforceRunAccess(run, actor, op, standing);
      readable.push(run.id);
    } catch (err) {
      if (!(err instanceof AuthzError)) throw err;
      const onThisPage = readable.length >= page.offset && readable.length < page.offset + limit;
      if (onThisPage && hidden.length < limit) hidden.push(run.id);
    }
  }

  const ids = readable.slice(page.offset, page.offset + limit);
  const rows = ids.length > 0 ? await db.select().from(agentRuns).where(inArray(agentRuns.id, ids)) : [];
  const byId = new Map(rows.map((row) => [row.id, deserializeRun(row)]));
  return { items: ids.flatMap((id) => byId.get(id) ?? []), total: readable.length, hidden };
}
