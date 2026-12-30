import "server-only";
import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import { loadChatThreadForActorAccess } from "@/lib/chat-thread-store";
import { readTeamInOrgSync } from "@/lib/objects/artifact-promotion-request-store";
import { assertProjectWritableForRow, assertProjectWritableSync } from "@/lib/project-writable";
import { readProjectById } from "@/lib/projects-store-dao";

/**
 * To whom a file added in a chat belongs: the chat's project, else the person or
 * the team that owns the chat. The chat is opened by the rule that shows it. One
 * that the person cannot see, one that is not stored and one without a place all
 * give the person's own private file. Throws an AuthzError if the person sees the
 * chat but may not write in its place.
 *
 * Asked once, directly before the write. A right taken away between this question
 * and the write still counts for this one file, as when an object is moved into a
 * project (`objects_update`).
 */
export async function placeOfChatFile(input: {
  threadId: string;
  userId: string;
  orgId: string;
  isPlatformAdmin: boolean;
}): Promise<ScopeDerivedOwnership> {
  const { threadId, userId, orgId, isPlatformAdmin } = input;
  const person = { actorUserId: userId, isPlatformAdmin };

  function place(ownerLevel: "user" | "team" | "project", ownerId: string): ScopeDerivedOwnership {
    const owner = deriveScopeOwnership({ ownerLevel, ownerId, orgId });
    if (!owner) throw refused();
    return owner;
  }

  const chat = loadChatThreadForActorAccess({ threadId, ...person });
  if (!chat || !evaluateChatThreadAccess({ ...chat, ...person })) return place("user", userId);

  if (chat.projectId) {
    const project = await readProjectById(chat.projectId);
    if (!project || (project.organizationId && project.organizationId !== orgId)) throw refused();
    const { projectGrants } = await resolveActorGrantsForUserInOrg(userId, orgId);
    const platformRole = isPlatformAdmin ? "platform_admin" : "member";
    // `readProjectById` does not read whether the project is archived; the second check does.
    assertProjectWritableForRow({ projectGrants, platformRole }, { id: project.id, archivedAt: null }, "write");
    assertProjectWritableSync(project.id);
    return place("project", project.id);
  }
  if (chat.ownerUserId) {
    // Only an administrator sees the personal chat of somebody else.
    if (chat.ownerUserId !== userId && chat.orgId !== orgId) throw refused();
    return place("user", chat.ownerUserId);
  }
  if (chat.teamId) {
    const team = readTeamInOrgSync({
      teamId: chat.teamId,
      orgId,
      ...(isPlatformAdmin ? {} : { memberUserId: userId }),
    });
    if (!team) throw refused();
    return place("team", team.id);
  }
  return place("user", userId);
}

function refused(): AuthzError {
  return new AuthzError({ statusCode: 403, reason: "forbidden" });
}
