import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import {
  classifyThreadContainerBind,
  isMalformedPartialBinding,
  getAssistantThread,
  type AssistantThread,
  type ThreadContainer,
} from "@/lib/assistant-thread-store";
import type { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import { isActorTeamMemberForChat, readChatThreadOwnershipById } from "@/lib/chat-thread-store";

/**
 * Pure chat-thread authorization decision (no I/O).
 *
 * The `chat_threads` legacy sync table has NO `org_id` column, so read
 * authorization is derived from the thread payload's own `ownerUserId` /
 * `teamId` / `taggedAssistantUserIds` fields plus the trusted auth-derived
 * actor. This is the single source of truth for that matrix. It reads nothing,
 * so it can be exhaustively unit tested without a database (the
 * `@/lib/database` module is stubbed in the root vitest sandbox).
 *
 * `isActorTeamMember` is resolved by the caller (a tenant-scoped DB lookup) and
 * is only consulted on the team path.
 *
 * Two surfaces share this one contract, differing only by the OPTIONAL knobs:
 *   - the authenticated HTTP read route (GET /api/chat/thread/[threadId]):
 *     owner / team / admin, and legacy ownerless rows are PUBLIC. It passes
 *     neither optional param, so its behavior is unchanged.
 *   - the MCP handler surface (packages/chat/src/mcp/handlers.ts get / pause /
 *     resume / send-continuation): additionally honors the tagged-assistant
 *     axis (mirroring chat_thread_list / chat_thread_update visibility) and
 *     denies legacy ownerless rows to non-admins (`legacyOwnerlessPolicy:
 *     "deny-non-admin"`), so an unowned legacy thread's full content is not
 *     readable by an arbitrary caller.
 *
 * Allow matrix:
 *   - platform admin                              → allow
 *   - actor in taggedAssistantUserIds             → allow (thread participant)
 *   - ownerUserId === actorUserId                 → allow (personal owner)
 *   - ownerUserId set and ≠ actorUserId           → deny  (cross-user)
 *   - teamId set (and not personally owned)       → allow iff isActorTeamMember
 *   - legacy row (no owner, no team):
 *       legacyOwnerlessPolicy "public"            → allow (default; HTTP route)
 *       legacyOwnerlessPolicy "deny-non-admin"    → deny  (MCP hardened paths)
 */
export function evaluateChatThreadAccess(input: {
  ownerUserId: string | null;
  teamId: string | null;
  actorUserId: string;
  isPlatformAdmin: boolean;
  isActorTeamMember: boolean;
  /**
   * Assistant/user ids explicitly tagged into the thread (from the persisted
   * thread payload — NEVER caller-supplied input). A tagged actor is a thread
   * participant and is allowed even when another user owns the thread, matching
   * the MCP list/update visibility contract. Omitted (HTTP route) → not
   * consulted.
   */
  taggedAssistantUserIds?: readonly string[] | null;
  /**
   * How to treat a legacy row that carries neither an owner nor a team.
   * "public" (default) preserves the HTTP route's grandfather behavior;
   * "deny-non-admin" hardens the MCP surface so an unowned thread's full
   * content is not readable by a non-admin caller.
   */
  legacyOwnerlessPolicy?: "public" | "deny-non-admin";
}): boolean {
  if (input.isPlatformAdmin) return true;
  // Tagged-assistant participant axis (MCP surface only; HTTP route omits it).
  // Checked before owner so a tagged participant retains access on a thread
  // another user owns — the same rule chat_thread_list / chat_thread_update use.
  if (
    input.actorUserId &&
    input.taggedAssistantUserIds &&
    input.taggedAssistantUserIds.includes(input.actorUserId)
  ) {
    return true;
  }
  if (input.ownerUserId) return input.ownerUserId === input.actorUserId;
  if (input.teamId) return input.isActorTeamMember;
  // Legacy ownerless + teamless row.
  return (input.legacyOwnerlessPolicy ?? "public") === "public";
}

// WHICH ASSISTANT A CONVERSATION BELONGS TO (cinatra#7877), AND WHO MAY TAKE A TURN IN IT.
//
// Unlike the decision above, these rules read the stored conversation: it says whose chat
// it is. The request is read only where nothing is stored yet: a conversation the save has
// not written, or one the turn is about to bind to that same assistant.
//
// The message routing (`packages/chat/src/actions.ts`) and the turn route
// (`/api/assistants/chat`) both decide through them, so they cannot disagree.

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
 * whoever is named. The stored home counts. What the caller says has to be open to this
 * person too, and it counts only where this turn may still store it. Every other chat without
 * a home, a team chat for one, is a chat of Cinatra. One that is stored with a site and
 * no assistant belongs to nobody.
 */
export async function homeOfChat(
  thread: AssistantThread | null,
  /** What the caller says, and whether this turn has already tried to store it. */
  { asserted, isSettled }: { asserted: ThreadContainer | null; isSettled: boolean },
  actor: { userId: string; orgId: string | null },
  resolveHome: typeof resolveChatContainerForCurrentActor,
): Promise<ThreadContainer | null> {
  // A site without an assistant is no home, and not the state of having none either.
  if (thread && isMalformedPartialBinding(thread)) return null;
  const named = asserted ? await resolveHome(asserted) : null;
  if (named && !named.ok) return null;
  if (thread?.assistantPackage) {
    const stored = await resolveHome({
      assistantPackage: thread.assistantPackage,
      instanceId: thread.instanceId,
    });
    return stored.ok ? stored.container : null;
  }
  return named && !isSettled && takesAssertedHome(thread, named.container.assistantPackage, actor)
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
