import "server-only";

// ---------------------------------------------------------------------------
// THE READER'S MARK (cinatra#7947). The frame of a review is drawn by the server for
// ONE person, and the person at the browser can change while it stays on screen: a
// sign-in in another tab changes the session, and the card cannot see that. So the
// frame gets a mark of its reader, sends it with the ticked rows, and the decision
// takes them only from the person the frame was drawn for.
//
// A keyed hash over the review, the organization and the person: it names nobody, is
// another one in every review, and is no permission of any kind.
// ---------------------------------------------------------------------------

import { createHmac } from "node:crypto";

const KEY_INFO = "cinatra:review-reader-mark:v1";

/** The mark, or null without a person or the app secret; null matches nobody. */
export function reviewReaderMark(input: {
  runId: string;
  reviewTaskId: string;
  orgId: string;
  userId: string | null | undefined;
}): string | null {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || !input.userId) return null;
  const key = createHmac("sha256", secret).update(KEY_INFO).digest();
  return createHmac("sha256", key)
    .update(JSON.stringify([input.runId, input.reviewTaskId, input.orgId, input.userId]))
    .digest("base64url");
}
