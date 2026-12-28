"use client";

// The requests for the messages that wait in a conversation (cinatra#7966). The server
// stores them, says who may do what, and sends them (cinatra#7965). A page only asks.

import type { ConversationServiceTransport } from "./conversation-services";
import type { UiMessage } from "./types";

export type WaitingMessage = {
  message: Pick<UiMessage, "id" | "content" | "attachments">;
  /** Who wrote it, or changed it last. */
  askedByUserId: string;
  /** Whom it asks, or null when it names nobody. */
  assistant: string | null;
  /** A page changes it now. Until then nothing is sent by itself. */
  beingEdited: boolean;
  /** Its person had no right when it was to be sent. A change of its text asks again. */
  refused: boolean;
  /** "Send now" was pressed: it goes as soon as the running answer has stopped. */
  next: boolean;
};

export type Waiting = {
  /** Why nothing is sent by itself, or null. */
  hold: "stopped" | "error" | "card" | "unanswered" | null;
  messages: WaitingMessage[];
};

const REFUSALS = ["several-assistants", "too-many", "no-organization", "being-edited", "already-sent", "edit-lost"] as const;

/** `gone`: it does not wait, or the person cannot write here. `failed`: nobody knows if it
 *  was done. */
export type WaitingReply = "done" | "gone" | "failed" | (typeof REFUSALS)[number];

/** Each request may come twice: the server does it once. So a lost reply costs nothing. */
const TRIES = 3;
const BETWEEN_TRIES_MS = 1_000;
/** A request without a reply must not hold up those after it for ever. */
const LIMIT_MS = 15_000;

const addressOf = (threadId: string, messageId?: string) =>
  `/api/assistants/threads/${encodeURIComponent(threadId)}/waiting${messageId === undefined ? "" : `/${encodeURIComponent(messageId)}`}`;

/** Without a transport the cookie says who asks. The keys of a window are read at each try. */
const signed = (transport: ConversationServiceTransport | undefined, init: RequestInit): RequestInit => ({
  ...init,
  headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...transport?.authHeaders() },
  credentials: transport?.credentialsMode ?? "include",
  signal: AbortSignal.timeout(LIMIT_MS),
});

async function ask(address: string, transport: ConversationServiceTransport | undefined, init: RequestInit): Promise<WaitingReply> {
  for (let tried = 0; tried < TRIES; tried += 1) {
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, BETWEEN_TRIES_MS));
    const response = await fetch(address, signed(transport, init)).catch(() => null);
    if (response?.status === 202 || response?.status === 204) return "done";
    if (response?.status === 404) return "gone";
    if (response?.status === 400) return "failed";
    if (response?.status === 409) {
      const { code } = (await response.json().catch(() => ({}))) as { code?: unknown };
      return REFUSALS.find((refusal) => refusal === code) ?? "failed";
    }
  }
  return "failed";
}

/** Null: it could not be read. In a conversation that is not there, or in which the person
 *  cannot write, nothing waits. */
export async function readWaitingMessages(threadId: string, transport?: ConversationServiceTransport): Promise<Waiting | null> {
  try {
    const response = await fetch(addressOf(threadId), signed(transport, { cache: "no-store" }));
    if (response.status === 404) return { hold: null, messages: [] };
    if (response.status !== 200) return null;
    const { hold, messages } = (await response.json()) as Waiting;
    // What was refused waits for its person, and for no card.
    return { hold: messages.some(({ refused }) => !refused) ? hold : null, messages };
  } catch {
    return null;
  }
}

/** `behind`: the message that shows the answer which the page sees running. */
export type NewWaitingMessage = { message: WaitingMessage["message"]; behind: string | null; assistant?: string };

export function addWaitingMessage(
  threadId: string, { message: { id, content, attachments }, behind, assistant }: NewWaitingMessage, transport?: ConversationServiceTransport,
): Promise<WaitingReply> {
  return ask(addressOf(threadId), transport, {
    method: "POST",
    body: JSON.stringify({ message: { id, content, attachments }, behind, assistant }),
  });
}

export type WaitingChange =
  /** The page begins to change it, still does, or leaves it as it was. */
  | { editing: "begin" | "renew" | "leave" }
  | { text: string }
  | "delete"
  /** `answer`: the message that shows the answer which is to stop, or null. */
  | { sendNow: { answer: string | null } };

/** `page`: the name that a page gives itself. Only the page that changes a message can save it. */
export function changeWaitingMessage(
  threadId: string, messageId: string, page: string, change: WaitingChange, transport?: ConversationServiceTransport,
): Promise<WaitingReply> {
  const address = addressOf(threadId, messageId);
  // The person may close the page directly after the click. A browser takes only a short
  // body for that, so a new text goes without it.
  if (change === "delete") return ask(`${address}?page=${encodeURIComponent(page)}`, transport, { method: "DELETE", keepalive: true });
  if ("sendNow" in change) return ask(`${address}/send`, transport, { method: "POST", keepalive: true, body: JSON.stringify(change.sendNow) });
  return ask(address, transport, { method: "PATCH", keepalive: "editing" in change, body: JSON.stringify({ ...change, page }) });
}
