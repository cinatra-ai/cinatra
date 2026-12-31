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
 * AN ANSWER WHOSE PAGE CANNOT READ IT ANY MORE gives up its place and goes on to its end.
 * Its row says `left` from then on, also after its end. So the next question starts at
 * once. The same message asked again still finds this answer: two of them would do
 * everything twice.
 *
 * AN ANSWER WHOSE PAGE WENT AWAY is told to stop, and ends with its text so far. Its row
 * says `lost`, as for an answer whose server went away: it does not stand for its message
 * any more. So a page that lost its connection before the first event can ask the same
 * message again and gets a whole answer, but never while this one still runs. After an event
 * it does not ask again: it reads the log of this answer, and gets the text so far and an
 * error.
 *
 * ANOTHER REQUEST CAN READ THE ANSWER, on any server: a page repeats a request that
 * failed, before or after the server knows that it failed. Each such reader has a name
 * and says every few seconds that it reads (`read_by`). While one does, the answer keeps
 * its place, or takes it back when it is still free. When it is not free, both answers
 * go on: the older one runs anyway, and nothing starts twice.
 *
 * WHO MAY DO IT is the question of the caller. A claim checks at each try that the
 * conversation is still the one that the caller checked: it can wait, and meanwhile the
 * same id can belong to somebody else. Nothing else here checks a person: a run is named
 * by its own id, and ends with its conversation.
 * Asynchronous throughout: a run renews its row while it also streams its text.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { LEASE_OVER, LONGER_WHEN_LEFT, LONGER_WHEN_LEFT_MS } from "@/lib/assistant-thread-schema";
import type { AssistantThread } from "@/lib/assistant-thread-store";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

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
export const LEFT_LEASE_MS = ANSWER_LEASE_MS + LONGER_WHEN_LEFT_MS;
/** How long one word of a reader counts. */
const READER_MS = 10_000;
/** How long a claim waits at most. An answer whose server says nothing has lost its place
 *  before that. */
const CLAIM_MS = 30_000;
/** Its last look at the database has at least this time for its reply. */
const LAST_LOOK_MS = 1_000;
/** The slot of a conversation with one assistant. */
export const CONVERSATION_SLOT = "conversation";

const RETRY_MS = 250;
const UNIQUE_VIOLATION = "23505";
const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const TURNS = `${SCHEMA}."assistant_turns"`;
const THREADS = `${SCHEMA}."assistant_threads"`;
/** Later than now, by the milliseconds in the named parameter. */
const inMs = (parameter: string) => `clock_timestamp() + ${parameter}::int * interval '1 millisecond'`;
/** Several assistants answer in this conversation. Only its stored state says so: what a
 *  request says would let anybody start a second answer beside the first. */
const several = (thread: string) =>
  `COALESCE((SELECT scalars->>'slackMode' FROM ${THREADS} WHERE id = ${thread}) = 'true', false)`;
/** Another request than the one that started it reads this answer. */
const IS_READ = "EXISTS (SELECT 1 FROM jsonb_each_text(read_by) reader WHERE reader.value::timestamptz > clock_timestamp())";

/** The conversation with the id in `thread` is still the one that was `checked`: it has the
 *  same owner and team, and what else was set is the same. Its first save can have filled
 *  what was empty, and given a conversation without an owner to the one who asks. */
const isChecked = (thread: string, checked: string, askedBy: string) => `id = ${thread}
  AND jsonb_build_object('ownerUserId', owner_user_id, 'teamId', team_id, 'orgId', org_id, 'assistantUserId', assistant_user_id)
      @> jsonb_strip_nulls(${checked}::jsonb)
  AND (owner_user_id = ${askedBy} OR (owner_user_id, team_id)
      IS NOT DISTINCT FROM (${checked}::jsonb->>'ownerUserId', ${checked}::jsonb->>'teamId'))`;

/** What `work` gives, or an error after `ms`: a database or a log can take a question and
 *  never reply. */
export async function within<Result>(ms: number, work: Promise<Result>, who: string): Promise<Result> {
  const late = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { ref: false, signal: late.signal }).then(() => {
        throw new Error(`${who} did not reply`);
      }),
    ]);
  } finally {
    late.abort();
  }
}

