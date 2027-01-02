import "server-only";
// The calls an AI step of a run left waiting for a person (cinatra#6468, cinatra#6469). Which calls count is said here
// once: for the stop that names them (publish-decision-actions.ts) and for the question of the flow runtime, whether
// a step left any (src/app/api/agents/waiting-calls). And what "Allow" does with them (cinatra#6470, letHeldCallsThrough): each goes
// through to its tool once, and what became of it is the message the run goes on with. No card asks for it yet.
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { sql, type SQL } from "drizzle-orm";
import type { RunToolCallRelease } from "@/lib/connector-instance-pending-call-executor";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import { db } from "./db";

const table = (name: string) => sql`${sql.identifier(orgWriteLeaseSchemaName())}.${sql.identifier(name)}`;

/** The calls `c` the step `stepId` left in the attempt `attempt` of the run `r`. */
const callsOfStep = (stepId: string, attempt: SQL) => sql`
  FROM ${table("connector_instance_pending_call")} c
 WHERE c.run_id = r.id AND c.org_id = r.org_id AND c.run_step_id = ${stepId} AND c.run_attempt_id = ${attempt}`;

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
export async function waitingCallIdsInTx(tx: Pick<typeof db, "execute">, step: { runId: string; orgId: string; stepId: string }): Promise<string[]> {
  const answer = await tx.execute(sql`
    SELECT c.id FROM ${table("agent_runs")} r CROSS JOIN LATERAL (SELECT c.id, c.created_at ${callsOfStep(step.stepId, sql`r.execution_attempt_id`)}
       AND c.status = 'pending' AND c.run_generation = r.reset_generation) c
     WHERE r.id = ${step.runId} AND r.org_id = ${step.orgId}
     ORDER BY c.created_at, c.id`);
  return (rowsOf(answer) as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Whether the AI step `stepId` left calls that no person decided, asked by the conversation `contextId` under the attempt
 * `executionAttemptId`. The run and its calls are read in one statement. The answer is for the attempt that asks: a
 * step goes on with its work while a person stops the run or resumes it under another attempt, and its flow still has
 * to reach its next pause, where the resumed run takes it up. Null when the conversation has no run, or its run waits
 * for a person or has ended.
 */
export async function stepLeftWaitingCalls(step: { contextId: string; executionAttemptId: string; stepId: string }): Promise<boolean | null> {
  // A stop closes the calls that wait (run-transition.ts settleLeaseInTx). They were left all the same, and nobody decided.
  const undecided = sql`(c.status = 'pending' OR (c.status = 'cancelled' AND c.decided_by IS NULL))`;
  const read = async (statuses: SQL): Promise<boolean | null> => {
    const answer = await db.execute(sql`
      SELECT bool_or(EXISTS (SELECT 1 ${callsOfStep(step.stepId, sql`${step.executionAttemptId}`)} AND ${undecided})) AS waiting FROM ${table("agent_runs")} r
       WHERE r.a2a_context_id = ${step.contextId} AND r.status IN (${statuses})`);
    return (rowsOf(answer) as Array<{ waiting: boolean | null }>)[0]?.waiting ?? null;
  };
  // The running runs are few and read through the index on `status`; the stopped ones are read only when none matches.
  return (await read(sql`'running'`)) ?? read(sql`'running', 'queued', 'stopped'`);
}

/** What became of a call. `unknown`: the tool may have carried it out. */
type Became =
  | { outcome: "carried_out"; result: unknown }
  | { outcome: "not_carried_out"; reason: string }
  | { outcome: "failed"; error: string; note: string }
  | { outcome: "unknown"; note: string };
const UNKNOWN: Became = { outcome: "unknown", note: "It is not known whether this call was carried out. Do not make it again before you have checked." };
const FAILED_NOTE = "The tool started and ended with an error. Part of the call may have been carried out.";
const NO_RESULT = "The call was carried out. Its result could not be read.";

/** What the release of one call says. Only an answer that says the tool was not reached reads as not carried out. */
function becameOf(release: RunToolCallRelease): Became {
  if (release.outcome === "executed") return { outcome: "carried_out", result: release.result ?? null };
  if (release.outcome === "failed" && release.refused) return { outcome: "not_carried_out", reason: release.failureCode };
  if (release.outcome === "failed" && release.failureCode !== "execution_interrupted") {
    return { outcome: "failed", error: release.error instanceof Error ? release.error.message : release.failureCode, note: FAILED_NOTE };
  }
  if (release.outcome === "already_decided" && ["denied", "cancelled", "expired"].includes(release.status)) {
    return { outcome: "not_carried_out", reason: release.status };
  }
  return UNKNOWN;
}

/**
 * Lets the calls through, one after the other in the order they were made, and answers the text for the waiting step:
 * `{"heldCalls":[{"call","tool","outcome",...}]}`, one entry for each call. The caller moved the run to `running` and
 * holds it by `token`. That is asked again before each call and before the answer, and thrown when it does not hold it
 * any more: a run that was stopped meanwhile gets no further call and no message.
 *
 * No call is ever sent twice: `releaseRunToolCall` takes it before the tool can start. A call that was not taken is
 * closed here, so nothing can still let it through later. When the time limit passed, the run hears that the end is not
 * known, also when the call was closed here.
 */
export async function letHeldCallsThrough(input: {
  runId: string; orgId: string; decidedBy: string; callIds: readonly string[]; token: string;
}): Promise<string> {
  const { runId, orgId, decidedBy, token } = input;
  const { lockSendFenceInTx } = await import("./run-send-fence");
  const assertStillOurs = () => db.transaction((tx) => lockSendFenceInTx(tx, runId, { token }, "what became of the held calls"));
  const { releaseRunToolCall } = await import("@/lib/connector-instance-pending-call-executor");
  const { callHeldRunPrimitive } = await import("@/lib/extension-self-mcp");
  const { denyPendingCall, readPendingCall } = await import("@/lib/connector-instance-pending-call-store");
  const entries: string[] = [];
  for (const call of input.callIds) {
    await assertStillOurs();
    const tool = (await readPendingCall(call, undefined, { runId }).catch(() => null))?.toolName ?? null;
    const release = await releaseRunToolCall({ pendingCallId: call, runId, orgId, decidedBy }, { callHeldRunPrimitive }).catch((err: unknown) => {
      console.warn(`[held-calls] run=${runId} call=${call}: how its release ended is not known (${err instanceof Error ? err.name : typeof err})`);
      return null;
    });
    let became: Became;
    if (release === null || release.outcome === "not_released" || release.outcome === "no_answer") {
      const closed = await denyPendingCall(call, { decidedBy, as: "cancelled", runId }).catch(() => null);
      became = closed && release?.outcome !== "no_answer" ? { outcome: "not_carried_out", reason: release?.reason ?? "not_started" } : UNKNOWN;
    } else became = becameOf(release);
    entries.push(entryOf({ call, tool }, became));
  }
  await assertStillOurs();
  return `{"heldCalls":[${entries.join(",")}]}`;
}

/** One entry as text. A result that is no JSON value is left out: it never takes the outcome with it. */
function entryOf(of: { call: string; tool: string | null }, became: Became): string {
  try {
    return JSON.stringify({ ...of, ...became });
  } catch {
    return JSON.stringify({ ...of, outcome: "carried_out", result: null, note: NO_RESULT });
  }
}
