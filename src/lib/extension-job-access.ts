import "server-only";

// cinatra#5075 — may a package job run now, and as which actor? Boot-registered
// into the `__cinatraExtensionJobAccess` slot the job dispatcher
// (`background-jobs.ts`) reads; that file never imports this one, so the locked
// routes' graphs gain no module.
//
// 1. CURRENT STANDING. The actor stored on the job at enqueue is a snapshot; it
//    may be days old. From it only the identity is kept: the person
//    (`principalId`) and the job's organisation (`organizationId`) — the two
//    facts the job is ABOUT, neither of which grants anything by itself. The
//    person's membership is read again (`resolveOrgRoleForUser`, the membership
//    test `verifySessionAuthority` and the agent-run guard use): no membership
//    row ⇒ refused. Everything that grants is rebuilt from current rows by the
//    host's run-actor builder (`buildActorContextFromRun`): platform role, org
//    role, teams, project grants. Nothing else of the snapshot is carried (no
//    delegation, token scopes, ceiling, install id or roles bag).
// 2. SWITCHED ON. Fail-closed, the same row selection the artifact access gate
//    uses: only a LIVE install row (active | locked) of the package governs; the
//    one for the organisation wins, else an ambient (organisation-less) row; no
//    governing row ⇒ refused. The rebuilt actor's standing is then the uniform
//    extension access decision at the "use" tier.
//
// A thrown membership or actor read is a transient fault, not a decision: it
// propagates and the job retries. A thrown access-policy read refuses.

import type { ActorContext } from "@/lib/authz/actor-context";
import { canExtensionAccess } from "@cinatra-ai/extensions/enforce-extension-access";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { resolveOrgRoleForUser } from "@/lib/auth-session";
import { buildActorContextFromRun } from "@/lib/authz/build-actor-context-from-run";

export type PackageJobAccessDecision = { actor: ActorContext } | { refused: string };

async function packageSwitchedOnFor(packageName: string, actor: ActorContext): Promise<boolean> {
  try {
    const live = (await readInstalledExtensionsByPackageName(packageName)).filter(
      (r) => r.status === "active" || r.status === "locked",
    );
    const orgId = actor.organizationId;
    const row =
      (orgId ? live.find((r) => r.organizationId === orgId) : undefined) ??
      live.find((r) => r.organizationId == null);
    if (!row) return false;
    const decision = await canExtensionAccess(
      {
        kind: row.kind as Parameters<typeof canExtensionAccess>[0]["kind"],
        resourceId: row.id,
        owner: {
          ownerLevel: row.ownerLevel as Parameters<typeof canExtensionAccess>[0]["owner"]["ownerLevel"],
          ownerId: row.ownerId,
          organizationId: row.organizationId,
        },
      },
      actor,
      "use",
    );
    return decision.allowed;
  } catch {
    return false;
  }
}

export async function canPackageRunJobForActor(
  packageName: string,
  snapshot: ActorContext,
): Promise<PackageJobAccessDecision> {
  const userId = snapshot.principalId;
  const orgId = snapshot.organizationId;
  if (snapshot.principalType !== "HumanUser" || !userId || !orgId) {
    return { refused: "the job names no person and organisation." };
  }
  const orgRole = await resolveOrgRoleForUser(orgId, userId);
  if (orgRole === undefined) {
    return { refused: "the person who queued it is no longer a member of its organisation." };
  }
  const rebuilt = await buildActorContextFromRun({ id: `package-job:${packageName}`, runBy: userId, orgId });
  const actor: ActorContext = { ...rebuilt, orgRole, authSource: "worker" };
  if (!(await packageSwitchedOnFor(packageName, actor))) {
    return { refused: "its package is not switched on for the person who queued it." };
  }
  return { actor };
}

declare global {
  var __cinatraExtensionJobAccess:
    | ((packageName: string, actor: ActorContext) => Promise<PackageJobAccessDecision>)
    | undefined;
}

/** Boot-time registration (the system-loops phase, before the worker starts). */
export function registerExtensionJobAccess(): void {
  globalThis.__cinatraExtensionJobAccess = canPackageRunJobForActor;
}