export type AnswerRequest = {
  threadId: string;
  /** The conversation as it was when the caller checked who may write there. What the
   *  caller did not look at stays away. */
  checked: Pick<AssistantThread, "ownerUserId" | "teamId"> & Partial<Pick<AssistantThread, "orgId" | "assistantUserId">>;
  /** Who asks: the person that the caller checked. */
  askedBy: string;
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
  /** The conversation was deleted, or is not the one that was checked any more. */
  | { kind: "gone" };

/** What one try finds. `held`: the answer that is in the way, or the one that
 *  this message already has. Null: nothing is in the way any more, so try again. */
type AnswerTry =
  | { kind: "started"; runId: string; turnId: string }
  | { kind: "held"; runId: string; turnId: string; sameMessage: boolean; running: boolean; stopping: boolean; lease: string }
  | { kind: "gone" }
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
 */
export function buildAnswerClaim(request: AnswerRequest): {
  runId: string;
  turnId: string;
  queries: { text: string; values: unknown[] }[];
  /** Takes back what the statements wrote, for a caller that got no reply to them. */
  undo: { text: string; values: unknown[] };
  read: (results: ReadonlyArray<{ rows: Array<Record<string, unknown>>; rowCount: number }>) => AnswerTry;
} {
  const [turnId, runId, questionId] = [randomUUID(), randomUUID(), randomUUID()];
  const { ownerUserId, teamId, orgId, assistantUserId } = request.checked;
  const checked = [JSON.stringify({ ownerUserId, teamId, orgId, assistantUserId }), request.askedBy];
  // The lock: the conversation stays the checked one until the answer is in it.
  const claim = `INSERT INTO ${TURNS}
                   (id, thread_id, run_id, assistant_user_id, role, status,
                    message_id, prompt_message_id, answer_slot, lease_expires_at)
                 SELECT $1, id, $3, $4, 'assistant', 'running', $5, $6,
                   CASE WHEN ${several("$2")} THEN NULL ELSE $7 END,
                   ${inMs("$8")}
                   FROM ${THREADS} WHERE ${isChecked("$2", "$9", "$10")} FOR KEY SHARE
                 ON CONFLICT DO NOTHING RETURNING id, thread_id, created_at`;
  return {
    runId,
    turnId,
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET status = 'error', end_reason = 'lost', updated_at = now()
                WHERE thread_id = $1 AND status = 'running' AND lease_expires_at < clock_timestamp()
                  AND EXISTS (SELECT 1 FROM ${THREADS} WHERE ${isChecked("$1", "$2", "$3")})`,
        values: [request.threadId, ...checked],
      },
      {
        // With the question it is one statement: a claim whose question cannot be
        // written must not leave a running answer behind.
        text: request.withQuestion
          ? `WITH claimed AS (${claim})
             INSERT INTO ${TURNS} (id, thread_id, role, status, created_at)
             SELECT $11, thread_id, 'user', 'completed', created_at - interval '1 millisecond' FROM claimed`
          : claim,
        values: [
          turnId, request.threadId, runId, request.assistantUserId,
          request.messageId, request.promptMessageId, request.slot, request.leaseMs ?? ANSWER_LEASE_MS, ...checked,
          ...(request.withQuestion ? [questionId] : []),
        ],
      },
      {
        // An answer that was lost does not stand for its message any more. One that its page
        // cannot read does: the page can ask again, and two answers would do everything twice.
        // No row: the conversation is gone. A row without a run: nothing is in the way.
        text: `SELECT held.*
                 FROM ${THREADS} conversation LEFT JOIN LATERAL (
                   SELECT id AS turn_id, run_id, lease_expires_at::text AS lease,
                          status = 'running' AS running, stop_requested_at IS NOT NULL AS stopping,
                          COALESCE(message_id = $2, false) AS same_message
                     FROM ${TURNS}
                    WHERE thread_id = conversation.id AND run_id IS NOT NULL
                      AND ((message_id = $2 AND end_reason IS DISTINCT FROM 'lost')
                           OR (answer_slot = $3 AND status = 'running'))
                    ORDER BY same_message DESC LIMIT 1) held ON true
                WHERE ${isChecked("$1", "$4", "$5")}`,
        values: [request.threadId, request.messageId, request.slot, ...checked],
      },
    ],
    undo: { text: `DELETE FROM ${TURNS} WHERE id = ANY($1::text[])`, values: [[turnId, questionId]] },
    read: ([, inserted, found]) => {
      if (inserted?.rowCount === 1) return { kind: "started", runId, turnId };
      const other = found?.rows[0];
      if (!other) return { kind: "gone" };
      if (other.run_id === null) return null;
      return {
        kind: "held", runId: String(other.run_id), turnId: String(other.turn_id), lease: String(other.lease),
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
 * It is not refused before {@link ANSWER_RENEW_MS} have passed. That several assistants
 * answer is known from the save of the page, and a page asks the second one without
 * waiting for that save.
 *
 * The same message asked again waits for a sign of life in the same way, and counts as a
 * reader from its first look on. So the answer cannot lose its place meanwhile. A claim that
 * does not join it takes that reader back, also when its page went away or it failed.
 *
 * It ends after {@link CLAIM_MS}, whatever the other row says and also when the database
 * says nothing. Without a reply the database can have written the answer all the same, or
 * can still do it, and nobody runs that one. So the claim takes it back as soon as its
 * statements are over: the message can be asked again, and its question stands there once.
 */
export async function claimAnswer(
  /** `signal` ends the wait (it throws) when nobody waits for the claim any more. It does
   *  not cut off a look: an answer that this one started has to be run. */
  request: AnswerRequest & { signal?: AbortSignal },
): Promise<AnswerClaim> {
  const readings: Readings = new Map();
  let claim: AnswerClaim | null = null;
  try {
    claim = await waitForPlace(request, readings);
    return claim;
  } finally {
    if (claim?.kind === "joined") readings.delete(claim.runId);
    for (const forget of readings.values()) void forget().catch(() => {}); // Its last word counts a few seconds.
  }
}

/** The answers that count a claim as their reader, each with the way to take that back. */
type Readings = Map<string, () => Promise<void>>;

async function waitForPlace(request: Parameters<typeof claimAnswer>[0], readings: Readings): Promise<AnswerClaim> {
  ensurePostgresSchema();
  const { runId: reader, queries, undo, read } = buildAnswerClaim(request);
  const run = (statements: typeof queries) =>
    runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries: statements });
  const from = performance.now();
  /** The rest of the time, for the next question. */
  const rest = () => CLAIM_MS - (performance.now() - from);
  let alive = false;
  let seen = null as { runId: string; lease: string } | null;
  for (;;) {
    request.signal?.throwIfAborted();
    // No transaction: see buildAnswerClaim.
    const look = run(queries);
    const found = read(await within(rest(), look, "the database").catch((error: unknown) => {
      // After the look, not before: a late one still writes. Else the answer ends with its lease.
      void look.catch(() => {}).then(() => run([undo])).catch(() => {});
      throw error;
    }));
    if (found?.kind === "started" || found?.kind === "gone") return found;
    if (rest() < LAST_LOOK_MS + RETRY_MS) {
      if (!found) throw new Error("The claim of an answer came to no end.");
      const { runId, turnId } = found;
      return found.sameMessage ? { kind: "joined", runId, turnId, reader } : { kind: "taken", runId };
    }
    if (found?.sameMessage && found.running && seen?.runId !== found.runId) {
      const asked = readAgain(found.runId, reader);
      readings.set(found.runId, () => stopReading(found.runId, reader, asked));
      const running = await within(rest(), asked, "the database");
      if (running === null) continue; // It ended since: look again at once.
      seen = { runId: found.runId, lease: running.lease };
    } else if (found) {
      const { runId, turnId, lease } = found;
      const renewed = seen !== null && !found.stopping && (seen.runId !== runId || seen.lease !== lease);
      if (found.sameMessage && (renewed || !found.running)) return { kind: "joined", runId, turnId, reader };
      alive ||= renewed;
      if (!found.sameMessage && alive && !found.stopping && performance.now() - from >= ANSWER_RENEW_MS) return { kind: "taken", runId };
      seen = { runId, lease };
    }
    await delay(RETRY_MS, undefined, { signal: request.signal });
  }
}

/** What a run finds out about its answer. */
export type AnswerOrder =
  | "go-on"
  /** Somebody pressed "Stop". */
  | "stop"
  /** The answer was closed, or its conversation deleted: write nothing more. */
  | "ended";

/**
 * Read what the run has to do, and renew the lease when `renew` is set. An answer
 * that was told to stop is not renewed: whatever happens to its run, its
 * conversation is free again when the lease is over.
 *
 * With `left`, the page that started it cannot read it any more, and the renewal also gives
 * up the place. With `gone` that page went away, and the renewal tells the answer to stop.
 * Neither happens while another request reads the answer. Every renewal of such an answer
 * says it, so it is no loss when one of them fails. A renewal from before that comes late
 * leaves the lease as it is.
 */
export async function checkAnswer(
  runId: string,
  options: { renew: boolean; left?: boolean; gone?: boolean; leaseMs?: number },
): Promise<AnswerOrder> {
  const read = {
    text: `SELECT status, stop_requested_at IS NOT NULL AS stopping FROM ${TURNS} WHERE run_id = $1`,
    values: [runId] as unknown[],
  };
  const lease = options.leaseMs ?? ANSWER_LEASE_MS;
  const set = options.left
    ? `lease_expires_at = CASE WHEN ${IS_READ} THEN ${inMs("$2")} ELSE ${inMs("$3")} END,
       answer_slot = CASE WHEN ${IS_READ} THEN answer_slot END, end_reason = CASE WHEN ${IS_READ} THEN end_reason ELSE 'left' END`
    : `lease_expires_at = CASE WHEN end_reason = 'left' THEN lease_expires_at ELSE ${inMs("$2")} END`;
  const stop = options.gone ? `, stop_requested_at = CASE WHEN NOT ${IS_READ} THEN clock_timestamp() END` : "";
  const renew = {
    text: `UPDATE ${TURNS} SET ${set}${stop} WHERE run_id = $1 AND status = 'running' AND stop_requested_at IS NULL`,
    values: [runId, lease, ...(options.left ? [options.leaseMs ?? LEFT_LEASE_MS] : [])],
  };
  const results = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: options.renew ? [renew, read] : [read],
  });
  const row = results.at(-1)?.rows[0];
  if (row?.status !== "running") return "ended";
  return row.stopping === true ? "stop" : "go-on";
}

/**
 * Does this answer still run? For everybody who is not its run. An answer that has to stop
 * counts as ended, and so does one that no server renews any more: the end of an answer can
 * fail to be stored, and then its lease is the end.
 */
export async function answerRuns(runId: string): Promise<boolean> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT 1 FROM ${TURNS}
              WHERE run_id = $1 AND status = 'running' AND stop_requested_at IS NULL AND (${LEASE_OVER}) IS NOT TRUE`,
      values: [runId],
    }],
  });
  return found?.rows.length === 1;
}

