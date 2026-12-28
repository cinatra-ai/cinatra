import "server-only";
import { handleSendWaiting } from "@/lib/assistant-waiting-http";

// POST /api/assistants/threads/<threadId>/waiting/<messageId>/send { answer? }: this message
// now, alone (cinatra#7965). `answer` is the answer that the page sees running, by its run or
// by the message that shows it. That one is told to stop, and no other. Without it, or with
// null, the message goes when the running answer has ended.
//   204, 401 and 404 as one level above; 400 for a body of another shape, and for none;
//   409 { code }: "being-edited", "already-sent".
export const dynamic = "force-dynamic";

export const POST = handleSendWaiting;
