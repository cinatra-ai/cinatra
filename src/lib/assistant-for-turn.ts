import "server-only";
// WHO ANSWERS A TURN OF A CONVERSATION (cinatra#7877). One question with one
// answer for everything on the server that starts such a turn.

import { findVisibleAssistantByPackage, sessionSelectorCaller } from "@/lib/assistant-selector-audience";
import { getAssistantThread, listPausedParticipants, type ThreadContainer } from "@/lib/assistant-thread-store";
import { CINATRA_SELECTOR, homeOfChat, ownAssistantPackageOfChat } from "@/lib/chat-own-assistant";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";

/**
 * The handle of the assistant that answers, or undefined for Cinatra, and the home
 * of the chat. A turn that names nobody goes to the assistant of the conversation,
 * looked up among the ones this person may use.
 *
 * Null is final: nobody answers. That is so when this person may not use the home of the
 * chat, whoever is named, and when the assistant of the chat is paused in this
 * conversation and nobody is named.
 *
 * A chat whose assistant answers through an outside service is answered by Cinatra when
 * nobody is named: such an assistant answers no turn itself. So is a message sent while
 * a card waits in the conversation: only the turn of Cinatra is handed that card.
 */
export async function assistantForTurn(input: {
  /** The assistant that the turn names, when it names one. */
  named: string | undefined;
  threadId: string;
  /** Whose chat the caller says it is; counts only where this turn may store it. */
  asserted: ThreadContainer | null;
  /** Whether the turn carries a waiting card. */
  cardWaits: boolean;
  person: { userId: string; sessionOrgId: string | null; platformRole: "platform_admin" | "member" };
}): Promise<{ handle: string | undefined; home: ThreadContainer } | null> {
  const { userId, sessionOrgId, platformRole } = input.person;
  const thread = getAssistantThread(input.threadId);
  const home = await homeOfChat(thread, input.asserted, { userId, orgId: sessionOrgId }, resolveChatContainerForCurrentActor);
  if (!home) return null;

  const named = input.named?.trim().toLowerCase();
  if (named !== undefined) return { handle: named === CINATRA_SELECTOR ? undefined : named, home };
  if (input.cardWaits) return { handle: undefined, home };
  const ownPackage = ownAssistantPackageOfChat({
    thread,
    assertedPackage: home.assistantPackage,
    actor: { userId, orgId: sessionOrgId, isAdmin: platformRole === "platform_admin" },
  });
  if (ownPackage === null) return { handle: undefined, home };
  const own = await findVisibleAssistantByPackage(ownPackage, sessionSelectorCaller(userId, sessionOrgId, platformRole));
  if (own && own.delivery !== "host-runtime") return { handle: undefined, home };
  if (!own || (thread && listPausedParticipants(thread.id).includes(own.assistantUserId))) return null;
  return { handle: own.handle, home };
}
