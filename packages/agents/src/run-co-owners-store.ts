import "server-only";

// Extracted from store.ts to keep it within its size limit (cinatra#2569).
// The store re-exports these helpers. Run grants live in extension_co_owners.

import { and, asc, eq, exists } from "drizzle-orm";

import { db } from "./db";
import { agentRuns, extensionCoOwners } from "./schema";

export type RunCoOwnerRecord = {
  runId: string;
  userId: string;
  grantedBy: string;
  grantedAt: Date;
};

export async function readRunCoOwners(runId: string): Promise<RunCoOwnerRecord[]> {
  const rows = await db
    .select({
      runId: extensionCoOwners.resourceId,
      userId: extensionCoOwners.userId,
      grantedBy: extensionCoOwners.grantedBy,
      grantedAt: extensionCoOwners.grantedAt,
    })
    .from(extensionCoOwners)
    .where(and(eq(extensionCoOwners.resourceKind, "agent_run"), eq(extensionCoOwners.resourceId, runId)))
    .orderBy(asc(extensionCoOwners.grantedAt));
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
 * Clear the original run owner. Used when the owner removes themselves from
 * the ownership list. Answers false, and changes nothing, when no co-owner
 * remains or the run is gone. The run is locked first, as in the removal of a co-owner: of two
 * removals at once, the second sees what the first did.
 */
export async function clearRunRunBy(runId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId)).for("no key update");
    const coOwners = tx
      .select({ userId: extensionCoOwners.userId })
      .from(extensionCoOwners)
      .where(and(eq(extensionCoOwners.resourceKind, "agent_run"), eq(extensionCoOwners.resourceId, runId)));
    const cleared = await tx
      .update(agentRuns)
      .set({ runBy: null })
      .where(and(eq(agentRuns.id, runId), exists(coOwners)))
      .returning({ id: agentRuns.id });
    return cleared.length > 0;
  });
}
