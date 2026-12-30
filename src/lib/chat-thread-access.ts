/**
 * Pure chat-thread authorization decision (no I/O).
 *
 * Beside it stands the SQL text for the last messages of a chat, for the statements
 * that decide the same right in the database (`lastChatMessagesSql`).
 *
 * The `chat_threads` legacy sync table has NO `org_id` column, so read
 * authorization is derived from the thread payload's own `ownerUserId` /
 * `teamId` / `taggedAssistantUserIds` fields plus the trusted auth-derived
 * actor. This is the single source of truth for that matrix, kept in its own
 * leaf module so it can be exhaustively unit tested without a database (the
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

/**
 * At most this much of a chat goes to the classifier of a file (`CLASSIFIER_SIGNALS_CAPS`).
 * A chat with a longer id gives none: the stored signal keeps the whole id or nothing.
 */
export const LAST_CHAT_MESSAGES = { count: 3, chars: 1000, threadIdChars: 256 } as const;

/**
 * The last messages said in a chat, as `[{role, content}]`, oldest first. This is an
 * expression for the statement that reads the chat and decides who may read it, so
 * that the chat, the right and the messages come from one state of the database.
 * `threadId` names the chat's id in that statement.
 *
 * The messages are the ones the chat has saved: the `legacy:` rows of
 * `assistant_turns`, in their `ordinal` order (src/lib/project-inheritance.ts).
 * It is text only and stands in this module without imports, so that every store
 * can load it.
 */
export function lastChatMessagesSql(input: { schema: string; threadId: string }): string {
  return `(SELECT jsonb_agg(jsonb_build_object('role', m.role, 'content', m.said) ORDER BY m.ordinal NULLS LAST, m.created_at, m.id)
    FROM (
      SELECT turn.id, turn.ordinal, turn.created_at, turn.content->>'role' AS role,
             left(turn.content->>'content', ${LAST_CHAT_MESSAGES.chars}) AS said
      FROM "${input.schema}"."assistant_turns" turn
      WHERE turn.thread_id = ${input.threadId}
        AND turn.run_id IS NULL
        AND turn.id LIKE 'legacy:%'
        AND turn.content->>'role' IN ('user', 'assistant')
        AND jsonb_typeof(turn.content->'content') = 'string'
        AND turn.content->>'content' <> ''
      ORDER BY turn.ordinal DESC NULLS FIRST, turn.created_at DESC, turn.id DESC
      LIMIT ${LAST_CHAT_MESSAGES.count}
    ) m)`;
}
