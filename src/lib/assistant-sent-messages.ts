/**
 * The messages that waited in a conversation and that the server sent (cinatra#7965).
 *
 * A page writes its messages down itself: it saves the whole conversation. The server
 * sends a waiting message also when no page is open, so such a message has a row of its
 * own in `assistant_turns`:
 *
 *   id                 `sent:<length>:<conversation>:<message>`, as the id of a page copy
 *   role, status       'user', 'completed'; without a run
 *   content            the whole message, as it waited
 *   asked_by_user_id   under whose rights it was answered
 *   after_message_id   the last question before it, or null when there was none
 *   created_at         rises from one message to the next, also in one statement
 *
 * ONE MESSAGE, ONE PLACE. While a message waits, and as soon as it has a row here, a
 * page copy of it does not count: a save writes none, and a reader ignores one that a
 * save at the same moment has left behind.
 *
 * THE PLACE. A page that shows the message saves its order, and this order counts. For
 * a page that does not know it, the message stands behind the question that it names
 * and the answers to that one. When that question is gone, it stands before its answer,
 * or at the end: the words of a person are not lost silently.
 *
 * A SAVE OF A PAGE THAT DOES NOT KNOW IT REMOVES NOTHING. Only a save that names the
 * message as removed takes it away, and its words with it. The row stays, so that an
 * old copy does not bring it back. This holds in a conversation of a team too: who may
 * save there could always remove such a message.
 *
 * Only statements and an order here, and no import: `project-inheritance.ts` puts the
 * statement into the transaction of a save.
 */
const PREFIX = "sent:";

type Row = Record<string, unknown>;

export const isSentMessage = (rowId: string): boolean => rowId.startsWith(PREFIX);

/** The row of a sent message, by the id of its page copy. */
export const sentRowId = (copyId: string): string => PREFIX + copyId.slice(copyId.indexOf(":") + 1);

const table = (schemaName: string, name: string): string => `"${schemaName.replaceAll('"', '""')}"."${name}"`;

/** True for a page copy that does not count. `copy` is the column with its id, `$1` the conversation. */
export const keptByTheServerSql = (schemaName: string, copy: string): string => `(
  EXISTS (SELECT 1 FROM ${table(schemaName, "assistant_turns")} sent
           WHERE sent.id = '${PREFIX}' || substr(${copy}, length('legacy:') + 1))
  OR EXISTS (SELECT 1 FROM ${table(schemaName, "assistant_waiting_messages")} waits
              WHERE waits.thread_id = $1
                AND waits.message_id = substr(${copy}, length('legacy:::') + length(split_part(${copy}, ':', 2)) + length($1::text) + 1)))`;

/** The rows that are messages of the conversation: the copies of a page, and what was sent. */
export const messageRowSql = (id: string): string => `(${id} LIKE 'legacy:%' OR ${id} LIKE '${PREFIX}%')`;

/** True when something waits. A conversation whose only message waits is there, and has no message. */
export const waitsSql = (schemaName: string, thread: string): string =>
  `EXISTS (SELECT 1 FROM ${table(schemaName, "assistant_waiting_messages")} waits WHERE waits.thread_id = ${thread})`;

/** What a reader needs for the place of a sent message, beside the columns of every row. */
export const sentMessageColumns = (turns: string): string => `ordinal, after_message_id,
  CASE WHEN id LIKE '${PREFIX}%' AND ordinal IS NULL THEN ARRAY(
    SELECT own.message_id FROM ${turns} own
     WHERE own.thread_id = $1 AND own.message_id IS NOT NULL AND own.prompt_message_id = "assistant_turns".content->>'id') END AS answered_by`;

/** Put the sent messages that no page has saved into their place. The rows come in the
 *  order of the pages, then in the order of the server. */
export function inTheirPlace<R extends Row>(rows: readonly R[]): R[] {
  const unsaved = rows.filter((row) => isSentMessage(String(row.id)) && row.ordinal === null);
  if (unsaved.length === 0) return [...rows];
  const answersOf = (row: R) => row.answered_by as string[];
  const nameOf = (row: R | undefined) => (row?.content as { id?: string } | undefined)?.id;
  const messages = rows.filter((row) => row.run_id === null && !unsaved.includes(row));
  // A page can have an answer without its question. The question goes before it.
  const later = new Set(unsaved.flatMap(answersOf));
  for (const row of unsaved) {
    let place = row.after_message_id === null ? 0 : messages.findIndex((other) => nameOf(other) === row.after_message_id) + 1;
    if (place === 0 && row.after_message_id !== null) {
      place = messages.findIndex((other) => later.has(nameOf(other)!));
      if (place < 0) place = messages.length;
    }
    while (messages[place]?.role === "assistant" && !later.has(nameOf(messages[place])!)) place += 1;
    messages.splice(place, 0, row);
    for (const answer of answersOf(row)) later.delete(answer);
  }
  return [...messages, ...rows.filter((row) => row.run_id !== null)];
}

/**
 * What a save of a page changes in the sent messages. One that the save has takes its
 * content and its place, as a page copy does; one that it does not have loses only the
 * place that a page gave it; one that it removes loses its words.
 */
export function buildSentMessagesSaveQuery(input: {
  schemaName: string;
  threadId: string;
  /** The messages of the save, by the id of their page copy. */
  saved: ReadonlyArray<{ id: string; content: string | null; ordinal: number }>;
  /** The page copies of the messages that the person removed. */
  removedIds: readonly string[];
}): { text: string; values: unknown[] } {
  const turns = table(input.schemaName, "assistant_turns");
  const removed = `(saved.id IS NULL AND was.id = ANY($5::text[]))`;
  return {
    text: `UPDATE ${turns} t
   SET ordinal = saved.ordinal,
       content = CASE WHEN NOT ${removed} THEN COALESCE(saved.content::jsonb, was.content) END,
       superseded_at = CASE WHEN ${removed} THEN now() END,
       updated_at = now()
  FROM ${turns} was
  LEFT JOIN unnest($2::text[], $3::text[], $4::int[]) AS saved(id, content, ordinal) ON saved.id = was.id
 WHERE t.id = was.id AND was.thread_id = $1 AND was.id LIKE '${PREFIX}%' AND was.superseded_at IS NULL
   AND (${removed} OR was.ordinal IS DISTINCT FROM saved.ordinal OR saved.content::jsonb <> was.content)`,
    values: [
      input.threadId,
      input.saved.map((message) => sentRowId(message.id)),
      input.saved.map((message) => message.content),
      input.saved.map((message) => message.ordinal),
      input.removedIds.map(sentRowId),
    ],
  };
}
