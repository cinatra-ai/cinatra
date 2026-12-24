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

import type { AgentRunRecord } from "./agent-run-record";
import { parseAuthPolicySafe } from "./agent-run-serde";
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
 * `asksForInput`: the pause reads as a question to the person who started the run,
 * which stays with that person. It is read off the run's newest question, and a
 * confirmation card raises none, so an answered question can stand in front of the
 * card: an open confirmation decision settles it.
 */
export async function readCoOwnersToTellOfReview(
  run: AgentRunRecord,
  { asksForInput }: { asksForInput: boolean },
): Promise<string[]> {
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
//   - run sharing is on: for the defining run, and for the agent, whose policy the
//     new run will have (a copy carries no policy override);
//   - the agent's own access is wider than "owner only";
//   - the person is a human account, and still a member of the run's
//     organization: a person who left is not given a right on new runs.
// With the switch off, the co-owners the defining run already has keep their
// rights on that run, as before, and none is carried to a new run.
//
// TWO PLACES HOLD EACH OF THESE FACTS: the shared extension tables, which a change
// by hand writes, and the run's and the agent's own copies, which follow it on a
// best effort. A removal or a switch-off can therefore stand in one alone. A
// co-owner is carried only where BOTH places still say so.
// ---------------------------------------------------------------------------

/** What the policies said when they were read, as stored. The grant asks for the same
 *  text again, so the policies need no second reading in SQL. */
type SharingBasis = {
  run_policy: string | null;
  run_access: string | null;
  agent_policy: string | null;
  agent_access: string;
};

const appTable = (name: string) =>
  sql`${sql.identifier(process.env.SUPABASE_SCHEMA?.trim() || "cinatra")}.${sql.identifier(name)}`;

/** The policies as stored, when every one of them admits an added co-owner. */
async function readSharingBasis(definingRunId: string): Promise<SharingBasis | null> {
  const { rows } = await db.execute<SharingBasis>(sql`
    SELECT r.auth_policy AS run_policy, ra.policy #>> '{}' AS run_access,
           t.agent_auth_policy AS agent_policy, ta.policy #>> '{}' AS agent_access
      FROM ${appTable("agent_runs")} r
      JOIN ${appTable("agent_templates")} t ON t.id = r.template_id
      JOIN ${appTable("extension_access_policy")} ta
        ON ta.resource_kind = 'agent_template' AND ta.resource_id = t.id
      LEFT JOIN ${appTable("extension_access_policy")} ra
        ON ra.resource_kind = 'agent_run' AND ra.resource_id = r.id
     WHERE r.id = ${definingRunId}`);
  const basis = rows[0];
  if (!basis) return null;

  const { isExactlyOwner, resolveEffectivePolicy } = await import("./auth-policy");
  const run = { authPolicy: parseAuthPolicySafe(basis.run_policy) };
  const agent = { agentAuthPolicy: parseAuthPolicySafe(basis.agent_policy) };
  const agentAccess = parseAuthPolicySafe(basis.agent_access);
  const sharingIsOn =
    resolveEffectivePolicy(run, agent).allowRunSharing === true &&
    resolveEffectivePolicy(null, agent).allowRunSharing === true &&
    agentAccess?.allowRunSharing === true &&
    (basis.run_access === null || parseAuthPolicySafe(basis.run_access)?.allowRunSharing === true);
  return sharingIsOn && !isExactlyOwner(agentAccess.runListVisibility) ? basis : null;
}

/**
 * Give one co-owner of the defining run the same right on the new run, if they still
 * hold it AT THE WRITE.
 *
 * ONE STATEMENT decides and writes. It locks every row it decides on (`FOR SHARE`),
 * so it takes turns with a removal, a switch-off or a departure: one under way is
 * waited for and the conditions are asked again of the new rows; a later one waits
 * until this grant is committed. It is not a transaction of several statements,
 * because a write of this process over the synchronous bridge would then wait for a
 * lock that only this process can release.
 *
 * THE ORDER OF THE LOCKS is the order they are named in. The person comes first: a
 * deletion of the account holds that row and then takes the rows that hang on it, and
 * the write below needs it too. Two grants never wait for each other, since they share
 * every lock.
 *
 * The run's first own policy is a new row, which no lock can hold. Its save writes the
 * run's row afterwards and so waits for this grant: it is not done before the grant is.
 *
 * A policy that changed since it was read, in any way, carries nobody: this run
 * starts without the person, and the next one asks again.
 *
 * Both places an add by hand writes get the row. The run's own list is rebuilt from
 * the shared table on every later change by hand, so a row in the run's list alone
 * would be lost at that change.
 */
async function carryCoOwner(
  definingRunId: string,
  newRunId: string,
  userId: string,
  basis: SharingBasis,
): Promise<void> {
  const runAccessJoin =
    basis.run_access === null
      ? sql``
      : sql`JOIN ${appTable("extension_access_policy")} ra
              ON ra.resource_kind = 'agent_run' AND ra.resource_id = r.id
             AND ra.policy #>> '{}' = ${basis.run_access}`;
  const noRunAccess =
    basis.run_access === null
      ? sql`AND NOT EXISTS (SELECT 1 FROM ${appTable("extension_access_policy")} x
                             WHERE x.resource_kind = 'agent_run' AND x.resource_id = r.id)`
      : sql``;
  const lockRunAccess = basis.run_access === null ? sql`` : sql`, ra`;
  await db.execute(sql`
    WITH still_co_owner AS (
      SELECT shared.user_id, shared.granted_by
        FROM ${appTable("extension_co_owners")} shared
        JOIN ${appTable("run_co_owners")} own
          ON own.run_id = shared.resource_id AND own.user_id = shared.user_id
        JOIN ${appTable("agent_runs")} r ON r.id = shared.resource_id
        JOIN ${appTable("agent_templates")} t ON t.id = r.template_id
        JOIN ${appTable("extension_access_policy")} ta
          ON ta.resource_kind = 'agent_template' AND ta.resource_id = t.id
        ${runAccessJoin}
        JOIN public."user" u ON u.id = shared.user_id
        JOIN public."member" m ON m."userId" = u.id AND m."organizationId" = r.org_id
       WHERE shared.resource_kind = 'agent_run'
         AND shared.resource_id = ${definingRunId}
         AND shared.user_id = ${userId}
         AND r.run_by IS DISTINCT FROM shared.user_id
         AND coalesce(u."userType", 'human') = 'human'
         AND m.role IN ('owner', 'admin', 'member')
         AND r.auth_policy IS NOT DISTINCT FROM ${basis.run_policy}
         AND t.agent_auth_policy IS NOT DISTINCT FROM ${basis.agent_policy}
         AND ta.policy #>> '{}' = ${basis.agent_access}
         ${noRunAccess}
         FOR KEY SHARE OF u
         FOR SHARE OF m, shared, own, r, t, ta${lockRunAccess}
    ), on_the_shared_table AS (
      INSERT INTO ${appTable("extension_co_owners")} (resource_kind, resource_id, user_id, granted_by)
      SELECT 'agent_run', ${newRunId}, user_id, granted_by FROM still_co_owner
      ON CONFLICT DO NOTHING
    )
    INSERT INTO ${appTable("run_co_owners")} (run_id, user_id, granted_by)
    SELECT ${newRunId}, user_id, granted_by FROM still_co_owner
    ON CONFLICT DO NOTHING`);
}

/**
 * Carry the co-owners of the run that defines a schedule to the run it starts,
 * before that run is released. Never throws: a failure must not stop the schedule,
 * so it is logged, and one person's failed write does not stop the others.
 */
export async function carryCoOwnersToRun(definingRunId: string, newRunId: string): Promise<void> {
  try {
    const coOwners = await readRunCoOwners(definingRunId);
    if (coOwners.length === 0) return;
    const basis = await readSharingBasis(definingRunId);
    if (!basis) return;
    for (const { userId } of coOwners) {
      try {
        await carryCoOwner(definingRunId, newRunId, userId, basis);
      } catch (err) {
        console.error(
          "[trigger-release] a co-owner of the schedule's run could not be carried to run",
          newRunId,
          err,
        );
      }
    }
  } catch (err) {
    console.error(
      "[trigger-release] the co-owners of the schedule's run could not be read; the new run starts without them, for run",
      definingRunId,
      err,
    );
  }
}
