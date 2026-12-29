// The answer of an outside assistant to a message that mentions it (cinatra#7877):
// the only writer of that answer.
import { randomUUID } from "node:crypto";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { buildLegacyMirrorTurnId } from "@/lib/project-inheritance";

export type MentionAnswer = {
  threadId: string;
  /** The user message that mentions the assistant. */
  messageId: string;
  assistantUserId: string;
  text: string;
  /** Kept for a conversation that has no organization and no team yet. */
  orgId: string | null;
};

/**
 * Takes the waiting mark of the mention and stores the answer in ONE statement.
 * False when no mark waits: another call has answered, or the message is gone.
 *
 * The conversation is locked first, as a save of the page does, in a statement of its
 * own: what follows then reads what the calls and saves before it have stored. Messages
 * from before the numbers get theirs first, in the order they are shown in, and the
 * answer gets the number after the last message. A save that does not contain the
 * answer puts it behind its own messages (`buildAssistantTurnMirrorReconcileQueries`).
 */
export async function answerWaitingMention(answer: MentionAnswer): Promise<boolean> {
  const schema = postgresSchema.replaceAll('"', '""');
  const message = {
    id: randomUUID(),
    role: "assistant",
    content: answer.text,
    createdAt: new Date().toISOString(),
    authorUserId: answer.assistantUserId,
    answerTo: answer.messageId,
  };
  const results = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      {
        text: `SELECT 1 FROM "${schema}"."assistant_threads" WHERE id = $1 FOR NO KEY UPDATE`,
        values: [answer.threadId],
      },
      {
        text: `UPDATE "${schema}"."assistant_turns" AS turn SET ordinal = shown.place
FROM (SELECT id, row_number() OVER (ORDER BY ordinal, created_at, id)::int - 1 AS place, bool_or(ordinal IS NULL) OVER () AS unnumbered
      FROM "${schema}"."assistant_turns" WHERE thread_id = $1 AND run_id IS NULL) AS shown
WHERE turn.id = shown.id AND shown.unnumbered`,
        values: [answer.threadId],
      },
      {
        text: `WITH asked AS (
  UPDATE "${schema}"."assistant_turns" AS question
  SET content = jsonb_set(question.content, ARRAY['mentionState', $3::text], '"handled"'::jsonb), updated_at = now()
  WHERE question.thread_id = $1 AND question.id = $2 AND question.run_id IS NULL AND question.role = 'user'
    AND question.content->'mentionState'->$3::text = '"pending"'::jsonb
  RETURNING question.thread_id
), taking_part AS (
  UPDATE "${schema}"."assistant_threads" AS t
  SET updated_at = now(),
      org_id = COALESCE(t.org_id, CASE WHEN t.team_id IS NULL THEN $6::text END),
      scalars = CASE
        WHEN t.scalars->'taggedAssistantUserIds' ? $3::text THEN t.scalars
        ELSE COALESCE(t.scalars, '{}'::jsonb) || jsonb_build_object('taggedAssistantUserIds',
          COALESCE(t.scalars->'taggedAssistantUserIds', '[]'::jsonb) || to_jsonb($3::text)) END
  FROM asked WHERE t.id = asked.thread_id
)
INSERT INTO "${schema}"."assistant_turns" (id, thread_id, run_id, assistant_user_id, role, status, content, ordinal, created_at, updated_at)
SELECT $4, asked.thread_id, NULL, $3::text, 'assistant', 'completed', $5::jsonb,
       (SELECT max(turn.ordinal) + 1 FROM "${schema}"."assistant_turns" AS turn
         WHERE turn.thread_id = $1 AND turn.run_id IS NULL),
       $7::timestamptz, $7::timestamptz FROM asked
RETURNING id`,
        values: [
          answer.threadId,
          buildLegacyMirrorTurnId(answer.threadId, answer.messageId),
          answer.assistantUserId,
          buildLegacyMirrorTurnId(answer.threadId, message.id),
          JSON.stringify(message),
          answer.orgId,
          message.createdAt,
        ],
      },
    ],
  });
  return results[2].rowCount === 1;
}
