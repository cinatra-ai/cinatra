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
 * WHO MAY DO IT is the question of the caller: nothing here checks a person.
 * Asynchronous throughout: a run renews its row while it also streams its text.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/** How long an answer counts as running after its last renewal. */
export const ANSWER_LEASE_MS = 20_000;
/** How often a run renews. Far below the lease: the synchronous database road can
 *  hold up the whole process for seconds. */
export const ANSWER_RENEW_MS = 3_000;
/** The slot of a conversation with one assistant. */
export const CONVERSATION_SLOT = "conversation";

const RETRY_MS = 250;
const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const TURNS = `${SCHEMA}."assistant_turns"`;
/** Later than now, by the milliseconds in the named parameter. */
const inMs = (parameter: string) => `clock_timestamp() + ${parameter}::int * interval '1 millisecond'`;

export type AnswerClaim =
  /** The answer is ours: run it, renew it, end it. */
  | { kind: "started"; runId: string; turnId: string }
  /** The same message was asked before: read that answer, do not give a second. */
  | { kind: "joined"; runId: string; turnId: string }
  /** Another answer runs in this conversation. */
  | { kind: "taken"; runId: string };

/**
 * Claim the answer of a conversation.
 *
 * When the slot is taken, the claim waits for what the other answer does. It
 * ends: ours starts (the person pressed "Stop" and wrote at once). It renews its
 * lease: it is alive, and the claim is refused. It does neither: its server is
 * gone, and ours starts when the lease is over. An answer that was told to stop
 * cannot renew, so the wait ends with the lease at the latest.
 */
export async function claimAnswer(input: {
  threadId: string;
  /** Who answers; null for the built-in assistant. */
  assistantUserId: string | null;
  /** The message that will show the answer. */
  messageId: string | null;
  /** The message that is answered. */
  promptMessageId: string | null;
  /** {@link CONVERSATION_SLOT}, or null when several assistants answer. A
   *  conversation that is stored as one with several takes no slot either: a page
   *  from before cinatra#7964 does not say it. */
  slot: string | null;
  /** Also write the turn of the person before the answer, for a caller that keeps
   *  no transcript. A refused claim writes nothing. */
  withQuestion?: boolean;
  /** Ends the wait (it throws) when nobody waits for the claim any more. */
  signal?: AbortSignal;
  leaseMs?: number;
}): Promise<AnswerClaim> {
  ensurePostgresSchema();
  const turnId = randomUUID();
  const runId = randomUUID();
  let seen: { runId: string; lease: string } | null = null;
  for (;;) {
    input.signal?.throwIfAborted();
    const [, , inserted, found] = await runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      transaction: true,
      queries: [
        {
          text: `UPDATE ${TURNS}
                    SET status = 'error', end_reason = 'lost', updated_at = now()
                  WHERE thread_id = $1 AND status = 'running' AND lease_expires_at < clock_timestamp()`,
          values: [input.threadId],
        },
        {
          // A lost answer gives its message to the new one.
          text: `UPDATE ${TURNS} SET message_id = NULL
                  WHERE thread_id = $1 AND message_id = $2 AND end_reason = 'lost'`,
          values: [input.threadId, input.messageId],
        },
        {
          text: `INSERT INTO ${TURNS}
                   (id, thread_id, run_id, assistant_user_id, role, status,
                    message_id, prompt_message_id, answer_slot, lease_expires_at)
                 VALUES ($1, $2, $3, $4, 'assistant', 'running', $5, $6,
                   CASE WHEN (SELECT scalars->>'slackMode' FROM ${SCHEMA}."assistant_threads" WHERE id = $2) = 'true'
                     THEN NULL ELSE $7 END,
                   ${inMs("$8")})
                 ON CONFLICT DO NOTHING RETURNING id`,
          values: [
            turnId, input.threadId, runId, input.assistantUserId,
            input.messageId, input.promptMessageId, input.slot, input.leaseMs ?? ANSWER_LEASE_MS,
          ],
        },
        {
          text: `SELECT id, run_id, status, lease_expires_at::text AS lease,
                        COALESCE(message_id = $2, false) AS same_message
                   FROM ${TURNS}
                  WHERE thread_id = $1 AND run_id IS NOT NULL
                    AND (message_id = $2 OR (answer_slot = $3 AND status = 'running'))
                  ORDER BY same_message DESC LIMIT 1`,
          values: [input.threadId, input.messageId, input.slot],
        },
        ...(input.withQuestion
          ? [{
              text: `INSERT INTO ${TURNS} (id, thread_id, role, status, created_at)
                     SELECT $1, thread_id, 'user', 'completed', created_at - interval '1 millisecond'
                       FROM ${TURNS} WHERE id = $2`,
              values: [randomUUID(), turnId],
            }]
          : []),
      ],
    });
    if (inserted?.rowCount === 1) return { kind: "started", runId, turnId };

    const other = found?.rows[0];
    if (other) {
      const now = { runId: String(other.run_id), lease: String(other.lease) };
      const alive = seen !== null && (seen.runId !== now.runId || seen.lease !== now.lease);
      if (other.same_message === true) {
        if (alive || other.status !== "running") return { kind: "joined", runId: now.runId, turnId: String(other.id) };
      } else if (alive) {
        return { kind: "taken", runId: now.runId };
      }
      seen = now;
    }
    // No row: the other answer ended between the two statements.
    await delay(RETRY_MS, undefined, { signal: input.signal });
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

/**
 * Close the answer of a run, with the text it has. False: somebody closed it
 * before, and nothing was written. Without `content` the stored text stays.
 */
export async function endAnswer(input: {
  runId: string;
  /** `lost`: the page that waited for it is gone. The same message asked again
   *  gets a new answer. */
  reason: "done" | "stopped" | "error" | "lost";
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
          input.content === null ? null : JSON.stringify(input.content),
        ],
      },
    ],
  });
  return closed?.rowCount === 1;
}

/**
 * Ask the run of an answer to stop; it reads this wherever it runs. False: no
 * such answer runs in this conversation. The first request stays.
 */
export async function requestAnswerStop(input: {
  threadId: string;
  runId: string;
  requestedBy: string;
}): Promise<boolean> {
  const [asked] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE ${TURNS}
                  SET stop_requested_at = COALESCE(stop_requested_at, clock_timestamp()),
                      stop_requested_by = COALESCE(stop_requested_by, $3)
                WHERE thread_id = $1 AND run_id = $2 AND status = 'running'`,
        values: [input.threadId, input.runId, input.requestedBy],
      },
    ],
  });
  return asked?.rowCount === 1;
}
