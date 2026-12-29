// ---------------------------------------------------------------------------
// Chat message-routing seam (cinatra#918 — split out of chat-page.tsx).
// ---------------------------------------------------------------------------
// Pure decision helpers extracted from sendMessage. The server-side routing
// resolution itself stays in ./actions (resolveMessageRouting); this module
// owns the CLIENT-side decisions around it: the cheap synchronous Slack-mode
// entry check, the mention-state message transforms, and the dispatch plan
// derived from a routing result. All logic is moved unchanged; each helper is
// a pure function so the contracts are unit-testable.

import type { Mention } from "./types";
import type { UiMessage } from "./types";
import { tokenizeMentions } from "./mention-tokenizer";

/** Cinatra takeover delay while waiting for an external assistant's reply. */
export const EXTERNAL_TAKEOVER_MS = 20_000;

/**
 * Cheap synchronous mention count. resolveMessageRouting is async; this check is
 * sufficient to switch to Slack mode NOW — in the same synchronous batch as
 * setMessages — so the message is never rendered in normal (right-aligned) mode.
 * Applies to all messages (not just the first) to handle human-user tags and
 * assistant tags that produce no externalMentions. Counts BOTH flat `@handle`
 * and scoped `@vendor/slug` tokens via the shared tokenizer (cinatra#1875 W2
 * AC#1) so the count matches the lexer the routing path uses — and no longer
 * double-counts a scoped ref as its vendor + slug or mis-counts URL/email `@`s.
 */
export function countMentions(text: string): number {
  return tokenizeMentions(text).length;
}

export function shouldEnterSlackModeOnSend(args: {
  isSlackMode: boolean;
  taggedAssistantCount: number;
  mentionCount: number;
}): boolean {
  const { isSlackMode, taggedAssistantCount, mentionCount } = args;
  return !isSlackMode && ((taggedAssistantCount >= 1 && mentionCount >= 1) || mentionCount >= 2);
}

/**
 * Attach mentions + pending mentionState to the just-sent user message so
 * external assistants get polled. Pure (prev) => next transform.
 */
export function applyExternalMentionsToMessages(
  prev: UiMessage[],
  userMessageId: string,
  externalMentions: Mention[],
): UiMessage[] {
  const mentionState: Record<string, "pending" | "handled"> = {};
  for (const m of externalMentions) mentionState[m.assistantUserId] = "pending";
  return prev.map((m) =>
    m.id === userMessageId ? { ...m, mentions: externalMentions, mentionState } : m,
  );
}

/**
 * Attach the mention for a host-runtime assistant (a declared assistant whose
 * reply streams in-band, attributed to its own principal) so assistantHandleMap
 * resolves its handle → name. Pure (prev) => next transform.
 */
export function applyHostRuntimeMentionToMessages(
  prev: UiMessage[],
  userMessageId: string,
  hostRuntimeMention: Mention,
): UiMessage[] {
  return prev.map((m) =>
    m.id === userMessageId ? { ...m, mentions: [hostRuntimeMention] } : m,
  );
}

/**
 * Attach a routing result's mention chips to the user message: the pending
 * external (webhook/mcp-poll) mentions the connector polls, then the in-band
 * host-runtime assistant's mention. Both are present only in the chat of a
 * host-runtime assistant with other participants (cinatra#7877): the message
 * then carries them all, and only the external ones are pending. Pure transform —
 * shared by the send and edit paths.
 */
export function attachRoutingMentionsToMessage(
  prev: UiMessage[],
  userMessageId: string,
  routing: MessageRoutingResult,
): UiMessage[] {
  let next = prev;
  if (routing.externalMentions && routing.externalMentions.length > 0) {
    next = applyExternalMentionsToMessages(next, userMessageId, routing.externalMentions);
  }
  const host = routing.hostRuntimeMention;
  if (!host) return next;
  if (!routing.externalMentions?.length) {
    return applyHostRuntimeMentionToMessages(next, userMessageId, host);
  }
  return next.map((m) =>
    m.id === userMessageId ? { ...m, mentions: [...(m.mentions ?? []), host] } : m,
  );
}

/** What the turn request sends as `assistant`: the assistant that answers when
 *  the server must not take the one of the chat, else nothing. */
export function turnSelector(routing: MessageRoutingResult): string | undefined {
  return routing.hostRuntimeMention?.handle ?? routing.hostSelector;
}

