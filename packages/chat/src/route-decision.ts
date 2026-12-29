/**
 * Pure message-ROUTING DECISION (cinatra#1875 W2, Epic #1873 — AC#2).
 *
 * The single decision that turns a message's audience-scoped mention
 * CLASSIFICATION (`./classify-mentions`) into a {@link MessageRoutingResult} the
 * `/chat` client consumes. It is the retirement site of the hardcoded
 * `chatgpt`/`gemini` routing that used to live in `actions.ts`: there is NO
 * literal-handle comparison here — an assistant dispatches because it is a
 * REGISTERED, IN-AUDIENCE assistant with a DECLARED delivery (via the
 * {@link planAssistantDispatch} planner), never because its handle is a known
 * built-in.
 *
 * Ruling (Epic #1873 plan-of-record, 2026-07-21, M1/M2): there is no built-in
 * assistant class and no `@chatgpt` token. The former `@chatgpt` built-in route
 * is GONE — an `@chatgpt` mention now resolves to nothing (delisted), so it is an
 * HONEST NO-RESPONDER (see the no-assistant branch), never a hidden route. The
 * OpenAI assistant returns as the `@openai` connector-backed package in W6.
 *
 * The two invariants held byte-for-byte from the retired `resolveMessageRouting`:
 *   - @cinatra is the implicit HOST DEFAULT — it is NOT run through the planner
 *     (it has no external delivery); a `@cinatra`-only message and a no-mention
 *     message both stream the host reply attributed to the Cinatra principal.
 *   - the broadcast branch (tagged participants, no explicit assistant mention)
 *     is unchanged.
 *
 * Ruling (cinatra#2935, lifecycle-b W5d): NO message routed through here ends
 * in silence any more. A scoped ref that misses the assistant registry — the
 * canonical agent-dispatch form — and an @-token that resolves to nothing at all
 * both take the host reply, exactly like a message with no mention. The turn
 * always answers; starting a named agent is something the conversation's
 * assistant does, so the message has to reach it.
 *
 * Everything said above about a message that names no assistant holds for a chat
 * of Cinatra. In a chat that belongs to another assistant, that one takes
 * Cinatra's place (cinatra#7877, `routeToOwnAssistant`).
 *
 * PURE given the classification + a delivery lookup + the pre-resolved Cinatra
 * host principal (all built server-side in `./server-audience-resolver`) — so the
 * whole routing decision is unit-testable without a DB, a session, or the network.
 */

import { assistantMentions, type MentionClassification } from "./classify-mentions";
import {
  planAssistantDispatch,
  HOST_RUNTIME_ENDPOINT,
  type AssistantDeliveryLookup,
} from "./dispatch-planner";
import type { MessageRoutingResult } from "./chat-routing";
import type { Mention } from "./types";

/** The builtin host's RESERVED display/alias token ("cinatra").
 *
 *  CRITICAL — this is NOT how the host is IDENTIFIED for routing. The registry
 *  mints the builtin's PRIMARY handle as `cinatra-2` (the bare `cinatra` is only a
 *  reserved ALIAS), so the audience resolver's `byHandle` returns the CANONICAL
 *  handle `cinatra-2` for a `@cinatra` mention. Identifying the host by
 *  `handle === "cinatra"` therefore MISSES the real host (cinatra#1875 W2 defect).
 *  The host is identified by PRINCIPAL — `assistantUserId === cinatraHostId` — the
 *  id `buildAudienceRoutingContext` supplies from the W1 reader's `isBuiltin` row.
 *
 *  This constant survives only as (a) the host-reply attribution/display handle
 *  (branded "Cinatra" by `assistant-display-name`), and (b) the legacy client
 *  pause SENTINEL — the pause UI keys an UNATTRIBUTED host message as the literal
 *  `"cinatra"` (`message.authorUserId ?? "cinatra"` in chat-messages-view), so the
 *  pause check accepts it IN ADDITION TO the principal id. */
export const CINATRA_HANDLE = "cinatra";

/** The broadcast context the `/chat` client passes from React state (tagged +
 *  paused participants + the id→handle map). Identical to the retired signature. */
