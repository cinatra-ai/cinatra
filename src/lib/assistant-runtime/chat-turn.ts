import "server-only";
/**
 * One turn of the signed-in chat, from data alone (cinatra#7965).
 *
 * The chat endpoint reads the request, the session and the conversation, and hands the
 * result in here. So the server can build the same turn for a stored person when no page
 * is open.
 */
import { withActorContext } from "@cinatra-ai/llm/actor-context";

import { runChatTurn } from "@/app/api/chat/runner";
import type { AnswerProducer } from "@/lib/assistant-runtime/answer-run";
import { resolveAssistantRuntimeConfigByPrincipal } from "@/lib/assistant-runtime/resolve-runtime-config";
import { runAssistantTurn, type ChatRequestMessage, type RunChatTurnArgs } from "@/lib/assistant-runtime/runtime";
import { isSelectedAssistantVisible, sessionSelectorCaller } from "@/lib/assistant-selector-audience";
import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveAssistantHandles } from "@/lib/better-auth-db";
import { outsideRequests } from "@/lib/outside-requests";

export type ChatTurnInput = {
  /** Under whose rights the turn runs. Verified by the caller. */
  person: {
    actorContext: ActorContext;
    userId: string;
    platformRole: "platform_admin" | "member";
    sessionOrgId: string | null;
  };
  threadId: string;
  messages: ChatRequestMessage[];
  /** The mention handle of the assistant, as it was sent. Undefined: @cinatra. */
  assistant: string | undefined;
  boundCard: NonNullable<RunChatTurnArgs["boundCard"]> | null;
  /** The server builds this turn by itself, for a person who asks nothing now. The
   *  request that we are perhaps in belongs to somebody else, so the turn runs outside
   *  of it. There is no session then, and an installed extension that reads its own
   *  settings, such as the key of the provider, takes the organization from there. So
   *  the turn has the frame of its person, where an extension looks first. */
  withoutSession?: boolean;
};

export type ChatTurn =
  | {
      ok: true;
      runProducer: AnswerProducer;
      /** The turn's PRODUCER, when the selector named one: recorded on the turn row so a
       *  recovered turn keeps its attribution (cinatra#2823 round 3). Null on the
       *  historical @cinatra binding, which names no assistant principal. */
      producerAssistantUserId: string | null;
    }
  /** `hidden`: this person has no such assistant. `broken`: the assistant is there, and its
   *  settings cannot be used. `unread`: a read of them failed, so nobody knows. A page gets
   *  one answer for all three. */
  | { ok: false; why: "hidden" | "broken" | "unread" };

/**
 * Producer selection (cinatra#1823, epic #1037 P4.1). ABSENT `assistant` keeps
 * the historical @cinatra binding (`runChatTurn`, byte-identical). A selector
 * resolves the target assistant's OWN runtime config from its PERSISTED sidecar
 * via the `assistant_user_id` link (the generalized resolution ladder) and
 * drives the SAME extracted runtime — so WordPress/Drupal (or any registered
 * assistant) are reachable here under the SAME authorization policy as @cinatra.
 * An unknown handle or an unresolvable/corrupt config fails CLOSED — never a
 * Cinatra fallback for a non-built-in principal.
 */
export async function prepareChatTurn(input: ChatTurnInput): Promise<ChatTurn> {
  if (!input.withoutSession) return chooseProducer(input);
  const turn = await outsideRequests(() => chooseProducer(input));
  if (!turn.ok) return turn;
  const { runProducer } = turn;
  return {
    ...turn,
    runProducer: (...args) =>
      outsideRequests(async () => withActorContext(input.person.actorContext, () => runProducer(...args))),
  };
}

async function chooseProducer(input: ChatTurnInput): Promise<ChatTurn> {
  const { threadId, messages, boundCard } = input;
  const { actorContext, userId, platformRole, sessionOrgId } = input.person;
  if (input.assistant === undefined) {
    return {
      ok: true,
      producerAssistantUserId: null,
      runProducer: (send, stopSignal, turnIdentity, beforeTool) =>
        runChatTurn({
          messages,
          actorContext,
          userId,
          platformRole,
          sessionOrgId,
          send,
          stopSignal,
          beforeTool,
          // cinatra#2240 — keys this turn's durable skill-delivery record.
          turnIdentity,
          // cinatra#2815 S3: the DURABLE thread identifier, so assigned-skill
          // delivery resolves this conversation's frozen assignment scopes. Without
          // it the runtime mints a per-turn binding, delivery finds no thread behind
          // that id, and every turn of every thread falls back to the narrowest
          // answer, losing the layers somebody granted the conversation.
          sessionId: threadId,
          // cinatra#2932 — the bound-card claim; re-checked inside the runtime.
          ...(boundCard ? { boundCard } : {}),
        }),
    };
  }

  const handle = input.assistant.trim().toLowerCase();
  const resolvedHandles = await resolveAssistantHandles([handle]);
  const assistantUserId = resolvedHandles.get(handle);
  if (!assistantUserId) return { ok: false, why: "hidden" };
  // AC#3 audience closure (cinatra#1875 W2). The picker surfaces the caller's
  // audience-visible set (the W1 reader); the chosen handle is re-resolved
  // actor+audience-scoped HERE so a forged out-of-audience selection 404-hides
  // instead of dispatching. The built-in @cinatra is always visible (the reader
  // unions it); an installed assistant is gated by its audience grants.
  if (
    !(await isSelectedAssistantVisible(
      assistantUserId,
      sessionSelectorCaller(userId, sessionOrgId, platformRole),
    ))
  ) {
    return { ok: false, why: "hidden" };
  }
  const resolved = await resolveAssistantRuntimeConfigByPrincipal({ assistantUserId, handle });
  if (!resolved.ok) return { ok: false, why: resolved.unread ? "unread" : "broken" };
  const runtimeConfig = resolved.runtimeConfig;
  return {
    ok: true,
    producerAssistantUserId: assistantUserId,
    runProducer: (send, stopSignal, turnIdentity, beforeTool) =>
      runAssistantTurn(runtimeConfig, {
        messages,
        actorContext,
        userId,
        platformRole,
        sessionOrgId,
        send,
        stopSignal,
        beforeTool,
        // cinatra#2240 — keys this turn's durable skill-delivery record.
        turnIdentity,
        // cinatra#2815 S3: the durable thread identifier, as above.
        sessionId: threadId,
      }),
  };
}
