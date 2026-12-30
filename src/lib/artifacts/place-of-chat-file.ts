import "server-only";
import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import {
  CLASSIFIER_SIGNALS_CAPS,
  stripChatMessagesForClassifier,
  type ClassifierChatContext,
} from "@cinatra-ai/objects/classifier-signals";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import { loadChatThreadWithMessagesForActorAccess } from "@/lib/chat-thread-store";
import { readTeamInOrgSync } from "@/lib/objects/artifact-promotion-request-store";
import { assertProjectWritableForRow, assertProjectWritableSync } from "@/lib/project-writable";
import { readProjectById } from "@/lib/projects-store-dao";

export type PlaceOfChatFile = {
  owner: ScopeDerivedOwnership;
  /** The last messages of the chat, which help to recognize the type of the file. */
  chatContext?: ClassifierChatContext;
};

/**
 * To whom a file added in a chat belongs: the chat's project, else the person or
 * the team that owns the chat. The chat is opened by the rule that shows it. One
 * that the person cannot see, one that is not stored and one without a place all
 * give the person's own private file. Throws an AuthzError if the person sees the
 * chat but may not write in its place.
 *
 * The messages for the file come from the same reading of the chat as its place.
 * They go with a file of the chat's team and with a person's file from a chat of
 * their own in the active organization. A project is open to more people than the
 * chat, so its file carries none.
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
}): Promise<PlaceOfChatFile> {
  const { threadId, userId, orgId, isPlatformAdmin } = input;
  const person = { actorUserId: userId, isPlatformAdmin };

  function place(ownerLevel: "user" | "team" | "project", ownerId: string): PlaceOfChatFile {
    const owner = deriveScopeOwnership({ ownerLevel, ownerId, orgId });
    if (!owner) throw refused();
    return { owner };
  }

  const chat = loadChatThreadWithMessagesForActorAccess({ threadId, ...person });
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
    const own = chat.ownerUserId === userId && chat.orgId === orgId;
    return { ...place("user", chat.ownerUserId), ...(own ? contextOf(threadId, chat.messages) : {}) };
  }
  if (chat.teamId) {
    const team = readTeamInOrgSync({
      teamId: chat.teamId,
      orgId,
      ...(isPlatformAdmin ? {} : { memberUserId: userId }),
    });
    if (!team) throw refused();
    return { ...place("team", team.id), ...contextOf(threadId, chat.messages) };
  }
  return place("user", userId);
}

function contextOf(threadId: string, all: Array<Record<string, unknown>>): Pick<PlaceOfChatFile, "chatContext"> {
  const messages = stripChatMessagesForClassifier(all);
  // The stored signal keeps the whole id or nothing.
  if (messages.length === 0 || threadId.length > CLASSIFIER_SIGNALS_CAPS.maxThreadIdChars) return {};
  return { chatContext: { threadId, messages } };
}

function refused(): AuthzError {
  return new AuthzError({ statusCode: 403, reason: "forbidden" });
}
