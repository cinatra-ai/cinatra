import "server-only";
/**
 * The running answer of a conversation, as the database knows it (cinatra#7964).
 *
 * THE ROW IS THE CLAIM. A run gives an answer only when its row of
 * `assistant_turns` went in with a slot: a partial unique index allows one
 * running answer per slot and conversation. So the database decides between two
 * tabs, and between two servers.
 *
 * THE LEASE. The run renews its row while it works. A lease that ran out says
 * that its server is gone: the next claim closes that answer as `lost`. Every
 * time is the clock of the database, so the clocks of two servers do not matter.
 *
 * THE END IS WRITTEN ONCE. Every write holds only while the row still runs. An
 * answer that somebody closed cannot be opened again by a late writer.
 *
 * An answer without a slot takes no place: in a conversation with several
 * assistants, each gives its own at the same time.
 *
 * AN ANSWER WHOSE PAGE WENT AWAY gives up its place and goes on to its end. Its row
 * says `left` from then on, also after its end. So the next question starts at
 * once. The same message asked again still finds this answer: two of them would do
 * everything twice.
 *
 * ANOTHER REQUEST CAN READ THE ANSWER, on any server: a page repeats a request that
 * failed, before or after the server knows that it failed. Each such reader has a name
 * and says every few seconds that it reads (`read_by`). While one does, the answer keeps
 * its place, or takes it back when it is still free. When it is not free, both answers
 * go on: the older one runs anyway, and nothing starts twice.
 *
 * WHO MAY DO IT is the question of the caller: nothing here checks a person.
 * Asynchronous throughout: a run renews its row while it also streams its text.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import { sentRowId } from "@/lib/assistant-sent-messages";
import { buildLegacyMirrorTurnId } from "@/lib/project-inheritance";

/** How long an answer counts as running after its last renewal. One call on the
 *  synchronous database road can stop the whole process for up to 30 s, which is
 *  longer. That is safe: such a run finds its answer closed only if somebody wrote
 *  a new message meanwhile, and then it can write nothing more. */
export const ANSWER_LEASE_MS = 20_000;
/** How often a run renews. */
export const ANSWER_RENEW_MS = 3_000;
/** The same for an answer without a place. It holds up nobody, so this is long: no
 *  living server stands still for that time. When its server is gone, a claim after
 *  that time closes it. */
export const LEFT_LEASE_MS = 600_000;
/** So many answers that nobody sees run in one conversation at the most. Each costs
 *  money to its end, so the next question asks the oldest ones to stop. */
export const MAX_UNSEEN_ANSWERS = 3;
/** How long one word of a reader counts. */
const READER_MS = 10_000;
/** The slot of a conversation with one assistant. */
export const CONVERSATION_SLOT = "conversation";

const RETRY_MS = 250;
const FOREIGN_KEY_VIOLATION = "23503";
const UNIQUE_VIOLATION = "23505";
const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const TURNS = `${SCHEMA}."assistant_turns"`;
/** Later than now, by the milliseconds in the named parameter. */
const inMs = (parameter: string) => `clock_timestamp() + ${parameter}::int * interval '1 millisecond'`;
/** A living server renewed the lease a moment ago. An answer whose page went away has a
 *  longer lease, but it is renewed as often as the others. */
const RENEWED = `lease_expires_at >= clock_timestamp()
  + CASE WHEN end_reason = 'left' THEN ${LEFT_LEASE_MS - ANSWER_LEASE_MS} ELSE 0 END * interval '1 millisecond'`;
/** Several assistants answer in this conversation. Only its stored state says so: what a
 *  request says would let anybody start a second answer beside the first. */
const several = (thread: string) =>
  `COALESCE((SELECT scalars->>'slackMode' FROM ${SCHEMA}."assistant_threads" WHERE id = ${thread}) = 'true', false)`;
/** How much longer the lease of an answer whose page went away is. It is renewed as often
 *  as the others. A last renewal from before its page went can still have given it the short one. */
const LONGER_WHEN_LEFT = `CASE WHEN end_reason = 'left' AND lease_expires_at > clock_timestamp() + ${ANSWER_LEASE_MS} * interval '1 millisecond'
  THEN ${LEFT_LEASE_MS - ANSWER_LEASE_MS} ELSE 0 END * interval '1 millisecond'`;
/** Another request than the one that started it reads this answer. */
const IS_READ = "EXISTS (SELECT 1 FROM jsonb_each_text(read_by) reader WHERE reader.value::timestamptz > clock_timestamp())";

