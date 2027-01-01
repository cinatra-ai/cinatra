import { eq, sql } from "drizzle-orm";
import type { AgentInstallPlace } from "./auth-policy-types";
import { db } from "./db";
import { agentTemplates } from "./schema";
import type { AgentAuthPolicy } from "./auth-policy";

// Serialize edits and installs on the template, even before its first policy
// row exists. The permissions page and run enforcement must see one commit.
export async function writeAgentTemplateAccessPolicy(
  id: string,
  policy: AgentAuthPolicy,
  schema: string,
  installedByUserId?: string | null,
  coOwners: Array<{ userId: string; grantedBy: string }> = [],
  /** An install writes the place it is made for together with its access (cinatra#7661). */
  installedFor?: AgentInstallPlace,
): Promise<void> {
  const namespace = sql.identifier(schema);
  const serialized = JSON.stringify(policy);
  await db.transaction(async (tx) => {
    const locked = await tx.select({ id: agentTemplates.id }).from(agentTemplates)
      .where(eq(agentTemplates.id, id)).for("update");
    if (!locked.length) throw new Error(`Agent template ${id} is missing`);

    const saved = await tx.execute(sql`
      INSERT INTO ${namespace}.extension_access_policy AS current_policy
        (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
      VALUES ('agent_template', ${id}, ${serialized}::jsonb, ${installedByUserId ?? null}, now())
      ON CONFLICT (resource_kind, resource_id) DO UPDATE SET
        policy = EXCLUDED.policy,
        installed_by_user_id = COALESCE(EXCLUDED.installed_by_user_id, current_policy.installed_by_user_id),
        updated_at = now()`);
    if (saved.rowCount !== 1) throw new Error(`Could not save access for ${id}`);

    const written = await tx.update(agentTemplates)
      .set({ agentAuthPolicy: serialized, ...(installedFor ? { installedFor } : {}), updatedAt: new Date() })
      .where(eq(agentTemplates.id, id))
      .returning({ id: agentTemplates.id });
    if (!written.length) throw new Error(`Could not update agent template ${id}`);

    for (const { userId, grantedBy } of coOwners) {
      if (!userId) continue;
      await tx.execute(sql`
        INSERT INTO ${namespace}.extension_co_owners (resource_kind, resource_id, user_id, granted_by)
        VALUES ('agent_template', ${id}, ${userId}, ${grantedBy})
        ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`);
    }
  });
}
