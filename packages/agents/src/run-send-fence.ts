import "server-only";
import { storeGateSchema } from "./gate-keys-not-from-run-inputs";
import { and, eq, type SQL } from "drizzle-orm";
import { AGENT_RUN_HITL_GATES_TABLE } from "@/lib/artifacts/artifact-review-gate-schema";
import { agentBuilderPool, db, type db as Db } from "./db";
import { agentRuns } from "./schema";
import type { SendFence } from "./run-status";
import type { DurableHitlGateArtifact } from "./store";

// ---------------------------------------------------------------------------
// cinatra#5983 — the durable writes that handle a sender's reply are fenced by the sender's claim token.
// ---------------------------------------------------------------------------
//
// A sender that holds a pause claim (the publish card's Allow, the ordinary approve) moves the run to `running` with
// the claim in phase `sending` and then waits for the flow runtime's reply. Every write that handles that reply lands
// only while the run still holds the sender's token in phase `sending`, checked in the same statement or under a row
// lock taken in the same transaction, never read first and written after. Every status change clears the token (the
// status seam's rule 1), and a newer claim writes a new one, so once the check fails it fails for every later write of
// the same handling: a run that was stopped, ended by a sweep or fenced again in the meantime gets no late output, no
// status and no artifact from an older reply. A skipped write is logged with the run id and what was skipped, never
// with the token or any value of the reply.

/** The code of the error a fenced writer throws when the run no longer holds the sender's token. */
export const SEND_FENCE_LOST = "send_fence_lost" as const;

/** The marker a fenced artifact transaction fails with (sendFenceTx2Guard). */
export const SEND_FENCE_LOST_MARKER = "CINATRA_SEND_FENCE_LOST" as const;

export class SendFenceLostError extends Error {
  readonly code = SEND_FENCE_LOST;
  constructor(readonly runId: string, readonly what: string) {
    super(`run ${runId}: ${what} was not written: the run no longer holds the token of the sender whose reply this is`);
    this.name = "SendFenceLostError";
  }
}

/** A fenced writer's refusal: the typed error, its code on a wrapped error, or the artifact transaction's marker. */
export function isSendFenceLost(err: unknown): boolean {
  if (err instanceof SendFenceLostError) return true;
  if ((err as { code?: unknown } | null)?.code === SEND_FENCE_LOST) return true;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.includes(SEND_FENCE_LOST_MARKER);
}

/** Throws on a token that cannot be a claim token (a programmer error, as the status seam treats its own fields). */
export function assertSendFence(runId: string, fence: SendFence): void {
  if (typeof fence?.token !== "string" || fence.token.length === 0) {
    throw new Error(`send fence: malformed token on run ${runId}`);
  }
}

/** A skipped write: logged with the run and what was skipped, never the token or a value; then the fence's onLost. */
export function sendFenceLost(runId: string, fence: SendFence, what: string): void {
  console.warn(`[send-fence] run=${runId}: ${what} not written: the run no longer holds this sender's token`);
  fence.onLost?.();
}

/** The predicates on `agent_runs` that say the run still holds the sender's token. */
export function sendFenceHolds(fence: SendFence): SQL[] {
  return [eq(agentRuns.pauseClaimToken, fence.token), eq(agentRuns.pauseClaimPhase, "sending")];
}

/**
 * Inside the caller's transaction: takes the run row FOR SHARE only while it holds the sender's token, so a stop, a
 * sweep or any other status change (an UPDATE of that row) waits until the caller's writes commit, or has already
 * committed and the check fails. A row that no longer holds the token logs the skip and throws SendFenceLostError,
 * which rolls the caller's transaction back.
 */
export async function lockSendFenceInTx(
  tx: Pick<typeof Db, "select">,
  runId: string,
  fence: SendFence,
  what: string,
): Promise<void> {
  assertSendFence(runId, fence);
  const [held] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), ...sendFenceHolds(fence)))
    .for("share");
  if (!held) {
    sendFenceLost(runId, fence, what);
    throw new SendFenceLostError(runId, what);
  }
}

