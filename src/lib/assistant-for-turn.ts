import "server-only";
// WHO ANSWERS A TURN OF A CONVERSATION (cinatra#7877). One question with one
// answer for everything on the server that starts such a turn.

import { findVisibleAssistantByPackage, sessionSelectorCaller } from "@/lib/assistant-selector-audience";
import { getAssistantThread, type ThreadContainer } from "@/lib/assistant-thread-store";
import { CINATRA_SELECTOR, ownAssistantPackageOfChat } from "@/lib/chat-own-assistant";

/**
 * The handle of the assistant that answers, or undefined for Cinatra. A turn that
 * names nobody goes to the assistant of the conversation, looked up among the ones
 * this person may use. Null: that one was paused, removed or withdrawn, and nobody
 * answers in its place.
 */
export async function assistantForTurn(input: {
  /** The assistant that the turn names, when it names one. */
  named: string | undefined;
  threadId: string;
  /** Whose chat the caller says it is; counts only while nothing is stored. */
  assertedPackage: string | null;
  person: { userId: string; sessionOrgId: string | null; platformRole: "platform_admin" | "member" };
}): Promise<{ handle: string | undefined } | null> {
  const { userId, sessionOrgId, platformRole } = input.person;
  const named = input.named?.trim().toLowerCase();
  if (named === CINATRA_SELECTOR) return { handle: undefined };
  if (named !== undefined) return { handle: named };
  const ownPackage = ownAssistantPackageOfChat({
    thread: getAssistantThread(input.threadId),
    assertedPackage: input.assertedPackage,
    actor: { userId, orgId: sessionOrgId, isAdmin: platformRole === "platform_admin" },
  });
  if (ownPackage === null) return { handle: undefined };
  const own = await findVisibleAssistantByPackage(ownPackage, sessionSelectorCaller(userId, sessionOrgId, platformRole));
  return own && { handle: own.handle };
}

/** The assistant that a chat is stored with, or null while it has none. */
export function homeOfStoredChat(threadId: string): ThreadContainer | null {
  const thread = getAssistantThread(threadId);
  return thread?.assistantPackage
    ? { assistantPackage: thread.assistantPackage, instanceId: thread.instanceId }
    : null;
}
