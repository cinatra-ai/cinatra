// WHICH ASSISTANT A CONVERSATION BELONGS TO (cinatra#7877).
//
// A message that names no assistant is answered by the assistant of its chat.
// The STORED conversation says which one that is. The request is read only where
// nothing is stored yet: a conversation the save has not written, or one the
// turn is about to bind to that same assistant.
//
// Pure: the message routing (`packages/chat/src/actions.ts`) and the turn route
// (`/api/assistants/chat`) both decide through it, so they cannot disagree.

import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import {
  classifyThreadContainerBind,
  type AssistantThread,
} from "@/lib/assistant-thread-store";

/** The value a turn request sends as `assistant` when Cinatra itself was named.
 *  A request without a name goes to the assistant of the chat, so "@cinatra" in
 *  the chat of another assistant has to say so. */
export const CINATRA_SELECTOR = "cinatra";

/** The package of the assistant the conversation belongs to, or null when that
 *  is Cinatra. Whether this person may use the assistant is NOT decided here. */
export function ownAssistantPackageOfChat(input: {
  /** The stored conversation, or null when there is none yet. */
  thread: AssistantThread | null;
  /** The assistant the request says its chat belongs to. */
  assertedPackage: string | null;
  actor: { userId: string; orgId: string | null; isAdmin: boolean };
}): string | null {
  const { thread, assertedPackage, actor } = input;
  // Read for the owner only. The turn route lets the members of a team in too, and
  // Cinatra answers them, as before; it refuses everybody else.
  if (thread && thread.ownerUserId !== actor.userId && !actor.isAdmin) return null;
  if (thread?.assistantPackage) return notCinatra(thread.assistantPackage);
  const asserted = notCinatra(assertedPackage);
  return asserted && takesAssertedHome(thread, asserted, actor) ? asserted : null;
}

function notCinatra(packageName: string | null | undefined): string | null {
  return packageName && packageName.toLowerCase() !== DEFAULT_ASSISTANT_PACKAGE.toLowerCase()
    ? packageName
    : null;
}

/** Whether the home that the request names counts: while nothing is stored, and for a
 *  stored conversation that has none yet and that this person may bind to it. */
export function takesAssertedHome(
  thread: AssistantThread | null,
  assertedPackage: string,
  actor: { userId: string; orgId: string | null },
): boolean {
  if (!thread) return true;
  return (
    classifyThreadContainerBind(thread, { assistantPackage: assertedPackage, instanceId: null }, actor) ===
    "bindable"
  );
}
