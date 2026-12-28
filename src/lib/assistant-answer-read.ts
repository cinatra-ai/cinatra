import "server-only";
/**
 * The answers that the server stored, for a reader of the conversation (cinatra#7964).
 *
 * A conversation is written down twice: the page saves all of its messages, and the
 * run of each answer writes a row of its own. When no page was open at the end of an
 * answer, only the row has it. The row names the message that shows the answer and
 * the message that it answers, so a reader can put it in its place.
 *
 * THE PAGE'S COPY STAYS where there is one. Only when the server heard more of the
 * same answer than the page, its text and its cards stand there instead: the page
 * lost its connection and the answer went on. After "Stop" the copy of the page stays
 * in any case: it is what the person saw.
 *
 * AN ANSWER WITHOUT A COPY stands behind the message that it answers. When that
 * message is not there, or has another answer, nothing is added: a person removed it
 * or asked again, and an old answer must not come back. The reply of an assistant from
 * outside is no such answer: it comes when it comes, also to an earlier message.
 *
 * THE NEWEST ANSWER OF A QUESTION COUNTS. The window on a public site keeps the id of
 * a question that is written anew, so an older answer can belong to the old text. Without
 * a copy of the page nothing of it is shown, also while the newer one still runs. So a
 * row that is no answer must never name a question (`prompt_message_id`): it would count
 * as the newest answer and hide the real one.
 *
 * A TOOL OF OUR OWN SERVER THAT RAN IS SHOWN, also when the answer never heard of it: the
 * provider calls it by itself, and "Stop" or a lost connection can come before its report.
 */
import { buildLegacyMirrorTurnId } from "@/lib/project-inheritance";

type Message = Record<string, unknown>;

/** An ended answer that names its message. */
export type StoredAnswer = {
  turnId: string;
  messageId: string;
  promptMessageId: string | null;
  /** Somebody pressed "Stop". */
  stopped: boolean;
};

/** The id of the page's copy of a message, without the id of the message. */
export const pageCopyPrefix = (threadId: string): string => buildLegacyMirrorTurnId(threadId, "");

/**
 * One message can have several answers: the server of the first one was gone, and the
 * message was asked again. A complete one counts before a broken one, and then the latest. The others
 * have no name for the reader; a card in one of them is still shown, as before. A row
 * has content from the end of its answer on, so a running one does not count.
 */
const namesItsMessage = (turns: string): string => `(message_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM ${turns} other
     WHERE other.thread_id = $1 AND other.message_id = "assistant_turns".message_id
       AND other.content IS NOT NULL
       AND (other.status = 'completed', other.created_at, other.id)
         > ("assistant_turns".status = 'completed', "assistant_turns".created_at, "assistant_turns".id)))`;

/**
 * Not an older answer that no page saved, when the same assistant was asked the same
 * question again. `$1` is the conversation, `$2` its {@link pageCopyPrefix}.
 */
export const newestAnswerSql = (turns: string): string => `(prompt_message_id IS NULL
  OR EXISTS (SELECT 1 FROM ${turns} page WHERE page.id = $2 || "assistant_turns".message_id AND page.thread_id = $1)
  OR message_id IN (
    SELECT DISTINCT ON (asked.prompt_message_id, asked.assistant_user_id) asked.message_id
      FROM ${turns} asked
     WHERE asked.thread_id = $1 AND asked.message_id IS NOT NULL AND asked.prompt_message_id IS NOT NULL
     ORDER BY asked.prompt_message_id, asked.assistant_user_id, asked.created_at DESC, asked.id DESC))`;

/** What the read of a conversation asks for, beside the columns of every turn. */
export const storedAnswerColumns = (turns: string): string =>
  `CASE WHEN ${namesItsMessage(turns)} THEN message_id END AS message_id, prompt_message_id, stop_requested_at IS NOT NULL AS stopped`;

/**
 * The rows to read: ended answers that name their message. A row whose text the page
 * already has stays in the database, so a long conversation is not read twice. `$1`
 * is the conversation, `$2` its {@link pageCopyPrefix}.
 */