/**
 * Another request than the one that started this answer reads it, under the name `reader`.
 * It says so every {@link ANSWER_RENEW_MS}, and gets the lease, and whether a living server
 * renews it. Null: the answer does not run any more.
 *
 * The first page can be gone, and the server of the answer with it. So the answer has its
 * place again if nobody took it, and its lease is as long as every other one after its last
 * renewal: nobody waits ten minutes for a server that says nothing.
 *
 * An answer without a lease runs on a server of before, which renews nothing. It gets no
 * place, because nobody could close it there. It counts as alive for {@link LEFT_LEASE_MS}
 * from its start on.
 */
export async function readAgain(runId: string, reader: string): Promise<{ lease: string; alive: boolean } | null> {
  const read = (place: string) =>
    runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text: `UPDATE ${TURNS} AS mine
                    SET read_by = COALESCE(read_by, '{}') || jsonb_build_object($3::text, ${inMs("$2")}),
                        end_reason = NULL, answer_slot = CASE WHEN lease_expires_at IS NOT NULL THEN ${place} END,
                        lease_expires_at = lease_expires_at - ${LONGER_WHEN_LEFT}
                  WHERE run_id = $1 AND status = 'running' RETURNING lease_expires_at::text AS lease,
                        COALESCE(lease_expires_at, created_at + ${LEFT_LEASE_MS} * interval '1 millisecond') > clock_timestamp() AS alive`,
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
 *  next renewal stops the answer, or gives up its place. `asked`: its questions
 *  ({@link readAgain}) that can still be open, because a late one would count it again. */
export async function stopReading(runId: string, reader: string, asked?: Promise<unknown>): Promise<void> {
  await asked?.catch(() => {});
  await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `UPDATE ${TURNS} SET read_by = read_by - $2::text WHERE run_id = $1 AND status = 'running'`, values: [runId, reader] }],
  });
}

