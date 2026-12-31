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
 * Write on the just-sent user message whom it asks. The next save brings the names, and
 * the server marks the message for them (cinatra#7877). `askedBy` is the person who sent
 * it: the page keeps that too, for the case that somebody else is signed in at a later
 * save. Pure (prev) => next transform.
 */
export function applyExternalMentionsToMessages(
  prev: UiMessage[],
  userMessageId: string,
  externalMentions: Mention[],
  askedBy?: string,
): UiMessage[] {
  return prev.map((m) =>
    m.id === userMessageId ? { ...m, mentions: externalMentions, ...askedByOf(externalMentions, askedBy) } : m,
  );
}

const askedByOf = (mentions: Mention[], askedBy?: string): Pick<UiMessage, "askedBy"> =>
  askedBy ? { askedBy: Object.fromEntries(mentions.map((mention) => [mention.assistantUserId, askedBy])) } : {};

/**
 * Attach the mention for a host-runtime assistant (a declared assistant whose
 * reply streams in-band, attributed to its own principal) so assistantHandleMap
 * resolves its handle → name. Pure (prev) => next transform.
 */
export function applyHostRuntimeMentionToMessages(
  prev: UiMessage[],
  userMessageId: string,
  hostRuntimeMention: Mention,
  askedBy?: string,
): UiMessage[] {
  return prev.map((m) =>
    m.id === userMessageId ? { ...m, mentions: [hostRuntimeMention], ...askedByOf([hostRuntimeMention], askedBy) } : m,
  );
}

/**
 * Attach a routing result's mention chips to the user message: the
 * external (webhook/mcp-poll) mentions the connector polls, then the in-band
 * host-runtime assistant's mention. These are mutually exclusive in practice (the
 * routing decision returns at most one), so order is immaterial. Pure transform —
 * shared by the send and edit paths.
 */
export function attachRoutingMentionsToMessage(
  prev: UiMessage[],
  userMessageId: string,
  routing: MessageRoutingResult,
): UiMessage[] {
  let next = prev;
  if (routing.externalMentions && routing.externalMentions.length > 0) {
    next = applyExternalMentionsToMessages(next, userMessageId, routing.externalMentions, routing.askedBy);
  }
  if (routing.hostRuntimeMention) {
    next = applyHostRuntimeMentionToMessages(next, userMessageId, routing.hostRuntimeMention, routing.askedBy);
  }
  return next;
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
  /** The person for whom this was answered, as the session says. */
  askedBy?: string;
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
};

export type DispatchPlan =
  /** Broadcast fired to external assistants but Cinatra is paused — nothing more to do locally. */
  | { kind: "none" }
  /** Only external assistants are active — show the waiting indicator and arm the takeover timer. */
  | { kind: "wait-external"; handle: string }
  /** Dispatch the Cinatra/built-in stream. */
  | { kind: "stream"; endpoint: string; authorUserId?: string };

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
