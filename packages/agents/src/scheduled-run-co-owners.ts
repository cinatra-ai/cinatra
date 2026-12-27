import "server-only";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { db } from "./db";
import { runCoOwners } from "./schema";

/** Carry grants held in both lists by current members of the run's organization. */
export async function carryCoOwnersToScheduledRun({
  scheduleRunId,
  runId,
  orgId,
}: {
  scheduleRunId: string;
  runId: string;
  orgId: string;
}): Promise<void> {
  try {
    const namespace = sql.identifier(getTableConfig(runCoOwners).schema ?? "cinatra");
    await db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ userId: string; grantedBy: string }>(sql`
        SELECT own.user_id AS "userId", shared.granted_by AS "grantedBy"
        FROM ${runCoOwners} own
        JOIN ${namespace}.extension_co_owners shared
          ON shared.resource_kind = 'agent_run'
          AND shared.resource_id = own.run_id AND shared.user_id = own.user_id
        WHERE own.run_id = ${scheduleRunId}
        FOR KEY SHARE OF own, shared`);
      if (!rows.length) return;

      const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
      for (const { userId, grantedBy } of rows) {
        if (!(await resolveOrgRoleForUser(orgId, userId))) continue;
        await tx.insert(runCoOwners).values({ runId, userId, grantedBy }).onConflictDoNothing();
        await tx.execute(sql`
          INSERT INTO ${namespace}.extension_co_owners (resource_kind, resource_id, user_id, granted_by)
          VALUES ('agent_run', ${runId}, ${userId}, ${grantedBy})
          ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`);
      }
    });
  } catch {
    console.warn(`[trigger-release] Could not carry co-owners from run ${scheduleRunId} to run ${runId}`);
  }
}
