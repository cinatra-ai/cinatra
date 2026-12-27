"use server";

import { and, eq, ilike, isNull, notInArray, or } from "drizzle-orm";

import { isPlatformAdmin, requireAuthSession } from "@/lib/auth-session";
import {
  betterAuthDb,
  betterAuthUsers,
} from "@/lib/better-auth-db";

import {
  clearRunOwner,
  readAgentRunById,
  readRunCoOwners,
} from "./store";

// ---------------------------------------------------------------------------
// Run Sharing server actions.
//
// Authorization sequence mirrors the permissions actions:
// session -> run-exists -> owner-or-admin (with orphan-runBy=null branch).
//
// Co-owners are added and removed by the generic permissions actions
// (@cinatra-ai/extensions/permissions-actions, kind "agent_run").
// ---------------------------------------------------------------------------

export type SharingCandidate = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

// Caller is the original run owner OR a co-owner OR a platform admin.
async function isOwnerOrCoOwnerOrAdmin(
  runBy: string | null,
  callerUserId: string,
  isAdmin: boolean,
  runId: string,
): Promise<boolean> {
  if (isAdmin) return true;
  if (runBy === callerUserId) return true;
  const coOwners = await readRunCoOwners(runId);
  return coOwners.some((c) => c.userId === callerUserId);
}

/**
 * Workspace-wide user search for the Add Co-owner Combobox.
 * Searches all Better Auth users, excludes the run owner and existing
 * co-owners, and returns max 20 results.
 *
 * Gates:
 *   - Owner-or-admin check (lines below) — callers without a relation to the
 *     run cannot enumerate workspace users via this action.
 *   - Run-existence check.
 * Scope:
 *   - Requires an active organization context but does not filter by org
 *     membership.
 *   - Empty query returns the first 20 users ordered by name.
 */
const DEFAULT_SHARING_PAGE_SIZE = 20;
const MAX_SHARING_PAGE_SIZE = 50;

export async function searchOrgMembersForSharing(
  runId: string,
  query: string,
  page?: { offset?: number; limit?: number },
): Promise<
  | { ok: true; results: SharingCandidate[]; hasMore: boolean }
  | { ok: false; error: string }
> {
  const requestedLimit = Math.min(
    Math.max(1, Math.floor(page?.limit ?? DEFAULT_SHARING_PAGE_SIZE)),
    MAX_SHARING_PAGE_SIZE,
  );
  const offset = Math.max(0, Math.floor(page?.offset ?? 0));
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };

  // Fail closed when no active organization is selected. Without this guard
  // the action leaked workspace-wide user enumeration to sessions in an
  // indeterminate org context.
  const activeOrganizationId = session?.session?.activeOrganizationId ?? null;
  if (!activeOrganizationId) return { ok: false, error: "no_active_org" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: "not_found" };

  const isAdmin = isPlatformAdmin(session);
  if (!(await isOwnerOrCoOwnerOrAdmin(run.runBy, userId, isAdmin, runId))) {
    return { ok: false, error: "forbidden" };
  }

  // Exclude the run owner + the calling user + existing co-owners.
  // The calling user is not a meaningful co-owner candidate: adding self has
  // no authorization effect for owners and creates audit-noise rows for admins
  // where granted_by === user_id. On orphan runs (run.runBy === null), the
  // typeahead would otherwise show the admin themselves as a candidate.
  const existing = await readRunCoOwners(runId);
  const excludeIds = [run.runBy, userId, ...existing.map((c) => c.userId)].filter(
    (id): id is string => Boolean(id),
  );

  const trimmed = query.trim();
  // Escape the LIKE/ILIKE escape character (backslash) FIRST, then the `%`/`_`
  // wildcards, all via the single character class `[\\%_]`. Postgres ILIKE uses
  // backslash as the default ESCAPE char; without escaping a user-supplied `\`
  // the pattern semantics drift (e.g. `\%` would stop being a literal match).
  const like = trimmed.length > 0
    ? `%${trimmed.replace(/[\\%_]/g, "\\$&")}%`
    : null;

  const rows = await betterAuthDb
    .select({
      id: betterAuthUsers.id,
      name: betterAuthUsers.name,
      email: betterAuthUsers.email,
      image: betterAuthUsers.image,
    })
    .from(betterAuthUsers)
    .where(
      and(
        excludeIds.length > 0
          ? notInArray(betterAuthUsers.id, excludeIds)
          : undefined,
        // Filter out assistant / bot accounts from the ownership typeahead.
        // `userType` is set to "assistant" for service accounts (chatgpt,
        // etc., registered via scripts/register-*-assistant.mts). Humans
        // either have `userType = "human"` or NULL; both should remain
        // visible.
        or(
          isNull(betterAuthUsers.userType),
          eq(betterAuthUsers.userType, "human"),
        ),
        like !== null
          ? or(
              ilike(betterAuthUsers.name, like),
              ilike(betterAuthUsers.email, like),
            )
          : undefined,
      ),
    )
    .orderBy(betterAuthUsers.name)
    // Over-fetch by one row to detect "has more" without a separate count
    // query. The extra row is sliced off before returning.
    .limit(requestedLimit + 1)
    .offset(offset);

  const hasMore = rows.length > requestedLimit;
  const trimmedRows = hasMore ? rows.slice(0, requestedLimit) : rows;

  return {
    ok: true,
    results: trimmedRows.map((r) => ({
      id: r.id,
      name: r.name ?? r.email ?? "Unknown",
      email: r.email ?? "",
      image: r.image,
    })),
    hasMore,
  };
}

/**
 * Remove the original run owner (clears agent_runs.run_by). Allowed only when
 * at least one co-owner remains, so the run never becomes ownerless via the UI.
 *
 * Both conditions are looked at again where the owner is taken off, behind the
 * lock the co-owner changes take: the co-owner who asks, or the only one left,
 * can be removed after the checks here.
 */
export async function removeRunOwner(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: "not_found" };

  const isAdmin = isPlatformAdmin(session);
  if (!(await isOwnerOrCoOwnerOrAdmin(run.runBy, userId, isAdmin, runId))) {
    return { ok: false, error: "forbidden" };
  }

  if (run.runBy === null) {
    // Already cleared
    return { ok: true };
  }

  const coOwners = await readRunCoOwners(runId);
  if (coOwners.length < 1) {
    return { ok: false, error: "last_owner" };
  }

  try {
    const answer = await clearRunOwner(runId, isAdmin ? undefined : userId);
    return answer === "cleared" ? { ok: true } : { ok: false, error: answer };
  } catch (err) {
    console.error(
      "[agents/run-sharing-actions] the owner of run %s was not removed:",
      runId,
      err instanceof Error ? err.message : err,
    );
    return { ok: false, error: "access_not_saved" };
  }
}
