import {
  enforceResourceAccess,
  isPrivatePersonalObject,
  kernelActorForRead,
  type ResourceForAccessCheck,
} from "@/lib/authz/enforce-resource-access";
import { AuthzError } from "@/lib/authz/errors";
import type { Permission } from "@/lib/authz/permissions";
import { normalizeOwnerLevel } from "@/lib/authz/resource-ref";
import { actorMaySeeRow, normalizeOwnershipVocabulary } from "@/lib/derived-store-ownership";
import {
  listEventsForObject,
  readObjectScopeById,
  type CanonicalSnapshot,
  type ObjectChangeEvent,
} from "@/lib/object-history";
import { assertProjectWritable } from "@/lib/project-writable";

type Actor = Parameters<typeof enforceResourceAccess>[1];
type RoleHints = Parameters<typeof enforceResourceAccess>[3];
type Scope = Pick<ObjectChangeEvent, "orgId" | "ownerLevel" | "ownerId" | "visibility" | "projectId">;

function objectResource(objectId: string, scope: Scope): ResourceForAccessCheck {
  return {
    resourceType: "object",
    resourceId: objectId,
    organizationId: scope.orgId,
    ownerLevel: normalizeOwnerLevel(scope.ownerLevel ?? "organization"),
    ownerId: scope.ownerId ?? "",
    visibility: scope.visibility as ResourceForAccessCheck["visibility"],
    projectId: scope.projectId,
  };
}

function isPlatformAdmin(actor: NonNullable<Actor>, roleHints: RoleHints): boolean {
  return (roleHints?.platformRole ?? kernelActorForRead(actor, null).platformRole) === "platform_admin";
}

export function isHidden(error: unknown): boolean {
  return error instanceof AuthzError && error.statusCode === 404;
}

/**
 * Who may read the history of an object: whoever may read the object itself
 * (the row rule of `objects_get`), and an administrator of the installation
 * unless the object is private to a person. Everybody else gets "hidden".
 */
export async function enforceHistoryReadAccess(
  objectId: string,
  scope: Scope,
  actor: Actor,
  roleHints?: RoleHints,
): Promise<void> {
  const resource = objectResource(objectId, scope);
  await enforceResourceAccess(resource, actor, "object.read", roleHints);
  if (!actor || (isPlatformAdmin(actor, roleHints) && !isPrivatePersonalObject(resource))) return;
  if (!actorMaySeeRow(kernelActorForRead(actor, scope.orgId), scope)) {
    throw new AuthzError({ statusCode: 404, reason: "hidden", message: "Not found." });
  }
}

/** One recorded change: readable when the object is, as it is now and as it was recorded. */
export async function canReadEvent(
  event: ObjectChangeEvent,
  actor: Actor,
  roleHints?: RoleHints,
): Promise<boolean> {
  try {
    const current = readObjectScopeById(event.objectId, { orgId: event.orgId });
    await enforceHistoryReadAccess(event.objectId, current ?? event, actor, roleHints);
    if (current && event.afterSnapshot) {
      await enforceResourceAccess(objectResource(event.objectId, event), actor, "object.read", roleHints);
    }
    return true;
  } catch (error) {
    if (error instanceof AuthzError) return false;
    throw error;
  }
}

/** A refusal must not tell somebody who cannot read the object that it exists. */
async function enforceWrite(
  objectId: string,
  scope: Scope,
  actor: Actor,
  op: Permission,
  roleHints: RoleHints,
): Promise<void> {
  try {
    await enforceResourceAccess(objectResource(objectId, scope), actor, op, roleHints);
  } catch (error) {
    if (error instanceof AuthzError && !isHidden(error)) {
      await enforceHistoryReadAccess(objectId, scope, actor, roleHints);
    }
    throw error;
  }
}

/** The scope the writer stores: the recorded values, and the present ones where none is recorded. */
function restoredScope(snapshot: CanonicalSnapshot | null, present: Scope, withProject: boolean): Scope {
  const row = (snapshot?.payload ?? {}) as Record<string, string | null | undefined>;
  const recorded = normalizeOwnershipVocabulary({
    ownerLevel: row.owner_level,
    ownerId: row.owner_id,
    visibility: row.visibility,
    projectId: withProject ? row.project_id : null,
    orgId: present.orgId,
    ownerType: row.owner_type,
  });
  return {
    orgId: present.orgId,
    ownerLevel: recorded.ownerLevel ?? present.ownerLevel,
    ownerId: recorded.ownerId ?? present.ownerId,
    visibility: recorded.visibility ?? present.visibility,
    projectId: recorded.projectId ?? present.projectId,
  };
}

/** Going back can also move the object: to an earlier owner, visibility or project. */
async function enforceDestination(
  objectId: string,
  present: Scope,
  restored: Scope,
  actor: Actor,
  roleHints: RoleHints,
): Promise<void> {
  const keys = ["ownerLevel", "ownerId", "visibility", "projectId"] as const;
  if (!actor || keys.every((key) => present[key] === restored[key])) return;
  try {
    await enforceResourceAccess(objectResource(objectId, restored), actor, "object.update", roleHints);
    if (restored.projectId && restored.projectId !== present.projectId) {
      // The right that `objects_update` asks for a move into a project.
      const platformRole = isPlatformAdmin(actor, roleHints) ? "platform_admin" : undefined;
      await assertProjectWritable({ ...actor, platformRole }, restored.projectId, "write");
    }
  } catch (error) {
    if (!(error instanceof AuthzError)) throw error;
    // The caller may change the object itself, so this is a refusal, not a missing object.
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
}

/**
 * Undoing a set of changes. Follows the steps of the restore engine, last change
 * first: each step is asked about the object as it is before that step, and about
 * the place where the step puts it.
 */
export async function enforceUndoAccess(
  events: readonly ObjectChangeEvent[],
  actor: Actor,
  roleHints?: RoleHints,
): Promise<void> {
  const scopes = new Map<string, Scope>();
  for (const event of [...events].reverse()) {
    const { objectId, operation } = event;
    const present = scopes.get(objectId) ?? readObjectScopeById(objectId, { orgId: event.orgId }) ?? event;
    const deletion = operation === "soft-delete" || operation === "tombstone";
    const op = operation === "create"
      ? "object.delete"
      : deletion && !isPrivatePersonalObject(objectResource(objectId, present))
        ? "object.create"
        : "object.update";
    await enforceWrite(objectId, present, actor, op, roleHints);
    if (operation === "update") {
      const restored = restoredScope(event.beforeSnapshot, present, true);
      await enforceDestination(objectId, present, restored, actor, roleHints);
      scopes.set(objectId, restored);
    }
  }
}

/** Going back to an earlier version of one object. */
export async function enforceVersionRestoreAccess(
  input: { objectId: string; targetVersion: number; present: Scope & { deletedAt: string | null } },
  actor: Actor,
  roleHints?: RoleHints,
): Promise<void> {
  const { objectId, targetVersion, present } = input;
  await enforceWrite(objectId, present, actor, "object.update", roleHints);
  const target = listEventsForObject(objectId, { limit: 500, orgId: present.orgId })
    .find((event) => event.resultVersion === targetVersion);
  // Restoring to or from a deleted version keeps the scope of the object.
  if (present.deletedAt || !target || target.afterSnapshot?.payload.deleted_at) return;
  // The version restore keeps the present project.
  const restored = restoredScope(target.afterSnapshot, present, false);
  await enforceDestination(objectId, present, restored, actor, roleHints);
}
