// WHICH ASSISTANT A CHAT BELONGS TO (cinatra#7877).
//
// A message that names no assistant is answered by the assistant of its chat. The
// STORED chat says which one that is. What a request says about its place counts only
// while nothing is stored: before the first save, or in a chat that takes that place
// as its home with this request.
//
// Pure. The message routing (`packages/chat/src/actions.ts`) and the turn route
// (`/api/assistants/chat`) both decide through it, so they cannot disagree. Both check
// first that the person may use the chat.

import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import {
  classifyThreadContainerBind,
  type AssistantThread,
} from "@/lib/assistant-thread-store";

/** What a turn request sends as `assistant` when Cinatra itself is to answer. A request
 *  without a name goes to the assistant of the chat. */
export const CINATRA_SELECTOR = "cinatra";

/** The package of the assistant a chat belongs to, or null when that is Cinatra. Whether
 *  the person may use that assistant is for the caller to look up. */
export function ownAssistantPackageOfChat(input: {
  /** The stored chat, or null when there is none yet. */
  thread: AssistantThread | null;
  /** The assistant whose chat the request says it is in. */
  place: string | null;
  actor: { userId: string; orgId: string | null };
}): string | null {
  const { thread, place, actor } = input;
  if (thread?.assistantPackage) return unlessCinatra(thread.assistantPackage);
  const named = unlessCinatra(place);
  if (!named || !thread) return named;
  // A chat that this request can not give a home, as the chat of a team, is Cinatra's.
  const home = { assistantPackage: named, instanceId: null };
  return classifyThreadContainerBind(thread, home, actor) === "bindable" ? named : null;
}

const unlessCinatra = (packageName: string | null): string | null =>
  packageName && packageName.toLowerCase() !== DEFAULT_ASSISTANT_PACKAGE.toLowerCase() ? packageName : null;
