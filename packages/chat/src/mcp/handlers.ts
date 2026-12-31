import "server-only";

// cinatra#1037 P5.6 PR2 CUTOVER — final teardown (owner ruling 2026-07-21).
//
// The broad public chat-thread primitives (chat_thread_list/get/send/update and
// chat_thread_pause/resume) are RETIRED, and the in-process host-CLI bridge that
// lived inside chat_thread_send is deleted with them. Per the Epic #1873
// plan-of-record (2026-07-21), /chat routing is now DECLARATION-DRIVEN with no
// built-in assistant class and no hardcoded handle table (cinatra#1875 W2 AC#2):
// the former built-in routes are retired from /chat, and each assistant returns
// as a connector-API extension package under the assistants epic (the OpenAI
// assistant as @openai in W6), not via an interim in-process bridge. No
// backward-compat alias.
//
// Only the TWO narrow external-assistant reply primitives survive, both reading
// the AUTHORITATIVE structured store (never the legacy chat_threads table):
//   - chat_mentions_poll  → scanPendingMentionsForAssistant
//   - chat_mention_reply  → reconstructThreadPayload + answerWaitingMention
import {
  answerWaitingMention,
  questionOf,
  reconstructThreadPayload,
  scanPendingMentionsForAssistant,
} from "@/lib/assistant-thread-store";
import { resolveActorFromRequest } from "./actor-context";
import type { ChatThread } from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PrimitiveRequest<T = Record<string, unknown>> = {
  primitiveName: string;
  input: T;
  actor: { actorType: string; source: string; [key: string]: unknown };
  mode: string;
};

// ---------------------------------------------------------------------------
// chat_mentions_poll — poll the structured store for pending @mentions
// ---------------------------------------------------------------------------

async function handleChatMentionsPoll(
  request: PrimitiveRequest<{ since?: string; limit?: number }>,
): Promise<unknown> {
  const actor = await resolveActorFromRequest(request);
  if (actor.userType !== "assistant" || !actor.userId) {
    return { error: "chat_mentions_poll requires an assistant user context." };
  }

  const since = request.input?.since;
  const limit = Math.min(Math.max(request.input?.limit ?? 20, 1), 100);

  // Structured-store scan (cinatra#1037 P5.6 PR2 CUTOVER): enumerate durable-
  // content threads and collect user messages whose mentionState is 'pending'
  // for this assistant. Shape-exact replacement for the old
  // readChatThreadsFromDatabase() full-table scan.
  const items = scanPendingMentionsForAssistant(actor.userId, { since, limit });
  return { items, total: items.length, hasMore: false };
}

// ---------------------------------------------------------------------------
// chat_mention_reply — the NARROW mention-reply primitive (cinatra#1037 P5.6
// PR2 CUTOVER).
//
// Reply into the MENTIONED thread ONLY: (threadId, messageId, message) — append
// the assistant's reply to the exact user message that @mentioned it and mark
// that mention handled.
//
// AUTHZ = THE MENTION'S AUDIENCE. Authorization is conferred SOLELY by the
// pending mention: the transport-verified assistant must have a 'pending'
// mentionState entry on EXACTLY this (threadId, messageId) user message. No
// thread-ownership/grant is consulted or granted — a handled/absent/foreign
// mention is rejected. There is NO self-asserted clientId fallback; a human or
// unauthenticated caller is rejected.
//
// The thread is read from the AUTHORITATIVE structured store
// (reconstructThreadPayload) to say why a reply is refused. Whether the mention
// still waits is decided where the reply is stored: `answerWaitingMention` takes
// the mark and stores the reply in one statement, so of two replies at the same
// moment one is stored and the other is told that the mention was answered
// (cinatra#7877). No LLM call — the assistant supplied the text.
// ---------------------------------------------------------------------------

async function handleChatMentionReply(
  request: PrimitiveRequest<{ threadId?: string; messageId?: string; message?: string }>,
): Promise<unknown> {
  const { threadId, messageId, message } = request.input ?? {};
  if (!threadId || typeof threadId !== "string") return { error: "threadId is required." };
  if (!messageId || typeof messageId !== "string") return { error: "messageId is required." };
  if (!message || typeof message !== "string") return { error: "message is required." };

  const actor = await resolveActorFromRequest(request);
  if (actor.userType !== "assistant" || !actor.userId) {
    return {
      error:
        "chat_mention_reply requires an authenticated assistant identity (client_credentials).",
    };
  }

  const assistantUserId = actor.userId;
  // What waits for the answer: another text under the same id is another question.
  let question = "";
  /** Why the mention is not waiting for this assistant, or null when it is. */
  const refusal = (): string | null => {
    const thread = reconstructThreadPayload(threadId) as unknown as ChatThread | null;
    if (!thread) return `Thread not found: ${threadId}`;
    // Audience authz: a PENDING mention for THIS assistant on THIS exact message.
    const target = thread.messages?.find((m) => m.id === messageId && m.role === "user");
    const state = target?.mentionState?.[assistantUserId];
    const asked = target ? questionOf(target) : null;
    if (asked !== null && state === "pending") {
      question = asked;
      return null;
    }
    return state === "handled"
      ? `The mention on message ${messageId} in thread ${threadId} was answered already.`
      : `No pending mention for this assistant on message ${messageId} in thread ${threadId}.`;
  };
  const refused = refusal();
  if (refused) return { error: refused };

  const transportOrgId = (request.actor as Record<string, unknown>)?.orgId;
  const stored = answerWaitingMention({
    threadId,
    messageId,
    question,
    assistantUserId,
    text: message,
    orgId: typeof transportOrgId === "string" ? transportOrgId : null,
  });
  if (!stored) {
    return { error: refusal() ?? `The reply to message ${messageId} in thread ${threadId} was not stored.` };
  }

  return { threadId, messageId, handled: true, assistantMessage: message };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export function createChatPrimitiveHandlers(): Record<
  string,
  (request: unknown) => Promise<unknown>
> {
  return {
    chat_mentions_poll: (req) =>
      handleChatMentionsPoll(req as PrimitiveRequest<{ since?: string; limit?: number }>),
    // Narrow mention-reply primitive (cinatra#1037 PR2 CUTOVER): reply into the
    // mentioned thread ONLY; authz = the pending mention's audience.
    chat_mention_reply: (req) =>
      handleChatMentionReply(
        req as PrimitiveRequest<{ threadId?: string; messageId?: string; message?: string }>,
      ),
  };
}
