import "server-only";
import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { betterAuthDb } from "@/lib/better-auth-db";
import { AuthzError } from "@/lib/authz/errors";
import {
  CLASSIFIER_SIGNALS_CAPS,
  stripChatMessagesForClassifier,
  type ClassifierChatContext,
} from "@cinatra-ai/objects/classifier-signals";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import { readChatForFile } from "@/lib/chat-thread-store";
import { assertProjectWritableForRow } from "@/lib/project-writable";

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
 * The place, every right of the person and the messages for the file come from one
 * state of the database, read when this is asked: the chat, the person's role and
 * their memberships in one statement (`readChatForFile`, which also says when a file
 * carries no messages), the grants of a project beside it. The caller names the
 * person and the active organization only.
 *
 * Asked once, directly before the write. A right taken away between this question
 * and the write still counts for this one file, as when an object is moved into a
 * project (`objects_update`).
 */
export async function placeOfChatFile(input: {
  threadId: string;
  userId: string;
  orgId: string;
}): Promise<PlaceOfChatFile> {
  const { threadId, userId, orgId } = input;

  function place(ownerLevel: "user" | "team" | "project", ownerId: string): PlaceOfChatFile {
    const owner = deriveScopeOwnership({ ownerLevel, ownerId, orgId });
    if (!owner) throw refused();
    return { owner };
  }

  const { chat, projectGrants } = await betterAuthDb.transaction(async (tx) => {
    const chat = await readChatForFile({ threadId, actorUserId: userId, activeOrgId: orgId }, tx);
    const grants = chat?.project ? await resolveActorGrantsForUserInOrg(userId, orgId, tx) : null;
    return { chat, projectGrants: grants?.projectGrants ?? [] };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (!chat || !evaluateChatThreadAccess({ ...chat, actorUserId: userId })) return place("user", userId);

  if (chat.projectId) {
    const { project } = chat;
    if (!project || (project.orgId && project.orgId !== orgId)) throw refused();
    // An archived project takes no new file, not from an administrator either.
    if (project.archivedAt) throw refused();
    const platformRole = chat.isPlatformAdmin ? "platform_admin" : "member";
    assertProjectWritableForRow({ projectGrants, platformRole }, { id: project.id, archivedAt: null }, "write");
    return place("project", project.id);
  }
  if (chat.ownerUserId) {
    // Only an administrator sees the personal chat of somebody else.
    if (chat.ownerUserId !== userId && chat.orgId && chat.orgId !== orgId) throw refused();
    return { ...place("user", chat.ownerUserId), ...contextOf(threadId, chat.messages) };
  }
  if (chat.teamId) {
    if (!chat.mayWriteForTeam) throw refused();
    return { ...place("team", chat.teamId), ...contextOf(threadId, chat.messages) };
  }
  return place("user", userId);
}

function contextOf(threadId: string, last: Array<Record<string, unknown>>): Pick<PlaceOfChatFile, "chatContext"> {
  const messages = stripChatMessagesForClassifier(last);
  // The stored signal keeps the whole id or nothing.
  if (messages.length === 0 || threadId.length > CLASSIFIER_SIGNALS_CAPS.maxThreadIdChars) return {};
  return { chatContext: { threadId, messages } };
}

function refused(): AuthzError {
  return new AuthzError({ statusCode: 403, reason: "forbidden" });
}
