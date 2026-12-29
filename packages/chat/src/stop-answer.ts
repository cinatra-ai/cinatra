"use client";

// "Stop" is a request to the server (cinatra#7964). To stop reading is not enough:
// the answer belongs to the server, and it can go on without a reader.

/** The tries for a request that did not get through. When it does, the server waits for
 *  an answer that has not started yet: this page may be closed by then. */
const TRIES = 30;
const BETWEEN_TRIES_MS = 1_000;
/** A try without a reply counts as failed after this. The server itself can need 55 s. */
const TRY_LIMIT_MS = 60_000;

/** How the window on a public site signs its calls. Absent: the cookie. */
type Transport = { authHeaders: () => Record<string, string>; credentialsMode: "omit" };

async function stopAnswer(threadId: string, messageId: string, transport?: Transport): Promise<void> {
  for (let left = TRIES; left > 0; left -= 1) {
    const asked = fetch(`/api/assistants/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...transport?.authHeaders() },
      credentials: transport?.credentialsMode ?? "include",
      // The person may close the page directly after "Stop".
      keepalive: true,
      body: JSON.stringify({ answer: messageId }),
    }).then((response) => response.status, () => 0);
    const status = await Promise.race([asked, new Promise<number>((resolve) => setTimeout(resolve, TRY_LIMIT_MS, 0))]);
    if (status !== 0 && status < 500) return;
    await new Promise((resolve) => setTimeout(resolve, BETWEEN_TRIES_MS));
  }
  console.error("[chat] the server could not be told to stop an answer");
}

/** Tell the server to stop these answers, each named by the message that shows it. A
 *  new try of the person gets a new message, so this never stops that one. */
export function stopAnswers(threadId: string | null, messageIds: string[], transport?: Transport): void {
  if (!threadId) return;
  for (const messageId of messageIds) void stopAnswer(threadId, messageId, transport);
}
