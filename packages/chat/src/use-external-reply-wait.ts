// The wait for an assistant that answers through an outside service: who is
// waited for, in which conversation and for which message, and the takeover when
// it stays silent (cinatra#7877).
import { useEffect, useRef, useState } from "react";

import { EXTERNAL_TAKEOVER_MS } from "./chat-routing";
import type { UiMessage as Message } from "./types";

type Wait = { threadId: string | null; handle: string; promptId: string };

export function useExternalReplyWait(activeThreadId: string | null, messages: Message[]) {
  const [pendingExternalHandle, setPendingExternalHandle] = useState<string | null>(null);
  const waitRef = useRef<(Wait & { timer: number }) | null>(null);
  // Messages an edit removed, also before anybody was waited for: it can be open
  // who answers a message while the reader edits it.
  const removedRef = useRef(new Set<string>());
  const pageLeftRef = useRef(false);

  /** End the wait. With `removed`, only when its message is one of them. */
  function endExternalWait(removed?: ReadonlySet<string>) {
    removed?.forEach((id) => removedRef.current.add(id));
    const wait = waitRef.current;
    if (!wait || (removed && !removed.has(wait.promptId))) return;
    clearTimeout(wait.timer);
    waitRef.current = null;
    setPendingExternalHandle(null);
  }

  function startExternalWait(wait: Wait, onSilent: () => void) {
    if (pageLeftRef.current || removedRef.current.has(wait.promptId)) return;
    endExternalWait();
    setPendingExternalHandle(wait.handle);
    const timer = window.setTimeout(() => {
      waitRef.current = null;
      // Launch the stream FIRST: beginStream() registers the abort controller in the
      // render batch that clears the handle (no visible gap before the indicator).
      onSilent();
      setPendingExternalHandle(null);
    }, EXTERNAL_TAKEOVER_MS);
    waitRef.current = { ...wait, timer };
  }

  // The wait ends when its answer arrives (from the assistant through the poll, or
  // from Cinatra), and when the reader opens another conversation.
  useEffect(() => {
    const wait = waitRef.current;
    if (!wait) return;
    if (wait.threadId !== activeThreadId || messages[messages.length - 1]?.role === "assistant") endExternalWait();
  }, [activeThreadId, messages, pendingExternalHandle]);

  // It also ends with the page.
  useEffect(() => {
    pageLeftRef.current = false;
    return () => {
      pageLeftRef.current = true;
      if (waitRef.current) clearTimeout(waitRef.current.timer);
      waitRef.current = null;
    };
  }, []);

  return { pendingExternalHandle, startExternalWait, endExternalWait };
}
