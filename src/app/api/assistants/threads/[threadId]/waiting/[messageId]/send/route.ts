import "server-only";
import { handleSendWaiting } from "@/lib/assistant-waiting-http";

// POST /api/assistants/threads/<threadId>/waiting/<messageId>/send: this message now, alone
// (cinatra#7965). The answer that runs is told to stop.
//   204, 401 and 404 as one level above; 409 { code }: "being-edited", "already-sent".
export const dynamic = "force-dynamic";

export const POST = handleSendWaiting;
