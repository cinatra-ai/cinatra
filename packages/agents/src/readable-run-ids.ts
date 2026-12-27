import "server-only";

import { and, desc, eq, inArray } from "drizzle-orm";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { parseOboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveOrgRoleForUser } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz";
import { deserializeRun, parseAuthPolicySafe } from "./agent-run-serde";
import { enforceRunAccess, type ActorRoleHints } from "./auth-policy";
import { db } from "./db";
import { withRunAccess } from "./run-access";
import { agentRuns, agentRunTriggers, agentTemplates, runCoOwners } from "./schema";
import { runListWhere, type AgentRunRecord, type ReadAgentRunsOptions } from "./store";
import { deserializeTrigger, type TriggerRecord } from "./trigger-store";

/** Who asks for a list of runs, and for what. */
export type RunListReader = {
  actor: PrimitiveActorContext;
  op: "list" | "read";
  roles: ActorRoleHints | undefined;
};

type RunFilter = Omit<ReadAgentRunsOptions, "limit" | "offset">;

async function decideRuns(
  filter: RunFilter,
  { actor, op, roles }: RunListReader,
  page?: { limit: number; offset: number },
) {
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

  const mayRead = async ({ agentAuthPolicy, ...row }: (typeof candidates)[number], coOwner: boolean): Promise<boolean> => {
    const run = await withRunAccess(
      { ...row, authPolicy: parseAuthPolicySafe(row.authPolicy), oboCeiling: parseOboCeilingChain(row.oboCeiling) },
      { agentAuthPolicy: parseAuthPolicySafe(agentAuthPolicy) },
      userId && coOwner ? [{ userId }] : [],
    );
    try {
      await enforceRunAccess(run, actor, op, standing);
      return true;
    } catch (err) {
      if (!(err instanceof AuthzError)) throw err;
      return false;
    }
  };

  const readable: string[] = [];
  const hidden: string[] = [];
  for (const row of candidates) {
    if (await mayRead(row, coOwned.has(row.id))) {
      readable.push(row.id);
      continue;
    }
    if (!page) continue;
    const onThisPage = readable.length >= page.offset && readable.length < page.offset + page.limit;
    if (onThisPage && hidden.length < page.limit) hidden.push(row.id);
  }

  return { readable, hidden, mayRead };
}

/** All readable ids under the same access decision as the paged list. */
export async function readReadableRunIds(filter: RunFilter, reader: RunListReader): Promise<string[]> {
  return (await decideRuns(filter, reader)).readable;
}

/**
 * One page of the runs the caller may read, newest first, and how many of them there are
 * (cinatra#6964). The page is cut after the access decision: cut before it, a page of hidden runs
 * comes back empty and ends the list, although readable runs follow.
 *
 * SQL holds no copy of the access rule. Each run is decided by `withRunAccess` and
 * `enforceRunAccess`, on two queries for all runs, whatever their number; only the runs of the page
 * are then read in full, under the same filter, and each of them is decided once more on what that one
 * statement read, so that a run closed or moved in between is not handed out. `hidden` names the refused runs passed over for this page, at most one
 * page of them, for the audit and never for the answer. `schedules` holds the schedule of each run
 * that has one, read by that same statement: read later, a schedule changed after the run was closed
 * would reach a person who may no longer read it (cinatra#7957).
 */
export async function readReadableRuns(
  filter: RunFilter,
  reader: RunListReader,
  page: { limit?: number; offset: number },
): Promise<{ items: AgentRunRecord[]; total: number; hidden: string[]; schedules: Map<string, TriggerRecord> }> {
  const limit = Math.min(page.limit ?? 50, 200);
  const { readable, hidden, mayRead } = await decideRuns(filter, reader, { limit, offset: page.offset });
  const userId = reader.actor.userId;
  const ids = readable.slice(page.offset, page.offset + limit);
  const rows = ids.length > 0
    ? await db
        .select({ run: agentRuns, agentAuthPolicy: agentTemplates.agentAuthPolicy, coOwner: runCoOwners.userId, schedule: agentRunTriggers })
        .from(agentRuns)
        .leftJoin(agentTemplates, eq(agentRuns.templateId, agentTemplates.id))
        .leftJoin(runCoOwners, and(eq(runCoOwners.runId, agentRuns.id), eq(runCoOwners.userId, userId ?? "")))
        .leftJoin(agentRunTriggers, eq(agentRunTriggers.runId, agentRuns.id))
        .where(and(runListWhere(filter), inArray(agentRuns.id, ids)))
    : [];
  const byId = new Map<string, AgentRunRecord>();
  const schedules = new Map<string, TriggerRecord>();
  for (const { run, agentAuthPolicy, coOwner, schedule } of rows) {
    if (await mayRead({ ...run, agentAuthPolicy }, coOwner !== null)) {
      byId.set(run.id, deserializeRun(run));
      if (schedule) schedules.set(run.id, deserializeTrigger(schedule));
    } else if (hidden.length < limit) hidden.push(run.id);
  }
  // A run closed or deleted since the first reading is not counted either.
  return { items: ids.flatMap((id) => byId.get(id) ?? []), total: readable.length - (ids.length - byId.size), hidden, schedules };
}