/** The row of a new answer. $1 to $8: the turn, the conversation, the run, the assistant,
 *  the message, its question, the slot, and the length of the lease. `from` can bind it to
 *  something else, and `asker` names the person of an answer without a page. */
const newAnswer = (from = "", asker?: string) => `INSERT INTO ${TURNS}
                   (id, thread_id, run_id, assistant_user_id, role, status,
                    message_id, prompt_message_id, answer_slot, lease_expires_at${asker ? ", asked_by_user_id" : ""})
                 SELECT $1, $2, $3, $4, 'assistant', 'running', $5, $6,
                   CASE WHEN ${several("$2")} THEN NULL ELSE $7 END,
                   ${inMs("$8")}${asker ? `, ${asker}` : ""} ${from}
                 ON CONFLICT DO NOTHING RETURNING id, thread_id, created_at`;

/** Close every answer whose server is gone. */
const closeLost = (threadId: string) => ({
  text: `UPDATE ${TURNS}
            SET status = 'error', end_reason = 'lost', updated_at = now()
          WHERE thread_id = $1 AND status = 'running' AND lease_expires_at < clock_timestamp()`,
  values: [threadId],
});

/** Ask the oldest answers that nobody sees to stop, when `turnId` is a new answer: it can
 *  lose its page too, so it takes one of the places. The last line looks again when the row
 *  had to be waited for: an answer that ended whole in that moment, or that a person
 *  stopped, stays as it is. */
const stopUnseen = (threadId: string, turnId: string) => ({
  text: `UPDATE ${TURNS} SET stop_requested_at = clock_timestamp(), stop_reason = 'unseen'
          WHERE EXISTS (SELECT 1 FROM ${TURNS} WHERE id = $2)
            AND id IN (SELECT id FROM ${TURNS}
                        WHERE thread_id = $1 AND status = 'running' AND end_reason = 'left' AND stop_requested_at IS NULL
                        ORDER BY created_at DESC, id DESC OFFSET $3)
            AND status = 'running' AND stop_requested_at IS NULL`,
  values: [threadId, turnId, MAX_UNSEEN_ANSWERS - 1],
});

export type AnswerRequest = {
  threadId: string;
  /** Who answers; null for the built-in assistant. */
  assistantUserId: string | null;
  /** The message that will show the answer. */
  messageId: string | null;
  /** The message that is answered. */
  promptMessageId: string | null;
  /** {@link CONVERSATION_SLOT}, or null for none. In a conversation that is stored as one
   *  with several assistants, no answer takes one. */
  slot: string | null;
  /** Also write the turn of the person, for a caller that keeps no transcript. A
   *  claim that does not start writes none. */
  withQuestion?: boolean;
  leaseMs?: number;
};

export type AnswerClaim =
  /** The answer is ours: run it, renew it, end it. */
  | { kind: "started"; runId: string; turnId: string }
  /** The same message was asked before: read that answer, do not give a second. `reader`
   *  is the name under which this request already counts as its reader. */
  | { kind: "joined"; runId: string; turnId: string; reader: string }
  /** Another answer runs in this conversation. */
  | { kind: "taken"; runId: string }
  /** The conversation was deleted. */
  | { kind: "gone" };

/** What one try finds. `held`: the answer that is in the way, or the one that
 *  this message already has. Null: nothing is in the way any more, so try again. */
type AnswerTry =
  | { kind: "started"; runId: string; turnId: string }
  | { kind: "held"; runId: string; turnId: string; sameMessage: boolean; running: boolean; stopping: boolean; lease: string }
  | null;

/**
 * One try to claim an answer, as statements and the way to read their results. It
 * does not wait. Each statement is right alone.
 *
 * FOR A CALLER WITH A TRANSACTION OF ITS OWN. It binds its other statements to
 * `turnId`: that row exists only when the claim got the place.
 * - It uses the synchronous database road. The INSERT locks the conversation until
 *   the commit. If the commit is still to be sent when another call of this process
 *   waits for that lock on the synchronous road, the process stands still and
 *   cannot send it.
 * - Its first statement is `SELECT 1 ... FOR KEY SHARE` on the conversation.
 *   Without it, the close of a lost answer and a delete on another server can wait
 *   for each other.
 * - A deleted conversation is a failure there: that road hands on the text of
 *   Postgres (a violated foreign key) and no code.
 */
