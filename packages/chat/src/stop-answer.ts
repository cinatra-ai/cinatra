"use client";

// "Stop" is a request to the server (cinatra#7964). To stop reading is not enough:
// the answer belongs to the server, and it can go on without a reader.

import type { UiMessage } from "./types";

/** The tries for a request that did not get through. When it does, the server waits for
 *  an answer that has not started yet: this page may be closed by then. */
const TRIES = 30;
const BETWEEN_TRIES_MS = 1_000;
/** A window on a public site can ask just when its keys end, and then it has new ones for the
 *  next try. A person who is not signed in any more gets no further than this. */
const TRIES_WITHOUT_SIGN_IN = 3;
/** A try without a reply counts as failed after this. The server itself can need 71 s: 30 s
 *  for the rights, and 41 s for an answer that has not started yet. */
const TRY_LIMIT_MS = 75_000;
/** What the page shows with an answer that it could not stop. */
const NOT_STOPPED = "The answer could not be stopped. Reload the page and try again.";

/** How the window on a public site signs its calls. Absent: the cookie. */
type Transport = { authHeaders: () => Record<string, string>; credentialsMode: "omit" };

/** False: the server was not told. */
async function stopAnswer(threadId: string, messageId: string, transport?: Transport): Promise<boolean> {
  let withoutSignIn = 0;
  for (let left = TRIES; left > 0 && withoutSignIn < TRIES_WITHOUT_SIGN_IN; left -= 1) {
    const asked = fetch(`/api/assistants/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...transport?.authHeaders() },
      credentials: transport?.credentialsMode ?? "include",
      // The person may close the page directly after "Stop".
      keepalive: true,
      body: JSON.stringify({ answer: messageId }),
    }).then((response) => response.status, () => 0);
    const status = await Promise.race([asked, new Promise<number>((resolve) => setTimeout(resolve, TRY_LIMIT_MS, 0))]);
    if (status === 401) withoutSignIn += 1;
    else if (status !== 0 && status < 500) return true;
    await new Promise((resolve) => setTimeout(resolve, BETWEEN_TRIES_MS));
  }
  console.error("[chat] the server could not be told to stop an answer");
  return false;
}

/** Tell the server to stop these answers, each named by the message that shows it. A
 *  new try of the person gets a new message, so this never stops that one. When the server
 *  cannot be told, the answer goes on unseen, and its message says so: `change` is the way
 *  to the messages of the page. */
export function stopAnswers(
  threadId: string | null, messageIds: string[], change: (update: (messages: UiMessage[]) => UiMessage[]) => void, transport?: Transport,
): void {
  if (!threadId) return;
  for (const messageId of messageIds) {
    void stopAnswer(threadId, messageId, transport).then((told) => {
      if (told) return;
      change((messages) => messages.map((message) => (message.id === messageId ? { ...message, error: NOT_STOPPED } : message)));
    });
  }
}
