"use client";

// What waits in a conversation, as every page shows it (cinatra#7966): the pages of the
// application, a second tab, and the window on a website.
//
// THE LIST OF THE SERVER IS THE ONLY ONE. A page never adds a message to it by itself. It
// asks, looks again, and shows what it sees. So all pages show the same, also after a
// reload, and a message that waits is never in the conversation that a page saves.

import { useEffect, useMemo, useSyncExternalStore } from "react";

import { generateId } from "./ag-ui-chat-client";
import type { ConversationServiceTransport } from "./conversation-services";
import {
  addWaitingMessage, changeWaitingMessage, readWaitingMessages,
  type NewWaitingMessage, type Waiting, type WaitingChange, type WaitingReply,
} from "./waiting-messages-client";

const BETWEEN_LOOKS_MS = 3_000;
/** The server holds a change for two minutes. A tab in the background may run its timers
 *  only once a minute. */
const BETWEEN_RENEWALS_MS = 30_000;

const NOTHING: Waiting = { hold: null, messages: [] };

/** Each one ends after a new look, so the list already shows what was done. */
export type WaitingActions = {
  /** They are stored in the order of the calls. The same message keeps its id when it is
   *  sent again after `failed`: the server may have it. */
  add: (message: NewWaitingMessage) => Promise<WaitingReply>;
  /** Nothing is sent by itself until `saveEdit` is done or `leaveEdit` is called. */
  beginEdit: (messageId: string) => Promise<WaitingReply>;
  /** Unless it says `done`, the page keeps the text of the person. */
  saveEdit: (messageId: string, text: string) => Promise<WaitingReply>;
  leaveEdit: (messageId: string) => Promise<WaitingReply>;
  remove: (messageId: string) => Promise<WaitingReply>;
  /** `answer`: the message that shows the running answer. It stops, and no other one. */
  sendNow: (messageId: string, answer: string | null) => Promise<WaitingReply>;
};

type Page = {
  /** Null on the start page: there is no conversation yet, so nothing can wait in it. */
  threadId: string | null;
  /** How a window on a website proves who asks. Absent: the cookie. */
  transport?: ConversationServiceTransport;
  /** An answer runs, or the page waits for one from outside. */
  answering: boolean;
  /** A message does not wait any more, and not because this page deleted it. The page reads
   *  the conversation. Until that is done the message stays where it is, and when it fails
   *  the page is told again. It must come to an end: the list waits for it. */
  onSent: () => Promise<void> | void;
};

