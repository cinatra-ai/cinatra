import "server-only";
// WHO MAY TAKE A TURN IN A CONVERSATION. In a module of its own, so that the message
// routing asks the same rule as the turn routes without loading the streaming harness.

import { getAssistantThread } from "@/lib/assistant-thread-store";
import { isActorTeamMemberForChat, readChatThreadOwnershipById } from "@/lib/chat-thread-store";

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
