import "server-only";

// ---------------------------------------------------------------------------
// The run_co_owners DAO — a self-contained vertical slice lifted out of
// `store.ts` (cinatra#2569).
//
// Nothing about it is new: the functions are moved verbatim and `./store`
// re-exports them, so every existing caller is byte-unchanged. It moved because
// store.ts is a baselined file-size-ratchet bottleneck sitting exactly at its
// ceiling, and the ratchet's remedy for a file at its ceiling is precisely this
// — extract a vertical slice, then lower the ceiling. This DAO is the cleanest
// one available: five functions over one table, no org-write registry entry, no
// coupling to the rest of the module.
// ---------------------------------------------------------------------------

import { and, asc, eq, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import { parseStoredAccessPolicy, templateAdmitsRunCoOwners } from "./auth-policy-types";
import { db } from "./db";
import { holdsMembershipRoleSql } from "./membership-role-sql";
import { agentRuns, agentTemplates, runCoOwners } from "./schema";

export type RunCoOwnerRecord = {
  runId: string;
  userId: string;
  grantedBy: string;
  grantedAt: Date;
};

export async function readRunCoOwners(runId: string): Promise<RunCoOwnerRecord[]> {
  const rows = await db
    .select()
    .from(runCoOwners)
    .where(eq(runCoOwners.runId, runId))
    .orderBy(asc(runCoOwners.grantedAt));
  return rows;
}

/**
 * single resolver for the run.coOwnerUserIds branch
 * required by enforceRunAccess. Centralises the readRunCoOwners → userId
 * extraction + dedup used before calling the policy
 * kernel from MCP handlers.
 *
 * Returns dedup list preserving first-seen order. Empty list when no
 * co-owners exist (caller MUST still pass coOwnerUserIds: [] explicitly
 * — undefined is the "skip the branch" sentinel in auth-policy.ts).
 */
export async function resolveRunCoOwnerUserIds(runId: string): Promise<string[]> {
  const rows = await readRunCoOwners(runId);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows) {
    if (!seen.has(r.userId)) {
      seen.add(r.userId);
      out.push(r.userId);
    }
  }
  return out;
}

export async function addRunCoOwner(
  runId: string,
  userId: string,
  grantedBy: string,
): Promise<void> {
  await db
    .insert(runCoOwners)
    .values({ runId, userId, grantedBy })
    .onConflictDoNothing();
}

export async function removeRunCoOwner(
  runId: string,
  userId: string,
): Promise<void> {
  await db
    .delete(runCoOwners)
    .where(and(eq(runCoOwners.runId, runId), eq(runCoOwners.userId, userId)));
}

/**
 * Clear the original run owner. Used when the owner removes themselves from
 * the ownership list (only allowed if at least one co-owner remains, enforced
 * by the server action).
 */
export async function clearRunRunBy(runId: string): Promise<void> {
  await db
    .update(agentRuns)
    .set({ runBy: null })
    .where(eq(agentRuns.id, runId));
}

/**
 * Carry grants held in both lists by current members of the run's organization. Each list
 * keeps its own grantor.
 *
 * WHAT THE RUN'S PAGE ASKS before it adds a co-owner is asked here: the person is human and
 * the policy row of the new run's agent, read as the page reads it,
 * admits co-owners (templateAdmitsRunCoOwners). The agent itself must still exist: a policy row
 * can outlive it. Both rows are held until the run and its copy commit, the agent first, as its writer
 * takes them. With no row there is nothing to hold, and nobody is carried.
 *
 * ONE STATEMENT reads both lists as they stood when it began, decides who is a person and
 * writes both copies: a change of the lists is in it whole or not at all. It holds
 * the membership rows until it commits and passes over one whose removal is under way, as the
 * notice does (./run-wait-notifier). No lock outlives that transaction. It locks no row of the
 * schedule's lists: a removal there never waits.
 */
export async function carryCoOwnersToScheduledRun(
  {
    scheduleRunId,
    runId,
    orgId,
  }: {
    scheduleRunId: string;
    runId: string;
    orgId: string;
  },
  // The transaction that creates the run: the copy is then a savepoint of it, so a copy
  // that fails still leaves the run.
  on: Pick<typeof db, "transaction"> = db,
): Promise<void> {
  try {
    const namespace = sql.identifier(getTableConfig(runCoOwners).schema ?? "cinatra");
    const shared = sql`${namespace}.extension_co_owners`;
    await on.transaction(async (tx) => {
      const agent = await tx.execute<{ id: string }>(sql`
        SELECT agent.id FROM ${agentRuns} new_run
        JOIN ${agentTemplates} agent ON agent.id = new_run.template_id
        WHERE new_run.id = ${runId}
        FOR KEY SHARE OF agent`);
      if (!agent.rows[0]) return;
      const parent = await tx.execute<{ policy: unknown }>(sql`
        SELECT policy FROM ${namespace}.extension_access_policy
        WHERE resource_kind = 'agent_template' AND resource_id = ${agent.rows[0].id}
        FOR SHARE`);
      if (!templateAdmitsRunCoOwners(parseStoredAccessPolicy(parent.rows[0]?.policy))) return;
      await tx.execute(sql`
        WITH carried AS MATERIALIZED (
          SELECT own.user_id, own.granted_by AS own_by, shared.granted_by AS shared_by
          FROM ${runCoOwners} own
          -- A person only, as on the run's page: an assistant or bot account is none.
          JOIN public."user" person ON person.id = own.user_id
            AND (person."userType" IS NULL OR person."userType" = 'human')
          JOIN ${shared} shared
            ON shared.resource_kind = 'agent_run'
            AND shared.resource_id = own.run_id AND shared.user_id = own.user_id
          JOIN public."member" org_member
            ON org_member."organizationId" = ${orgId} AND org_member."userId" = own.user_id
            AND ${sql.raw(holdsMembershipRoleSql("org_member.role"))}
          WHERE own.run_id = ${scheduleRunId}
          FOR KEY SHARE OF org_member SKIP LOCKED
        ), own_copy AS (
          INSERT INTO ${runCoOwners} (run_id, user_id, granted_by)
          SELECT ${runId}, user_id, own_by FROM carried
          ON CONFLICT DO NOTHING
        )
        INSERT INTO ${shared} (resource_kind, resource_id, user_id, granted_by)
        SELECT 'agent_run', ${runId}, user_id, shared_by FROM carried
        ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`);
    });
  } catch {
    console.warn(`[trigger-release] Could not carry co-owners from run ${scheduleRunId} to run ${runId}`);
  }
}
