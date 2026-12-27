import {
  enforceResourceAccess,
  isPrivatePersonalObject,
  type ResourceForAccessCheck,
} from "@/lib/authz/enforce-resource-access";
import { normalizeOwnerLevel } from "@/lib/authz/resource-ref";
import { readObjectScopeById, type ObjectChangeEvent } from "@/lib/object-history";

export function enforceUndoAccess(
  event: ObjectChangeEvent,
  actor: Parameters<typeof enforceResourceAccess>[1],
  roleHints?: Parameters<typeof enforceResourceAccess>[3],
): Promise<void> {
  const current = readObjectScopeById(event.objectId, { orgId: event.orgId });
  const scope = current ?? event;
  const resource: ResourceForAccessCheck = {
    resourceType: "object",
    resourceId: event.objectId,
    organizationId: scope.orgId,
    ownerLevel: normalizeOwnerLevel(scope.ownerLevel ?? "organization"),
    ownerId: scope.ownerId ?? "",
    visibility: scope.visibility as ResourceForAccessCheck["visibility"],
    projectId: scope.projectId,
  };

  // The current owner decides for a private personal object, including a deleted one.
  const personal = !!current && isPrivatePersonalObject(resource);
  if (current && !personal) {
    resource.organizationId = event.orgId;
    resource.ownerLevel = normalizeOwnerLevel(event.ownerLevel ?? "organization");
    resource.ownerId = event.ownerId ?? "";
  }
  const deletion = event.operation === "soft-delete" || event.operation === "tombstone";
  const op = event.operation === "create"
    ? "object.delete"
    : deletion && !personal
      ? "object.create"
      : "object.update";
  return enforceResourceAccess(resource, actor, op, roleHints);
}
