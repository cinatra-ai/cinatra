import "server-only";
import { handleAddWaiting, handleReadWaiting } from "@/lib/assistant-waiting-http";

// /api/assistants/threads/<threadId>/waiting: the messages that wait in a conversation
// (cinatra#7965). For a signed-in person who may write there.
//   GET   { hold, messages: [{ message, askedByUserId, assistant, beingEdited, refused, next }] }
//         `hold`: null | "stopped" | "error" | "card" | "unanswered", why nothing is sent by itself.
//   POST  { message, assistant?, behind? }: 202, it is stored and answered later.
//   400   a body of another shape;
//   401   nobody is signed in;
//   404   the person cannot write there, or there is no such conversation;
//   409   { code }: "several-assistants", "too-many", "no-organization".
export const dynamic = "force-dynamic";

export const GET = handleReadWaiting;
export const POST = handleAddWaiting;
