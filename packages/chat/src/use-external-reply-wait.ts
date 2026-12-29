// The wait for an assistant that answers through an outside service: who is
// waited for, in which conversation and for which message, and the takeover when
// it stays silent (cinatra#7877).
import { useEffect, useRef, useState } from "react";

import { applyExternalMentionsToMessages, EXTERNAL_TAKEOVER_MS } from "./chat-routing";
import type { Mention, UiMessage as Message } from "./types";

type Wait = {
  threadId: string | null;
  handle: string;
  /** The message that waits for its answer, and what is sent when Cinatra gives it. */
  promptId: string;
  contextMessages: Message[];
  boundCard?: { refs: string[]; focused: string | null };
  settled?: () => void;
};
type Page = {
  threadId: string | null;
  show: (handle: string | null) => void;
  takeOver: (wait: Wait) => void;
  /** Look again for messages that miss their mentions. */
  refresh: () => void;
};

// Outside the component, because the page can be mounted afresh while the reader
// stays: the first message changes the address, and when the server's answer to
// "who answers?" also renews the session cookie, the router rebuilds the page.
// The rebuilt page then shows the wait, can end it, and gives the answer.
const pages = new Set<Page>();
const waits = new Map<string | null, { wait: Wait; timer: number }>();
const takenBack = new Set<string>();
/** Message → the outside assistants that it asks. The service finds the message by
 *  them, so they must reach the list that is saved: a page that was rebuilt before
 *  they were known loads the message without them. */
const mentionsOf = new Map<string, { threadId: string | null; mentions: Mention[]; saved: boolean }>();
/** The message of each edit, and the messages that the edit removes. */
const edits = new Map<string, ReadonlySet<string>>();

const pagesOf = (threadId: string | null) => [...pages].filter((page) => page.threadId === threadId);

function endWait(threadId: string | null) {
  const open = waits.get(threadId);
  if (!open) return;
  clearTimeout(open.timer);
  waits.delete(threadId);
  pagesOf(threadId).forEach((page) => page.show(null));
}

/** Whether an edit removed this message, or a later edit replaced its own. */
export const isTakenBack = (messageId: string) => takenBack.has(messageId);

/** Keep the outside mentions of a message while a page shows its conversation. */
export function rememberMentions(threadId: string | null, messageId: string, mentions: Mention[] | undefined) {
  if (!mentions?.length || pagesOf(threadId).length === 0) return;
  mentionsOf.set(messageId, { threadId, mentions, saved: false });
  pagesOf(threadId).forEach((page) => page.refresh());
}

/** An edit begins: nobody may answer the messages it removes any more. */
export function takeBack(removed: ReadonlySet<string>, editedMessageId: string) {
  removed.forEach((id) => takenBack.add(id));
  // An earlier edit of the same messages can still be on its way: its message is
  // not in the list yet, so this edit cannot name it.
  for (const [id, removedByIt] of edits) {
    if ([...removedByIt].some((one) => removed.has(one))) takenBack.add(id);
  }
  edits.set(editedMessageId, removed);
  for (const [threadId, { wait }] of waits) if (isTakenBack(wait.promptId)) endWait(threadId);
}

/**
 * The messages whose outside mentions no save has carried yet. None while the
 * list still holds a message that an edit removes: that save would land behind
 * the one of the edit and bring the message back.
 */
export function mentionsToSave(messages: Message[]): string[] {
  if (messages.some(({ id }) => isTakenBack(id))) return [];
  return messages.filter(({ id, mentions }) => mentions?.length && mentionsOf.get(id)?.saved === false).map(({ id }) => id);
}

/** A save carries them now. The wait counts from the moment it has landed; when it fails, from its start. */
export function noteMentionSave(messageIds: string[], saved: Promise<void>) {
  for (const id of messageIds) mentionsOf.get(id)!.saved = true;
  if (messageIds.length === 0) return;
  saved.then(() => {
    for (const { wait, timer } of [...waits.values()]) {
      if (!messageIds.includes(wait.promptId)) continue;
      clearTimeout(timer);
      runWait(wait);
    }
  }, () => {});
}

function startExternalWait(wait: Wait) {
  const { threadId } = wait;
  if (isTakenBack(wait.promptId) || pagesOf(threadId).length === 0) return;
  endWait(threadId);
  pagesOf(threadId).forEach((page) => page.show(wait.handle));
  runWait(wait);
}

function runWait(wait: Wait) {
  const { threadId } = wait;
  const timer = window.setTimeout(() => {
    waits.delete(threadId);
    // Launch the stream FIRST: beginStream() registers the abort controller in the
    // render batch that clears the handle (no visible gap before the indicator).
    pagesOf(threadId)[0]?.takeOver(wait);
    pagesOf(threadId).forEach((page) => page.show(null));
  }, EXTERNAL_TAKEOVER_MS);
  waits.set(threadId, { wait, timer });
}

/** `takeOver` lets Cinatra answer the message that was waited for. */
export function useExternalReplyWait(
  activeThreadId: string | null,
  messages: Message[],
  takeOver: (wait: Wait) => void,
  setMessages: (threadId: string | null, update: (prev: Message[]) => Message[]) => void,
) {
  const [pendingExternalHandle, setPendingExternalHandle] = useState<string | null>(null);
  const [looked, setLooked] = useState(0);
  const takeOverRef = useRef(takeOver);
  useEffect(() => {
    takeOverRef.current = takeOver;
  });

  // The wait ends when no page shows its conversation any more: the reader left,
  // or opened another one. A page that is mounted afresh is there before the
  // microtask runs.
  useEffect(() => {
    const page: Page = {
      threadId: activeThreadId,
      show: setPendingExternalHandle,
      takeOver: (wait) => takeOverRef.current(wait),
      refresh: () => setLooked((n) => n + 1),
    };
    pages.add(page);
    page.show(waits.get(activeThreadId)?.wait.handle ?? null);
    return () => {
      pages.delete(page);
      queueMicrotask(() => {
        if (pagesOf(activeThreadId).length > 0) return;
        endWait(activeThreadId);
        for (const [id, kept] of mentionsOf) if (kept.threadId === activeThreadId) mentionsOf.delete(id);
      });
    };
  }, [activeThreadId]);

  useEffect(() => {
    for (const { id, mentions } of messages) {
      const kept = mentionsOf.get(id);
      if (!kept || mentions?.length || isTakenBack(id)) continue;
      kept.saved = false;
      setMessages(activeThreadId, (prev) => applyExternalMentionsToMessages(prev, id, kept.mentions));
    }
  }, [activeThreadId, messages, looked, setMessages]);

  // It ends as well when its answer arrives, from the assistant through the poll
  // or from Cinatra. A page that still loads the conversation says nothing yet.
  useEffect(() => {
    const promptId = waits.get(activeThreadId)?.wait.promptId;
    if (messages.at(-1)?.role === "assistant" && messages.some((m) => m.id === promptId)) endWait(activeThreadId);
  }, [activeThreadId, messages, pendingExternalHandle]);

  return { pendingExternalHandle, startExternalWait };
}