export function buildAnswerClaim(request: AnswerRequest): {
  runId: string;
  turnId: string;
  queries: { text: string; values: unknown[] }[];
  read: (results: ReadonlyArray<{ rows: Array<Record<string, unknown>>; rowCount: number }>) => AnswerTry;
} {
  const turnId = randomUUID();
  const runId = randomUUID();
  return {
    runId,
    turnId,
    queries: [
      closeLost(request.threadId),
      {
        // With the question it is one statement: a claim whose question cannot be
        // written must not leave a running answer behind.
        text: request.withQuestion
          ? `WITH claimed AS (${newAnswer()})
             INSERT INTO ${TURNS} (id, thread_id, role, status, created_at)
             SELECT $9, thread_id, 'user', 'completed', created_at - interval '1 millisecond' FROM claimed`
          : newAnswer(),
        values: [
          turnId, request.threadId, runId, request.assistantUserId,
          request.messageId, request.promptMessageId, request.slot, request.leaseMs ?? ANSWER_LEASE_MS,
          ...(request.withQuestion ? [randomUUID()] : []),
        ],
      },
      {
        // An answer that was lost does not stand for its message any more. One whose page
        // went away does: its page can ask again, and two answers would do everything twice.
        text: `SELECT id, run_id, lease_expires_at::text AS lease,
                      status = 'running' AS running, stop_requested_at IS NOT NULL AS stopping,
                      COALESCE(message_id = $2, false) AS same_message
                 FROM ${TURNS}
                WHERE thread_id = $1 AND run_id IS NOT NULL
                  AND ((message_id = $2 AND end_reason IS DISTINCT FROM 'lost')
                       OR (answer_slot = $3 AND status = 'running'))
                ORDER BY same_message DESC LIMIT 1`,
        values: [request.threadId, request.messageId, request.slot],
      },
      stopUnseen(request.threadId, turnId),
    ],
    read: ([, inserted, found]) => {
      if (inserted?.rowCount === 1) return { kind: "started", runId, turnId };
      const other = found?.rows[0];
      if (!other) return null;
      return {
        kind: "held", runId: String(other.run_id), turnId: String(other.id), lease: String(other.lease),
        sameMessage: other.same_message === true, running: other.running === true, stopping: other.stopping === true,
      };
    },
  };
}

/**
 * Claim the answer of a conversation.
 *
 * When the slot is taken, the claim waits for what the other answer does. It
 * ends: ours starts (the person pressed "Stop" and wrote at once). It renews its
 * lease: it is alive, and the claim is refused. It does neither: its server is
 * gone, and ours starts when the lease is over. An answer that was told to stop
 * cannot renew, so the wait ends with the lease at the latest.
 *
 * The same message asked again waits for a sign of life in the same way, and counts as a
 * reader from its first look on. So the answer cannot lose its place meanwhile.
 */
export async function claimAnswer(
  /** `signal` ends the wait (it throws) when nobody waits for the claim any more. */
  request: AnswerRequest & { signal?: AbortSignal },
): Promise<AnswerClaim> {
  ensurePostgresSchema();
  const { runId: reader, queries, read } = buildAnswerClaim(request);
  let seen = null as { runId: string; lease: string } | null;
  for (;;) {
    request.signal?.throwIfAborted();
    let found: AnswerTry;
    try {
      // No transaction: see buildAnswerClaim.
      found = read(await runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries }));
    } catch (error) {
      if ((error as { code?: unknown }).code === FOREIGN_KEY_VIOLATION) return { kind: "gone" };
      throw error;
    }
    if (found?.kind === "started") return found;
    if (found?.sameMessage && found.running && seen?.runId !== found.runId) {
      const running = await readAgain(found.runId, reader);
      if (running === null) continue; // It ended since: look again at once.
      seen = { runId: found.runId, lease: running.lease };
    } else if (found) {
      const { runId, turnId, lease } = found;
      const renewed = seen !== null && !found.stopping && (seen.runId !== runId || seen.lease !== lease);
      if (found.sameMessage && (renewed || !found.running)) return { kind: "joined", runId, turnId, reader };
      if (!found.sameMessage && renewed) return { kind: "taken", runId };
      seen = { runId, lease };
    }
    await delay(RETRY_MS, undefined, { signal: request.signal });
  }
}

/** Close the answers of a conversation whose server is gone, without a new question. */
export async function closeLostAnswers(threadId: string): Promise<void> {
  await runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries: [closeLost(threadId)] });
}

