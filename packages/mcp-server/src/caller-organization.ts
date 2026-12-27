import type { ActorIdentityPool } from "./actor-identity";

export type CallerSession = {
  user?: { id?: string | null };
  session?: { activeOrganizationId?: string | null } | null;
};

/** A session can outlive membership, so verify its organization before trusting it. */
export async function organizationOfCall(input: {
  orgId?: string | null;
  userId?: string | null;
  readSession?: () => Promise<CallerSession | null>;
  pool: ActorIdentityPool | (() => Promise<ActorIdentityPool>);
}): Promise<string | undefined> {
  const { orgId, userId, readSession } = input;
  if (typeof orgId === "string" && orgId) return orgId;
  if (!userId || !readSession) return undefined;
  try {
    const session = await readSession();
    if (session?.user?.id !== userId) return undefined;
    const active = session.session?.activeOrganizationId;
    if (typeof active !== "string" || !active) return undefined;
    const pool = typeof input.pool === "function" ? await input.pool() : input.pool;
    return await orgMembershipExists({ orgId: active, userId, pool }) ? active : undefined;
  } catch {
    return undefined;
  }
}

export async function orgMembershipExists(input: {
  orgId: string;
  userId: string;
  pool: ActorIdentityPool;
}): Promise<boolean> {
  const { orgId, userId, pool } = input;
  try {
    const result = await pool.query<{ one: number }>(
      'SELECT 1 AS one FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2 LIMIT 1',
      [orgId, userId],
    );
    return result.rows.length > 0;
  } catch (error) {
    console.warn("[actor-identity] org-membership existence check failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
