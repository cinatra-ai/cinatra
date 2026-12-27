// Authorization is the caller's responsibility.
// Write the shared tables first, then the run, in the same order as deletions.
// We take no explicit lock. Each co-owner change touches only that person's
// rows. If the first statement changes nothing, a concurrent edit can commit
// before the second. Check the shared row again in the second statement.
import { eq, sql } from "drizzle-orm";
import type { AgentAuthPolicy } from "./auth-policy";
import { db } from "./db";
import { agentRuns } from "./schema";

export async function writeAgentRunAccessPolicy(
  id: string,
  policy: AgentAuthPolicy,
  schema: string,
): Promise<void> {
  const serialized = JSON.stringify(policy);
  await db.transaction(async (tx) => {
    // Leave the installer unchanged on conflict.
    const saved = await tx.execute(sql`
      INSERT INTO ${sql.identifier(schema)}.extension_access_policy
        (resource_kind, resource_id, policy, updated_at)
      VALUES ('agent_run', ${id}, ${serialized}::jsonb, now())
      ON CONFLICT (resource_kind, resource_id) DO UPDATE SET
        policy = EXCLUDED.policy, updated_at = now()`);
    if (saved.rowCount !== 1) throw new Error(`Could not save access for ${id}`);

    const written = await tx.update(agentRuns)
      .set({ authPolicy: serialized })
      .where(eq(agentRuns.id, id))
      .returning({ id: agentRuns.id });
    if (!written.length) throw new Error(`Could not update agent run ${id}`);
  });
}

export async function addAgentRunCoOwner(
  id: string,
  userId: string,
  grantedBy: string,
  schema: string,
): Promise<void> {
  const namespace = sql.identifier(schema);
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO ${namespace}.extension_co_owners (resource_kind, resource_id, user_id, granted_by)
      VALUES ('agent_run', ${id}, ${userId}, ${grantedBy})
      ON CONFLICT DO NOTHING`);
    await tx.execute(sql`
      INSERT INTO ${namespace}.run_co_owners (run_id, user_id, granted_by)
      SELECT resource_id, user_id, granted_by FROM ${namespace}.extension_co_owners
      WHERE resource_kind = 'agent_run' AND resource_id = ${id} AND user_id = ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM ${namespace}.run_co_owners WHERE run_id = ${id} AND user_id = ${userId}
        )
      ON CONFLICT DO NOTHING`);
  });
}

export async function removeAgentRunCoOwner(
  id: string,
  userId: string,
  schema: string,
): Promise<void> {
  const namespace = sql.identifier(schema);
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM ${namespace}.extension_co_owners
      WHERE resource_kind = 'agent_run' AND resource_id = ${id} AND user_id = ${userId}`);
    await tx.execute(sql`
      DELETE FROM ${namespace}.run_co_owners
      WHERE run_id = ${id} AND user_id = ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM ${namespace}.extension_co_owners
          WHERE resource_kind = 'agent_run' AND resource_id = ${id} AND user_id = ${userId}
        )`);
  });
}