export const storedAnswerRowsSql = (turns: string): string => `(${namesItsMessage(turns)}
  AND NOT EXISTS (
    SELECT 1 FROM ${turns} page
     WHERE page.id = $2 || "assistant_turns".message_id AND page.thread_id = $1
       AND length(page.content->>'content') >= length("assistant_turns".content->>'content')
       AND (page.content->>'error' IS NULL OR "assistant_turns".status = 'error')))`;

/** A tool of our own MCP server that ran for an answer (`noteRanTool`). */
export type RanTool = { id: string; name: string; failed?: boolean };

/** An ended answer for which tools ran. `message`: when it has no word, it is only them. */
export type RanAnswer = { answer: StoredAnswer; message: Message; tools: RanTool[] };

/**
 * Ended answers, and one whose server is gone: its row says "running" until the next
 * question. `$1` is the conversation, `$2` its {@link pageCopyPrefix}.
 */
export const ranAnswersSql = (turns: string): string => `SELECT id, assistant_user_id, ran_tools,
       message_id, prompt_message_id, stop_requested_at IS NOT NULL AS stopped
  FROM ${turns}
 WHERE thread_id = $1 AND ran_tools IS NOT NULL AND superseded_at IS NULL
   AND (status <> 'running' OR lease_expires_at < clock_timestamp())
   AND ${namesItsMessage(turns)} AND ${newestAnswerSql(turns)}
 ORDER BY created_at, id`;

export function ranAnswersOf(rows: ReadonlyArray<Record<string, unknown>>): RanAnswer[] {
  const answers = storedAnswersOf(rows);
  return rows.flatMap((row) => {
    const answer = answers.get(String(row.id));
    if (!answer) return [];
    const author = typeof row.assistant_user_id === "string" ? { authorUserId: row.assistant_user_id } : {};
    return [{ answer, message: { id: answer.messageId, role: "assistant", content: "", ...author }, tools: listOf(row.ran_tools) as RanTool[] }];
  });
}

/** The answers that name their message, by the id of their turn. */
export function storedAnswersOf(rows: ReadonlyArray<Record<string, unknown>>): Map<string, StoredAnswer> {
  return new Map(
    rows.flatMap((row) =>
      typeof row.message_id === "string"
        ? [[String(row.id), {
            turnId: String(row.id),
            messageId: row.message_id,
            promptMessageId: typeof row.prompt_message_id === "string" ? row.prompt_message_id : null,
            stopped: row.stopped === true,
          }] as const]
        : [],
    ),
  );
}

/** Show the stored answers in the messages that the page saved. `several`: more than
 *  one assistant answers here, so a message can have one answer of each. `saved`: the
 *  ids that the page saved. The server can have put cards between them, and a card is
 *  no answer that the page has. */
export function showStoredAnswers(
  messages: Message[],
  answers: ReadonlyArray<{ answer: StoredAnswer; message: Message }>,
  several: boolean,
  saved: ReadonlySet<unknown> = new Set(messages.map((message) => message.id)),
): Message[] {
  const shown = [...messages];
  // Only a message to an assistant from outside keeps who has replied to it.
  const outside = new Set(messages.flatMap(({ mentionState }) => Object.keys(mentionState ?? {})));
  const questionOf = new Map(answers.map(({ answer }) => [answer.messageId, answer.promptMessageId]));
  for (const { answer, message } of answers) {
    const copy = shown.findIndex((other) => other.id === answer.messageId);
    if (copy >= 0) {
      if (!answer.stopped && heardMore(shown[copy]!, message)) {
        const kept = { ...shown[copy]! };
        for (const key of OF_A_BROKEN_READ) delete kept[key];
        shown[copy] = { ...kept, ...message };
      }
      continue;
    }
    const question = shown.findIndex((other) => other.id === answer.promptMessageId);
    if (question < 0) continue;
    let place = question + 1;
    let answered = false;
    for (let at = place; shown[at]?.role === "assistant"; at += 1) {
      const other = shown[at]!;
      const ofThePage = saved.has(other.id);
      answered ||= ofThePage && (other.authorUserId === message.authorUserId || (!several && !outside.has(String(other.authorUserId))));
      // A card whose own question is gone stands here only because of its time.
      const stray = !ofThePage && questionOf.has(String(other.id)) && questionOf.get(String(other.id)) !== answer.promptMessageId;
      if (!stray) place = at + 1;
    }
    if (!answered) shown.splice(place, 0, message);
  }
  return shown;
}

