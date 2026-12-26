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
// one available: a few functions over one table, no org-write registry entry, no
// coupling to the rest of the module.
//
// The co-owner rows are written by @cinatra-ai/extensions/permissions-store,
// together with the shared co-owner table and behind one lock per run.
// ---------------------------------------------------------------------------

import { and, asc, eq, exists, sql } from "drizzle-orm";

import { db } from "./db";
import { agentRuns, runCoOwners } from "./schema";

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

/**
 * Take the original owner off a run, behind the lock its co-owner changes take:
 * only while `by` is still the owner or a co-owner, and only while a co-owner is
 * left. Without the lock an owner and a co-owner who remove each other at the
 * same moment would both succeed. `by` is undefined for a platform admin.
 */
export async function clearRunOwner(
  runId: string,
  by: string | undefined,
): Promise<"cleared" | "last_owner" | "forbidden" | "not_found"> {
  const { changeAccess } = await import("@cinatra-ai/extensions/permissions-store");
  const coOwner = (userId?: string) =>
    exists(
      db
        .select({ userId: runCoOwners.userId })
        .from(runCoOwners)
        .where(and(eq(runCoOwners.runId, runId), userId ? eq(runCoOwners.userId, userId) : undefined)),
    );
  const allowed = by ? sql`(${agentRuns.runBy} IS NOT DISTINCT FROM ${by} OR ${coOwner(by)})` : sql`true`;
  const run = eq(agentRuns.id, runId);
  const statements = [
    db
      .select({ allowed: sql`${allowed}`.as("allowed"), left: sql`${coOwner()}`.as("co_owner_left") })
      .from(agentRuns)
      .where(run)
      .toSQL(),
    db.update(agentRuns)
      .set({ runBy: null })
      .where(and(run, allowed, coOwner()))
      .returning({ id: agentRuns.id })
      .toSQL(),
  ];
  const [[found] = [], updated = []] = changeAccess(
    "agent_run",
    runId,
    statements.map((statement) => ({ text: statement.sql, values: statement.params })),
  );
  if (!found) return "not_found";
  if (!found.allowed) return "forbidden";
  if (!found.co_owner_left) return "last_owner";
  return updated.length ? "cleared" : "not_found";
}
