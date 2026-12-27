"use server";

import {
  requireAdminSession,
  resolveOrgRoleForSession,
} from "@/lib/auth-session";
import {
  readObjectScopeById,
  restoreObjectToVersion,
  type HistoryActor,
  type MutationResult,
} from "@/lib/object-history";
import { enforceVersionRestoreAccess, isHidden } from "@/lib/object-history/restore-access";
import { AuthzError } from "@/lib/authz/errors";
import { actorFromSession } from "@/lib/authz/build-actor-context";
import { verifySessionAuthority } from "@/lib/org-write/authority";

// Server action wrapping the existing object_version_restore
// MCP engine. Mirrors restoreChangeSetAction's authz
// pattern: requireAdminSession → org guard → PrimitiveActorContext + orgRole
// hints → per-object enforceVersionRestoreAccess → engine call.
//
// The engine (restoreObjectToVersion) owns its own freshness pre-check +
// deleted/live transition handling + RestoreNotEligibleError on ineligible
// versions, so the action does not re-implement those.
//
// This is THE single vertical slice migrated to the
// MutationResult<T> contract. It threads the restore
// change-set id through to `changeSetId` so <UndoToast> can deep-link an undo.
// MutationResult is rolled out across every other write surface.
export async function restoreObjectToVersionAction(input: {
  objectId: string;
  targetVersion: number;
}): Promise<MutationResult<{ restoreChangeSetId: string; appliedEventCount: number }>> {
  // PLATFORM-ADMIN gate (cinatra#2700, epic #2699) — the same rule as
  // `restoreChangeSetAction`: restoring a prior version is a
  // `/configuration/artifacts` capability, so it is admin-only at the action,
  // and the per-object `object.update` check below still runs on top (no
  // per-object bypass for an admin).
  const session = await requireAdminSession();
  const orgId = session.session?.activeOrganizationId ?? null;
  if (!orgId) {
    return { ok: false, error: "no active organization on session" };
  }

  // Org-scoped lookup — id-reuse / cross-tenant safe. A row the actor's org
  // can't see returns null → not-found (hidden, not denied).
  // Read as stored, without defaults: the write compares the same columns again.
  const target = readObjectScopeById(input.objectId, { orgId });
  if (!target || target.deletedAt) {
    return { ok: false, error: "object not found" };
  }

  const primitiveActor = actorFromSession(session);
  const orgRole = await resolveOrgRoleForSession(session);
  const roleHints = orgRole ? { orgRole } : undefined;

  // Per-object authz: restoring a prior version is an UPDATE on the object.
  let checkedScope: Awaited<ReturnType<typeof enforceVersionRestoreAccess>>;
  try {
    checkedScope = await enforceVersionRestoreAccess(
      { objectId: target.id, targetVersion: input.targetVersion, present: target },
      primitiveActor,
      roleHints,
    );
  } catch (e) {
    if (e instanceof AuthzError) {
      if (isHidden(e)) return { ok: false, error: "object not found" };
      return { ok: false, error: `authz denied: ${e.message}` };
    }
    throw e;
  }

  const actor: HistoryActor = {
    actorId: session.user.id,
    actorKind: "user",
    orgId,
  };

  // Org-write kernel authority (cinatra#1939 wave 3 Stage D): a fresh,
  // independent role verification — deliberately NOT reusing `roleHints`
  // above (a per-object RBAC hint, not an org-write capability grant).
  const authority = await verifySessionAuthority(session.user.id, orgId);

  try {
    const result = await restoreObjectToVersion({
      objectId: input.objectId,
      targetVersion: input.targetVersion,
      actor,
      authority,
      checkedScope,
    });
    return {
      ok: true,
      data: {
        restoreChangeSetId: result.restoreChangeSetId,
        appliedEventCount: result.appliedEventCount,
      },
      // The NEW restore change-set is what an "Undo" would target.
      changeSetId: result.restoreChangeSetId,
      objectId: input.objectId,
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
