import "server-only";
/**
 * The running answer of a conversation, as the database knows it (cinatra#7964).
 *
 * THE ROW IS THE CLAIM. A run gives an answer only when its row of `assistant_turns` went
 * in with the place of the conversation: a partial unique index allows one running answer
 * there. So the database decides between two tabs, and between two servers.
 *
 * THE LEASE. The run renews its row while it works. A lease that ran out says that its
 * server is gone: the next claim closes that answer as `lost`. Every time is the clock of
 * the database, so the clocks of two servers do not matter.
 *
 * THE END IS WRITTEN ONCE. Every write holds only while the row still runs, so an answer
 * that somebody closed cannot be opened again by a late writer. Only the same end may come
 * a second time, and changes nothing.
 *
 * AN ANSWER WITHOUT A PLACE HOLDS UP NOBODY and has no lease, so no claim closes it: one in
 * a conversation with several assistants, and one whose page went away.
 *
 * WHO MAY DO IT is the question of the caller. A claim can wait, and meanwhile the same id
 * can belong to somebody else, so each try checks that the conversation is still the one
 * that the caller checked. A run is named by its own id, which only the server makes.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { AssistantThread, AssistantTurnContent } from "@/lib/assistant-thread-store";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/** How long an answer keeps its place after its last renewal. */
const ANSWER_LEASE_MS = 20_000;
/** How often a run renews. */
export const ANSWER_RENEW_MS = 3_000;
/** How long a claim waits at most: longer than a lease, so a server that is gone has lost
 *  its place before that. */
const CLAIM_MS = 30_000;
const RETRY_MS = 250;

const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const TURNS = `${SCHEMA}."assistant_turns"`;
const THREADS = `${SCHEMA}."assistant_threads"`;
/** Later than now, by the milliseconds in the named parameter. */
const inMs = (parameter: string) => `clock_timestamp() + ${parameter}::int * interval '1 millisecond'`;
/** The conversation `$1` is still the checked one, with the owner `$2` and the team `$3`, or
 *  the one who asks, `$4`, owns it: its first save can have given it to them. */
const IS_CHECKED = `id = $1 AND (owner_user_id = $4 OR (owner_user_id, team_id) IS NOT DISTINCT FROM ($2::text, $3::text))`;

const run = (queries: Array<{ text: string; values: unknown[] }>) =>
  runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries });

export type AnswerClaim =
  /** The answer is ours: run it, renew it, end it. */
  | { kind: "started"; runId: string; turnId: string }
  /** Another answer runs in this conversation. */
  | { kind: "taken" }
  /** The conversation was deleted, or is not the one that was checked any more. */
  | { kind: "gone" };

/**
 * Claim the answer of a conversation.
 *
 * When the place is taken, the claim waits for what the other answer does. It ends, or its
 * page goes away: ours starts. It renews its lease: it is alive, and the claim is refused.
 * It does neither: its server is gone, and ours starts when the lease is over.
 *
 * It is not refused before {@link ANSWER_RENEW_MS} have passed. That several assistants
 * answer is known from the save of the page, and a page asks the second one without
 * waiting for that save.
 *
 * `signal` ends the wait (it throws) when nobody waits for the claim any more. It does not
 * cut off a look: an answer that this one started has to be run.
 */
