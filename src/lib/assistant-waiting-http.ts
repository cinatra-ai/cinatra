import "server-only";
/**
 * What a person can do with the messages that wait in a conversation (cinatra#7965): read
 * them, add one, change it, delete it, or want it now. The routes under
 * `/api/assistants/threads/<threadId>/waiting` call this, and the chat endpoint for a new
 * message after a stop or an error.
 *
 * A PAGE ONLY STORES A WISH. The server alone sends, so every action that can let
 * something go ends with a look at what waits (`assistant-runtime/waiting-messages.ts`), and
 * nobody waits for that look.
 *
 * WHO MAY DO IT: whoever may ask for an answer here (`authorizeThreadForTurn`), asked at each
 * call, with the person and the organization of the session. A page can say neither. A person
 * who may not, a conversation that is not there and a message that does not wait get the same
 * reply. The window on a public site has no way in: its token is refused, also when the
 * browser has a cookie of ours.
 *
 * THE LIMITS of a message are those of the chat endpoint (`assistant-chat-message-schema.ts`).
 */
import { z } from "zod";

import { CONVERSATION_SLOT } from "@/lib/assistant-answer-store";
import { chatMessageSchema, MAX_NAME_LENGTH } from "@/lib/assistant-chat-message-schema";
import { authorizeThreadForTurn } from "@/lib/assistant-runtime/ag-ui-stream-route";
import { stopAnswer } from "@/lib/assistant-runtime/answer-run";
import { cardsFromBefore, cardWaitsFor } from "@/lib/assistant-runtime/waiting-cards";
import { lookSoon } from "@/lib/assistant-runtime/watch-waiting-messages";
import { reconstructThreadPayload } from "@/lib/assistant-thread-store";
import {
  addWaitingMessage, changeWaitingMessage, MAX_WAITING_MESSAGES, readLane, readWaiting, waitedBefore,
  type AddedMessage, type ChangedMessage, type WaitingChange, type WaitingLane,
} from "@/lib/assistant-waiting-store";
import { getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import { issueTurnLentActionGrant, type BoundCardClaim } from "@/lib/lifecycle/bound-card-binding";
import { isWidgetBranchRequest } from "@/lib/widget-conversation-door";

type Person = { userId: string; orgId: string | null };
type At<Params> = { params: Promise<Params> };
type Conversation = { threadId: string };
type OneMessage = Conversation & { messageId: string };

const name = z.string().min(1).max(MAX_NAME_LENGTH);
const newMessageSchema = z
  .object({
    message: chatMessageSchema.extend({ id: name, role: z.literal("user").optional() }).strict(),
    assistant: name.optional(),
    /** The message that shows the answer which the page sees running. */
    behind: name.nullish(),
  })
  .strict();
const changeSchema = z.union([
  z.object({ editing: z.enum(["begin", "renew", "leave"]), page: name }).strict(),
  z.object({ text: z.string(), page: name }).strict(),
]);
/** The answer that the page sees running, by its run or by the message that shows it. */
const sendSchema = z.object({ answer: name.nullish() }).strict();

const laneOf = (threadId: string): WaitingLane => ({ threadId, place: CONVERSATION_SLOT });

const nobody = () => Response.json({ error: "Unauthorized" }, { status: 401 });
const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
const badRequest = () => Response.json({ error: "Invalid waiting message request shape" }, { status: 400 });
/** Why something cannot be done now. The page shows the text, and knows the code. */
const CONFLICTS = {
  "several-assistants": "Several assistants answer in this conversation, so no message waits here.",
  "too-many": `${MAX_WAITING_MESSAGES} messages wait in this conversation already.`,
  "no-organization": "A message can wait only when an organization is chosen.",
  "being-edited": "Somebody changes this message now.",
  "already-sent": "This message was sent already.",
  "edit-lost": "This message was changed somewhere else in the meantime.",
} as const;
const conflict = (code: keyof typeof CONFLICTS) => Response.json({ error: CONFLICTS[code], code }, { status: 409 });

/** Null: nobody is signed in. `allowed` is false also when there is no such conversation. */
async function whoAsks(request: Request, threadId: string): Promise<(Person & { allowed: boolean }) | null> {
  const session = isWidgetBranchRequest(request) ? null : await getAuthSession();
  const userId = session?.user?.id;
  if (!userId) return null;
  const orgId = (session?.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId ?? null;
  const may = authorizeThreadForTurn({ threadId, callerId: userId, isAdmin: isPlatformAdmin(session), sessionOrgId: orgId });
  return { userId, orgId, allowed: may.ok && !may.needsStructuredRow };
}

type StoredConversation = { messages: Parameters<typeof cardsFromBefore>[0]["messages"]; several: boolean };
const readConversation = (threadId: string): StoredConversation => {
  const stored = reconstructThreadPayload(threadId);
  return { messages: (stored?.messages ?? []) as StoredConversation["messages"], several: stored?.slackMode === true };
};

/** GET: the messages that wait, in their order, and why they do. */
export async function handleReadWaiting(request: Request, { params }: At<Conversation>): Promise<Response> {
  const { threadId } = await params;
  const person = await whoAsks(request, threadId);
  if (!person) return nobody();
  if (!person.allowed) return notFound();
  const { messages, hold, sendNext } = await readWaiting(laneOf(threadId));
  return Response.json({
    hold,
    messages: messages.map(({ id, content, askedByUserId, assistant, beingEdited, refused }) => ({
      message: content, askedByUserId, assistant, beingEdited, refused, next: id === sendNext,
    })),
  });
}

/** POST: a new message. With `behind` it shares the fate of that answer. Without it the
 *  person goes on, also after a stop or an error, and all are sent; at a card that is open
 *  for the others it waits with them. */
export async function handleAddWaiting(request: Request, { params }: At<Conversation>): Promise<Response> {
  const { threadId } = await params;
  const person = await whoAsks(request, threadId);
  if (!person) return nobody();
  const body = newMessageSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return badRequest();
  if (!person.allowed) return notFound();
  const conversation = readConversation(threadId);
  if (conversation.several) return conflict("several-assistants");
  return store({ ...body.data, threadId, person, conversation, behind: body.data.behind ?? null });
}

/** It is answered later, or was already. A page may send the same message twice. */
const accepted = (result: "added" | "waits-already" | "sent-already") => Response.json({ result }, { status: 202 });

async function store(input: {
  threadId: string;
  person: Person;
  conversation: StoredConversation;
  message: z.infer<typeof newMessageSchema>["message"];
  assistant?: string;
  behind: string | null;
}): Promise<Response> {
  const { threadId, person, message, behind } = input;
  // The server would refuse it at every look, so the person hears it now.
  if (!person.orgId) return conflict("no-organization");
  const knownCards = await cardsFromBefore({ threadId, messages: input.conversation.messages, behind });
  // Asked after the cards were read: one that opens in between still holds them.
  const atCard = behind === null && (await fateOfWaiting(threadId, input.conversation)) === "at a card";
  const result: AddedMessage = await addWaitingMessage({
    ...laneOf(threadId), id: message.id, content: message, behind,
    askedByUserId: person.userId, askedInOrgId: person.orgId,
    // The name in the form in which it is looked up, so that one assistant is one group.
    assistant: input.assistant?.trim().toLowerCase() || null,
    knownCards: atCard ? null : knownCards,
  });
  if (result === "gone") return notFound();
  if (result === "too-many") return conflict(result);
  lookSoon(laneOf(threadId));
  return accepted(result);
}

/** PATCH: a page changes the message, renews that, leaves it, or saves the new text. */
export async function handleChangeWaiting(request: Request, { params }: At<OneMessage>): Promise<Response> {
  const at = await params;
  const person = await whoAsks(request, at.threadId);
  if (!person) return nobody();
  const body = changeSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return badRequest();
  const wanted = body.data;
  return change(at, person, wanted.page, "text" in wanted
    ? { kind: "save", text: wanted.text, userId: person.userId, orgId: person.orgId }
    : { kind: wanted.editing === "begin" ? "edit" : wanted.editing });
}

/** DELETE, with `?page=` when that page changes the message now. */
export async function handleDeleteWaiting(request: Request, { params }: At<OneMessage>): Promise<Response> {
  const at = await params;
  const person = await whoAsks(request, at.threadId);
  if (!person) return nobody();
  return change(at, person, new URL(request.url).searchParams.get("page") ?? "", { kind: "delete" });
}

/** POST .../send: this one next, alone, whatever holds the others. The answer that the page
 *  names is told to stop, and no other: when the page asks again, one that began after the
 *  click can have the place, perhaps the answer to this very message. */
export async function handleSendWaiting(request: Request, { params }: At<OneMessage>): Promise<Response> {
  const at = await params;
  const person = await whoAsks(request, at.threadId);
  if (!person) return nobody();
  const body = sendSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return badRequest();
  const { answer } = body.data;
  return change(at, person, "", { kind: "send-now" }, async () => {
    if (answer) await stopAnswer({ threadId: at.threadId, answer });
  });
}

async function change(
  { threadId, messageId }: OneMessage,
  person: Person & { allowed: boolean },
  page: string,
  wanted: WaitingChange,
  then?: () => Promise<void>,
): Promise<Response> {
  if (!person.allowed) return notFound();
  const lane = laneOf(threadId);
  const result: ChangedMessage = await changeWaitingMessage({ ...lane, id: messageId, page, change: wanted });
  if (result === "not-waiting") return notFound();
  if (result !== "done") return conflict(result);
  await then?.();
  // While a page changes a message, nothing can be sent that could not be sent before.
  if (wanted.kind !== "edit" && wanted.kind !== "renew") lookSoon(lane);
  return new Response(null, { status: 204 });
}

/**
 * A new message at the chat endpoint, in a conversation in which messages wait. When a stop or
 * an error holds them, or a page changes one, it goes behind them, and all are sent as every
 * message that waited. Null: it is answered alone and at once, as always.
 *
 * AT AN OPEN CARD IT IS ANSWERED ALONE, and the others go on waiting for the card. So is a
 * message that answers a card itself: no word that waited may stand in a turn that can
 * press its buttons.
 */
export async function goBehindWaiting(input: Person & {
  threadId: string;
  messages: z.infer<typeof chatMessageSchema>[];
  assistant?: string;
  answer?: { promptMessageId?: string | null };
  boundCard: BoundCardClaim | null;
}): Promise<Response | null> {
  const { threadId, userId, orgId, answer, boundCard } = input;
  const id = answer?.promptMessageId;
  const written = input.messages.at(-1);
  // A saved form asks for an answer without a new message.
  if (!id || written?.role !== "user" || !orgId) return null;
  const conversation = readConversation(threadId);
  const takes = !conversation.several && (await fateOfWaiting(threadId, conversation)) === "goes along";
  // The page did not hear the reply and sends it again. It has its answer, or gets it. Asked
  // after the lane: when the same message is sent twice at once, the other one can have
  // stored it and the server can have sent it, and then nothing waits any more.
  const before = await waitedBefore(threadId, id);
  if (before) return accepted(before);
  if (!takes) return null;
  if (boundCard && (await answersCard({ claim: boundCard, userId, orgId, id, text: written.content }))) return null;
  return store({
    threadId, person: { userId, orgId }, conversation, behind: null, assistant: input.assistant,
    message: { ...written, id, role: "user" },
  });
}

/** What a new message of a person does with those that wait: it takes them along, or they stay
 *  at an open card. The card is asked for as the look does it: for the person whose message is
 *  the next one. */
async function fateOfWaiting(threadId: string, { messages }: StoredConversation): Promise<"nothing waits" | "goes along" | "at a card"> {
  const lane = await readLane(laneOf(threadId));
  const next = lane?.messages.find((message) => !message.refused);
  if (!lane || !next) return "nothing waits";
  // Also when no look has stored it yet.
  const ended = lane.hold === "stopped" || lane.hold === "error" || lane.stopped || lane.failed
    || lane.place === "lost" || lane.behind === "missing";
  if (ended || !next.askedInOrgId) return "goes along";
  const card = await cardWaitsFor({ threadId, messages, known: lane.knownCards, userId: next.askedByUserId, orgId: next.askedInOrgId });
  return card === null ? "goes along" : "at a card";
}

/** Whether this message is the answer to a card, by the rule of the turn itself. Nothing is
 *  stored, so the permission that it finds is worth nothing. A refusal ("several cards wait")
 *  belongs to the message, too. */
async function answersCard(input: {
  claim: BoundCardClaim; userId: string; orgId: string; id: string; text: string;
}): Promise<boolean> {
  const { grant, systemContext } = await issueTurnLentActionGrant({
    claim: input.claim, userId: input.userId, orgId: input.orgId, messageId: input.id, messageText: input.text,
    deps: { record: async () => true, sweep: async () => {} },
  });
  return grant !== null || systemContext !== "";
}
