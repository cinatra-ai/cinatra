import "server-only";
/**
 * The assistants whose answers do not run on our servers (cinatra#7965). Such an assistant
 * asks for the messages that name it, or is told of them, and writes its reply into the
 * conversation. Its entry in the list of the assistants says so, and nothing here knows one
 * by its name.
 */
import { DEFAULT_AUDIENCE_CLOSURE_DEPS as list } from "@/lib/assistant-audience-closure";
import type { ChatTurnInput } from "@/lib/assistant-runtime/chat-turn";
import { sessionSelectorCaller } from "@/lib/assistant-selector-audience";

/**
 * The assistant with this handle, when it answers from outside. Null: ours answers, or this
 * person sees none with that handle, and the turn says which. A read that fails throws.
 */
export async function outsideAssistant(
  handle: string,
  { userId, sessionOrgId, platformRole }: ChatTurnInput["person"],
): Promise<{ assistantUserId: string; handle: string } | null> {
  const visible = await list.readVisibleRegistry(await list.resolveContext(sessionSelectorCaller(userId, sessionOrgId, platformRole)));
  const wanted = handle.trim().toLowerCase();
  const found = visible.find((entry) => entry.handle === wanted && entry.delivery !== "host-runtime");
  return found ? { assistantUserId: found.assistantUserId, handle: found.handle } : null;
}
