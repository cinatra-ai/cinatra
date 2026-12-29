/**
 * WHO ANSWERS A TURN THAT THE PAGE STARTS ITSELF, after a form was saved or a
 * thing was created (cinatra#7877). It names nobody, so the assistant of the chat
 * answers. Routing says how, and who the author is.
 */
import { resolveMessageRouting } from "./actions";
import type { ChatTurnContainer } from "./chat-client-url";

export type ContinuedTurn =
  /** `named`: the request names Cinatra. Without it the server takes the assistant of the chat. */
  | { kind: "stream"; authorUserId?: string; named?: "cinatra" }
  /** The assistant of the chat is paused. */
  | { kind: "none" }
  /** It could not be found out who answers, and somebody is paused. */
  | { kind: "unknown" };

export async function whoContinues(
  threadId: string | null,
  pausedParticipants: string[],
  container: ChatTurnContainer,
): Promise<ContinuedTurn> {
  const broadcast = { taggedAssistantUserIds: [], pausedParticipants, handleMap: {} };
  const routing = await resolveMessageRouting("", threadId, undefined, broadcast, container).catch(() => null);
  if (!routing) return pausedParticipants.length > 0 ? { kind: "unknown" } : { kind: "stream" };
  if (routing.shouldCallLlm) {
    return { kind: "stream", authorUserId: routing.hostRuntimeMention?.assistantUserId ?? routing.hostAssistantUserId };
  }
  // An outside service is not told about a saved form, so Cinatra goes on by name.
  return routing.externalMentions?.length ? { kind: "stream", named: "cinatra" } : { kind: "none" };
}
