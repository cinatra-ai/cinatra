/**
 * WHO ANSWERS A TURN THAT THE PAGE STARTS ITSELF, after a form was saved or a
 * thing was created (cinatra#7877). It names nobody, so the assistant of the chat
 * answers. Routing says how, and who the author is.
 */
import { resolveMessageRouting } from "./actions";
import type { ChatTurnContainer } from "./chat-client-url";
import type { RoutingBroadcastContext } from "./route-decision";

export type ContinuedTurn =
  /** `named`: the request names Cinatra. Without it the server takes the assistant of the chat. */
  | { kind: "stream"; authorUserId?: string; named?: "cinatra" }
  /** Whoever would answer is paused. */
  | { kind: "none" }
  /** It could not be found out who answers, and somebody is paused. */
  | { kind: "unknown" };

/** `participants` is required: who is paused, and who else takes part, decide here as
 *  they do for a message that a person sends (`./route-decision`). */
export async function whoContinues(
  threadId: string | null,
  participants: RoutingBroadcastContext,
  container: ChatTurnContainer,
): Promise<ContinuedTurn> {
  const routing = await resolveMessageRouting("", threadId, undefined, participants, container).catch(() => null);
  if (!routing) return participants.pausedParticipants.length > 0 ? { kind: "unknown" } : { kind: "stream" };
  if (routing.shouldCallLlm) {
    return { kind: "stream", authorUserId: routing.hostRuntimeMention?.assistantUserId ?? routing.hostAssistantUserId };
  }
  // An outside service is not told about a saved form, so Cinatra goes on by name.
  return routing.hostMayStepIn ? { kind: "stream", named: "cinatra" } : { kind: "none" };
}
