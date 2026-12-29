// WHICH ASSISTANT A CONVERSATION BELONGS TO (cinatra#7877), AND WHO MAY TAKE A TURN IN IT.
//
// A message that names no assistant is answered by the assistant of its chat.
// The STORED conversation says which one that is. The request is read only where
// nothing is stored yet: a conversation the save has not written, or one the
// turn is about to bind to that same assistant.
//
// The message routing (`packages/chat/src/actions.ts`) and the turn route
// (`/api/assistants/chat`) both decide through it, so they cannot disagree.

import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import {
  classifyThreadContainerBind,
  getAssistantThread,
  type AssistantThread,
  type ThreadContainer,
} from "@/lib/assistant-thread-store";
import type { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import { isActorTeamMemberForChat, readChatThreadOwnershipById } from "@/lib/chat-thread-store";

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
  // The chat of a team is a chat of Cinatra, for an admin as for every member.
  if (thread?.teamId) return null;
  // Read for the owner and an admin only: the turn route refuses everybody else.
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

/**
 * The home of a chat, or null when this person may not use it: then nobody answers,
 * whoever is named. The stored home counts. What the caller says counts only where this
 * turn may store it, and it has to be open to this person too. Every other chat without
 * a home, a team chat for one, is a chat of Cinatra.
 */
export async function homeOfChat(
  thread: AssistantThread | null,
  asserted: ThreadContainer | null,
  actor: { userId: string; orgId: string | null },
  resolveHome: typeof resolveChatContainerForCurrentActor,
): Promise<ThreadContainer | null> {
  const named = asserted ? await resolveHome(asserted) : null;
  if (named && !named.ok) return null;
  if (thread?.assistantPackage) {
    const stored = await resolveHome({
      assistantPackage: thread.assistantPackage,
      instanceId: thread.instanceId,
    });
    return stored.ok ? stored.container : null;
  }
  return named && takesAssertedHome(thread, named.container.assistantPackage, actor)
    ? named.container
    : { assistantPackage: DEFAULT_ASSISTANT_PACKAGE, instanceId: null };
}

export type ThreadAuthorization =
  | { ok: true; mirrorOrgId: string | null; needsStructuredRow: boolean }
  | { ok: false; status: number; error: string };

/** Authorize the caller against the thread's PERSISTED ownership axes (the
 *  POST /api/chat/save matrix), never against request-body claims. Shared by
 *  every AG-UI chat producer so the authorization posture cannot drift between
 *  endpoints. */
export function authorizeThreadForTurn(params: {
  threadId: string;
  callerId: string;
  isAdmin: boolean;
  sessionOrgId: string | null;
}): ThreadAuthorization {
  const { threadId, callerId, isAdmin, sessionOrgId } = params;

  const legacy = readChatThreadOwnershipById(threadId);
  if (legacy) {
    if (legacy.ownerUserId) {
      if (legacy.ownerUserId !== callerId && !isAdmin) {
        return { ok: false, status: 403, error: "Forbidden" };
      }
      return {
        ok: true,
        mirrorOrgId: sessionOrgId,
        needsStructuredRow: getAssistantThread(threadId) === null,
      };
    }
    if (legacy.teamId) {
      if (!isAdmin && !isActorTeamMemberForChat(legacy.teamId, callerId)) {
        return { ok: false, status: 403, error: "Forbidden" };
      }
      // Team threads keep the NULL org anchor (P2b mirror policy; the
      // team→org anchoring decision is flagged on #1218 — set-once keeps it
      // repairable).
      return {
        ok: true,
        mirrorOrgId: null,
        needsStructuredRow: getAssistantThread(threadId) === null,
      };
    }
    // Legacy unowned thread — grandfathered writable (save-route parity).
    return {
      ok: true,
      mirrorOrgId: null,
      needsStructuredRow: getAssistantThread(threadId) === null,
    };
  }

  // No legacy row. A structured row may exist (created by a previous turn on
  // this wire before the client's unawaited legacy save landed, or a
  // post-cutover thread): authorize against ITS owner axis. FAIL-CLOSED for
  // an ownerless structured row (owner-or-admin only) — this route always
  // claims new rows with an owner, and the resume route denies ownerless
  // structured rows to non-admins too (POST/GET policy symmetry).
  const structured = getAssistantThread(threadId);
  if (structured) {
    if (!isAdmin && structured.ownerUserId !== callerId) {
      return { ok: false, status: 403, error: "Forbidden" };
    }
    return { ok: true, mirrorOrgId: sessionOrgId, needsStructuredRow: false };
  }

  // Absent everywhere — a brand-new /chat-initiated personal thread; the
  // caller claims it.
  return { ok: true, mirrorOrgId: sessionOrgId, needsStructuredRow: true };
}
