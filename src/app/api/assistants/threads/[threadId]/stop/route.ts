import "server-only";
import { getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import { authorizeThreadForTurn } from "@/lib/assistant-runtime/ag-ui-stream-route";
import { stopAnswer } from "@/lib/assistant-runtime/answer-run";
import { getAssistantThread } from "@/lib/assistant-thread-store";
import { holdAfterStop } from "@/lib/assistant-waiting-store";
import {
  authenticateWidgetConversationRequest,
  isWidgetBranchRequest,
} from "@/lib/widget-conversation-door";
import { WIDGET_THREAD_WRITE_GRANT } from "@/lib/widget-conversation-grants";

// POST /api/assistants/threads/<threadId>/stop { answer }: stop a running answer
// (cinatra#7964). `answer` is the message that shows it, or its run.
//   204  it was told to stop, or it had already ended;
//   400  a body of another shape;
//   401  nobody is signed in;
//   404  the person cannot write in this conversation, or it has no such answer: one
//        reply for both. Who may not write gets it at once, whatever exists. Who may
//        write gets it after a wait, because the answer can still be on its way.
//
// WHO MAY STOP AN ANSWER: whoever may ask for one here (`authorizeThreadForTurn`).
//
// The messages that wait behind it stay for the person (cinatra#7965). A page asks again
// after a 5xx, and to stop twice changes nothing, with one exception: the second time takes
// back a "Send now" that came in between. The server cannot know which click was first, so a
// page asks no more for a "Stop" after the person pressed "Send now".
//
// The window on a public site proves itself with its own token, and never falls back
// to a cookie. Its token is for one organization, so the conversation must be too.
export const dynamic = "force-dynamic";

const MAX_ID_LENGTH = 200;

async function mayWrite(request: Request, threadId: string): Promise<boolean | "nobody"> {
  if (isWidgetBranchRequest(request)) {
    const window = await authenticateWidgetConversationRequest(request, WIDGET_THREAD_WRITE_GRANT);
    if (!window) return "nobody";
    const { userId, orgId } = window.claims;
    if (!userId || !orgId || getAssistantThread(threadId)?.orgId !== orgId) return false;
    return authorizeThreadForTurn({ threadId, callerId: userId, isAdmin: false, sessionOrgId: orgId }).ok;
  }
  const session = await getAuthSession();
  if (!session?.user?.id) return "nobody";
  return authorizeThreadForTurn({
    threadId,
    callerId: session.user.id,
    isAdmin: isPlatformAdmin(session),
    sessionOrgId: null,
  }).ok;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ threadId: string }> },
): Promise<Response> {
  const { threadId } = await params;
  const allowed = await mayWrite(request, threadId);
  if (allowed === "nobody") return Response.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { answer?: unknown } | null;
  const answer = body?.answer;
  if (typeof answer !== "string" || !answer || answer.length > MAX_ID_LENGTH) {
    return Response.json({ error: "Missing answer" }, { status: 400 });
  }
  if (!allowed || !(await stopAnswer({ threadId, answer }))) return Response.json({ error: "Not found" }, { status: 404 });
  await holdAfterStop({ threadId, answer });
  return new Response(null, { status: 204 });
}