const listOf = (value: unknown): Message[] => (Array.isArray(value) ? value : []);

/** Show in each answer the tools that ran for it. */
export function showRanTools(messages: Message[], ran: ReadonlyArray<RanAnswer>, several: boolean): Message[] {
  const tools = new Map<unknown, RanTool[]>(ran.map((one) => [one.answer.messageId, one.tools]));
  return messages.map((message) => withRanTools(message, tools.get(message.id) ?? [], several));
}

const endOf = (tool: RanTool): string => (tool.failed ? "failed" : "completed");

/** Which call of the answer a tool that ran was: the first line that finds one counts. */
const SAME_CALL: ReadonlyArray<(call: Message, tool: RanTool) => boolean> = [
  (call, tool) => call.status === endOf(tool),
  (call) => call.status === "running",
  () => true,
];

/**
 * A call that the provider reported has an id of the provider, and the server never sees
 * that id. So the calls are counted by name: only when a tool ran more often than the
 * answer says is there one to add. No call is there twice, also when a page saved one
 * that was added before.
 */
function withRanTools(message: Message, ran: RanTool[], several: boolean): Message {
  const trace = listOf(message.parts);
  const [group, ...groups] = listOf(message.thoughtGroups);
  const traced = trace.filter((part) => part.kind === "tool_call");
  const calls = traced.length > 0 ? traced : listOf(group?.toolCalls);
  // An agent has its own way into the answer, and another server can have a tool of this name.
  const shown = calls.filter((call) => !call.runId && (call.serverLabel === undefined || call.serverLabel === "cinatra"));
  /** The end of each call that the answer had begun. */
  const ends = new Map<unknown, string>();
  let left = ran;
  for (const same of SAME_CALL) {
    left = left.filter((tool) => {
      const at = shown.findIndex((call) => call.name === tool.name && same(call, tool));
      if (at < 0) return true;
      const [call] = shown.splice(at, 1);
      if (call!.status === "running") ends.set(call!.id, endOf(tool));
      return false;
    });
  }
  if (left.length === 0 && ends.size === 0) return message;
  const added = left.map((tool): Message => ({ id: tool.id, name: tool.name, status: endOf(tool) }));
  const end = (call: Message): Message => (ends.has(call.id) ? { ...call, status: ends.get(call.id) } : call);
  // A message without a trace is drawn from its summary and its text; with one, only from it.
  const drawn = trace.length > 0 ? trace.map(end) : [
    ...calls.map((call) => ({ kind: "tool_call", ...end(call) })),
    ...(message.content ? [{ kind: "text", content: message.content }] : []),
  ];
  return {
    ...message,
    // Where several assistants answer, a message has no trace.
    ...(several ? {} : { parts: [...drawn, ...added.map((call) => ({ kind: "tool_call", ...call }))] }),
    thoughtGroups: [{ id: "main", ...group, toolCalls: [...listOf(group?.toolCalls).map(end), ...added] }, ...groups],
  };
}

/** What the page keeps about an answer that it did not read to the end. */
const OF_A_BROKEN_READ = ["error", "errorRaw", "liveStatus", "lifecycleParts"];

/** The server has the same words and more, or the same words without the error of a
 *  lost connection. */
function heardMore(page: Message, server: Message): boolean {
  const seen = typeof page.content === "string" ? page.content : "";
  const all = typeof server.content === "string" ? server.content : "";
  if (!all.startsWith(seen)) return false;
  return all.length > seen.length || (Boolean(page.error) && !server.error);
}
