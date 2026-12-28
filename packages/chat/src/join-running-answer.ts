"use client";

// An answer goes on at the server when its page goes away (cinatra#7964). The next page
// reads it from its first word, so a person sees it grow as if they had stayed.
//
// Only in a conversation with one assistant. Where several answer, a page shows each
// answer as a whole at its end, and the regular read of the conversation does that.
//
// The window on a public site has no key to the log of an answer that it did not ask
// for. It shows the answer at its end, too (`useLateAnswer`).

import { useEffect, useRef } from "react";

import type { JoinableAnswer, UiMessage, UiThread } from "./types";

export type AnswersToJoin = { threadId: string; answers: JoinableAnswer[] };

export type AnswerJoins = {
  /** A conversation was opened: each of its answers can be joined again. */
  opened: () => void;
  /** Tell `join` the answers to join now, if there are any. Each run comes once, so a page
   *  that cannot read it does not try again and again. */
  next: (thread: UiThread, shown: UiMessage[], isReading: (messageId: string) => boolean) => void;
};

export function createAnswerJoins(join: (answers: AnswersToJoin) => void): AnswerJoins {
  const tried = new Set<string>();
  return {
    opened: () => tried.clear(),
    next: (thread, shown, isReading) => {
      if (thread.slackMode ?? (thread.taggedAssistantUserIds ?? []).length > 0) return;
      const answers = (thread.runningAnswers ?? []).filter((answer) => {
        const { runId, messageId } = answer;
        const here = shown.find((message) => message.id === messageId);
        // Here without an error: the person stopped it, or it has just ended.
        if (tried.has(runId) || isReading(messageId) || (here && !here.error)) return false;
        if (!isOpenQuestion(thread.messages, answer)) return false;
        tried.add(runId);
        return true;
      });
      if (answers.length > 0) join({ threadId: thread.id, answers });
    },
  };
}

/** The question is there, and has no other answer. */
function isOpenQuestion(messages: UiMessage[], { messageId, promptMessageId }: JoinableAnswer): boolean {
  const question = messages.findIndex((message) => message.id === promptMessageId);
  if (question < 0) return false;
  const next = messages[question + 1];
  return next?.role !== "assistant" || next.id === messageId;
}

/** A joined answer is read from its first word. Until it has come as far as the copy
 *  that is on the page, the copy stays: the person can press "Stop" at any moment, and
 *  the page then saves what it shows. */
export function furtherCopy(copy: UiMessage, joined: UiMessage): UiMessage {
  if (copy.content.length <= joined.content.length) return joined;
  return { ...copy, error: undefined, errorRaw: undefined, liveStatus: joined.liveStatus };
}

/** Put a joined answer in place of its own copy, else behind its question. */
export function placeJoinedAnswer(messages: UiMessage[], answer: UiMessage, promptMessageId?: string | null): UiMessage[] {
  if (messages.some((message) => message.id === answer.id)) {
    return messages.map((message) => (message.id === answer.id ? furtherCopy(message, answer) : message));
  }
  const question = messages.findIndex((message) => message.id === promptMessageId);
  return question < 0 ? [...messages, answer] : messages.toSpliced(question + 1, 0, answer);
}

/** Take the answer of the server where this page lost its connection: the whole one, or
 *  the one that broke off later, with its own error. */
export function repairBrokenAnswers(shown: UiMessage[], stored: UiMessage[]): UiMessage[] {
  const there = new Map(stored.map((message) => [message.id, message]));
  const repaired = shown.map((message) => {
    const other = message.error ? there.get(message.id) : undefined;
    if (!other?.content.startsWith(message.content)) return message;
    return other.content === message.content && other.error === message.error ? message : other;
  });
  return repaired.some((message, at) => message !== shown[at]) ? repaired : shown;
}

/** Put the stored answers that are not shown behind the questions that they answer. */
export function addLateAnswers(shown: UiMessage[], stored: UiMessage[]): UiMessage[] {
  return stored.reduce((messages, message, at) => {
    const question = stored[at - 1];
    if (message.role !== "assistant" || question?.role !== "user" || messages.some(({ id }) => id === message.id)) return messages;
    // The person can have written it anew in the meantime.
    const asked = messages.findIndex(({ id, content }) => id === question.id && content === question.content);
    if (asked < 0 || messages[asked + 1]?.role === "assistant") return messages;
    return placeJoinedAnswer(messages, message, question.id);
  }, shown);
}

const BETWEEN_READS_MS = 3_000;
const FAILED_READS = 20;

/**
 * A window that opens on a question without an answer, or on an answer that it lost,
 * reads the conversation again until no answer runs there. It looks twice: an answer that ends during a read is
 * neither in its messages nor among the running ones.
 */
export function useLateAnswer(input: {
  threadId: string;
  /** Read the stored conversation. Null: it could not be read. */
  read: () => Promise<{ messages: UiMessage[]; runningAnswers: JoinableAnswer[] } | null>;
  /** What the window opened with. */
  opened: UiMessage[] | undefined;
  /** The window reads an answer that it asked for. */
  isReading: () => boolean;
  update: (change: (shown: UiMessage[]) => UiMessage[]) => void;
}): void {
  const latest = useRef(input);
  useEffect(() => {
    latest.current = input;
  });
  const { threadId } = input;
  // Any of them, not only the last one: the answer to a later question can be faster.
  const waits = Boolean(input.opened?.some((message, at, all) =>
    message.error || (message.role === "user" && all[at + 1]?.role !== "assistant")));
  useEffect(() => {
    if (!waits) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let open = true;
    let failed = 0;
    let quiet = 0;
    const look = async (): Promise<void> => {
      const stored = latest.current.isReading() ? undefined : await latest.current.read();
      if (!open) return;
      if (stored) {
        latest.current.update((shown) => addLateAnswers(repairBrokenAnswers(shown, stored.messages), stored.messages));
        quiet = stored.runningAnswers.length > 0 ? 0 : quiet + 1;
      }
      failed = stored === null ? failed + 1 : 0;
      if (quiet < 2 && failed < FAILED_READS) timer = setTimeout(() => void look(), BETWEEN_READS_MS);
    };
    void look();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [threadId, waits]);
}
