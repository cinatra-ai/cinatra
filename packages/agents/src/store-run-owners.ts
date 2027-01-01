import { eq, sql, type SQL } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import { db } from "./db";
import { agentRuns } from "./schema";

/** What a change of the owners of a run answers. */
export type RunOwnersChange =
  | { ok: true }
  | { ok: false; error: "not_found" | "forbidden" | "last_owner" };

const namespace = sql.identifier(getTableConfig(agentRuns).schema ?? "cinatra");
const coOwners = sql`${namespace}.extension_co_owners`;

/** The blanks that `trim` takes away in JavaScript, for a text of PostgreSQL. `btrim` alone takes spaces only. */
const BLANKS = sql.raw(String.raw`E' \t\n\x0b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'`);

/**
 * Changes who owns a run. It locks the run, with a lock that excludes itself, and waits for it without a limit. When the
 * run is gone, nothing more is done. Then one statement asks whether `by` has an account and may make the change, and
 * whether somebody owns the run after it, and makes it. `last` says that nobody would own the run; `change` takes its rows
 * from `free`, which is empty when the change is refused.
 */
async function changeRunOwners(
  runId: string,
  by: string,
  { change, last, installer }: { change: SQL; last: SQL; installer: boolean },
): Promise<RunOwnersChange> {
  const ofRun = sql`resource_kind = 'agent_run' AND resource_id = ${runId}`;
  return db.transaction(async (tx) => {
    const locked = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .where(eq(agentRuns.id, runId)).for("no key update");
    if (!locked.length) return { ok: false, error: "not_found" };

    // The role of an administrator as `readUserIsPlatformAdminStrict` reads it.
    const { rows } = await tx.execute<{ allowed: boolean; free: boolean }>(sql`
      WITH allowed AS MATERIALIZED (
        SELECT run_by FROM ${agentRuns} WHERE id = ${runId} AND EXISTS (SELECT 1 FROM public."user" WHERE id = ${by}) AND (run_by = ${by}
          OR EXISTS (SELECT 1 FROM ${coOwners} WHERE ${ofRun} AND user_id = ${by})
          ${installer ? sql`OR EXISTS (SELECT 1 FROM ${namespace}.extension_access_policy WHERE ${ofRun} AND installed_by_user_id = ${by})` : sql``}
          OR EXISTS (SELECT 1 FROM public."user" person, unnest(string_to_array(person.role, ',')) part
                     WHERE person.id = ${by} AND btrim(part, ${BLANKS}) = 'admin'))
      ), free AS MATERIALIZED (SELECT 1 FROM allowed WHERE NOT (${last})), changed AS (${change})
      SELECT EXISTS (SELECT 1 FROM allowed) AS allowed, EXISTS (SELECT 1 FROM free) AS free`);
    if (rows[0]?.allowed !== true) return { ok: false, error: "forbidden" };
    return rows[0].free ? { ok: true } : { ok: false, error: "last_owner" };
  });
}

/** Adds a co-owner. */
export async function addRunOwner(runId: string, userId: string, by: string): Promise<RunOwnersChange> {
  return changeRunOwners(runId, by, {
    change: sql`INSERT INTO ${coOwners} (resource_kind, resource_id, user_id, granted_by)
      SELECT 'agent_run', ${runId}::text, ${userId}::text, ${by}::text FROM free
      ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING`,
    last: sql`false`,
    installer: true,
  });
}

/**
 * Takes away a co-owner. Answers `last_owner` when nobody else owns the run. The starter counts only while the account
 * exists; an entry of a co-owner goes with the account.
 */
export async function removeRunOwner(runId: string, userId: string, by: string): Promise<RunOwnersChange> {
  const entry = sql`SELECT 1 FROM ${coOwners} WHERE resource_kind = 'agent_run' AND resource_id = ${runId}`;
  return changeRunOwners(runId, by, {
    change: sql`DELETE FROM ${coOwners} USING free
      WHERE resource_kind = 'agent_run' AND resource_id = ${runId} AND user_id = ${userId}`,
    last: sql`NOT EXISTS (SELECT 1 FROM public."user" WHERE id = run_by)
      AND EXISTS (${entry} AND user_id = ${userId}) AND NOT EXISTS (${entry} AND user_id <> ${userId})`,
    installer: true,
  });
}

/** Takes away the person who started the run. Answers `last_owner` when no co-owner remains. */
export async function removeRunStarter(runId: string, by: string): Promise<RunOwnersChange> {
  return changeRunOwners(runId, by, {
    change: sql`UPDATE ${agentRuns} SET run_by = NULL FROM free WHERE id = ${runId}`,
    last: sql`run_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${coOwners}
      WHERE resource_kind = 'agent_run' AND resource_id = ${runId})`,
    installer: false,
  });
}
