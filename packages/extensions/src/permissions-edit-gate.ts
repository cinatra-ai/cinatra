import "server-only";

import type { ActorContext } from "@/lib/authz";
import { canExtensionAccess } from "./enforce-extension-access";
import { type ExtensionKind, getExtensionKindHooks } from "./permissions-kind-hooks";
import { readExtensionCoOwners, readExtensionInstalledBy } from "./permissions-store";

function humanUid(actor: ActorContext): string | undefined {
  return actor.principalType === "HumanUser" ? actor.principalId : undefined;
}

/**
 * The "who can manage this extension's access" gate. Delegates to the uniform
 * evaluator's `manage` op when the kind resolves an owner context — admitting
 * platform admins, the OWNING-ORG admins (admin-parity P2), the installer, and
 * co-owners uniformly (the evaluator's cross-org guard also denies a
 * different-org admin). Kinds with no resolvable owner anchor fall back to the
 * legacy installer / co-owner / platform-admin gate (unchanged behaviour). The
 * per-kind `extraEditors` (parent-package for skills, runBy for agent_run,
 * creator for agent_template) — not modelled in the evaluator — are unioned in
 * for every kind.
 */
export async function canEditExtension(
  kind: ExtensionKind,
  resourceId: string,
  actor: ActorContext,
): Promise<boolean> {
  const uid = humanUid(actor);
  const hooks = await getExtensionKindHooks(kind);

  const owner = (await hooks.resolveOwnerContext?.(resourceId)) ?? null;
  if (owner) {
    const decision = await canExtensionAccess({ kind, resourceId, owner }, actor, "manage");
    if (decision.allowed) return true;
  } else {
    // Legacy fallback for kinds without an owner anchor yet (agent/skill).
    if (actor.platformRole === "platform_admin") return true;
    if (uid != null) {
      const installedBy = await readExtensionInstalledBy(kind, resourceId);
      if (installedBy === uid) return true;
      const coOwners = await readExtensionCoOwners(kind, resourceId);
      if (coOwners.some((c) => c.userId === uid)) return true;
    }
  }

  if (uid != null) {
    const extras = (await hooks.extraEditors?.(resourceId)) ?? [];
    if (extras.includes(uid)) return true;
  }
  return false;
}