export async function claimAnswer(request: {
  threadId: string;
  /** The conversation as it was when the caller checked who may write there. */
  checked: Pick<AssistantThread, "ownerUserId" | "teamId">;
  /** Who asks: the person that the caller checked. */
  askedBy: string;
  /** Who answers; null for the built-in assistant. */
  assistantUserId: string | null;
  signal: AbortSignal;
  leaseMs?: number;
}): Promise<AnswerClaim> {
  ensurePostgresSchema();
  const [turnId, runId] = [randomUUID(), randomUUID()];
  const conversation = [request.threadId, request.checked.ownerUserId, request.checked.teamId, request.askedBy];
  // Each statement is right alone, so there is no transaction and no lock between them.
  const look = [
    {
      text: `UPDATE ${TURNS} SET status = 'error', end_reason = 'lost', lease_expires_at = NULL, updated_at = now()
              WHERE thread_id = $1 AND status = 'running' AND lease_expires_at < clock_timestamp()`,
      values: [request.threadId],
    },
    {
      // The lock: the conversation is not deleted before the answer is in it. A new owner
      // can come at the same moment, as a moment later. Only its stored state says that
      // several assistants answer here, never the request.
      text: `INSERT INTO ${TURNS} (id, thread_id, run_id, assistant_user_id, role, status, answer_slot, lease_expires_at)
             SELECT $5, id, $6, $7, 'assistant', 'running',
                    CASE WHEN several THEN NULL ELSE 'conversation' END, CASE WHEN several THEN NULL ELSE ${inMs("$8")} END
               FROM (SELECT id, COALESCE(scalars->>'slackMode' = 'true', false) AS several
                       FROM ${THREADS} WHERE ${IS_CHECKED} FOR KEY SHARE) conversation
             ON CONFLICT DO NOTHING`,
      values: [...conversation, turnId, runId, request.assistantUserId, request.leaseMs ?? ANSWER_LEASE_MS],
    },
    {
      // No row: the conversation is gone. A row without a lease: nothing is in the way any more.
      text: `SELECT held.lease_expires_at::text AS lease
               FROM (SELECT id FROM ${THREADS} WHERE ${IS_CHECKED}) conversation
               LEFT JOIN ${TURNS} held ON held.thread_id = conversation.id AND held.status = 'running' AND held.answer_slot IS NOT NULL`,
      values: conversation,
    },
  ];
  const from = performance.now();
  let seen: string | null = null;
  let alive = false;
  for (;;) {
    request.signal.throwIfAborted();
    const [, claimed, found] = await run(look);
    if (claimed?.rowCount === 1) return { kind: "started", runId, turnId };
    if (!found?.rows[0]) return { kind: "gone" };
    const lease = found.rows[0].lease as string | null;
    alive ||= seen !== null && lease !== null && lease !== seen;
    seen = lease ?? seen;
    const waited = performance.now() - from;
    if ((alive && lease !== null && waited >= ANSWER_RENEW_MS) || waited >= CLAIM_MS) return { kind: "taken" };
    await delay(RETRY_MS);
  }
}

/** Renew the place of an answer, or give it up with `left`. False: the answer was closed,
 *  or its conversation deleted, so its run writes nothing more. */
export async function renewAnswer(runId: string, { left, leaseMs = ANSWER_LEASE_MS }: { left: boolean; leaseMs?: number }): Promise<boolean> {
  const [renewed] = await run([
    {
      // An answer that gave up its place gets no lease again, also by a late renewal.
      text: left
        ? `UPDATE ${TURNS} SET answer_slot = NULL, lease_expires_at = NULL WHERE run_id = $1 AND status = 'running'`
        : `UPDATE ${TURNS} SET lease_expires_at = CASE WHEN answer_slot IS NOT NULL THEN ${inMs("$2")} END WHERE run_id = $1 AND status = 'running'`,
      values: left ? [runId] : [runId, leaseMs],
    },
  ]);
  return renewed?.rowCount === 1;
}

/**
 * Close the answer of a run with the text it has. Without `content` the stored text stays.
 *
 * True: the row has this end. It may be given a second time, for a caller that lost the
 * first reply: the row keeps what it has, also a card that came into it meanwhile. False:
 * there is nothing to close. The conversation was deleted, and its answer with it, or the
 * answer has another end already.
 */
export async function endAnswer({ runId, status, content }: {
  runId: string;
  status: "completed" | "error";
  content?: AssistantTurnContent;
}): Promise<boolean> {
  const [closed] = await run([
    {
      // The reason tells this end from one that a claim wrote for it. An ended row keeps its
      // text: it has this one, and can have a card more.
      text: `UPDATE ${TURNS} SET status = $2, end_reason = $3, lease_expires_at = NULL, updated_at = now(),
                    content = CASE WHEN status = 'running' THEN COALESCE($4::jsonb, content) ELSE content END
              WHERE run_id = $1 AND (status = 'running' OR (end_reason = $3 AND ($4::jsonb IS NULL OR content @> $4::jsonb)))`,
      values: [runId, status, status === "completed" ? "done" : "error", content === undefined ? null : JSON.stringify(content)],
    },
  ]);
  return closed?.rowCount === 1;
}
