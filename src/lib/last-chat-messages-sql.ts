/** At most this much of a chat goes to the classifier of a file (`CLASSIFIER_SIGNALS_CAPS`). */
export const LAST_CHAT_MESSAGES = { count: 3, chars: 1000 } as const;

/**
 * The last messages said in a chat, as `[{role, content}]`, oldest first. This is an
 * expression for the statement that reads the chat and decides who may read it, so
 * that the chat, the right and the messages come from one state of the database.
 * `threadId` names the chat's id in that statement.
 *
 * The messages are the ones the chat has saved: the `legacy:` rows of
 * `assistant_turns`, in their `ordinal` order (src/lib/project-inheritance.ts).
 *
 * No imports, so that every store can load it.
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
