// The wait for an assistant that answers through an outside service: who is
// waited for, for which message, and the takeover when it stays silent.
import { useEffect, useRef, useState } from "react";

import { EXTERNAL_TAKEOVER_MS } from "./chat-routing";
import type { UiMessage as Message } from "./types";

export function useExternalReplyWait(messages: Message[]) {
  const [pendingExternalHandle, setPendingExternalHandle] = useState<string | null>(null);
  const waitRef = useRef<{ timer: number; promptId?: string } | null>(null);

  const takenBackRef = useRef(new Set<string>());

  /** Whether an edit removed this message, also before anybody was waited for. */
  const isTakenBack = (messageId: string) => takenBackRef.current.has(messageId);

  /** End the wait. With `removed`, only when the message it belongs to is one of them. */
  function endExternalWait(removed?: ReadonlySet<string>) {
    removed?.forEach((id) => takenBackRef.current.add(id));
    const wait = waitRef.current;
    if (removed && !(wait?.promptId && removed.has(wait.promptId))) return;
    if (wait) clearTimeout(wait.timer);
    waitRef.current = null;
    setPendingExternalHandle(null);
  }

  function startExternalWait(handle: string, promptId: string | undefined, onSilent: () => void) {
    endExternalWait();
    setPendingExternalHandle(handle);
    const timer = window.setTimeout(() => {
      waitRef.current = null;
      // Launch the stream FIRST: beginStream() registers the abort controller in the render
      // batch that clears pendingExternalHandle (no visible gap before the indicator).
      onSilent();
      setPendingExternalHandle(null);
    }, EXTERNAL_TAKEOVER_MS);
    waitRef.current = { timer, promptId };
  }

  // Clear the pending-external-reply state as soon as an assistant message arrives
  // (either from the external assistant via polling, or from the @cinatra fallback).
  useEffect(() => {
    if (pendingExternalHandle && messages[messages.length - 1]?.role === "assistant") endExternalWait();
  }, [messages, pendingExternalHandle]);

  return { pendingExternalHandle, startExternalWait, endExternalWait, isTakenBack };
}