export type RoutingBroadcastContext = {
  taggedAssistantUserIds: string[];
  pausedParticipants: string[];
  handleMap: Record<string, string>;
};

/** The assistant a conversation belongs to, when that is not Cinatra
 *  (cinatra#7877). `unavailable`: the person can not use it any more. */
export type ChatOwnAssistant =
  | { kind: "assistant"; assistantUserId: string; handle: string; packageName: string | null }
  /** With an id: the person may use the assistant, but not in the home of this chat. */
  | { kind: "unavailable"; assistantUserId?: string }
  /** The chat has no home that this person may use: nobody answers, whoever is named. */
  | { kind: "nobody" };

export type RouteDecisionInput = {
  /** The audience-scoped classification of the message's mention tokens. */
  classified: readonly MentionClassification[];
  /** The declared-delivery lookup for the classified assistants (from the W1
   *  registry entries). */
  deliveryFor: AssistantDeliveryLookup;
  /** The pre-resolved Cinatra host principal id (for host-reply attribution), or
   *  null when it is not yet seeded. */
  cinatraHostId: string | null;
  /** Who takes part and who is paused. Left out: nobody takes part, nobody is paused. */
  broadcastContext?: RoutingBroadcastContext;
  /** The assistant the chat belongs to; absent or null when it is Cinatra. */
  ownAssistant?: ChatOwnAssistant | null;
};

/** A push directive → a pending external mention (assistantUserId is what the
 *  poll/mentionState consumers key on; offset/length are unused there). */
function pushToMention(d: { handle: string; assistantUserId: string }): Mention {
  return { handle: d.handle, assistantUserId: d.assistantUserId, offset: 0, length: 0 };
}

/** The tagged participants that are not paused, as pending mentions. */
function activeParticipants(context: RoutingBroadcastContext | undefined): Mention[] {
  const paused = context?.pausedParticipants ?? [];
  return (context?.taggedAssistantUserIds ?? [])
    .filter((id) => !paused.includes(id))
    .map((id): Mention | null => {
      const handle = context?.handleMap[id];
      return handle ? { handle, assistantUserId: id, offset: 0, length: 0 } : null;
    })
    .filter((m): m is Mention => m !== null);
}

/** Whether Cinatra is paused in the conversation: under its principal id, or under the
 *  legacy literal that a reply without an author is paused under. A check of the literal
 *  alone would miss the pause of a reply that names its author. */
function cinatraIsPaused(context: RoutingBroadcastContext | undefined, cinatraHostId: string | null): boolean {
  const paused = context?.pausedParticipants ?? [];
  return paused.includes(CINATRA_HANDLE) || (cinatraHostId != null && paused.includes(cinatraHostId));
}

/**
 * A message that names no assistant, in the chat of an assistant that is not
 * Cinatra (cinatra#7877): that assistant answers, the way it does when it is
 * named, and so does every other participant that is not paused, each once.
 * Cinatra answers here only when it is named.
 */
function routeToOwnAssistant(
  own: ChatOwnAssistant,
  deliveryFor: AssistantDeliveryLookup,
  broadcastContext: RoutingBroadcastContext | undefined,
  cinatraPaused: boolean,
): MessageRoutingResult {
  // The turn goes out without a name. The server looks the assistant up again
  // and refuses the turn; nobody answers in its place.
  if (own.kind !== "assistant") return { shouldCallLlm: true };

  const others = activeParticipants(broadcastContext).filter(
    (m) => m.assistantUserId !== own.assistantUserId,
  );
  const broadcast = others.length > 0 ? { isBroadcast: true } : {};
  if (broadcastContext?.pausedParticipants.includes(own.assistantUserId)) {
    return {
      shouldCallLlm: false,
      isBroadcast: true,
      ...(others.length > 0 ? { externalMentions: others } : {}),
    };
  }
  const mention = pushToMention(own);
  if ((deliveryFor(own) ?? "host-runtime") !== "host-runtime") {
    // Not a broadcast, whoever else takes part: a broadcast is not waited for, and
    // Cinatra goes on for an assistant of the chat that stays silent.
    return {
      shouldCallLlm: false,
      activeHandle: own.handle,
      externalMentions: [mention, ...others],
      awaitedAssistantUserId: own.assistantUserId,
      hostMayStepIn: !cinatraPaused,
    };
  }
  return {
    shouldCallLlm: true,
    activeHandle: own.handle,
    chatEndpoint: HOST_RUNTIME_ENDPOINT,
    hostRuntimeMention: mention,
    ...(others.length > 0 ? { externalMentions: others } : {}),
    ...broadcast,
  };
}