/** All that a person, or its own end, can change at the answers of a conversation, in one
 *  word. `thread` is SQL, and `a` in it would be an answer. */
export const answersMark = (thread: string) =>
  `(SELECT md5(string_agg(concat_ws(' ', a.id, a.status, a.answer_slot, a.stop_requested_at IS NOT NULL, a.stop_reason), ',' ORDER BY a.id))
      FROM ${TURNS} a WHERE a.thread_id = ${thread} AND a.run_id IS NOT NULL)`;

/** Messages that waited, and the lane in which they were looked at (cinatra#7965). */
type WaitedMessages = {
  threadId: string;
  slot: string;
  /** The version of the lane in which they were looked at, and the answers of the conversation
   *  then ({@link answersMark}). One that came, ended or was stopped since can hold them. */
  version: string;
  answers: string | null;
  /** The newest answer then. It and those before it hold nothing any more. */
  newestAnswer: string | null;
  /** In their order. One person wrote all of them, and the answer runs with those rights. */
  messageIds: readonly string[];
  /** The last question before them, or null when there is none. */
  after: string | null;
};
/** And the answer that they get. */
export type SendRequest = WaitedMessages & Pick<AnswerRequest, "assistantUserId" | "leaseMs"> & { messageId: string };

/** The statement that takes messages from the waiting ones into the conversation. `claimed` has
 *  a row only when they may go; `content` is what stands there. `thread` and `slot` are
 *  parameters, and the values from `first` on are {@link waited}. */
function takeWaiting({ thread, slot, first, claimed, content = "content" }: {
  thread: string; slot: string; first: number; claimed: string; content?: string;
}): string {
  const [version, answers, ids, rows, last, newest] = [0, 1, 2, 3, 4, 5].map((n) => `$${first + n}`);
  const lanes = `${SCHEMA}."assistant_waiting_lanes"`;
  return `WITH conversation AS MATERIALIZED (SELECT id FROM ${SCHEMA}."assistant_threads" WHERE id = ${thread} FOR KEY SHARE),
      lane AS MATERIALIZED (
        SELECT l.thread_id FROM ${lanes} l
         WHERE l.thread_id = (SELECT id FROM conversation) AND l.place = ${slot} AND l.version = ${version}::bigint
           AND ${answersMark(thread)} IS NOT DISTINCT FROM ${answers} FOR UPDATE),
      claimed AS (${claimed}),
      taken AS (
        DELETE FROM ${SCHEMA}."assistant_waiting_messages" m USING claimed
         WHERE m.thread_id = claimed.thread_id AND m.message_id = ANY(${ids}::text[])
        RETURNING array_position(${ids}::text[], m.message_id) AS place, m.content, m.asked_by_user_id, claimed.created_at),
      sent AS (
        INSERT INTO ${TURNS} (id, thread_id, role, status, content, asked_by_user_id, after_message_id, created_at, updated_at)
        SELECT (${rows}::text[])[place], ${thread}, 'user', 'completed', ${content}, asked_by_user_id,
               CASE WHEN place = 1 THEN ${last} ELSE (${ids}::text[])[place - 1] END,
               created_at - (cardinality(${ids}::text[]) - place + 1) * interval '1 microsecond', created_at
          FROM taken)
      UPDATE ${lanes} l
         SET version = l.version + 1, hold = NULL, send_next = NULL, behind = NULL, look_after = NULL,
             passed_turn_id = ${newest}
        FROM claimed WHERE l.thread_id = claimed.thread_id AND l.place = ${slot}`;
}
const waited = (request: WaitedMessages): unknown[] => [
  request.version, request.answers, request.messageIds,
  request.messageIds.map((id) => sentRowId(buildLegacyMirrorTurnId(request.threadId, id))),
  request.after, request.newestAnswer,
];

/**
 * Send messages that waited: they leave the waiting ones, stand in the conversation, and
 * have an answer that is ours to run. IT IS ONE STATEMENT, so all of it happens or nothing,
 * also when the server dies. Null: the place is taken, or something changed since the look.
 * Then nothing has happened.
 *
 * It does not close a lost answer: that one has to hold the messages, so the look closes it
 * and decides again. It locks the conversation first, as its delete does.
 */
