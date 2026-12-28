import "server-only";
/**
 * Sends the messages that wait in a conversation (cinatra#7965).
 *
 * THE LOOK. One function decides whether something is sent now. The end of an answer calls
 * it, each action of a person, and a timer. It keeps nothing in memory: it reads the lane,
 * takes one step, and reads again. A step holds only while the lane is as it was read, so
 * many looks at the same moment, on many servers, send a message once.
 *
 * IT RUNS OUTSIDE OF EVERY REQUEST. The end of an answer to A, or a click of A, can start
 * the answer to B. In the request of A it would find the session of A.
 *
 * WHAT IT CANNOT KNOW, IT DOES NOT DECIDE. A read that fails stores nothing, and the timer
 * looks again. Only a clear "no" refuses a message or holds the lane.
 *
 * AN OPEN CARD HOLDS THEM until the person has answered it (`waiting-cards.ts`). Only "Send
 * now" goes before it, and then the card goes on holding the others.
 *
 * AN ASSISTANT FROM OUTSIDE ANSWERS ON ITS OWN ROAD (`outside-answer.ts`). The messages are
 * handed over to it, and the next ones wait for its reply, but only for a time.
 *
 * THE MESSAGES ARE NEVER THE ANSWER TO A CARD. Their turn names no card, and without one the
 * server gives no permission to press its buttons.
 */
import { randomUUID } from "node:crypto";

import { withActorContext } from "@cinatra-ai/llm/actor-context";

import { describeLlmRuntimeUnavailability, type ChatRequestMessage } from "@/app/api/chat/runner";
import { closeLostAnswers, handOverWaitingMessages, sendWaitingMessages } from "@/lib/assistant-answer-store";
import { runAnswer } from "@/lib/assistant-runtime/answer-run";
import { rightsOfAsker } from "@/lib/assistant-runtime/asker-rights";
import { prepareChatTurn, type ChatTurn } from "@/lib/assistant-runtime/chat-turn";
import { amongFewReads, ManyReads } from "@/lib/assistant-runtime/few-reads";
import { outsideAssistant } from "@/lib/assistant-runtime/outside-answer";
import { cardWaitsFor, stillWaits } from "@/lib/assistant-runtime/waiting-cards";
import { reconstructThreadPayload, touchAssistantThread } from "@/lib/assistant-thread-store";
import {
  holdLane, readLane, refuseWaitingMessages, type Lane, type LaneHold, type WaitingLane, type WaitingMessage,
} from "@/lib/assistant-waiting-store";
import { outsideRequests } from "@/lib/outside-requests";

/** Each step that is lost means that somebody else changed the lane, so many are a defect. */
const MAX_STEPS = 100;

export type Step =
  | { do: "rest" }
  | { do: "hold"; hold: LaneHold | null }
  | { do: "close-lost" }
  /** `ordered`: the person wants it now, whatever holds the others. */
  | { do: "send"; messages: WaitingMessage[]; ordered?: true };

const REST: Step = { do: "rest" };

/** One answer has one person, one organization and one assistant. */
const sameGroup = (a: WaitingMessage, b: WaitingMessage): boolean =>
  a.askedByUserId === b.askedByUserId && a.askedInOrgId === b.askedInOrgId && a.assistant === b.assistant;

/** What to do with a lane now. The first line that fits counts. */
export function nextStep(lane: Lane): Step {
  const messages = lane.messages.filter((message) => !message.refused);
  if (messages.length === 0) return REST;
  const heldForPerson = lane.hold === "stopped" || lane.hold === "error";
  /** "Send now" is an order of the person, so only an answer that has the place holds it. */
  const ordered = messages.find((message) => message.id === lane.sendNext);

  // The page saw an answer that has no row yet. Its question goes first.
  if (lane.behind === "awaited") return REST;
  if (lane.behind === "missing" && !ordered) {
    return heldForPerson || lane.hold === "unanswered" ? REST : { do: "hold", hold: "unanswered" };
  }
  if (lane.behind === "began" && lane.hold === "unanswered") return { do: "hold", hold: null };

  if (lane.place === "taken") return REST; // Its end looks again.
  if (lane.place === "lost") return { do: "close-lost" };
  // Nothing of ours runs that "Send now" could stop.
  if (lane.outside) return REST;

  if (ordered) return ordered.beingEdited ? REST : { do: "send", messages: [ordered], ordered: true };
  if (lane.stopped && lane.hold !== "stopped") return { do: "hold", hold: "stopped" };
  if (heldForPerson) return REST;
  if (lane.failed) return { do: "hold", hold: "error" };
  // Also a refused one: when it is saved, it is sent in its place among them.
  if (lane.messages.some((message) => message.beingEdited)) return REST;

  const other = messages.findIndex((message) => !sameGroup(message, messages[0]!));
  return { do: "send", messages: other < 0 ? messages : messages.slice(0, other) };
}

