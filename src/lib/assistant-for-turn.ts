import "server-only";
// WHO ANSWERS A TURN OF A CONVERSATION (cinatra#7877). One question with one
// answer for everything on the server that starts such a turn.

import {
  findVisibleAssistantByPackage,
  isSelectedAssistantVisible,
  sessionSelectorCaller,
} from "@/lib/assistant-selector-audience";
import { resolveAssistantRuntimeConfigByPrincipal } from "@/lib/assistant-runtime/resolve-runtime-config";
import {
  getAssistantThread,
  listPausedParticipants,
  reconstructThreadPayload,
  type ThreadContainer,
} from "@/lib/assistant-thread-store";
import { CINATRA_SELECTOR, homeOfChat, ownAssistantPackageOfChat } from "@/lib/chat-thread-access";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import { resolveAssistantHandles } from "@/lib/better-auth-db";

type RuntimeConfig = Extract<Awaited<ReturnType<typeof resolveAssistantRuntimeConfigByPrincipal>>, { ok: true }>["runtimeConfig"];

export type AnsweringAssistant = {
  /** The home of the chat. */
  home: ThreadContainer;
  /** The assistant that answers, or null for Cinatra. */
  assistant: { assistantUserId: string; handle: string; runtimeConfig: RuntimeConfig } | null;
};

/**
 * Who answers, and the home of the chat. A turn that names nobody goes to the assistant
 * of the conversation, looked up among the ones this person may use.
 *
 * Null is final: nobody answers. That is so when this person may not use the home of the
 * chat, whoever is named, when this person may not use the named assistant, and when
 * nobody is named and the one that would answer is paused in this conversation.
 *
 * A chat whose assistant answers through an outside service is answered by Cinatra when
 * nobody is named: such an assistant answers no turn itself. So is a message sent while
 * a card waits in the conversation: only the turn of Cinatra is handed that card.
 *
 * The route asks this when a turn comes in and once more, with the same request, right
 * before it is stored.
 * Pauses are read last, with no wait after them.
 */
export async function assistantForTurn(input: {
  /** The assistant that the turn names, when it names one. */
  named: string | undefined;
  threadId: string;
  /** Whose chat the caller says it is; counts only where this turn may store it. */
  asserted: ThreadContainer | null;
  /** Whether this turn has already tried to store that home: then only the stored one is
   *  the home, and the one the caller says still has to be open to this person. */
  homeIsSettled: boolean;
  /** Whether the turn carries a waiting card. */
  cardWaits: boolean;
  person: { userId: string; sessionOrgId: string | null; platformRole: "platform_admin" | "member" };
}): Promise<AnsweringAssistant | null> {
  const { userId, sessionOrgId, platformRole } = input.person;
  const thread = getAssistantThread(input.threadId);
  const home = await homeOfChat(thread, { asserted: input.asserted, isSettled: input.homeIsSettled }, { userId, orgId: sessionOrgId }, resolveChatContainerForCurrentActor);
  if (!home) return null;

  const caller = sessionSelectorCaller(userId, sessionOrgId, platformRole);
  const answers = async (assistantUserId: string, handle: string): Promise<AnsweringAssistant | null> => {
    const resolved = await resolveAssistantRuntimeConfigByPrincipal({ assistantUserId, handle });
    return resolved.ok ? { home, assistant: { assistantUserId, handle, runtimeConfig: resolved.runtimeConfig } } : null;
  };

  const named = input.named?.trim().toLowerCase();
  if (named === CINATRA_SELECTOR) return { home, assistant: null };
  if (named !== undefined) {
    const assistantUserId = (await resolveAssistantHandles([named])).get(named);
    // AC#3 audience closure (cinatra#1875 W2): a name outside the ones this person may
    // use is hidden, not dispatched. The built-in @cinatra is always visible.
    if (!assistantUserId || !(await isSelectedAssistantVisible(assistantUserId, caller))) return null;
    return answers(assistantUserId, named);
  }

  const ownPackage = input.cardWaits ? null : ownAssistantPackageOfChat({
    thread,
    assertedPackage: home.assistantPackage,
    actor: { userId, orgId: sessionOrgId, isAdmin: platformRole === "platform_admin" },
  });
  const own = ownPackage === null ? null : await findVisibleAssistantByPackage(ownPackage, caller);
  if (ownPackage !== null && !own) return null;
  if (own?.delivery === "host-runtime") {
    const answer = await answers(own.assistantUserId, own.handle);
    return thread && listPausedParticipants(thread.id).includes(own.assistantUserId) ? null : answer;
  }
  return thread && (await cinatraIsPaused(thread.id, caller)) ? null : { home, assistant: null };
}

/** The rule of the page (`decideMessageRouting`): a pause of Cinatra counts while others
 *  take part in the conversation. It is stored under its principal or under its name. */
async function cinatraIsPaused(threadId: string, caller: ReturnType<typeof sessionSelectorCaller>): Promise<boolean> {
  if (listPausedParticipants(threadId).length === 0) return false;
  const host = await findVisibleAssistantByPackage(DEFAULT_ASSISTANT_PACKAGE, caller);
  const stored = reconstructThreadPayload(threadId);
  const listed = (field: unknown): unknown[] => (Array.isArray(field) ? field : []);
  const paused = listed(stored?.pausedParticipants);
  return (
    listed(stored?.taggedAssistantUserIds).length > 0 &&
    (paused.includes(CINATRA_SELECTOR) || (host !== null && paused.includes(host.assistantUserId)))
  );
}