/**
 * Decide the routing for one message. See the module header for the invariants.
 * Pure.
 */
export function decideMessageRouting(input: RouteDecisionInput): MessageRoutingResult {
  const { classified, deliveryFor, cinatraHostId, broadcastContext, ownAssistant } = input;
  const assistants = assistantMentions(classified);
  const cinatraPaused = cinatraIsPaused(broadcastContext, cinatraHostId);

  // Named or not, the assistant of a chat that this person may not use does not answer.
  // The turn goes out without a name, and the server refuses it: nobody is told.
  if (ownAssistant?.kind === "nobody") return { shouldCallLlm: true };
  if (ownAssistant?.kind === "unavailable" && assistants.some((a) => a.assistantUserId === ownAssistant.assistantUserId)) {
    return { shouldCallLlm: true };
  }

  if (assistants.length > 0) {
    // @cinatra is the host default, NOT a planner directive — split it out so the
    // planner sees only the DECLARED (external-capable) assistants. The host is
    // identified by its PRINCIPAL (`assistantUserId === cinatraHostId`), NEVER by
    // handle-string equality with "cinatra": the registry mints the builtin's
    // primary handle as `cinatra-2` and the bare `cinatra` is only a reserved
    // alias, so a `@cinatra` mention classifies with the CANONICAL handle
    // `cinatra-2` — a handle-string match would miss it and mis-route the host
    // default through the planner as a declared host-runtime dispatch
    // (cinatra#1875 W2 defect).
    const isHost = (c: MentionClassification): boolean =>
      c.kind === "assistant" && cinatraHostId != null && c.assistantUserId === cinatraHostId;
    const cinatra = assistants.find((a) => cinatraHostId != null && a.assistantUserId === cinatraHostId);
    const declaredClassified = classified.filter((c) => !isHost(c));
    const plan = planAssistantDispatch(declaredClassified, deliveryFor);
    const pushMentions = plan.push.map(pushToMention);

    if (plan.hostRuntime.length > 0) {
      // A DECLARED host-runtime assistant streams in-band over the unified AG-UI
      // producer endpoint — the GENERALIZED former built-in path, now attributed
      // to the assistant's OWN registry principal (never a hardcoded handle
      // table). Last mention wins the single in-band stream slot (mirrors the
      // retired lastExternal preference).
      //
      // The in-band stream occupies the message's single `mentions` slot (the UI
      // attaches `hostRuntimeMention` as the user message's sole mention), so we
      // do NOT ALSO surface co-mentioned webhook/mcp-poll pushes here — that would
      // hand the client a contradictory `mentions`/`mentionState` pair (the
      // host-runtime replace clobbers the push's id→handle mapping while its
      // pending state lingers). This matches the retired built-in branch, which
      // likewise took priority and did not co-dispatch externals. (@cinatra +
      // webhook — the common co-mention — is unaffected: it flows through the
      // `cinatra` branch below, which carries no `hostRuntimeMention`.)
      const active = plan.hostRuntime[plan.hostRuntime.length - 1];
      return {
        shouldCallLlm: true,
        activeHandle: active.handle,
        chatEndpoint: active.endpoint ?? HOST_RUNTIME_ENDPOINT,
        hostRuntimeMention: {
          handle: active.handle,
          assistantUserId: active.assistantUserId,
          offset: 0,
          length: 0,
        },
      };
    }

    if (cinatra) {
      // @cinatra present (with or without co-mentioned webhook assistants): the
      // host Cinatra reply streams, attributed to the Cinatra principal. Any
      // webhook/mcp-poll co-mentions persist pending. Byte-parity with the
      // retired L398-412 branch for the @cinatra-only case (pushMentions empty →
      // activeHandle "cinatra", no externalMentions, hostAssistantUserId set).
      return {
        shouldCallLlm: true,
        activeHandle: pushMentions[pushMentions.length - 1]?.handle ?? CINATRA_HANDLE,
        ...(pushMentions.length > 0 ? { externalMentions: pushMentions } : {}),
        ...(cinatra.assistantUserId ? { hostAssistantUserId: cinatra.assistantUserId } : {}),
        // Without a name the server would take the assistant of the chat.
        ...(ownAssistant ? { hostSelector: CINATRA_HANDLE } : {}),
      };
    }

    // Only webhook/mcp-poll declared assistants (no @cinatra, no host-runtime):
    // persist pending and show the wait-external indicator (Cinatra takeover on
    // timeout). Byte-parity with the retired allExternal branch.
    return {
      shouldCallLlm: false,
      activeHandle: pushMentions[pushMentions.length - 1]?.handle,
      externalMentions: pushMentions,
    };
  }

  // No in-audience assistant mention: the chat's own assistant answers.
  if (ownAssistant) return routeToOwnAssistant(ownAssistant, deliveryFor, broadcastContext, cinatraPaused);

  const tagged = broadcastContext?.taggedAssistantUserIds ?? [];

  if (tagged.length > 0) {
    // Broadcast: fire every non-paused tagged assistant; Cinatra also replies
    // unless paused. Unchanged from the retired broadcast branch (the
    // silent-reply-bug fix: an explicit human/unresolved mention still honors
    // pausedParticipants + taggedAssistantUserIds).
    const externalMentions = activeParticipants(broadcastContext);
    const hostId = cinatraPaused ? null : cinatraHostId;
    return {
      shouldCallLlm: !cinatraPaused,
      externalMentions: externalMentions.length > 0 ? externalMentions : undefined,
      isBroadcast: true,
      ...(hostId ? { hostAssistantUserId: hostId } : {}),
    };
  }

  // THE NO-ANSWER RULE IS GONE (cinatra#2935, lifecycle-b W5d).
  //
  // From the plan (PLAN: Agents Lifecycle (B), section 4):
  //
  //   "The rule that ended a turn with no answer at all when a message named
  //    only an agent | The turn always answers. You get a reply and the run's
  //    card, never silence — the naming half is outside this plan."
  //
  // What stood here were TWO branches with the same answer available to them and
  // only one of them taking it (convergence round 1, finding 4). The
  // `agent-dispatch` arm ALREADY streamed the host reply — it was added so the
  // canonical `use @cinatra-ai/<slug>` form would at least reach the server-side
  // pre-router that has now been removed. Beneath it sat the no-assistant
  // short-circuit, `{ shouldCallLlm: false, isBroadcast: true }`, and THAT is the
  // rule that ended a turn in silence: the message posted and nothing streamed
  // at all.
  //
  // The short-circuit is gone and the arm above it has nothing left to be an
  // exception to, so both collapse into the default: the host Cinatra assistant
  // replies. A person who names an agent gets a reply and the run's
  // card because the assistant starts the agent itself; a person who names a
  // delisted handle or tags a human gets an answer rather than a message that
  // vanishes. Nothing about the CLASSIFIER changes, and nothing here decides
  // WHO a message is addressed to — that is the addressing work outside this
  // plan (the plan's own "One boundary"). This branch only stops the page from
  // answering — or refusing to answer — before the assistant has seen the
  // message.
  //
  // Deliberately NOT `isBroadcast`: nothing was tagged, and one mention token
  // does not trip `shouldEnterSlackModeOnSend`, so message parts and the
  // inline run card survive in the default layout.

  // Default: no @-mention at all → the host Cinatra assistant replies, attributed
  // to the Cinatra principal (byte-parity with the retired L448-450 default).
  return {
    shouldCallLlm: true,
    ...(cinatraHostId ? { hostAssistantUserId: cinatraHostId } : {}),
  };
}
