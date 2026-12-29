import "server-only";
// WHO ANSWERS A TURN OF A CONVERSATION (cinatra#7877). One question with one
// answer for everything on the server that starts such a turn.

import { findVisibleAssistantByPackage, sessionSelectorCaller } from "@/lib/assistant-selector-audience";
import { getAssistantThread, type AssistantThread, type ThreadContainer } from "@/lib/assistant-thread-store";
import { resolveAssistantHandles } from "@/lib/better-auth-db";
import { CINATRA_SELECTOR, ownAssistantPackageOfChat } from "@/lib/chat-own-assistant";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";

/**
 * The home of a chat, and whether this person may use it now, its site included.
 * The stored home counts; what the caller says counts only while none is stored.
 */
export async function homeOfChat(
  thread: AssistantThread | null,
  asserted: ThreadContainer | null,
): Promise<{ stored: ThreadContainer | null; open: ThreadContainer | null }> {
  const stored = thread?.assistantPackage
    ? { assistantPackage: thread.assistantPackage, instanceId: thread.instanceId }
    : null;
  const resolved = await resolveChatContainerForCurrentActor(stored ?? asserted);
  return { stored, open: resolved.ok ? resolved.container : null };
}

/**
 * The handle of the assistant that answers, or undefined for Cinatra, and the home
 * of the chat. A turn that names nobody goes to the assistant of the conversation,
 * looked up among the ones this person may use.
 *
 * Null is final: nobody answers. That is so when the assistant of the chat was
 * paused, removed or withdrawn, and when this person may not use the home of the
 * chat. In a stored chat another assistant still answers when the turn names it;
 * the assistant of the chat does not, named or not.
 */
export async function assistantForTurn(input: {
  /** The assistant that the turn names, when it names one. */
  named: string | undefined;
  threadId: string;
  /** Whose chat the caller says it is; counts only while nothing is stored. */
  asserted: ThreadContainer | null;
  person: { userId: string; sessionOrgId: string | null; platformRole: "platform_admin" | "member" };
}): Promise<{ handle: string | undefined; home: ThreadContainer } | null> {
  const { userId, sessionOrgId, platformRole } = input.person;
  const caller = sessionSelectorCaller(userId, sessionOrgId, platformRole);
  const thread = getAssistantThread(input.threadId);
  const { stored, open } = await homeOfChat(thread, input.asserted);
  const home = open ?? stored;
  if (!home) return null;

  const named = input.named?.trim().toLowerCase();
  if (named === CINATRA_SELECTOR) return { handle: undefined, home };
  if (named !== undefined) {
    if (!open) {
      const own = await findVisibleAssistantByPackage(home.assistantPackage, caller);
      if (own && (await resolveAssistantHandles([named])).get(named) === own.assistantUserId) return null;
    }
    return { handle: named, home };
  }
  if (!open) return null;
  const ownPackage = ownAssistantPackageOfChat({
    thread,
    assertedPackage: home.assistantPackage,
    actor: { userId, orgId: sessionOrgId, isAdmin: platformRole === "platform_admin" },
  });
  if (ownPackage === null) return { handle: undefined, home };
  const own = await findVisibleAssistantByPackage(ownPackage, caller);
  return own && { handle: own.handle, home };
}