/** Newly-tagged external assistant ids from a routing result's mentions. */
export function collectNewlyTaggedIds(externalMentions: Mention[] | undefined): string[] {
  return (externalMentions ?? [])
    .map((m) => m.assistantUserId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** Shape of the routing result this seam consumes (see actions.ts). */
export type MessageRoutingResult = {
  shouldCallLlm: boolean;
  activeHandle?: string;
  externalMentions?: Mention[];
  isBroadcast?: boolean;
  chatEndpoint?: string;
  /** A DECLARED host-runtime assistant whose reply STREAMS in-band (the
   *  generalized former built-in path, cinatra#1875 W2 AC#2). Its turn is
   *  attributed to the assistant's OWN principal (not Cinatra). */
  hostRuntimeMention?: Mention;
  /** cinatra#1037 P2.4 (attribution, I4): the HOST Cinatra assistant's own
   *  principal id, set on every branch where Cinatra itself produces the reply
   *  (default / @cinatra / broadcast-with-Cinatra). Threaded onto the reply
   *  message as `authorUserId` so the host turn is attributed to @cinatra —
   *  the legacy gap where only @-mentioned externals carried attribution. */
  hostAssistantUserId?: string;
  /** Set when Cinatra was named in the chat of another assistant (cinatra#7877):
   *  the turn request has to name it, because a request without a name goes to
   *  the assistant of the chat. */
  hostSelector?: string;
  /** Set when the assistant of the chat answers through an outside service, for a message
   *  that names nobody: whether Cinatra may go on in its place, where that service is not
   *  told (`./continue-turn`) or stays silent. False while Cinatra is paused. */
  hostMayStepIn?: boolean;
  /** Set together with `hostMayStepIn`: the assistant of the chat, whose answer is waited
   *  for. An answer of another participant does not end the wait. */
  awaitedAssistantUserId?: string;
};

export type DispatchPlan =
  /** Broadcast fired to external assistants but Cinatra is paused — nothing more to do locally. */
  | { kind: "none" }
  /** Only external assistants are active — show the waiting indicator and arm the takeover timer. */
  | { kind: "wait-external"; handle: string; answerFrom?: string }
  /** Dispatch the Cinatra/built-in stream. */
  | { kind: "stream"; endpoint: string; authorUserId?: string };

/**
 * Whether the wait for an outside assistant is over. With `answerFrom`: when that one has
 * answered below the message, whoever else answered there, or when the page does not show
 * the message any more. Without: when the last message is an answer.
 */
export function isWaitOver(messages: readonly UiMessage[], wait: { messageId: string; answerFrom?: string }): boolean {
  if (!wait.answerFrom) return messages[messages.length - 1]?.role === "assistant";
  const at = messages.findIndex((m) => m.id === wait.messageId);
  return at < 0 || messages.slice(at + 1).some((m) => m.role === "assistant" && m.authorUserId === wait.answerFrom);
}

/**
 * Derive the dispatch plan from a routing result. `nextActiveHandle` is the
 * handle AFTER applying the routing result to component state (the caller
 * computes it the same way it always did); `fallbackHandle` mirrors the
 * `?? activeHandle ?? "the assistant"` chain of the original code.
 */
export function resolveDispatchPlan(
  routing: MessageRoutingResult,
  nextActiveHandle: string | undefined,
): DispatchPlan {
  if (routing.isBroadcast && !routing.shouldCallLlm) {
    return { kind: "none" };
  }
  if (!routing.shouldCallLlm && !routing.isBroadcast) {
    return {
      kind: "wait-external",
      handle: nextActiveHandle ?? routing.activeHandle ?? "the assistant",
      ...(routing.awaitedAssistantUserId ? { answerFrom: routing.awaitedAssistantUserId } : {}),
    };
  }
  if (routing.shouldCallLlm) {
    return {
      kind: "stream",
      endpoint: routing.chatEndpoint ?? "/api/assistants/chat",
      // A declared host-runtime assistant streams attributed to its own
      // principal; otherwise the HOST Cinatra reply carries the Cinatra principal
      // (P2.4 attribution).
      authorUserId: routing.hostRuntimeMention?.assistantUserId ?? routing.hostAssistantUserId,
    };
  }
  // shouldCallLlm=false + isBroadcast=true is covered by the first branch;
  // this fall-through cannot be reached but keeps the function total.
  return { kind: "none" };
}
