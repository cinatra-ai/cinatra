// An answer goes on at the server when its page goes away (cinatra#7964). The next page
// reads it from its first word, so a person sees it grow as if they had stayed.
//
// Only in a conversation with one assistant. Where several answer, a page shows each
// answer as a whole at its end, and the regular read of the conversation does that.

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
