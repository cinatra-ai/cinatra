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
 * assistants, each gives its own at the same time. Rows from before these
 * columns have no slot and no lease, so they block nothing and nobody closes them.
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
/** The slot of a conversation with one assistant. */
export const CONVERSATION_SLOT = "conversation";

const RETRY_MS = 250;
const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const TURNS = `${SCHEMA}."assistant_turns"`;
const THREADS = `${SCHEMA}."assistant_threads"`;
/** Later than now, by the milliseconds in the named parameter. */
const inMs = (parameter: string) => `clock_timestamp() + ${parameter}::int * interval '1 millisecond'`;

/** The conversation with the id in `thread` is still the one that was `checked`: it has the
 *  same owner and team, and what else was set is the same. Its first save can have filled
 *  what was empty, and given a conversation without an owner to the one who asks. */
const isChecked = (thread: string, checked: string, askedBy: string) => `id = ${thread}
  AND jsonb_build_object('ownerUserId', owner_user_id, 'teamId', team_id, 'orgId', org_id, 'assistantUserId', assistant_user_id)
      @> jsonb_strip_nulls(${checked}::jsonb)
  AND (owner_user_id = ${askedBy} OR (owner_user_id, team_id)
      IS NOT DISTINCT FROM (${checked}::jsonb->>'ownerUserId', ${checked}::jsonb->>'teamId'))`;

export type AnswerRequest = {
  threadId: string;
  /** The conversation as it was when the caller checked who may write there. */
  checked: Pick<AssistantThread, "ownerUserId" | "teamId" | "orgId" | "assistantUserId">;
  /** Who asks: the person that the caller checked. */
  askedBy: string;
  /** Who answers; null for the built-in assistant. */
  assistantUserId: string | null;
  /** The message that will show the answer. */
  messageId: string | null;
  /** The message that is answered. */
  promptMessageId: string | null;
  /** {@link CONVERSATION_SLOT}, or null when several assistants answer. */
  slot: string | null;
  leaseMs?: number;
};

export type AnswerClaim =
  /** The answer is ours: run it, renew it, end it. */
  | { kind: "started"; runId: string; turnId: string }
  /** The same message was asked before: read that answer, do not give a second. */
  | { kind: "joined"; runId: string; turnId: string }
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
  read: (results: ReadonlyArray<{ rows: Array<Record<string, unknown>>; rowCount: number }>) => AnswerTry;
} {
  const turnId = randomUUID();
  const runId = randomUUID();
  const { ownerUserId, teamId, orgId, assistantUserId } = request.checked;
  const checked = [JSON.stringify({ ownerUserId, teamId, orgId, assistantUserId }), request.askedBy];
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
        // The lock: the conversation stays the checked one until the answer is in it.
        text: `INSERT INTO ${TURNS}
                 (id, thread_id, run_id, assistant_user_id, role, status,
                  message_id, prompt_message_id, answer_slot, lease_expires_at)
               SELECT $1, id, $3, $4, 'assistant', 'running', $5, $6, $7, ${inMs("$8")}
                 FROM ${THREADS} WHERE ${isChecked("$2", "$9", "$10")} FOR KEY SHARE
               ON CONFLICT DO NOTHING RETURNING id`,
        values: [
          turnId, request.threadId, runId, request.assistantUserId,
          request.messageId, request.promptMessageId, request.slot, request.leaseMs ?? ANSWER_LEASE_MS, ...checked,
        ],
      },
      {
        // An answer that was lost does not stand for its message any more. One whose page
        // went away does: its page can ask again, and two answers would do everything twice.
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
 */
export async function claimAnswer(
  /** `signal` ends the wait (it throws) when nobody waits for the claim any more. */
  request: AnswerRequest & { signal?: AbortSignal },
): Promise<AnswerClaim> {
  ensurePostgresSchema();
  const { queries, read } = buildAnswerClaim(request);
  let seen: { runId: string; lease: string } | null = null;
  for (;;) {
    request.signal?.throwIfAborted();
    // No transaction: see buildAnswerClaim.
    const found = read(await runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries }));
    if (found?.kind === "started" || found?.kind === "gone") return found;
    if (found) {
      const { runId, turnId, lease } = found;
      const renewed = seen !== null && !found.stopping && (seen.runId !== runId || seen.lease !== lease);
      if (found.sameMessage && (renewed || !found.running)) return { kind: "joined", runId, turnId };
      if (!found.sameMessage && renewed) return { kind: "taken", runId };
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
 */
export async function checkAnswer(
  runId: string,
  options: { renew: boolean; leaseMs?: number },
): Promise<AnswerOrder> {
  const read = {
    text: `SELECT status, stop_requested_at IS NOT NULL AS stopping FROM ${TURNS} WHERE run_id = $1`,
    values: [runId] as unknown[],
  };
  const renew = {
    text: `UPDATE ${TURNS} SET lease_expires_at = ${inMs("$2")}
            WHERE run_id = $1 AND status = 'running' AND stop_requested_at IS NULL`,
    values: [runId, options.leaseMs ?? ANSWER_LEASE_MS],
  };
  const results = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: options.renew ? [renew, read] : [read],
  });
  const row = results.at(-1)?.rows[0];
  if (row?.status !== "running") return "ended";
  return row.stopping === true ? "stop" : "go-on";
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

/**
 * Close the answer of a run, with the text it has. False: somebody closed it
 * before, and nothing was written. Without `content` the stored text stays.
 */
export async function endAnswer(input: {
  runId: string;
  /** `left`: the page that waited for it went away. It is still the answer of its
   *  message. `lost` is not here: a claim writes it. */
  reason: "done" | "stopped" | "error" | "left";
  content: Record<string, unknown> | null;
}): Promise<boolean> {
  const [closed] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET status = $2, end_reason = $3, content = COALESCE($4::jsonb, content),
                      lease_expires_at = NULL, updated_at = now()
                WHERE run_id = $1 AND status = 'running'`,
        values: [
          input.runId,
          input.reason === "done" || input.reason === "stopped" ? "completed" : "error",
          input.reason,
          input.content === null ? null : JSON.stringify(input.content, storable),
        ],
      },
    ],
  });
  return closed?.rowCount === 1;
}

/**
 * Ask the run of an answer to stop; it reads this wherever it runs. False: no
 * such answer runs in this conversation.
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
