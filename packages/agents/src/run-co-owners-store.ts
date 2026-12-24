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

import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";

import type { AgentRunRecord } from "./agent-run-record";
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
 * The co-owners of a run who may open it now, for a notification about it
 * (cinatra#6437). The run's recorded starter is left out: they are told on their
 * own, so a person who is both is told once.
 *
 * "May open it" is `enforceRunAccess` for "read", the check every run surface
 * asks, for a person who is still a member of the run's organization (the
 * membership a decision on the run asks too). A person the check refuses, or
 * whose check cannot be made, is not told; the others still are.
 */
export async function readCoOwnersWhoMayOpenRun(run: AgentRunRecord): Promise<string[]> {
  const coOwnerUserIds = await resolveRunCoOwnerUserIds(run.id);
  const candidates = coOwnerUserIds.filter((userId) => userId !== run.runBy);
  if (candidates.length === 0) return [];
  const { readAgentTemplateById } = await import("./store");
  const { enforceRunAccess, resolveEffectivePolicy } = await import("./auth-policy");
  const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
  const effectivePolicy = resolveEffectivePolicy(
    run,
    run.authPolicy ? null : await readAgentTemplateById(run.templateId),
  );
  const admitted: string[] = [];
  for (const userId of candidates) {
    try {
      const orgRole = await resolveOrgRoleForUser(run.orgId, userId);
      if (!orgRole) continue;
      await enforceRunAccess(
        { ...run, effectivePolicy, coOwnerUserIds },
        { actorType: "human", source: "worker", userId },
        "read",
        { orgRole, actorOrganizationId: run.orgId },
      );
      admitted.push(userId);
    } catch (err) {
      console.warn(
        "[run-co-owners] a co-owner is not told about the run:",
        err instanceof Error ? err.message : err,
      );
    }
  }
  return admitted;
}

/**
 * The co-owners to tell that a run parked on `pending_approval` waits for a
 * review or a confirmation card (cinatra#6437).
 *
 *   - A run parked on the review of what it PRODUCED: nobody here. That review
 *     has its own notification, which tells the co-owners when it opens
 *     (`onAutoGateOpen`); telling them here too would be two for one step.
 *   - `asksForInput`: the pause reads as a question to the person who started the
 *     run. It is read off the run's newest question, and a confirmation card
 *     raises none, so an answered question can stand in front of the card: an open
 *     confirmation decision settles it.
 */
export async function readCoOwnersToTellOfReview(
  run: AgentRunRecord,
  { asksForInput }: { asksForInput: boolean },
): Promise<string[]> {
  const { isParkedOnProducedReview } = await import("./run-produced-review-hold");
  if (isParkedOnProducedReview(run)) return [];
  if (asksForInput) {
    const { readOpenDecisionForRun } = await import("./publish-decision-store");
    if (!(await readOpenDecisionForRun(run.id))) return [];
  }
  return readCoOwnersWhoMayOpenRun(run);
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

// ---------------------------------------------------------------------------
// The co-owners a scheduled run carries (cinatra#6437).
//
// A recurring schedule starts a fresh copy of the run that defines it. The copy
// has the defining run's owner; this module gives it the defining run's
// co-owners too, so the people set there are told about each run and may decide
// it.
//
// A CO-OWNER HOLDS FULL RIGHTS ON THE RUN, so a copy is an ADD and asks what an
// add by hand asks (`run-sharing-actions.ts#addRunCoOwner` and the Permissions
// tab's `addExtensionCoOwner`), at the time the schedule fires:
//   - run sharing is on. Asked of the defining run's own effective policy AND of
//     the policy the new run will have (the template's: a copy carries no policy
//     override), because either one switched off refuses the add;
//   - the agent's own access is wider than "owner only";
//   - the person is a human account, and still a member of the run's
//     organization: a person who left is not given a right on new runs.
// With the switch off, the co-owners the defining run already has keep their
// rights on that run, as before, and none is carried to a new run.
// ---------------------------------------------------------------------------

export type CarriedCoOwner = { userId: string; grantedBy: string };

/**
 * The co-owners the next run of this schedule may carry. The defining run is read
 * here too, so its owner and its sharing switch are those of this moment, not of
 * the moment the schedule fired. Never throws: a read that fails must not stop the
 * schedule, so it is logged and nobody is carried.
 */
export async function readCoOwnersToCarry(definingRunId: string): Promise<CarriedCoOwner[]> {
  try {
    const { readAgentRunById, readAgentTemplateById } = await import("./store");
    const definingRun = await readAgentRunById(definingRunId);
    if (!definingRun) return [];
    const rows = (await readRunCoOwners(definingRun.id)).filter(
      (row) => row.userId !== definingRun.runBy,
    );
    if (rows.length === 0) return [];

    const { isExactlyOwner, resolveEffectivePolicy } = await import("./auth-policy");
    const template = await readAgentTemplateById(definingRun.templateId);
    if (
      resolveEffectivePolicy(definingRun, template).allowRunSharing !== true ||
      resolveEffectivePolicy(null, template).allowRunSharing !== true
    ) {
      return [];
    }
    // Dynamic: a static import would close an agents/extensions cycle.
    const { readExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
    const agentPolicy = await readExtensionAccessPolicy("agent_template", definingRun.templateId);
    if (!agentPolicy || isExactlyOwner(agentPolicy.runListVisibility)) return [];

    const { betterAuthDb, betterAuthUsers } = await import("@/lib/better-auth-db");
    const people = await betterAuthDb
      .select({ id: betterAuthUsers.id })
      .from(betterAuthUsers)
      .where(
        and(
          inArray(betterAuthUsers.id, rows.map((row) => row.userId)),
          or(isNull(betterAuthUsers.userType), eq(betterAuthUsers.userType, "human")),
        ),
      );
    const humans = new Set(people.map((person) => person.id));

    const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
    const carried: CarriedCoOwner[] = [];
    for (const row of rows) {
      if (!humans.has(row.userId)) continue;
      if (!(await resolveOrgRoleForUser(definingRun.orgId, row.userId))) continue;
      carried.push({ userId: row.userId, grantedBy: row.grantedBy });
    }
    return carried;
  } catch (err) {
    console.error(
      "[trigger-release] the co-owners of the schedule's run could not be read; the new run starts without them, for run",
      definingRunId,
      err,
    );
    return [];
  }
}

/**
 * Write them onto the new run, before it is released. Both places an add by hand
 * writes: the shared co-owner table first, then the run's own list. The run's
 * list is rebuilt from the shared table on every later change by hand, so a row
 * in the run's list alone would be lost at that change.
 *
 * Never throws, and one person's failed write does not stop the others.
 */
export async function carryCoOwnersToRun(
  runId: string,
  coOwners: readonly CarriedCoOwner[],
): Promise<void> {
  for (const { userId, grantedBy } of coOwners) {
    try {
      const { addExtensionCoOwner } = await import("@cinatra-ai/extensions/permissions-store");
      await addExtensionCoOwner("agent_run", runId, userId, grantedBy);
      await addRunCoOwner(runId, userId, grantedBy);
    } catch (err) {
      console.error(
        "[trigger-release] a co-owner of the schedule's run could not be carried to run",
        runId,
        err,
      );
    }
  }
}
