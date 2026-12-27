import "server-only";

// ---------------------------------------------------------------------------
// SINGLE-TENANT owner of an instance connection that names none.
//
// `resolveOrSeedInstanceIdentity` (src/lib/instance-connection-actor.ts) asks
// here for the owner of a connection whose row carries no complete
// {orgId, runBy}:
//   • orgId  = the OLDEST organization (`resolveDefaultOrgId`, createdAt ASC)
//   • runBy  = the OLDEST owner/admin MEMBER of that org (createdAt ASC)
//
// It never says for whom a content edit runs: that is a signed-in person or the
// calling run (src/lib/host-content-editor-dispatch.ts, cinatra#7789).
//
// FAIL-SOFT: returns `null` when no org or no owner/admin member can be
// resolved. It only ever names a real owner/admin member of the database.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";
import { resolveDefaultOrgId } from "@cinatra-ai/agents";
import { betterAuthDb, betterAuthMembers } from "@/lib/better-auth-db";

export type SingleTenantContentEditorIdentity = {
  /** Oldest organization id (the single tenant). */
  orgId: string;
  /** User id of that org's oldest owner/admin member. */
  runBy: string;
};

/** Better Auth stores membership role as comma-joined text ("owner,admin");
 * treat a row as admin-capable when it carries either "owner" or "admin". */
function isAdminCapable(roleField: string | null | undefined): boolean {
  const tokens = String(roleField ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  return tokens.includes("owner") || tokens.includes("admin");
}

/**
 * Resolve the single-tenant {orgId, runBy} documented at the top of this file,
 * or `null` when the default org or an owner/admin member of it cannot be found.
 */
export async function resolveSingleTenantContentEditorIdentity(): Promise<SingleTenantContentEditorIdentity | null> {
  const orgId = await resolveDefaultOrgId();
  if (!orgId) return null;

  // Oldest owner/admin member of the default org. We order by createdAt ASC and
  // filter for admin-capable roles in JS (role is comma-joined free text, so a
  // SQL equality predicate would miss "owner,admin"). The first match is the
  // founding admin of a single-org install.
  const members = await betterAuthDb
    .select({
      userId: betterAuthMembers.userId,
      role: betterAuthMembers.role,
      createdAt: betterAuthMembers.createdAt,
    })
    .from(betterAuthMembers)
    .where(eq(betterAuthMembers.organizationId, orgId))
    .orderBy(betterAuthMembers.createdAt);

  const admin = members.find((m) => isAdminCapable(m.role));
  if (!admin?.userId) return null;

  return { orgId, runBy: admin.userId };
}