export async function sendWaitingMessages(request: SendRequest): Promise<{ runId: string; turnId: string } | null> {
  const [turnId, runId] = [randomUUID(), randomUUID()];
  const run = (query: { text: string; values: unknown[] }) =>
    runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries: [query] });
  const [sent] = await run({
    text: takeWaiting({
      thread: "$2", slot: "$7", first: 9,
      claimed: newAnswer("FROM lane", `(SELECT asked_by_user_id FROM ${SCHEMA}."assistant_waiting_messages" WHERE thread_id = $2 AND message_id = $6)`),
    }),
    values: [
      turnId, request.threadId, runId, request.assistantUserId,
      request.messageId, request.messageIds.at(-1), request.slot, request.leaseMs ?? ANSWER_LEASE_MS,
      ...waited(request),
    ],
  });
  if (sent?.rowCount !== 1) return null;
  // The answer is ours now, whatever happens to this one.
  await run(stopUnseen(request.threadId, turnId)).catch((err) =>
    console.error("[answer-store] the answers that nobody sees were not asked to stop:", err instanceof Error ? err.message : err));
  return { runId, turnId };
}

/**
 * Hand messages that waited over to an assistant from outside. They leave the waiting ones and
 * name it, and no answer of ours begins. False: something changed since the look, and nothing
 * has happened.
 *
 * It asks for what came after the last message that it saw, by the time in the message. So the
 * messages carry the time of now, and not the one at which the person wrote them.
 */
export async function handOverWaitingMessages(
  request: WaitedMessages & { to: { assistantUserId: string; handle: string } },
): Promise<boolean> {
  const { threadId, slot, to } = request;
  const names = { mentions: [{ ...to, offset: 0, length: 0 }], mentionState: { [to.assistantUserId]: "pending" } };
  const [sent] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: takeWaiting({
          thread: "$1", slot: "$2", first: 3,
          claimed: "SELECT thread_id, clock_timestamp() AS created_at FROM lane",
          content: `content || $9::jsonb || jsonb_build_object('createdAt',
            to_char((created_at + (place - 1) * interval '1 millisecond') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`,
        }),
        values: [threadId, slot, ...waited(request), JSON.stringify(names)],
      },
    ],
  });
  return sent?.rowCount === 1;
}

/** What a run finds out about its answer. */
export type AnswerOrder =
  | "go-on"
  /** Somebody pressed "Stop". */
  | "stop"
  /** Nobody sees the answer, and newer questions came ({@link MAX_UNSEEN_ANSWERS}). */
  | "unseen"
  /** The answer was closed, or its conversation deleted: write nothing more. */
  | "ended";

/**
 * Read what the run has to do, and renew the lease when `renew` is set. An answer
 * that was told to stop is not renewed: whatever happens to its run, its
 * conversation is free again when the lease is over.
 *
 * With `left`, the page that started it is gone, and the renewal also gives up the place
 * unless another request reads the answer. Every renewal of such an answer says it, so it
 * is no loss when one of them fails.
 */
export async function checkAnswer(
  runId: string,
  options: { renew: boolean; left?: boolean; leaseMs?: number },
): Promise<AnswerOrder> {
  const read = {
    text: `SELECT status, stop_requested_at IS NOT NULL AS stopping, stop_reason FROM ${TURNS} WHERE run_id = $1`,
    values: [runId] as unknown[],
  };
  const lease = options.leaseMs ?? ANSWER_LEASE_MS;
  const set = options.left
    ? `lease_expires_at = CASE WHEN ${IS_READ} THEN ${inMs("$2")} ELSE ${inMs("$3")} END,
       answer_slot = CASE WHEN ${IS_READ} THEN answer_slot END, end_reason = CASE WHEN ${IS_READ} THEN end_reason ELSE 'left' END`
    : `lease_expires_at = ${inMs("$2")}`;
  const renew = {
    text: `UPDATE ${TURNS} SET ${set} WHERE run_id = $1 AND status = 'running' AND stop_requested_at IS NULL`,
    values: [runId, lease, ...(options.left ? [options.leaseMs ?? LEFT_LEASE_MS] : [])],
  };
  const results = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: options.renew ? [renew, read] : [read],
  });
  const row = results.at(-1)?.rows[0];
  if (row?.status !== "running") return "ended";
  if (row.stopping !== true) return "go-on";
  return row.stop_reason === "unseen" ? "unseen" : "stop";
}

