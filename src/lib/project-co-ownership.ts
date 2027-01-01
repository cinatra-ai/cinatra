import "server-only";
import { readUserIsOrgMember } from "@/lib/better-auth-db";
import { readProjectCoOwners } from "@/lib/project-co-owners-store";

/**
 * The co-ownership that counts when somebody asks for a project by its id: the
 * caller's own, or none. It counts inside the organization of the call and while
 * the caller is a member there, the rule the lists of projects follow
 * (`readProjectGrantsForUser`). A failed read throws, so it grants nothing.
 */
export async function readCoOwnerIdsForCall(
  project: { id: string; organizationId: string | null },
  caller: { userId?: string | null; orgId?: string | null },
): Promise<string[]> {
  const { userId, orgId } = caller;
  if (!userId || !orgId || project.organizationId !== orgId) return [];
  const recorded = (await readProjectCoOwners(project.id)).some((coOwner) => coOwner.userId === userId);
  return recorded && (await readUserIsOrgMember(userId, orgId)) ? [userId] : [];
}
