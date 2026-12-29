import { useCallback, useState } from "react";

/**
 * The messages on the chat page, together with WHOSE they are (cinatra#8212).
 *
 * `open` is the conversation that is selected. `of` is the conversation that
 * `list` belongs to. The two differ while an opened conversation loads: the page
 * then still draws the one before. All three are one value, so a change that
 * waits to be applied sees every switch that was applied before it. Each change
 * names the conversation it was started for, and counts for that one only.
 *
 * How new the list of one conversation is, is not decided here (cinatra#8195).
 */
export type ConversationOnPage<M> = { open: string | null; of: string | null; list: M[] };

export function useConversationOnPage<M>(openedWith: string | null, recalled: () => M[]) {
  const [onPage, setOnPage] = useState<ConversationOnPage<M>>(() => ({ open: openedWith, of: openedWith, list: recalled() }));

  /** Selects a conversation. None (a new chat) has no messages. */
  const openConversation = useCallback((id: string | null) => {
    setOnPage((now) => (id === null ? { open: null, of: null, list: [] } : now.open === id ? now : { ...now, open: id }));
  }, []);

  /** Both count only while this conversation is open. A function changes its messages when they are the ones held, too; a list becomes its messages. */
  const setMessages = useCallback((id: string | null, next: M[] | ((list: M[]) => M[])) => {
    setOnPage((now) => {
      if (now.open !== id) return now;
      if (typeof next !== "function") return { open: id, of: id, list: next };
      const list = now.of === id ? next(now.list) : now.list;
      return list === now.list ? now : { ...now, list };
    });
  }, []);

  return { onPage, openConversation, setMessages };
}