/** Postgres stores no zero character and no half of a character pair, also not in the
 *  name of a property: a model chooses the names in what it hands to a tool. */
const storableText = (text: string) => text.replaceAll("\0", "").toWellFormed();
const storable = (_key: string, value: unknown) => {
  if (typeof value === "string") return storableText(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  // Two names can become the same one. Then the changed one gets a number behind it.
  const used = new Set(Object.keys(value));
  return Object.fromEntries(Object.entries(value).map(([name, inside]) => {
    const stored = storableText(name);
    if (stored === name) return [name, inside];
    let free = stored;
    for (let number = 2; used.has(free); number += 1) free = `${stored} (${number})`;
    used.add(free);
    return [free, inside];
  }));
};

/** How a run ends its answer. `lost` is not here: a claim writes it, and {@link endAnswer}
 *  for a page that went away. */
export type EndReason = "done" | "stopped" | "error";
/** The end `$3` as the row has it: "done" is "stopped" when somebody pressed "Stop" before.
 *  Only the row knows it for sure: the run looks once a second, and an end that has to be
 *  written again is a moment for "Stop" too. */
const ENDED = "CASE WHEN $3::text = 'done' AND stop_requested_at IS NOT NULL THEN 'stopped' ELSE $3 END";

/**
 * Close the answer of a run, with the text it has. Gives the end that it has now: an
 * answer that was told to stop is never `done`, but `stopped`, and it keeps its text. Null:
 * somebody closed it before, and nothing was written. Without `content` the stored text stays.
 */
export async function endAnswer(input: {
  runId: string;
  reason: EndReason;
  /** The page that started it could not read it to the end. When nobody else reads it, the row
   *  keeps `left`; the state still says how it ended. It is still the answer of its message. */
  left?: boolean;
  /** That page went away. When this stopped the answer, the row says `lost`: the message can
   *  be asked again. */
  gone?: boolean;
  content: Record<string, unknown> | null;
}): Promise<EndReason | null> {
  const [closed] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET status = $2, content = COALESCE($4::jsonb, content), lease_expires_at = NULL, updated_at = now(),
                      end_reason = CASE WHEN $6 AND stop_requested_at IS NOT NULL THEN 'lost'
                                        WHEN $5 AND NOT ${IS_READ} THEN 'left' ELSE ${ENDED} END
                WHERE run_id = $1 AND status = 'running'
            RETURNING ${ENDED} AS ended`,
        values: [
          input.runId,
          input.reason === "error" ? "error" : "completed",
          input.reason,
          input.content === null ? null : JSON.stringify(input.content, storable),
          input.left === true,
          input.gone === true,
        ],
      },
    ],
  });
  return (closed?.rows[0]?.ended as EndReason | undefined) ?? null;
}

/** What {@link endAnswer} gave to a run that got no reply: the end that it wrote with this
 *  `reason`. Null: it wrote none, or its page went away. That end is `lost`, and a claim
 *  writes the same, so nobody can tell the two apart. */
export async function storedEnd(runId: string, reason: EndReason): Promise<EndReason | null> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT ${ENDED} AS ended FROM ${TURNS} WHERE run_id = $1 AND status = $2 AND end_reason IN (${ENDED}, 'left')`,
      values: [runId, reason === "error" ? "error" : "completed", reason],
    }],
  });
  return (found?.rows[0]?.ended as EndReason | undefined) ?? null;
}

/**
 * Ask the run of an answer to stop; it reads this wherever it runs. False: no
 * such answer runs in this conversation.
 *
 * @internal Only tests ask yet. The address for "Stop" comes with the next pull
 * requests of cinatra#7964.
 */
export async function requestAnswerStop(input: {
  threadId: string;
  runId: string;
}): Promise<boolean> {
  const [asked] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET stop_requested_at = COALESCE(stop_requested_at, clock_timestamp())
                WHERE thread_id = $1 AND run_id = $2 AND status = 'running'`,
        values: [input.threadId, input.runId],
      },
    ],
  });
  return asked?.rowCount === 1;
}