/**
 * Another request than the one that started this answer reads it, under the name `reader`.
 * It says so every {@link ANSWER_RENEW_MS}, and gets the lease, and whether a living server
 * renews it. Null: the answer does not run any more.
 *
 * The first page can be gone, and the server of the answer with it. So the answer has its
 * place again if nobody took it, and its lease is as long as every other one after its last
 * renewal: nobody waits ten minutes for a server that says nothing.
 */
export async function readAgain(runId: string, reader: string): Promise<{ lease: string; alive: boolean } | null> {
  const read = (place: string) =>
    runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text: `UPDATE ${TURNS} AS mine
                    SET read_by = COALESCE(read_by, '{}') || jsonb_build_object($3::text, ${inMs("$2")}),
                        end_reason = NULL, answer_slot = ${place}, lease_expires_at = lease_expires_at - ${LONGER_WHEN_LEFT}
                  WHERE run_id = $1 AND status = 'running' RETURNING lease_expires_at::text AS lease, lease_expires_at > clock_timestamp() AS alive`,
          values: [runId, READER_MS, reader],
        },
      ],
    });
  const free = `CASE WHEN NOT ${several("mine.thread_id")} AND NOT EXISTS (
      SELECT 1 FROM ${TURNS} other
       WHERE other.thread_id = mine.thread_id AND other.answer_slot = '${CONVERSATION_SLOT}' AND other.status = 'running')
    THEN '${CONVERSATION_SLOT}' END`;
  const [found] = await read(`COALESCE(answer_slot, ${free})`).catch((error: { code?: unknown }) => {
    // A new question took the place in this moment.
    if (error.code !== UNIQUE_VIOLATION) throw error;
    return read("answer_slot");
  });
  return (found?.rows[0] as { lease: string; alive: boolean } | undefined) ?? null;
}

/** This reader went away. When it was the last one, and the first page is gone too, the
 *  next renewal gives up the place. */
export async function stopReading(runId: string, reader: string): Promise<void> {
  await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `UPDATE ${TURNS} SET read_by = read_by - $2::text WHERE run_id = $1 AND status = 'running'`, values: [runId, reader] }],
  });
}

/** The run of the answer that has a place in a conversation now, or null. */
export async function answerInPlace(threadId: string, slot: string): Promise<string | null> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND answer_slot = $2 AND status = 'running'`, values: [threadId, slot] }],
  });
  return (found?.rows[0]?.run_id as string | undefined) ?? null;
}

/** A tool works for this answer (`assistant-runtime/answer-limits.ts`). While an answer
 *  runs, `updated_at` of its row says only this. False: it does not run any more. */
export async function noteAnswerTool(runId: string): Promise<boolean> {
  const [noted] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `UPDATE ${TURNS} SET updated_at = clock_timestamp() WHERE run_id = $1 AND status = 'running'`, values: [runId] }],
  });
  return noted?.rowCount === 1;
}

/** How long ago a tool noted that it works for this answer, or how long the answer
 *  runs when none did. */
export async function answerToolQuietMs(runId: string): Promise<number> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `SELECT extract(epoch FROM clock_timestamp() - updated_at) * 1000 AS ms FROM ${TURNS} WHERE run_id = $1`, values: [runId] }],
  });
  return Number(found?.rows[0]?.ms ?? Infinity);
}

/** An answer that still runs, for a page that wants to join it. */
export type JoinableAnswer = {
  runId: string;
  messageId: string;
  promptMessageId: string | null;
  authorUserId: string | null;
};

/**
 * The answers that run in a conversation now, without those that somebody stopped or
 * removed.
 */
export async function joinableAnswers(threadId: string): Promise<JoinableAnswer[]> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT run_id, message_id, prompt_message_id, assistant_user_id FROM ${TURNS}
                WHERE thread_id = $1 AND status = 'running' AND run_id IS NOT NULL AND message_id IS NOT NULL
                  AND ${RENEWED}
                  AND stop_requested_at IS NULL AND superseded_at IS NULL
                ORDER BY created_at`,
        values: [threadId],
      },
    ],
  });
  return (found?.rows ?? []).map((row) => ({
    runId: String(row.run_id),
    messageId: String(row.message_id),
    promptMessageId: (row.prompt_message_id as string | null) ?? null,
    authorUserId: (row.assistant_user_id as string | null) ?? null,
  }));
}

/** Postgres stores no zero character and no half of a character pair, also not in the
 *  name of a property: a model chooses the names in what it hands to a tool. */
