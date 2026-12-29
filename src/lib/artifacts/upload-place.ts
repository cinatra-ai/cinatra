import "server-only";

import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { getAssistantThread } from "@/lib/assistant-thread-store";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { readProjectGrantsForUserInOrg } from "@/lib/better-auth-db";
import { assertProjectWritable, assertProjectWritableSync } from "@/lib/project-writable";

/**
 * Whom a file added in a chat belongs to (cinatra#7751).
 *
 * The place is read from the stored chat, never from the request: a chat stored
 * with a project gives the file to that project, a chat of a team to that team.
 * A chat with neither, a chat that is not stored yet and a chat of somebody else
 * give a private file of the person.
 *
 * `null` = the person may not write in the place of the chat; the caller stores
 * nothing. The rights are read for the organization of the upload, so a project
 * or a team of another organization is refused too.
 */
export async function resolveChatUploadOwnership(input: {
  threadId: string | undefined;
  userId: string;
  orgId: string;
}): Promise<ScopeDerivedOwnership | null> {
  const { userId, orgId } = input;
  const thread = input.threadId ? getAssistantThread(input.threadId) : null;
  const ownChatOrTeamChat = thread?.ownerUserId ? thread.ownerUserId === userId : Boolean(thread?.teamId);
  if (!thread || !ownChatOrTeamChat || !(thread.projectId || thread.teamId)) {
    return deriveScopeOwnership({ ownerLevel: "user", ownerId: userId, orgId });
  }

  const grants = await resolveActorGrantsForUserInOrg(
    userId,
    orgId,
    undefined,
    readProjectGrantsForUserInOrg,
  );
  // A chat of a team can have been moved into a project: the project is the
  // place then, and the file is not shared with the whole team beside it.
  if (thread.projectId) {
    try {
      // The first reads that the project exists and is not archived, as the
      // writer of the row does; the second asks for the right to write in it.
      assertProjectWritableSync(thread.projectId);
      const row = { id: thread.projectId, archivedAt: null };
      await assertProjectWritable({ projectGrants: grants.projectGrants }, row.id, "write", {
        readProjectRow: async () => row,
      });
    } catch (err) {
      if (err instanceof AuthzError) return null;
      throw err;
    }
    return deriveScopeOwnership({ ownerLevel: "project", ownerId: thread.projectId, orgId });
  }
  if (!thread.teamId || !grants.teamIds.includes(thread.teamId)) return null;
  return deriveScopeOwnership({ ownerLevel: "team", ownerId: thread.teamId, orgId });
}
