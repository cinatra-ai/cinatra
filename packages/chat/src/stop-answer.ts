"use client";

// "Stop" is a request to the server (cinatra#7964). To stop reading is not enough:
// the answer belongs to the server, and it can go on without a reader.

/** Longer than an answer waits for the end of the one before it. */
const TRIES = 30;
const BETWEEN_TRIES_MS = 1_000;

export type StoppedTurn = {
  /** The message that shows the answer. A new try of the person gets a new one, so
   *  this request can never stop that one. */
  messageId: string;
  /** Null: the server had not named the run yet. So it may not know the answer yet. */
  runId: string | null;
};

/** How the window on a public site signs its calls. Absent: the cookie. */
type Transport = { authHeaders: () => Record<string, string>; credentialsMode: "omit" };

async function stopAnswer(threadId: string, turn: StoppedTurn, transport?: Transport): Promise<void> {
  for (let left = TRIES; left > 0; left -= 1) {
    const status = await fetch(`/api/assistants/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...transport?.authHeaders() },
      credentials: transport?.credentialsMode ?? "include",
      // The person may close the page directly after "Stop".
      keepalive: true,
      body: JSON.stringify({ answer: turn.messageId }),
    }).then((response) => response.status, () => 0);
    const again = status === 0 || status >= 500 || (status === 404 && turn.runId === null);
    if (!again) return;
    await new Promise((resolve) => setTimeout(resolve, BETWEEN_TRIES_MS));
  }
  console.error("[chat] the server could not be told to stop an answer");
}

/** Tell the server to stop these answers. Nobody has to wait for it. */
export function stopAnswers(threadId: string | null, turns: StoppedTurn[], transport?: Transport): void {
  if (!threadId) return;
  for (const turn of turns) void stopAnswer(threadId, turn, transport);
}