/** What waits in one conversation, as long as somebody listens. */
function followWaiting(threadId: string) {
  const name = generateId();
  let page!: Page;
  const edits = new Map<string, ReturnType<typeof setInterval>>();
  let shown = NOTHING;
  let listener: (() => void) | null = null;
  /** The messages that wait as far as this page knows, also one that it has just added. */
  let known = new Set<string>();
  /** The messages that do not wait any more, and of which the page was told. */
  const told = new Set<string>();
  /** The page reads the conversation, once after the other. */
  let reading: Promise<unknown> = Promise.resolve();
  /** Nobody knows yet what waits here. */
  let unread = true;
  let begun = 0;
  /** A look that began before this one says nothing new. */
  let newest = 0;
  let adding: Promise<unknown> = Promise.resolve();

  async function look(): Promise<void> {
    const mine = (begun += 1);
    const waiting = await readWaitingMessages(threadId, page.transport);
    if (!listener || !waiting || mine <= newest) return;
    newest = mine;
    unread = false;
    const now = new Set(waiting.messages.map(({ message }) => message.id));
    const untold = () => [...known].filter((id) => !now.has(id) && !told.has(id));
    const gone = untold();
    if (gone.length > 0) {
      for (const id of gone) told.add(id);
      reading = reading.then(() => page.onSent()).catch(() => gone.forEach((id) => told.delete(id)));
    }
    // Also a later look waits for the page, or the message would be nowhere for a moment.
    await reading;
    if (mine !== newest || untold().length > 0) return;
    known = now;
    shown = waiting;
    listener?.();
  }

  /** What was read before an action is old after it. */
  function lookAgain(): Promise<void> {
    newest = begun;
    return look();
  }

  const stored = (messageId: string) => shown.messages.find(({ message }) => message.id === messageId);

  const change = (messageId: string, wanted: WaitingChange) =>
    changeWaitingMessage(threadId, messageId, name, wanted, page.transport);

  function endEdit(messageId: string): void {
    clearInterval(edits.get(messageId));
    edits.delete(messageId);
  }

  const actions: WaitingActions = {
    add(added) {
      const { id } = added.message;
      const asked = adding.then(() => addWaitingMessage(threadId, added, page.transport));
      adding = asked;
      return asked.then(async (said) => {
        if (said === "done") known.add(id);
        await lookAgain();
        return said === "failed" && stored(id) ? "done" : said;
      });
    },
    async beginEdit(messageId) {
      const said = await change(messageId, { editing: "begin" });
      // The page went away meanwhile. Nobody changes the message now.
      if (said === "done" && !listener) void change(messageId, { editing: "leave" });
      else if (said === "done") {
        endEdit(messageId);
        edits.set(messageId, setInterval(async () => {
          const renewed = await change(messageId, { editing: "renew" });
          if (renewed !== "done" && renewed !== "failed") endEdit(messageId);
        }, BETWEEN_RENEWALS_MS));
      }
      await lookAgain();
      return said;
    },
    async saveEdit(messageId, text) {
      const said = await change(messageId, { text });
      await lookAgain();
      // No reply came through, and the server has the words all the same.
      const now = stored(messageId);
      const saved = said === "done" || (now?.message.content === text && !now.beingEdited);
      if (saved) endEdit(messageId);
      return saved ? "done" : said;
    },
    async leaveEdit(messageId) {
      endEdit(messageId);
      const said = await change(messageId, { editing: "leave" });
      await lookAgain();
      return said;
    },
    async remove(messageId) {
      const said = await change(messageId, "delete");
      const removed = said === "done" || said === "gone";
      if (removed) {
        endEdit(messageId);
        known.delete(messageId);
      }
      await lookAgain();
      return removed ? "done" : said;
    },
    async sendNow(messageId, answer) {
      const said = await change(messageId, { sendNow: { answer } });
      await lookAgain();
      return said;
    },
  };

  function subscribe(changed: () => void): () => void {
    listener = changed;
    let looked = true;
    void look();
    const timer = setInterval(() => {
      const needed = page.answering || known.size > 0 || unread;
      // Once more after the end: another page can have added one in the last moment.
      if (needed || looked) void look();
      looked = needed;
    }, BETWEEN_LOOKS_MS);
    // Another page can have added one while nothing happened here.
    const back = () => { if (document.visibilityState === "visible") void look(); };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      listener = null;
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
      clearInterval(timer);
      for (const messageId of edits.keys()) {
        endEdit(messageId);
        void change(messageId, { editing: "leave" });
      }
    };
  }

  return { subscribe, shown: () => shown, actions, update: (now: Page) => { page = now; } };
}

const nobody = () => () => {};
const nothing = () => NOTHING;

/** `actions` is null without a conversation.
 *  @internal Only tests use it yet: the page comes with the next pull request of cinatra#7966. */
export function useWaitingMessages(page: Page): Waiting & { actions: WaitingActions | null } {
  const { threadId } = page;
  const conversation = useMemo(() => (threadId === null ? null : followWaiting(threadId)), [threadId]);
  // Before the subscription below, so that also the first look has the keys of the window.
  useEffect(() => conversation?.update(page));
  const waiting = useSyncExternalStore(conversation?.subscribe ?? nobody, conversation?.shown ?? nothing, nothing);
  return { ...waiting, actions: conversation?.actions ?? null };
}