/** Send what can be sent in a lane now. It never rejects: what fails is looked at again. */
export async function lookAtWaiting(lane: WaitingLane): Promise<void> {
  try {
    await outsideRequests(() => look(lane));
  } catch (err) {
    // A busy server is no fault. The timer looks again.
    if (err instanceof ManyReads) return;
    console.error(`[waiting-messages] the look at ${lane.threadId} failed:`, err instanceof Error ? err.message : err);
  }
}

async function look(lane: WaitingLane): Promise<void> {
  for (let steps = 0; steps < MAX_STEPS; steps += 1) {
    const state = await readLane(lane);
    const step = state ? nextStep(state) : REST;
    if (!state || step.do === "rest") return;
    if (step.do === "close-lost") await closeLostAnswers(lane.threadId);
    else if (step.do === "hold") await holdLane(lane, state.version, step.hold);
    else if (await send(lane, state, step)) return;
  }
  throw new Error("somebody else changed it all the time");
}

/** Send messages of one person, or store why they cannot be sent. False: look again. */
async function send(lane: WaitingLane, state: Lane, { messages, ordered }: Extract<Step, { do: "send" }>): Promise<boolean> {
  const { threadId, place } = lane;
  const { askedByUserId, askedInOrgId, assistant } = messages[0]!;
  const refuse = async () => {
    const all = state.messages.filter((message) => sameGroup(message, messages[0]!)).map(({ id }) => id);
    await refuseWaitingMessages(lane, state.version, all);
    return false;
  };
  const hold = async () => {
    await holdLane(lane, state.version, "error");
    return false;
  };

  // The rights and the conversation are read synchronously, and a card can wait for days.
  const { heldBy } = state;
  if (!ordered && heldBy !== null && askedInOrgId
    && (await amongFewReads(() => stillWaits(heldBy, { userId: askedByUserId, orgId: askedInOrgId })))) {
    return holdLane(lane, state.version, "card");
  }

  const person = await amongFewReads(() => rightsOfAsker({ userId: askedByUserId, orgId: askedInOrgId, threadId }));
  if (!person || !askedInOrgId) return refuse();
  const before = (reconstructThreadPayload(threadId)?.messages ?? []) as StoredMessage[];
  const cards = { threadId, messages: before, known: state.knownCards, userId: askedByUserId, orgId: askedInOrgId };
  const card = ordered ? null : await amongFewReads(() => cardWaitsFor(cards));
  if (card !== null) return holdLane(lane, state.version, "card", { card, rows: state.rows });

  const waited = {
    threadId, slot: place, version: state.version, answers: state.answers, newestAnswer: state.newestAnswer,
    messageIds: messages.map(({ id }) => id), after: lastQuestion(before, state.lastQuestion),
  };
  // It needs no provider of ours.
  const outside = assistant === null ? null : await amongFewReads(() => outsideAssistant(assistant, person));
  if (outside) {
    if (!(await handOverWaitingMessages({ ...waited, to: outside }))) return false;
    touchAssistantThread(threadId);
    return true;
  }

  // The connector of the provider takes the organization of its settings from this frame. A
  // provider that does not reply keeps no connection to the database, so it takes no place.
  if (await withActorContext(person.actorContext, describeLlmRuntimeUnavailability)) return hold();

  const turn: ChatTurn = await amongFewReads(() => prepareChatTurn({
    person,
    threadId,
    messages: [...before.map(asAsked), ...messages.map(({ content }) => ({ ...asAsked(content as StoredMessage), role: "user" as const }))],
    assistant: assistant ?? undefined,
    boundCard: null,
    withoutSession: true,
  }));
  if (!turn.ok) {
    if (turn.why === "unread") throw new Error("the settings of the assistant could not be read");
    return turn.why === "hidden" ? refuse() : hold();
  }

  const claimed = await sendWaitingMessages({ ...waited, assistantUserId: turn.producerAssistantUserId, messageId: randomUUID() });
  if (!claimed) return false;
  runAnswer({ ...claimed, threadId, produce: turn.runProducer });
  touchAssistantThread(threadId);
  return true;
}

type StoredMessage = Partial<ChatRequestMessage> & { id?: string };

/** A stored message as a page hands it to the assistant. */
const asAsked = ({ role, content, attachments }: StoredMessage): ChatRequestMessage => ({
  role: role === "assistant" ? "assistant" : "user",
  content: content ?? "",
  ...(attachments && attachments.length > 0 ? { attachments } : {}),
});

/** The place of what is sent now. The page can still be saving the question of the last
 *  answer: then the row of that answer is the only one that knows it. */
const lastQuestion = (messages: StoredMessage[], ofNewestAnswer: string | null): string | null =>
  ofNewestAnswer !== null && !messages.some(({ id }) => id === ofNewestAnswer)
    ? ofNewestAnswer
    : (messages.findLast(({ role }) => role === "user")?.id ?? null);