function schemaTable(table: string): string {
  const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
  return `"${schemaName.replaceAll('"', '""')}"."${table}"`;
}
const agentRunsTable = () => schemaTable("agent_runs");

/** The fenced form of the context id write (store.ts updateAgentRunA2AContextId): one UPDATE that lands only while the
 *  run still holds the sender's token; a lost token writes nothing and is logged. */
export async function writeFencedContextId(runId: string, contextId: string, fence: SendFence): Promise<void> {
  if (!runId || !contextId) return;
  assertSendFence(runId, fence);
  const rows = await db
    .update(agentRuns)
    .set({ a2aContextId: contextId })
    .where(and(eq(agentRuns.id, runId), ...sendFenceHolds(fence)))
    .returning({ id: agentRuns.id });
  if (rows.length === 0) sendFenceLost(runId, fence, "the context id");
}

/**
 * The fenced form of the durable gate row (store.ts writeDurableHitlGateArtifact): ONE statement that takes the run
 * row FOR SHARE only while it holds the sender's token and writes the row from that, with the same idempotent upsert.
 * A lost token writes nothing, is logged and throws SendFenceLostError.
 */
export async function writeFencedHitlGateArtifact(artifact: DurableHitlGateArtifact, fence: SendFence): Promise<void> {
  assertSendFence(artifact.runId, fence);
  const { rows } = await agentBuilderPool.query(
    `WITH held AS (
       SELECT 1 FROM ${agentRunsTable()}
        WHERE id = $8 AND pause_claim_token = $9 AND pause_claim_phase = 'sending'
        FOR SHARE
     ), written AS (
       INSERT INTO ${schemaTable(AGENT_RUN_HITL_GATES_TABLE)}
         (run_id, review_task_id, x_renderer, input_schema, gate_values, field_name, materialized_at)
       SELECT $1, $2, $3, $4::jsonb, $5::jsonb, $6, $7 FROM held
       ON CONFLICT (run_id, review_task_id) DO UPDATE SET
         x_renderer      = EXCLUDED.x_renderer,
         input_schema    = EXCLUDED.input_schema,
         gate_values     = EXCLUDED.gate_values,
         field_name      = EXCLUDED.field_name,
         materialized_at = EXCLUDED.materialized_at
       WHERE ${AGENT_RUN_HITL_GATES_TABLE}.materialized_at < EXCLUDED.materialized_at
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM held)::int AS held`,
    [
      artifact.runId,
      artifact.reviewTaskId,
      artifact.xRenderer,
      JSON.stringify(storeGateSchema(artifact.inputSchema ?? {})),
      JSON.stringify(artifact.values ?? {}),
      artifact.fieldName ?? null,
      new Date(),
      artifact.runId,
      fence.token,
    ],
  );
  if (Number((rows[0] as { held?: number } | undefined)?.held ?? 0) === 0) {
    sendFenceLost(artifact.runId, fence, "the gate row");
    throw new SendFenceLostError(artifact.runId, "the gate row");
  }
}

/**
 * The guard of an artifact write (`writeGuard`): one query that takes the run row FOR SHARE only while the run holds
 * the sender's token, and otherwise fails with SEND_FENCE_LOST_MARKER, which aborts its transaction. The artifact
 * writer holds it from before the first stored byte to the end of the write (src/lib/artifacts/artifact-write-guard.ts)
 * and repeats it in the artifact's own transaction, so a run that left the sender's claim stores nothing of the reply.
 */
export function sendFenceTx2Guard(runId: string, fence: SendFence): { text: string; values: unknown[] } {
  assertSendFence(runId, fence);
  return {
    text: `WITH held AS (
  SELECT 1 FROM ${agentRunsTable()}
   WHERE id = $1 AND pause_claim_token = $2 AND pause_claim_phase = 'sending'
   FOR SHARE
)
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM held) THEN 1
  -- The concat with the CTE-dependent count keeps this cast out of plan-time constant folding: it only evaluates (and
  -- fails, aborting the whole transaction) when the run no longer holds the token.
  ELSE ('${SEND_FENCE_LOST_MARKER}: rows=' || (SELECT count(*)::text FROM held))::int
END`,
    values: [runId, fence.token],
  };
}