const storableText = (text: string) => text.replaceAll("\0", "").toWellFormed();
export const storable = (_key: string, value: unknown) => {
  if (typeof value === "string") return storableText(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inside]) => [storableText(name), inside]));
};

/**
 * Close the answer of a run, with the text it has. False: somebody closed it
 * before, and nothing was written. Without `content` the stored text stays.
 */
export async function endAnswer(input: {
  runId: string;
  /** `lost` is not here: a claim writes it. */
  reason: "done" | "stopped" | "error";
  /** The page that started it went away before the end. When nobody else reads it, the row
   *  keeps `left`; the state still says how it ended. It is still the answer of its message. */
  left?: boolean;
  content: Record<string, unknown> | null;
}): Promise<boolean> {
  const [closed] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET status = $2, end_reason = CASE WHEN $5 AND NOT ${IS_READ} THEN 'left' ELSE $3 END,
                      content = COALESCE($4::jsonb, content), lease_expires_at = NULL, updated_at = now()
                WHERE run_id = $1 AND status = 'running'`,
        values: [
          input.runId,
          input.reason === "error" ? "error" : "completed",
          input.reason,
          input.content === null ? null : JSON.stringify(input.content, storable),
          input.left === true,
        ],
      },
    ],
  });
  return closed?.rowCount === 1;
}

/**
 * Change what is stored of an answer after its end. `change` gets the content and
 * returns the new one, or null to leave it. False: ask again. The answer still runs, or
 * another writer was faster, or its server does not renew it: that row is changed, but
 * a server that only stood still can write its own end over it.
 */
export async function changeEndedAnswer(
  runId: string,
  change: (content: Record<string, unknown> | null) => Record<string, unknown> | null,
): Promise<boolean> {
  const run = (text: string, values: unknown[]) =>
    runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries: [{ text, values }] });
  const [read] = await run(
    `SELECT status = 'running' AS open, ${RENEWED} AS lives, content, md5(content::text) AS mark
       FROM ${TURNS} WHERE run_id = $1`,
    [runId],
  );
  const row = read?.rows[0];
  if (!row) return true; // The conversation was deleted.
  if (row.open === true && row.lives === true) return false;
  const changed = change((row.content as Record<string, unknown> | null) ?? null);
  if (changed === null) return row.open !== true;
  const [written] = await run(
    `UPDATE ${TURNS} SET content = $2::jsonb, updated_at = now()
      WHERE run_id = $1 AND md5(content::text) IS NOT DISTINCT FROM $3`,
    [runId, JSON.stringify(changed, storable), row.mark ?? null],
  );
  return written?.rowCount === 1 && row.open !== true;
}

/**
 * A tool of our own MCP server ran for this answer, which can still run or have ended.
 * It has a place of its own in the row, because the end of the answer writes `content`.
 */
export async function noteRanTool(runId: string, tool: { id: string; name: string; failed?: true }): Promise<void> {
  await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `UPDATE ${TURNS} SET ran_tools = COALESCE(ran_tools, '[]'::jsonb) || $2::jsonb WHERE run_id = $1`,
      values: [runId, JSON.stringify([tool])],
    }],
  });
}

/**
 * A person asks the run of an answer to stop; it reads this wherever it runs. `answer` is
 * the run, or the message that shows it: a page knows that one before the answer
 * has begun. Null: this conversation has no such answer, or not yet.
 */
export async function requestAnswerStop(input: {
  threadId: string;
  answer: string;
}): Promise<{ runId: string; running: boolean } | null> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        // The second SELECT sees the rows as they were before the UPDATE. It also names
        // a row that was still running then: when the UPDATE had to wait for it, and the
        // answer ended in the meantime, this is the only place that knows it.
        text: `WITH asked AS (
                 UPDATE ${TURNS}
                    SET stop_requested_at = COALESCE(stop_requested_at, clock_timestamp()), stop_reason = NULL
                  WHERE thread_id = $1 AND (run_id = $2 OR message_id = $2) AND status = 'running'
                 RETURNING run_id)
               SELECT run_id, true AS running FROM asked
               UNION ALL
               SELECT run_id, false FROM ${TURNS}
                WHERE thread_id = $1 AND (run_id = $2 OR message_id = $2) AND run_id IS NOT NULL
               ORDER BY running DESC LIMIT 1`,
        values: [input.threadId, input.answer],
      },
    ],
  });
  const row = found?.rows[0];
  return row ? { runId: String(row.run_id), running: row.running === true } : null;
}
