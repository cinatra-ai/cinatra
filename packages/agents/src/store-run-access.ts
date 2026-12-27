// Authorization is the caller's responsibility.
// Write the shared policy first, then the run, in the same order as deletions.
// The policy write takes no explicit lock.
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
